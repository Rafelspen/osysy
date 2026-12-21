// Stops the same company (or the same address) being drafted twice. Pure — no server code.

type Dupable = {
  rowNumber: number;
  stage: string;
  websiteUrl: string;
  officialEmail: string;
  gmailDraftId: string;
};

const STAGE_RANK: Record<string, number> = { SOURCED: 0, ENRICHED: 1, VERIFIED: 2, OUTREACH: 3, QA: 4, DRAFTED: 5 };

// "https://www.Acme.com/", "acme.com" and "ACME.com" are one site; a different page on the same
// host (linkedin.com/company/a vs /b) is not.
export function websiteKey(raw: string): string {
  const text = (raw ?? "").trim();
  if (!text) return "";
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    return url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "") + url.pathname.toLowerCase().replace(/\/+$/, "");
  } catch {
    return text.toLowerCase();
  }
}

// How far along a row is. A row that already has a Gmail draft is always the one that counts.
function weight(l: Dupable): number {
  if (l.gmailDraftId.trim()) return 10;
  return STAGE_RANK[l.stage.trim().toUpperCase()] ?? 0;
}

// When two rows are the same company (or share the TO address), only one may go on: the one
// further along, or — if level — the one higher up the Sheet. Returns a message for the other
// one, or null. A row that already has its draft is never held back.
export function findDuplicateOf(lead: Dupable, all: Dupable[]): string | null {
  if (lead.gmailDraftId.trim() || lead.stage.trim().toUpperCase() === "DRAFTED") return null;
  const site = websiteKey(lead.websiteUrl);
  const email = lead.officialEmail.trim().toLowerCase();
  const mine = weight(lead);
  for (const other of all) {
    if (other.rowNumber === lead.rowNumber) continue;
    const sameSite = !!site && websiteKey(other.websiteUrl) === site;
    const sameEmail = !!email && other.officialEmail.trim().toLowerCase() === email;
    if (!sameSite && !sameEmail) continue;
    const theirs = weight(other);
    if (theirs > mine || (theirs === mine && other.rowNumber < lead.rowNumber)) {
      return `duplicate of row ${other.rowNumber} (${sameSite ? site : email}) — delete one of the two rows`;
    }
  }
  return null;
}
