// The last lock before a founder's personal email becomes a Gmail draft.
//
// 1. Claude confirms the address with two services before the row is written, and says so in
//    column Y: "Mailbox OK: name@company.com". Without that, for exactly the address in D, no draft.
// 2. The app then asks ZeroBounce once per address (the saved result in column P is reused).
//    invalid, spamtrap, abuse and do_not_mail stop the draft. catch-all and unknown only mean that
//    ZeroBounce could not tell, so the two earlier confirmations stand. The same goes for an outage
//    or used-up credits: column P then stays empty, which the Monday task reports.
import type { LeadRow } from "./sheets";
import { verifyWithProvider } from "./email-verifier";
import { normalizeEmail, parseStore, serializeStore, setCheck, type Check } from "./verification-store";

// One slow answer must not use up the 60 seconds a run has.
const ZEROBOUNCE_WAIT_MS = 12_000;

export function confirmedAddress(factCheck: string): string | null {
  const match = factCheck.match(/\bMailbox OK:\s*([^\s,;]+@[^\s,;]+)/i);
  return match ? normalizeEmail(match[1].replace(/\.+$/, "")) : null;
}

export function refused(check: Check): boolean {
  return check.v === "undeliverable" || /^(abuse|do_not_mail|spamtrap)\b/i.test(check.raw);
}

async function askZeroBounce(email: string): Promise<Check | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ZEROBOUNCE_WAIT_MS);
  });
  try {
    const answer = await Promise.race([verifyWithProvider("zerobounce", email), tooSlow]);
    return answer && { v: answer.verdict, raw: answer.raw, t: new Date().toISOString() };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// emailVerified is set only when there is a new result to save in column P.
export async function mailboxGate(lead: LeadRow): Promise<{ problem: string | null; emailVerified?: string }> {
  const email = lead.officialEmail.trim();
  if (confirmedAddress(lead.factCheck) !== normalizeEmail(email)) {
    return { problem: `address not confirmed: column Y must say "Mailbox OK: ${email}" — ask Claude to check it` };
  }
  const store = parseStore(lead.emailVerified);
  const saved = store[normalizeEmail(email)]?.zerobounce;
  const check = saved ?? (await askZeroBounce(email));
  const emailVerified = check && !saved ? serializeStore(setCheck(store, email, "zerobounce", check)) : undefined;
  const problem = check && refused(check) ? `ZeroBounce says do not write to ${email} (${check.raw}) — ask Claude to find another address` : null;
  return { problem, ...(emailVerified ? { emailVerified } : {}) };
}
