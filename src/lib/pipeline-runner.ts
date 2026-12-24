import { randomUUID } from "crypto";
import { query } from "./db";
import { acquireLock, releaseLock } from "./lock";
import { getAccountRow, getAuthorizedClient } from "./google-oauth";
import { assignLeadIds, ensureHeaders, findRowByLeadId, readLeadRows, rowsNeedingId, updateLeadRow, type LeadRow } from "./sheets";
import { advanceLead, type StageResult } from "./pipeline";
import { findDuplicateOf } from "./duplicates";
import { errorMessage } from "./error";
import { isPersonalLead } from "./personal-email";
import { deleteDraft } from "./gmail";

const LEADS_PER_TICK = 10;
// The route is killed at 60s and one website search can take 15s, so no new lead is
// started after this. The rest are picked up by the next run.
const START_NEW_LEADS_FOR_MS = 35_000;
// An automatic run finishes each lead, including a mailbox check of up to 12s, so it stops earlier.
const START_NEW_LEADS_AUTOMATIC_MS = 25_000;
// SOURCED -> DRAFTED is 5 steps; one spare for a draft that has to be corrected once.
const MAX_STEPS_PER_LEAD = 6;

const SAVE_ATTEMPTS = 3;
const SAVE_RETRY_MS = 700;

export type RunOptions = {
  // The Monday run (/api/pipeline/weekly), started by a timer with nobody watching. It only
  // touches personal, fact-checked leads, and takes each one all the way to its draft before
  // it starts the next, so a run that is cut short never leaves a draft half finished.
  automatic?: boolean;
};

// Only the fields that differ from what the Sheet already holds.
function changedFields(lead: LeadRow, updates: StageResult["updates"]): StageResult["updates"] {
  return Object.fromEntries(Object.entries(updates).filter(([key, value]) => value !== lead[key as keyof LeadRow]));
}

// A lead carrying a real error (not just a standing warning) goes to the back of the queue.
function hasError(lead: LeadRow): boolean {
  const error = lead.lastError.trim();
  return !!error && !/^(domain mismatch|deliverability) warning:/.test(error);
}

export type TickSummary = {
  skipped?: string;
  runId?: string;
  leadsProcessed: number;
  errors: string[];
};

