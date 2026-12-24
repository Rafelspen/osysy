// The rules of automatic sending. Pure (no server imports), so every rule can be tested alone.
//
// Two keys are needed for every email:
//   1. Claude checks the company that same morning and writes the approval in column Z:
//        SEND 6 January 2027               first email, morning run
//        SEND AFTERNOON 6 January 2027     first email, afternoon run (founders in the Americas)
//        FOLLOW-UP 14 January 2027         the app makes the reply in the morning, sends it in the afternoon
//   2. The app checks everything again and only then sends.
// The app replaces the approval with the result (SENT..., NOT SENT...), so it can never be used twice.

export const MAX_FIRST_EMAILS_PER_DAY = 1;
export const MAX_FOLLOW_UPS_PER_DAY = 2;
export const FOLLOW_UP_AFTER_WORKING_DAYS = 5;
// A draft that changed a moment ago may still be open in front of Rafael.
export const LEAVE_FRESH_DRAFT_MINUTES = 20;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export type RomeTime = { date: string; ymd: string; hour: number; workingDay: boolean };

export function romeTime(now: Date): RomeTime {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", weekday: "short",
    }).formatToParts(now).map((p) => [p.type, p.value])
  );
  return {
    date: `${Number(parts.day)} ${MONTHS[Number(parts.month) - 1]} ${parts.year}`,
    ymd: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    workingDay: !["Sat", "Sun"].includes(parts.weekday),
  };
}

export type Slot = "morning" | "afternoon";

// Never at night, never at the weekend.
export function slotFor(t: RomeTime): Slot | null {
  if (!t.workingDay || t.hour < 9 || t.hour >= 19) return null;
  return t.hour < 14 ? "morning" : "afternoon";
}

export type Approval = { kind: "first" | "follow_up" | "follow_up_ready"; afternoon: boolean };

// What column Z allows today. Any other text, or any other date, allows nothing.
export function approvalFor(cell: string, today: string): Approval | null {
  const text = String(cell ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  const day = today.toLowerCase();
  if (text === `send ${day}`) return { kind: "first", afternoon: false };
  if (text === `send afternoon ${day}`) return { kind: "first", afternoon: true };
  if (text === `follow-up ${day}`) return { kind: "follow_up", afternoon: false };
  if (text === followUpReady(today).toLowerCase()) return { kind: "follow_up_ready", afternoon: true };
  return null;
}

export const followUpReady = (today: string) => `FOLLOW-UP DRAFTED ${today}, goes out this afternoon`;

// Working days that lie fully between two moments, counted in Rome (Monday to Tuesday = 1).
export function workingDaysSince(from: Date, now: Date): number {
  const end = romeTime(now).ymd;
  let days = 0;
  const cursor = new Date(from);
  for (let i = 0; i < 400 && romeTime(cursor).ymd < end; i++) {
    cursor.setTime(cursor.getTime() + 86_400_000);
    if (romeTime(cursor).workingDay && romeTime(cursor).ymd <= end) days++;
  }
  return days;
}

export function addressOnly(header: string): string {
  const inBrackets = header.match(/<([^<>]+)>/);
  return (inBrackets ? inBrackets[1] : header).trim().toLowerCase();
}

type DraftToCheck = { to: string; cc: string; bcc: string; subject: string; bodyPlainText: string };

// The last look at the draft itself. Rafael may have changed the wording; the address may not differ.
export function draftProblem(draft: DraftToCheck, email: string): string | null {
  if (/^\s*do not send/i.test(draft.subject)) return "the draft is marked DO NOT SEND";
  if (draft.to.includes(",") || addressOnly(draft.to) !== email.trim().toLowerCase()) return "the draft is addressed to someone else";
  if (draft.cc.trim() || draft.bcc.trim()) return "the draft has extra people in Cc or Bcc";
  if (!draft.subject.trim()) return "the draft has no subject";
  if (draft.bodyPlainText.trim().length < 60) return "the draft is almost empty";
  if (/\[[a-z_]+\]|\{\{.*?\}\}/i.test(`${draft.subject} ${draft.bodyPlainText}`)) return "the draft still has an unfilled placeholder";
  return null;
}

// The Gmail draft and the Sheet must say the same. If one was corrected and the other not, one of the
// two is out of date, and the app can't know which.
export function draftDiffersFromSheet(
  draft: { subject: string; bodyPlainText: string },
  lead: { greetingName: string; personalSubject: string; personalLine: string; personalQuestion: string }
): string | null {
  // Gmail wraps lines and may swap straight and curly quotes when a draft is edited.
  const same = (v: string) => v.normalize("NFKC").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, " ").trim();
  const body = same(draft.bodyPlainText);
  const wrong = [
    same(draft.subject) !== same(lead.personalSubject) && "subject (S)",
    !body.startsWith(`Hi ${same(lead.greetingName)},`) && "first name (G)",
    !body.includes(same(lead.personalLine)) && "personal line (T)",
    !body.includes(same(lead.personalQuestion)) && "question (U)",
  ].filter(Boolean);
  return wrong.length ? `the Gmail draft and the Sheet are different: ${wrong.join(", ")}` : null;
}

export type Notice = { threadId: string; subject: string; snippet: string; failedRecipient: string; at: number };

// A real delivery failure for one of our emails. "Delay" notices only mean that Gmail keeps trying.
export function bounces(notices: Notice[], ours: { email: string; threadId: string }[], since: number): { emails: string[]; latest: number } {
  const emails = new Set<string>();
  let latest = since;
  for (const n of notices) {
    if (n.at <= since || /\(delay\)|delivery incomplete|will retry/i.test(`${n.subject} ${n.snippet}`)) continue;
    const text = `${n.failedRecipient} ${n.snippet}`.toLowerCase();
    const hit = ours.find((o) => (o.threadId && o.threadId === n.threadId) || text.includes(o.email));
    if (!hit) continue;
    emails.add(hit.email);
    latest = Math.max(latest, n.at);
  }
  return { emails: [...emails], latest };
}

// Company address -> its domain. Gmail and other private addresses say nothing about the company.
export function companyDomain(email: string): string | null {
  const domain = email.split("@")[1]?.trim().toLowerCase() ?? "";
  return !domain || /^(gmail|googlemail|outlook|hotmail|live|yahoo|icloud|me|aol|proton|protonmail|gmx)\./.test(domain) ? null : domain;
}
