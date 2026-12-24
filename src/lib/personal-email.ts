// Personal emails: a first email and follow-ups written for ONE founder and fact-checked
// before they reach the Sheet (columns S:X). A lead with nothing in S:X uses the templates.
// Pure (no server imports), so the pipeline and the dashboard share the same rules.

export type PersonalFields = {
  personalSubject: string;
  personalEmail: string;
  personalFollowup1: string;
  personalFollowup2: string;
  personalFollowup3: string;
  factCheck: string; // "Checked 28 December 2026" — optionally followed by ". Source: https://..."
};

// Facts about a round go out of date, so an older check no longer allows a new draft.
export const FACT_CHECK_MAX_DAYS = 7;

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

const text = (value: string | null | undefined) => String(value ?? "").trim();

export function isPersonalLead(lead: PersonalFields): boolean {
  return [lead.personalSubject, lead.personalEmail, lead.personalFollowup1, lead.personalFollowup2, lead.personalFollowup3, lead.factCheck].some(
    (v) => text(v) !== ""
  );
}

// Whole days since the check, or null when the cell holds no real date.
export function factCheckAgeDays(factCheck: string, now: Date = new Date()): number | null {
  const match = text(factCheck).match(/^Checked (\d{1,2}) ([A-Za-z]+) (\d{4})\b/i);
  if (!match) return null;
  const day = Number(match[1]);
  const month = MONTHS.indexOf(match[2].toLowerCase());
  if (month === -1) return null;
  const checked = new Date(Date.UTC(Number(match[3]), month, day));
  if (checked.getUTCDate() !== day) return null; // e.g. 31 February
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((today - checked.getTime()) / 86_400_000);
}

function factCheckProblem(factCheck: string, now: Date): string | null {
  const age = factCheckAgeDays(factCheck, now);
  // One day ahead is allowed: the Sheet is dated in Rome, the server runs on UTC.
  if (age === null || age < -1) return 'personal email not fact-checked — column X must start with "Checked D Month YYYY"';
  if (age > FACT_CHECK_MAX_DAYS) return `fact check is ${age} days old — ask Claude to check this company again`;
  return null;
}

function leftoverPlaceholder(value: string): boolean {
  return /\[[a-z_]+\]|\{\{.*?\}\}/i.test(value);
}

// Why this personal lead may not be drafted, or null when it may.
export function firstEmailProblem(lead: PersonalFields & { officialEmail: string }, now: Date = new Date()): string | null {
  if (!text(lead.officialEmail)) return "personal email has no TO address — put the founder's address in column D";
  if (!text(lead.personalSubject)) return "personal subject is missing (column S)";
  if (!text(lead.personalEmail)) return "personal email is missing (column T)";
  if (leftoverPlaceholder(lead.personalSubject) || leftoverPlaceholder(lead.personalEmail)) return "personal email still has an unfilled placeholder";
  return factCheckProblem(lead.factCheck, now);
}

export function plainTextToHtml(value: string): string {
  return text(value)
    .replace(/\r\n?/g, "\n")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\n/g, "<br>\n");
}

export function renderPersonalFirst(lead: PersonalFields): { subject: string; bodyHtml: string } {
  return { subject: text(lead.personalSubject).replace(/\s+/g, " "), bodyHtml: plainTextToHtml(lead.personalEmail) };
}

// The personal follow-up for this step, or null to use the template (which makes no claim
// about the company, so it is safe for everyone).
export function personalFollowUp(lead: PersonalFields, step: 1 | 2 | 3): string | null {
  const body = text(lead[`personalFollowup${step}` as const]);
  return body ? plainTextToHtml(body) : null;
}
