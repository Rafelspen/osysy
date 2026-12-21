import { randomUUID } from "crypto";
import { query } from "./db";
import { acquireLock, releaseLock } from "./lock";
import { getAccountRow, getAuthorizedClient } from "./google-oauth";
import { ensureHeaders, readLeadRows, updateLeadRow, type LeadRow } from "./sheets";
import { advanceLead, type StageResult } from "./pipeline";
import { errorMessage } from "./error";

const LEADS_PER_TICK = 10;
// The route is killed at 60s and one website search can take 15s, so no new lead is
// started after this. The rest are picked up by the next run.
const START_NEW_LEADS_FOR_MS = 35_000;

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

export async function runPipelineTick(): Promise<TickSummary> {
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
    const leads = await readLeadRows(auth, account.sheet_id);
    const pending = leads
      .filter((l) => l.stage.trim().toUpperCase() !== "DRAFTED")
      .sort((a, b) => Number(hasError(a)) - Number(hasError(b)));

    // Only leads with something new to save use up a slot, so stuck ones (same error
    // as last time) can never keep later leads from being reached.
    let slotsUsed = 0;
    for (const lead of pending) {
      if (slotsUsed >= LEADS_PER_TICK || Date.now() - startedAt >= START_NEW_LEADS_FOR_MS) break;
      try {
        const result = await advanceLead(auth, lead);
        const changes = changedFields(lead, result.updates);
        if (Object.keys(changes).length > 0) {
          slotsUsed += 1;
          await updateLeadRow(auth, account.sheet_id, lead.rowNumber, changes);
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
          await updateLeadRow(auth, account.sheet_id, lead.rowNumber, { lastError: msg });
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
