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
import { firstEmailProblem, isPersonalLead } from "./personal-email";
import { confirmedAddress } from "./mailbox-check";
import { undeliverableSet } from "./verification-store";
import { errorMessage } from "./error";
import {
  approvalFor, bouncedAddress, draftProblem, FOLLOW_UP_AFTER_WORKING_DAYS, followUpReady, MAX_FIRST_EMAILS_PER_DAY,
  MAX_FOLLOW_UPS_PER_DAY, romeTime, slotFor, workingDaysSince,
} from "./sending-rules";

type Kind = "first" | "follow_up";
export type SendingState = { enabled: boolean; reason: string; changed_at: string };
export type SentEmail = { email: string; kind: Kind; company: string; thread_id: string; status: "sending" | "sent"; created_at: string };
export type SendingSummary = { skipped?: string; stopped?: string; done: string[]; notSent: string[] };

export async function getSendingState(): Promise<SendingState> {
  const [row] = await query<SendingState>("SELECT enabled, reason, changed_at FROM sending_state WHERE id = 1");
  return row ?? { enabled: false, reason: "not set up yet", changed_at: new Date(0).toISOString() };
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

export async function runSending(now: Date = new Date()): Promise<SendingSummary> {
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
    const bounced = bouncedAddress(
      await deliveryNotices(auth), ours.map((o) => ({ email: o.email, threadId: o.thread_id })), new Date(state.changed_at).getTime()
    );
    if (bounced) throw new Stop(`The email to ${bounced} came back or was blocked.`);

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
        // Is the draft still there? Then nothing went out. If we can't tell, the line stays "sending".
        const still = await getDraft(auth, draftId).catch(() => null);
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
      const problem = firstEmailProblem(lead, now);
      if (problem) return problem;
      if (confirmedAddress(lead.factCheck) !== email.toLowerCase()) return "the address is not confirmed in column Y";
      if (undeliverableSet(lead.emailVerified).has(email.toLowerCase())) return "ZeroBounce says that this address is bad";
      return null;
    };

    const leads = await readLeadRows(auth, sheetId);

    for (const lead of leads) {
      const approval = approvalFor(lead.sendStatus, time.date);
      if (!approval) continue;
      const email = lead.officialEmail.trim().toLowerCase();
      const problem = checkedLead(lead);
      if (problem) { await refuse(lead, problem); continue; }

      if (approval.kind === "first") {
        if (approval.afternoon && slot === "morning") continue;
        if ((await sentToday("first")) >= MAX_FIRST_EMAILS_PER_DAY) { summary.notSent.push(`${lead.companyName}: today's limit is reached`); continue; }
        const draft = lead.gmailDraftId.trim() ? await getDraft(auth, lead.gmailDraftId.trim()) : null;
        if (!draft) { await refuse(lead, "the draft is not in Gmail any more (deleted or already sent)"); continue; }
        const wrong = draftProblem(draft, email);
        if (wrong) { await refuse(lead, wrong); continue; }
        if ((await countMessages(auth, `in:sent to:${email}`)) > 0 || (await countMessages(auth, `from:${email}`)) > 0) {
          await refuse(lead, "there is already an email with this person"); continue;
        }
        await send(lead, "first", draft.id, draft.threadId);
        continue;
      }

      // Follow-up: only after our own first email, only without any answer, only once.
      const messages = lead.threadId.trim() ? await getThreadMessages(auth, lead.threadId.trim()) : null;
      const real = (messages ?? []).filter((m) => !m.labelIds.includes("DRAFT"));
      const mine = real.filter((m) => m.labelIds.includes("SENT"));
      if (mine.length !== 1) { await refuse(lead, mine.length === 0 ? "the first email was not sent" : "there was already a second email"); continue; }
      if (real.length > 1 || (await countMessages(auth, `from:${email}`)) > 0) { await refuse(lead, "there is an answer in Gmail"); continue; }
      if (workingDaysSince(new Date(mine[0].at), now) < FOLLOW_UP_AFTER_WORKING_DAYS) { await refuse(lead, "it is too early for a follow-up"); continue; }

      if (approval.kind === "follow_up") {
        if (slot !== "morning") { await refuse(lead, "the follow-up was approved too late today"); continue; }
        if (!lead.personalFollowup1.trim()) { await refuse(lead, "the follow-up text is missing (column V)"); continue; }
        // The Sheet may have been sorted since it was read, so the row is looked up again by its id.
        const rowNumber = await findRowByLeadId(auth, sheetId, lead.leadId.trim());
        if (rowNumber === null) { summary.notSent.push(`${lead.companyName}: the row was removed`); continue; }
        const made = await draftFollowUp(auth, sheetId, { ...lead, rowNumber }, 1);
        if (!made.ok || !made.threaded) { await refuse(lead, made.message); continue; }
        await note(lead, followUpReady(time.date));
        summary.done.push(`${lead.companyName}: follow-up drafted, goes out this afternoon`);
        continue;
      }

      if (slot !== "afternoon") continue;
      if ((await sentToday("follow_up")) >= MAX_FOLLOW_UPS_PER_DAY) { summary.notSent.push(`${lead.companyName}: today's limit is reached`); continue; }
      const reply = lead.followup1DraftId.trim() ? await getDraft(auth, lead.followup1DraftId.trim()) : null;
      if (!reply) { await refuse(lead, "the follow-up draft was deleted"); continue; }
      const wrong = reply.threadId !== lead.threadId.trim() ? "the follow-up is not in the same conversation" : draftProblem(reply, email);
      if (wrong) { await refuse(lead, wrong); continue; }
      await send(lead, "follow_up", reply.id, reply.threadId);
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
