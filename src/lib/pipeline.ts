import { OAuth2Client } from "google-auth-library";
import { LeadRow } from "./sheets";
import { discoverEmails, isEmailUsableForDomain, isPlausibleEmail, summarizeMxStatus } from "./email-discovery";
import { assignVariant, getActiveTemplate, renderTemplate, resolveVariant, type Variant } from "./templates";
import { checkSpamSignals } from "./spam-check";
import { createDraft, updateDraft, getDraft } from "./gmail";
import { errorMessage } from "./error";
import { leadRecipients } from "./lead-recipients";
import { firstEmailProblem, hasPersonalParts, isPersonalLead, personalSubjectLine } from "./personal-email";
import { mailboxGate } from "./mailbox-check";
import { leadEmails, normalizeEmail, undeliverableSet } from "./verification-store";

export type StageResult = {
  rowNumber: number;
  updates: Partial<Omit<LeadRow, "rowNumber">>;
};

// Who a draft goes to lives in lead-recipients.ts (shared with the dashboard); re-exported
// here so existing imports keep working.
export { leadRecipients };

const DOMAIN_WARNING_PREFIX = "domain mismatch warning:";

// Once a domain-mismatch warning is raised at ENRICHED, keep it visible in
// last_error through every later stage (even on success) instead of letting
// each stage's own status overwrite it — it's a standing "double check this
// address" flag for the lead's lifetime, not a transient error.
function withCarriedWarning(lead: LeadRow, newMessage: string): string {
  const carried = lead.lastError.trim().startsWith(DOMAIN_WARNING_PREFIX) ? lead.lastError.trim() : "";
  if (newMessage && carried) return `${newMessage}; ${carried}`;
  return newMessage || carried;
}

// True when the lead has addresses and ZeroBounce/Hunter/Clay marked every one of them
// undeliverable. (If only some are, the drafting step already uses a good one instead.)
function everyAddressUndeliverable(lead: LeadRow): string | null {
  const addresses = leadEmails(lead);
  const bad = undeliverableSet(lead.emailVerified);
  return addresses.length > 0 && addresses.every((e) => bad.has(normalizeEmail(e))) ? addresses.join(", ") : null;
}

function undeliverableStop(lead: LeadRow): StageResult | null {
  const addresses = everyAddressUndeliverable(lead);
  if (!addresses) return null;
  return {
    rowNumber: lead.rowNumber,
    updates: { lastError: withCarriedWarning(lead, `checked and undeliverable: ${addresses} — put a working address in column D`) },
  };
}

// A lead with a personal email never falls back to the general wording: if it is incomplete
// or not freshly fact-checked, the lead stops here and says why.
function personalStop(lead: LeadRow): StageResult | null {
  if (!isPersonalLead(lead)) return null;
  // Drafts swap a failed TO for the address in E or F; a personal email may only go to its founder.
  const failed = undeliverableSet(lead.emailVerified).has(normalizeEmail(lead.officialEmail));
  const problem = failed
    ? `checked and undeliverable: ${lead.officialEmail.trim()} — put a working address for this founder in column D`
    : firstEmailProblem(lead);
  return problem ? { rowNumber: lead.rowNumber, updates: { lastError: withCarriedWarning(lead, problem) } } : null;
}

// The first email for this lead. A personal lead always uses Variant A, with its own subject,
// line and question filled in, and stops if that template has no place for them.
async function firstEmail(lead: LeadRow, variant: Variant, companyName: string, greetingName: string) {
  const personal = isPersonalLead(lead);
  const template = await getActiveTemplate("first_outreach", personal ? "a" : variant);
  if (!template) return { problem: "no active template configured" };
  if (!personal) return { ...renderTemplate(template, companyName, greetingName), problem: null };
  if (!hasPersonalParts(template.body_html)) {
    return { problem: "the First outreach template (Variant A) needs [personal_line] and [personal_question]" };
  }
  return { subject: personalSubjectLine(lead), bodyHtml: renderTemplate(template, companyName, greetingName, lead).bodyHtml, problem: null };
}