export async function runPipelineTick(options: RunOptions = {}): Promise<TickSummary> {
  const runId = randomUUID();
  const startedAt = Date.now();

  const account = await getAccountRow();
  if (!account?.gmail_connected || !account?.sheet_connected || !account.sheet_id) {
    const reason = !account?.gmail_connected
      ? "Gmail disconnected — reconnect on /connect"
      : "Sheet not connected";
    return { skipped: reason, leadsProcessed: 0, errors: [] };
  }

  const locked = await acquireLock(runId);
  if (!locked) {
    return { skipped: "another run holds the lock", leadsProcessed: 0, errors: [] };
  }

  const [{ id: runRowId }] = await query<{ id: number }>(
    `INSERT INTO pipeline_runs (status) VALUES ('running') RETURNING id`
  );

  const errors: string[] = [];
  let leadsProcessed = 0;

  try {
    const auth = await getAuthorizedClient();
    // Label any newer columns an older Sheet is missing. Cosmetic, so a failure never stops the run.
    await ensureHeaders(auth, account.sheet_id).catch(() => {});
    let leads = await readLeadRows(auth, account.sheet_id);

    // Every lead carries a permanent id (column R). A row's number changes when the Sheet is
    // sorted or a row above it is deleted, so each write below finds its row by id first.
    const needId = rowsNeedingId(leads);
    if (needId.length > 0) {
      await assignLeadIds(auth, account.sheet_id, needId);
      leads = await readLeadRows(auth, account.sheet_id);
    }

    const sheetId = account.sheet_id;
    async function saveOnce(lead: LeadRow, changes: StageResult["updates"]): Promise<void> {
      const row = lead.leadId.trim() ? await findRowByLeadId(auth, sheetId, lead.leadId.trim()) : lead.rowNumber;
      if (row === null) {
        errors.push(`Row ${lead.rowNumber} (${lead.companyName || lead.websiteUrl}): row was removed during the run, nothing saved`);
        return;
      }
      await updateLeadRow(auth, sheetId, row, changes);
    }

    // A new draft whose id never reaches the Sheet would be made a second time by the next run.
    // So a failed save is tried again, and if it still fails that new draft is taken back.
    async function save(lead: LeadRow, changes: StageResult["updates"]): Promise<void> {
      for (let attempt = 1; ; attempt++) {
        try {
          return await saveOnce(lead, changes);
        } catch (err) {
          if (attempt < SAVE_ATTEMPTS) {
            await new Promise((resolve) => setTimeout(resolve, SAVE_RETRY_MS * attempt));
            continue;
          }
          if (changes.gmailDraftId && !lead.gmailDraftId.trim()) await deleteDraft(auth, changes.gmailDraftId).catch(() => {});
          throw err;
        }
      }
    }

    // Automatic runs only: step after step until the lead has its draft or stops with a reason.
    async function finishLead(lead: LeadRow): Promise<void> {
      const label = `Row ${lead.rowNumber} (${lead.companyName || lead.websiteUrl})`;
      let problem = "";
      try {
        for (let step = 0; step < MAX_STEPS_PER_LEAD && lead.stage.trim().toUpperCase() !== "DRAFTED"; step++) {
          const duplicate = findDuplicateOf(lead, leads);
          const { updates } = duplicate ? { updates: { lastError: duplicate } as StageResult["updates"] } : await advanceLead(auth, lead);
          const changes = changedFields(lead, updates);
          if (Object.keys(changes).length > 0) await save(lead, changes);
          problem = updates.lastError ?? "";
          const moved = updates.stage !== undefined && updates.stage !== lead.stage;
          Object.assign(lead, changes);
          if (!moved) break;
        }
      } catch (err: any) {
        problem = errorMessage(err);
        if (problem !== lead.lastError) await save(lead, { lastError: problem }).catch(() => {});
      }
      leadsProcessed += 1;
      if (problem) errors.push(`${label}: ${problem}`);
    }

    const pending = leads
      .filter((l) => l.stage.trim().toUpperCase() !== "DRAFTED" && (!options.automatic || isPersonalLead(l)))
      .sort((a, b) => Number(hasError(a)) - Number(hasError(b)));

    // Only leads with something new to save use up a slot, so stuck ones (same error
    // as last time) can never keep later leads from being reached.
    let slotsUsed = 0;
    const startNewFor = options.automatic ? START_NEW_LEADS_AUTOMATIC_MS : START_NEW_LEADS_FOR_MS;
    for (const lead of pending) {
      if (slotsUsed >= LEADS_PER_TICK || Date.now() - startedAt >= startNewFor) break;
      if (options.automatic) {
        await finishLead(lead);
        continue;
      }
      try {
        const duplicate = findDuplicateOf(lead, leads);
        const result = duplicate ? { rowNumber: lead.rowNumber, updates: { lastError: duplicate } } : await advanceLead(auth, lead);
        const changes = changedFields(lead, result.updates);
        if (Object.keys(changes).length > 0) {
          slotsUsed += 1;
          await save(lead, changes);
        }
        leadsProcessed += 1;
        if (result.updates.lastError) {
          errors.push(`Row ${lead.rowNumber} (${lead.companyName || lead.websiteUrl}): ${result.updates.lastError}`);
        }
      } catch (err: any) {
        const msg = errorMessage(err);
        errors.push(`Row ${lead.rowNumber}: ${msg}`);
        if (msg === lead.lastError) continue;
        slotsUsed += 1;
        try {
          await save(lead, { lastError: msg });
        } catch {
          // best-effort; don't let a write failure mask the original error
        }
      }
    }

    await query(
      `UPDATE pipeline_runs SET finished_at = now(), leads_processed = $1, errors = $2, status = 'completed' WHERE id = $3`,
      [leadsProcessed, JSON.stringify(errors), runRowId]
    );

    return { runId, leadsProcessed, errors };
  } catch (err: any) {
    await query(
      `UPDATE pipeline_runs SET finished_at = now(), leads_processed = $1, errors = $2, status = 'failed' WHERE id = $3`,
      [leadsProcessed, JSON.stringify([...errors, errorMessage(err)]), runRowId]
    );
    throw err;
  } finally {
    await releaseLock(runId);
  }
}
