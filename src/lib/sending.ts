// Automatic sending, started by a timer on working days (see "crons" in vercel.json).
// When in doubt it does not send. The rules are in sending-rules.ts.
import { randomUUID } from "crypto";
import type { OAuth2Client } from "google-auth-library";
import { query } from "./db";
import { acquireLock, releaseLock } from "./lock";
import { getAccountRow, getAuthorizedClient } from "./google-oauth";
import { findRowByLeadId, readLeadRows, updateLeadRow, type LeadRow } from "./sheets";
import { countMessages, deliveryNotices, getDraft, getThreadMessages, sendDraft } from "./gmail";
import { draftFollowUp } from "./followup";
import { factCheckAgeDays, firstEmailProblem, isPersonalLead } from "./personal-email";
import { confirmedAddress, refused } from "./mailbox-check";
import { parseStore, undeliverableSet } from "./verification-store";
import { errorMessage } from "./error";
import {
  addressOnly, approvalFor, bounces, companyDomain, draftDiffersFromSheet, draftProblem, FOLLOW_UP_AFTER_WORKING_DAYS, followUpReady, LEAVE_FRESH_DRAFT_MINUTES, MAX_FIRST_EMAILS_PER_DAY,
  MAX_FOLLOW_UPS_PER_DAY, romeTime, slotFor, workingDaysSince,
} from "./sending-rules";

type Kind = "first" | "follow_up";
export type SendingState = { enabled: boolean; reason: string; bounces_seen_at: string; last_run_at: string | null; last_result: string };
export type SentEmail = { email: string; kind: Kind; company: string; thread_id: string; status: "sending" | "sent"; created_at: string };
export type SendingSummary = { skipped?: string; stopped?: string; done: string[]; notSent: string[] };

export async function getSendingState(): Promise<SendingState> {
  const [row] = await query<SendingState>("SELECT enabled, reason, bounces_seen_at, last_run_at, last_result FROM sending_state WHERE id = 1");
  return row ?? { enabled: false, reason: "not set up yet", bounces_seen_at: new Date(0).toISOString(), last_run_at: null, last_result: "" };
}

export async function setSending(enabled: boolean, reason: string): Promise<void> {
  await query("UPDATE sending_state SET enabled = $1, reason = $2, changed_at = now() WHERE id = 1", [enabled, reason]);
}

export async function recentSent(limit = 10): Promise<SentEmail[]> {
  return query<SentEmail>(
    "SELECT email, kind, company, thread_id, status, created_at FROM sent_emails ORDER BY id DESC LIMIT $1", [limit]
  );
}

// An email whose fate is unknown is settled by a person: Rafael looks in Gmail, then turns sending on again.
export async function settleUnknown(): Promise<void> {
  await query("UPDATE sent_emails SET status = 'sent' WHERE status = 'sending'");
}

class Stop extends Error {}

// Emails with this person, or with anybody at the same company. Spam and Trash count too.
export async function earlierContact(auth: Parameters<typeof countMessages>[0], email: string) {
  const who = companyDomain(email) ?? email.trim().toLowerCase();
  const [sent, received, scheduled] = await Promise.all([`in:sent to:${who}`, `from:${who}`, `in:scheduled to:${who}`].map((q) => countMessages(auth, q)));
  return { searchedFor: who, sent, received, scheduled };
}

// Every run leaves a line for the dashboard, also when Google or the Sheet did not answer.
export async function runSending(now: Date = new Date()): Promise<SendingSummary> {
  const remember = (text: string) =>
    query("UPDATE sending_state SET last_run_at = $1, last_result = $2 WHERE id = 1", [now.toISOString(), text.slice(0, 1000)]).catch(() => {});
  try {
    const summary = await sendApproved(now);
    const parts = [summary.skipped, summary.stopped && `Stopped: ${summary.stopped}`, ...summary.done, ...summary.notSent.map((n) => `not sent, ${n}`)];
    await remember(parts.filter(Boolean).join("; ") || "nothing was approved for this run");
    return summary;
  } catch (err) {
    await remember(`Problem, nothing was sent: ${errorMessage(err)}`);
    throw err;
  }
}

