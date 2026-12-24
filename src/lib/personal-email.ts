// Personal emails. The first-outreach template (Variant A) holds the shape of the email:
//   Hi [greeting_name], / [personal_line] / the fixed SESINF text / [personal_question] / Rafael
// The personal parts are written for ONE founder and fact-checked before they reach the
// Sheet (columns S:Y). A lead with nothing in S:Y gets the general wording below instead.
// Pure (no server imports), so the pipeline and the dashboard share the same rules.

export type PersonalFields = {
  personalSubject: string;
  personalLine: string; // the paragraph about their news
  personalQuestion: string; // the closing question
  personalFollowup1: string;
  personalFollowup2: string;
  personalFollowup3: string;
  factCheck: string; // "Checked 28 December 2026" — optionally followed by ". Source: https://..."
};

export const GENERAL_LINE =
  "I'm writing because we help private companies meet the right investors, and I'd like to understand what would help [company_name].";
export const GENERAL_QUESTION = "What kind of new investor would help [company_name] most from here?";

// Facts about a round go out of date, so an older check no longer allows a new draft.
export const FACT_CHECK_MAX_DAYS = 7;

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

const text = (value: string | null | undefined) => String(value ?? "").trim();

export function isPersonalLead(lead: PersonalFields): boolean {
  return [lead.personalSubject, lead.personalLine, lead.personalQuestion, lead.personalFollowup1, lead.personalFollowup2, lead.personalFollowup3, lead.factCheck].some(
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
  if (age === null || age < -1) return 'personal email not fact-checked — column Y must start with "Checked D Month YYYY"';
  if (age > FACT_CHECK_MAX_DAYS) return `fact check is ${age} days old — ask Claude to check this company again`;
  return null;
}

function leftoverPlaceholder(value: string): boolean {
  return /\[[a-z_]+\]|\{\{.*?\}\}/i.test(value);
}

// Why this personal lead may not be drafted, or null when it may.
export function firstEmailProblem(
  lead: PersonalFields & { officialEmail: string; secondaryEmail?: string; anotherEmail?: string; greetingName?: string },
  now: Date = new Date()
): string | null {
  if (!text(lead.officialEmail)) return "personal email has no TO address — put the founder's address in column D";
  if (lead.greetingName !== undefined && !text(lead.greetingName)) return "first name is missing (column G)";
  if (text(lead.secondaryEmail) || text(lead.anotherEmail)) return "a personal email goes only to its founder — empty columns E and F";
  if (!text(lead.personalSubject)) return "personal subject is missing (column S)";
  if (!text(lead.personalLine)) return "personal line is missing (column T)";
  if (!text(lead.personalQuestion)) return "personal question is missing (column U)";
  if ([lead.personalSubject, lead.personalLine, lead.personalQuestion].some(leftoverPlaceholder)) return "personal email still has an unfilled placeholder";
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

// Fills [personal_line] and [personal_question] in a template body (HTML in, HTML out).
export function fillPersonalParts(bodyHtml: string, lead?: PersonalFields): string {
  const line = lead && isPersonalLead(lead) ? plainTextToHtml(lead.personalLine) : GENERAL_LINE;
  const question = lead && isPersonalLead(lead) ? plainTextToHtml(lead.personalQuestion) : GENERAL_QUESTION;
  return bodyHtml.split("[personal_line]").join(line).split("[personal_question]").join(question);
}

export function hasPersonalParts(bodyHtml: string): boolean {
  return bodyHtml.includes("[personal_line]") && bodyHtml.includes("[personal_question]");
}

export function personalSubjectLine(lead: PersonalFields): string {
  return text(lead.personalSubject).replace(/\s+/g, " ");
}

// The personal follow-up for this step (columns V:X), or null to use the template (which makes no claim
// about the company, so it is safe for everyone).
export function personalFollowUp(lead: PersonalFields, step: 1 | 2 | 3): string | null {
  const body = text(lead[`personalFollowup${step}` as const]);
  return body ? plainTextToHtml(body) : null;
}