function companyNameOrFallback(lead: LeadRow, discovered: string | null): string {
  if (lead.companyName.trim()) return lead.companyName.trim();
  if (discovered) return discovered;
  try {
    return new URL(/^https?:\/\//i.test(lead.websiteUrl) ? lead.websiteUrl : `https://${lead.websiteUrl}`).hostname;
  } catch {
    return lead.websiteUrl;
  }
}

async function advanceSourced(lead: LeadRow): Promise<StageResult> {
  // Before any website search: a personal email must never go to an address found on a website.
  const personalProblem = personalStop(lead);
  if (personalProblem) return personalProblem;
  // A manually-provided email in column D (TO) is authoritative — skip the
  // website scraper entirely rather than second-guess or overwrite it. This
  // covers checking a company's site yourself, or putting a specific
  // teammate's address in D instead of a generic company one; scraping only
  // ever runs for leads where you haven't already supplied one.
  if (lead.officialEmail.trim()) {
    const companyName = companyNameOrFallback(lead, null);
    const greetingName = lead.greetingName.trim() || companyName;
    return {
      rowNumber: lead.rowNumber,
      updates: { companyName, greetingName, stage: "ENRICHED", lastError: "" },
    };
  }

  if (!lead.websiteUrl.trim()) {
    return { rowNumber: lead.rowNumber, updates: { lastError: "no website URL provided" } };
  }

  let discovery;
  try {
    discovery = await discoverEmails(lead.websiteUrl);
  } catch (err: any) {
    return { rowNumber: lead.rowNumber, updates: { lastError: `email discovery failed: ${errorMessage(err)}` } };
  }

  const companyName = companyNameOrFallback(lead, discovery.companyName);
  const greetingName = lead.greetingName.trim() || companyName;

  if (discovery.emails.length === 0) {
    return {
      rowNumber: lead.rowNumber,
      updates: {
        companyName,
        greetingName,
        stage: "ENRICHED",
        lastError: "no verifiable email found",
      },
    };
  }

  // Scraping only ever fills column D, even when discovery found more than
  // one address — E and F stay untouched by the pipeline so they're fully
  // yours to fill in by hand (the same reasoning as the manual-D skip above).
  return {
    rowNumber: lead.rowNumber,
    updates: {
      companyName,
      greetingName,
      officialEmail: discovery.emails[0] ?? "",
      stage: "ENRICHED",
      lastError: "",
    },
  };
}

async function advanceEnriched(lead: LeadRow): Promise<StageResult> {
  const stopped = undeliverableStop(lead);
  if (stopped) return stopped;
  const candidates = [lead.officialEmail, lead.secondaryEmail, lead.anotherEmail].filter((e) => e.trim());

  // An address in column D is the TO as it stands, whatever its domain — it is never
  // swapped for one from E or F. Only an empty D is filled, preferring an address
  // on the website's domain.
  const typed = lead.officialEmail.trim();
  const chosen = typed
    ? isPlausibleEmail(typed) ? typed : undefined
    : candidates.find((e) => isEmailUsableForDomain(e, lead.websiteUrl)) ?? candidates.find((e) => isPlausibleEmail(e));

  if (!chosen) {
    return {
      rowNumber: lead.rowNumber,
      updates: { lastError: "no usable TO address (invalid format or placeholder)" },
    };
  }

  // Check every candidate address found (not just the chosen TO), deduped by
  // domain — gives visibility into all 3 slots (e.g. "2/3 valid") even
  // though only `chosen` drives what's actually drafted.
  const mxSummary = await summarizeMxStatus(candidates);
  const chosenMxStatus = mxSummary.byEmail[chosen] ?? "unknown";
  const mxStatus = `${mxSummary.validCount}/${mxSummary.total} valid`;

  if (chosenMxStatus === "no_mx") {
    // Unlike a domain mismatch, this is a hard technical fact, not a
    // judgment call — the domain cannot receive mail at all. Stay at
    // ENRICHED rather than draft something guaranteed to bounce.
    const updates: StageResult["updates"] = {
      lastError: `${chosen} domain has no mail servers configured (no MX/A records) — likely undeliverable`,
      mxStatus,
    };
    if (chosen !== typed) updates.officialEmail = chosen;
    return { rowNumber: lead.rowNumber, updates };
  }

  const updates: StageResult["updates"] = {
    stage: "VERIFIED",
    // With no website there is nothing to compare the address against.
    lastError: !lead.websiteUrl.trim() || isEmailUsableForDomain(chosen, lead.websiteUrl) ? "" : `domain mismatch warning: ${chosen} does not match website domain — verify before sending`,
    mxStatus,
  };
  if (chosen !== typed) updates.officialEmail = chosen;
  return { rowNumber: lead.rowNumber, updates };
}

async function advanceVerified(lead: LeadRow): Promise<StageResult> {
  const stopped = undeliverableStop(lead) ?? personalStop(lead);
  if (stopped) return stopped;
  const personal = isPersonalLead(lead);
  // Decided exactly once per lead, here (its first render), then reused by every later
  // stage and every follow-up via resolveVariant — see the note in templates.ts.
  const alreadyAssigned = lead.abVariant.trim() !== "";
  const variant = alreadyAssigned || personal ? resolveVariant(lead.abVariant) : await assignVariant("first_outreach");
  const companyName = lead.companyName.trim() || lead.websiteUrl.trim();
  if (!companyName) {
    return { rowNumber: lead.rowNumber, updates: { lastError: withCarriedWarning(lead, "add a company name in column B (there is no website to take it from)") } };
  }
  const greetingName = lead.greetingName.trim() || companyName;
  const email = await firstEmail(lead, variant, companyName, greetingName);
  if (email.problem !== null) {
    return { rowNumber: lead.rowNumber, updates: { lastError: withCarriedWarning(lead, email.problem) } };
  }
  const { subject, bodyHtml } = email;
  const warnings = checkSpamSignals(subject, bodyHtml);

  const updates: StageResult["updates"] = {
    stage: "OUTREACH",
    lastError: withCarriedWarning(lead, warnings.length ? `deliverability warning: ${warnings.join("; ")}` : ""),
  };
  // A personal email is not part of the A/B test, so its lead gets no variant.
  if (!alreadyAssigned && !personal) updates.abVariant = variant.toUpperCase();
  return { rowNumber: lead.rowNumber, updates };
}

async function advanceOutreach(auth: OAuth2Client, lead: LeadRow): Promise<StageResult> {
  const stopped = undeliverableStop(lead) ?? personalStop(lead);
  if (stopped) return stopped;
  if (!lead.officialEmail.trim()) {
    return {
      rowNumber: lead.rowNumber,
      updates: { stage: "ENRICHED", lastError: withCarriedWarning(lead, "TO address missing, reverted for re-verification") },
    };
  }

  // Every new or changed draft passes here, so this is where a founder's address is checked last.
  const gate = isPersonalLead(lead) ? await mailboxGate(lead) : { problem: null };
  const checked: StageResult["updates"] = gate.emailVerified ? { emailVerified: gate.emailVerified } : {};
  if (gate.problem) {
    return { rowNumber: lead.rowNumber, updates: { ...checked, lastError: withCarriedWarning(lead, gate.problem) } };
  }

  const companyName = lead.companyName.trim() || lead.websiteUrl;
  const greetingName = lead.greetingName.trim() || companyName;
  const email = await firstEmail(lead, resolveVariant(lead.abVariant), companyName, greetingName);
  if (email.problem !== null) {
    return { rowNumber: lead.rowNumber, updates: { ...checked, lastError: withCarriedWarning(lead, email.problem) } };
  }
  const { subject, bodyHtml } = email;
  const { to, cc } = leadRecipients(lead);
  const fields = { to, cc, subject, bodyHtml };

  try {
    if (lead.gmailDraftId.trim()) {
      const { threadId } = await updateDraft(auth, lead.gmailDraftId.trim(), fields);
      const updates: StageResult["updates"] = { ...checked, stage: "QA", lastError: withCarriedWarning(lead, "") };
      if (threadId && threadId !== lead.threadId) updates.threadId = threadId;
      return { rowNumber: lead.rowNumber, updates };
    }
    const { id: draftId, threadId } = await createDraft(auth, fields);
    return {
      rowNumber: lead.rowNumber,
      updates: { ...checked, gmailDraftId: draftId, threadId, stage: "QA", lastError: withCarriedWarning(lead, "") },
    };
  } catch (err: any) {
    return {
      rowNumber: lead.rowNumber,
      updates: { ...checked, lastError: withCarriedWarning(lead, `Gmail draft error: ${errorMessage(err)}`) },
    };
  }
}

async function advanceQA(auth: OAuth2Client, lead: LeadRow): Promise<StageResult> {
  if (!lead.gmailDraftId.trim()) {
    return {
      rowNumber: lead.rowNumber,
      updates: { stage: "OUTREACH", lastError: withCarriedWarning(lead, "missing draft id, will recreate") },
    };
  }

  const companyName = lead.companyName.trim() || lead.websiteUrl;
  const greetingName = lead.greetingName.trim() || companyName;
  const email = await firstEmail(lead, resolveVariant(lead.abVariant), companyName, greetingName);
  if (email.problem !== null) {
    return { rowNumber: lead.rowNumber, updates: { lastError: withCarriedWarning(lead, email.problem) } };
  }
  const { subject, bodyHtml } = email;

  let draft;
  try {
    draft = await getDraft(auth, lead.gmailDraftId.trim());
  } catch (err: any) {
    return {
      rowNumber: lead.rowNumber,
      updates: { lastError: withCarriedWarning(lead, `Gmail lookup failed: ${errorMessage(err)}`) },
    };
  }

  // For a founder's personal email, a missing draft means it was sent or deleted by hand.
  // Making it again could write to the same person twice, so this lead is finished.
  if (!draft && isPersonalLead(lead)) {
    return {
      rowNumber: lead.rowNumber,
      updates: { stage: "DRAFTED", lastError: withCarriedWarning(lead, "the draft is no longer in Gmail (sent or deleted), so no new one was made") },
    };
  }

  if (!draft) {
    return {
      rowNumber: lead.rowNumber,
      updates: { stage: "OUTREACH", gmailDraftId: "", lastError: withCarriedWarning(lead, "draft not found in Gmail, will retry") },
    };
  }

  // Same recipients the draft was built from (leadRecipients swaps an undeliverable
  // TO for a usable one and drops undeliverable CCs), so a correct draft never fails QA.
  const recipients = leadRecipients(lead);
  const toMatches = draft.to.toLowerCase().includes(recipients.to.toLowerCase());
  const subjectMatches = draft.subject.trim() === subject.trim();
  const expectedCc = (recipients.cc ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  const ccMatches = expectedCc.every((e) => draft.cc.toLowerCase().includes(e.toLowerCase()));

  if (toMatches && subjectMatches && ccMatches) {
    return { rowNumber: lead.rowNumber, updates: { stage: "DRAFTED", lastError: withCarriedWarning(lead, "") } };
  }

  return {
    rowNumber: lead.rowNumber,
    updates: { stage: "OUTREACH", lastError: withCarriedWarning(lead, "draft mismatch (To/Subject), will retry") },
  };
}

export async function advanceLead(auth: OAuth2Client, lead: LeadRow): Promise<StageResult> {
  switch (lead.stage.trim().toUpperCase()) {
    case "SOURCED":
      return advanceSourced(lead);
    case "ENRICHED":
      return advanceEnriched(lead);
    case "VERIFIED":
      return advanceVerified(lead);
    case "OUTREACH":
      return advanceOutreach(auth, lead);
    case "QA":
      return advanceQA(auth, lead);
    default:
      // "" (new row not yet stamped) or DRAFTED/unknown — treat blank as SOURCED, else no-op.
      if (!lead.stage.trim()) return advanceSourced(lead);
      return { rowNumber: lead.rowNumber, updates: {} };
  }
}