async function sendApproved(now: Date): Promise<SendingSummary> {
  const summary: SendingSummary = { done: [], notSent: [] };
  const state = await getSendingState();
  if (!state.enabled) return { ...summary, skipped: "automatic sending is OFF" };

  const time = romeTime(now);
  const slot = slotFor(time);
  if (!slot) return { ...summary, skipped: "outside working hours in Rome" };

  const account = await getAccountRow();
  if (!account?.gmail_connected || !account.sheet_connected || !account.sheet_id) {
    return { ...summary, skipped: "Gmail or the Sheet is not connected" };
  }
  const sheetId = account.sheet_id;

  const runId = randomUUID();
  if (!(await acquireLock(runId))) return { ...summary, skipped: "another run is busy" };

  try {
    const auth = await getAuthorizedClient();

    const [unknown] = await query<{ email: string }>("SELECT email FROM sent_emails WHERE status = 'sending' LIMIT 1");
    if (unknown) throw new Stop(`It is not clear whether the email to ${unknown.email} went out. Look in Gmail, Sent.`);

    const ours = await query<{ email: string; thread_id: string }>("SELECT email, thread_id FROM sent_emails");
    const back = bounces(
      await deliveryNotices(auth), ours.map((o) => ({ email: o.email, threadId: o.thread_id })), new Date(state.bounces_seen_at).getTime()
    );
    if (back.emails.length > 0) {
      await query("UPDATE sending_state SET bounces_seen_at = $1 WHERE id = 1", [new Date(back.latest).toISOString()]);
      throw new Stop(`The email to ${back.emails.join(" and ")} came back or was blocked.`);
    }

    const sentToday = async (kind: Kind) => {
      const [row] = await query<{ n: number }>(
        "SELECT count(*)::int AS n FROM sent_emails WHERE kind = $1 AND to_char(created_at AT TIME ZONE 'Europe/Rome', 'YYYY-MM-DD') = $2", [kind, time.ymd]
      );
      return Number(row.n);
    };

    const note = async (lead: LeadRow, text: string) => {
      const row = lead.leadId.trim() ? await findRowByLeadId(auth, sheetId, lead.leadId.trim()) : null;
      if (row !== null) await updateLeadRow(auth, sheetId, row, { sendStatus: text });
    };
    const refuse = async (lead: LeadRow, reason: string) => {
      summary.notSent.push(`${lead.companyName}: ${reason}`);
      await note(lead, `NOT SENT ${time.date}: ${reason}`);
    };

    const send = async (lead: LeadRow, kind: Kind, draftId: string, threadId: string) => {
      const email = lead.officialEmail.trim().toLowerCase();
      // The stop button also works while a run is busy.
      if (!(await getSendingState()).enabled) throw new Stop("");
      const claimed = await query(
        "INSERT INTO sent_emails (email, kind, company, thread_id, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (email, kind) DO NOTHING RETURNING id",
        [email, kind, lead.companyName, threadId ?? "", now.toISOString()]
      );
      if (claimed.length === 0) return refuse(lead, `this ${kind === "first" ? "first email" : "follow-up"} was already sent`);
      try {
        const sent = await sendDraft(auth, draftId);
        await query("UPDATE sent_emails SET status = 'sent', thread_id = $3 WHERE email = $1 AND kind = $2", [email, kind, sent.threadId || threadId]);
      } catch (err) {
        // A clear "no" from Gmail (4xx) with the draft still there: nothing went out.
        // After a timeout Gmail may still be working on it, so the line stays "sending".
        const code = Number((err as any)?.response?.status ?? (err as any)?.code);
        const clearNo = code >= 400 && code < 500 && code !== 408;
        const still = clearNo && (await getDraft(auth, draftId).catch(() => null));
        if (still) await query("DELETE FROM sent_emails WHERE email = $1 AND kind = $2", [email, kind]);
        throw new Stop(
          still
            ? `Gmail refused to send the email to ${email}: ${errorMessage(err)}`
            : `It is not clear whether the email to ${email} went out. Look in Gmail, Sent.`
        );
      }
      const label = kind === "first" ? "first email" : "follow-up";
      summary.done.push(`${lead.companyName}: ${label} sent`);
      // The database already knows it, so a problem with the Sheet can never cause a second email.
      await note(lead, `SENT ${label} ${time.date}`).catch(() => summary.notSent.push(`${lead.companyName}: sent, but column Z could not be updated`));
    };

    const checkedLead = (lead: LeadRow): string | null => {
      const email = lead.officialEmail.trim();
      if (!isPersonalLead(lead) || !lead.leadId.trim()) return "this is not a complete founder row";
      if (lead.stage.trim().toUpperCase() !== "DRAFTED") return "the app has not finished this draft";
      if (factCheckAgeDays(lead.factCheck, now) !== 0) return "the company was not checked today (column Y)";
      const problem = firstEmailProblem(lead, now);
      if (problem) return problem;
      if (confirmedAddress(lead.factCheck) !== email.toLowerCase()) return "the address is not confirmed in column Y";
      const zeroBounce = parseStore(lead.emailVerified)[email.toLowerCase()]?.zerobounce;
      if (undeliverableSet(lead.emailVerified).has(email.toLowerCase()) || (zeroBounce && refused(zeroBounce))) return "ZeroBounce says that this address is bad";
      return null;
    };

    const leads = await readLeadRows(auth, sheetId);

    const handle = async (lead: LeadRow): Promise<void> => {
      const approval = approvalFor(lead.sendStatus, time.date);
      if (!approval) return;
      const email = lead.officialEmail.trim().toLowerCase();
      const domain = companyDomain(email);
      // Wait for the afternoon, without using up the approval.
      if (approval.afternoon && slot === "morning") return;
      if (approval.kind === "first" && slot === "morning" && lead.stage.trim().toUpperCase() !== "DRAFTED") return;
      if (lead.leadId.trim() && leads.filter((l) => l.leadId.trim() === lead.leadId.trim()).length > 1) {
        // A copied row: writing the result would hit the wrong one.
        summary.notSent.push(`${lead.companyName}: this row is in the Sheet twice (same lead_id)`);
        return;
      }
      const problem = checkedLead(lead);
      if (problem) { await refuse(lead, problem); return; }

      if (approval.kind === "first") {
        if ((await sentToday("first")) >= MAX_FIRST_EMAILS_PER_DAY) { summary.notSent.push(`${lead.companyName}: today's limit is reached`); return; }
        const draft = lead.gmailDraftId.trim() ? await getDraft(auth, lead.gmailDraftId.trim()) : null;
        if (!draft) { await refuse(lead, "the draft is not in Gmail any more (deleted or already sent)"); return; }
        const wrong = draftProblem(draft, email) ?? draftDiffersFromSheet(draft, lead);
        if (wrong) { await refuse(lead, wrong); return; }
        if (now.getTime() - draft.changedAt < LEAVE_FRESH_DRAFT_MINUTES * 60_000) {
          if (slot === "morning") { summary.notSent.push(`${lead.companyName}: the draft was changed a moment ago, next try this afternoon`); return; }
          await refuse(lead, "the draft was changed a moment ago"); return;
        }
        const [before] = await query("SELECT 1 FROM sent_emails WHERE email = $1 OR ($2 <> '' AND email LIKE '%@' || $2) LIMIT 1", [email, domain ?? ""]);
        const contact = await earlierContact(auth, email);
        if (before || contact.sent > 0 || contact.received > 0 || contact.scheduled > 0) {
          await refuse(lead, "there is already an email with this person or company"); return;
        }
        await send(lead, "first", draft.id, draft.threadId);
        return;
      }

      // Follow-up: only after our own first email, only without any answer, only once.
      const messages = lead.threadId.trim() ? await getThreadMessages(auth, lead.threadId.trim()) : null;
      const real = (messages ?? []).filter((m) => !m.labelIds.includes("DRAFT"));
      const mine = real.filter((m) => m.labelIds.includes("SENT"));
      if (mine.length !== 1) { await refuse(lead, mine.length === 0 ? "the first email was not sent" : "there was already a second email"); return; }
      if (mine[0].to.includes(",") || addressOnly(mine[0].to) !== email) { await refuse(lead, "the first email went to another address"); return; }
      if (real.length > 1 || (await countMessages(auth, `from:${domain ?? email}`)) > 0) { await refuse(lead, "there is an answer in Gmail"); return; }
      if (workingDaysSince(new Date(mine[0].at), now) < FOLLOW_UP_AFTER_WORKING_DAYS) { await refuse(lead, "it is too early for a follow-up"); return; }

      if (approval.kind === "follow_up") {
        if (slot !== "morning") { await refuse(lead, "the follow-up was approved too late today"); return; }
        if (!lead.personalFollowup1.trim()) { await refuse(lead, "the follow-up text is missing (column V)"); return; }
        // The Sheet may have been sorted since it was read, so the row is looked up again by its id.
        const rowNumber = await findRowByLeadId(auth, sheetId, lead.leadId.trim());
        if (rowNumber === null) { summary.notSent.push(`${lead.companyName}: the row was removed`); return; }
        const made = await draftFollowUp(auth, sheetId, { ...lead, rowNumber }, 1);
        if (!made.ok || !made.threaded) { await refuse(lead, made.message); return; }
        await note(lead, followUpReady(time.date));
        summary.done.push(`${lead.companyName}: follow-up drafted, goes out this afternoon`);
        return;
      }

      if ((await sentToday("follow_up")) >= MAX_FOLLOW_UPS_PER_DAY) { summary.notSent.push(`${lead.companyName}: today's limit is reached`); return; }
      const reply = lead.followup1DraftId.trim() ? await getDraft(auth, lead.followup1DraftId.trim()) : null;
      if (!reply) { await refuse(lead, "the follow-up draft was deleted"); return; }
      const wrong = reply.threadId !== lead.threadId.trim() ? "the follow-up is not in the same conversation" : draftProblem(reply, email);
      if (wrong) { await refuse(lead, wrong); return; }
      await send(lead, "follow_up", reply.id, reply.threadId);
    };

    // One broken row must not hold up the others.
    for (const lead of leads) {
      try {
        await handle(lead);
      } catch (err) {
        if (err instanceof Stop) throw err;
        summary.notSent.push(`${lead.companyName}: ${errorMessage(err)}`);
      }
    }
    return summary;
  } catch (err) {
    if (!(err instanceof Stop)) throw err; // e.g. Google did not answer: nothing was sent, the next run tries again
    if (!err.message) return { ...summary, skipped: "stopped with the button" };
    await setSending(false, err.message);
    return { ...summary, stopped: err.message };
  } finally {
    await releaseLock(runId);
  }
}
