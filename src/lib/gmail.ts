import { google, type gmail_v1 } from "googleapis";
import { OAuth2Client } from "google-auth-library";
import type { Notice } from "./sending-rules";

export type DraftFields = {
  to: string;
  cc?: string;
  subject: string;
  bodyHtml: string; // template body, e.g. "Dear team,<br><br>...<br><br>Best,<br>..."
  // Set only for follow-ups. Gmail attaches a draft to an existing thread only
  // when threadId is given, the subject matches, and In-Reply-To/References
  // carry the Message-ID of the message being replied to.
  threadId?: string;
  inReplyTo?: string;
  references?: string;
};

function htmlToPlainText(html: string): string {
  return html
    .replace(/<br\s*\/?>\s*<br\s*\/?>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function encodeHeaderValue(value: string): string {
  // Only MIME-encode when non-ASCII is present; otherwise leave as-is.
  if (/^[\x00-\x7F]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function buildRawMessage(fields: DraftFields): string {
  const boundary = `----=_Part_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const plainText = htmlToPlainText(fields.bodyHtml);
  // The HTML alternative intentionally mirrors the plain text almost
  // exactly (§5a): no fonts, colors, images, or tracking pixels.
  const htmlBody = fields.bodyHtml;

  const headers = [
    `To: ${fields.to}`,
    fields.cc ? `Cc: ${fields.cc}` : null,
    `Subject: ${encodeHeaderValue(fields.subject)}`,
    fields.inReplyTo ? `In-Reply-To: ${fields.inReplyTo}` : null,
    fields.references ? `References: ${fields.references}` : null,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ].filter(Boolean);

  const message = [
    ...headers,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: 7bit",
    "",
    plainText,
    "",
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: 7bit",
    "",
    htmlBody,
    "",
    `--${boundary}--`,
  ].join("\r\n");

  return Buffer.from(message)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function gmailClient(auth: OAuth2Client) {
  return google.gmail({ version: "v1", auth });
}

export async function createDraft(
  auth: OAuth2Client,
  fields: DraftFields
): Promise<{ id: string; threadId: string }> {
  const api = gmailClient(auth);
  const res = await api.users.drafts.create({
    userId: "me",
    requestBody: { message: { raw: buildRawMessage(fields), threadId: fields.threadId } },
  });
  if (!res.data.id) throw new Error("Gmail did not return a draft id");
  return { id: res.data.id, threadId: res.data.message?.threadId ?? "" };
}

export async function updateDraft(
  auth: OAuth2Client,
  draftId: string,
  fields: DraftFields
): Promise<{ threadId: string }> {
  const api = gmailClient(auth);
  const res = await api.users.drafts.update({
    userId: "me",
    id: draftId,
    requestBody: { message: { raw: buildRawMessage(fields), threadId: fields.threadId } },
  });
  return { threadId: res.data.message?.threadId ?? "" };
}

// Only for a draft this run has just made and could not record in the Sheet.
export async function deleteDraft(auth: OAuth2Client, draftId: string): Promise<void> {
  await gmailClient(auth).users.drafts.delete({ userId: "me", id: draftId });
}

// Sends one existing draft exactly as it is. Only sending.ts may call this.
export async function sendDraft(auth: OAuth2Client, draftId: string): Promise<{ threadId: string }> {
  const res = await gmailClient(auth).users.drafts.send({ userId: "me", requestBody: { id: draftId } }, { retry: false });
  return { threadId: res.data.threadId ?? "" };
}

// How many messages a Gmail search finds, Spam and Trash included (stops counting at a few).
export async function countMessages(auth: OAuth2Client, q: string): Promise<number> {
  const res = await gmailClient(auth).users.messages.list({ userId: "me", q, maxResults: 5, includeSpamTrash: true });
  return (res.data.messages ?? []).length;
}

// Delivery notices ("Address not found", "Message blocked"...) of the last week.
export async function deliveryNotices(auth: OAuth2Client): Promise<Notice[]> {
  const api = gmailClient(auth);
  const list = await api.users.messages.list({ userId: "me", q: "from:(mailer-daemon OR postmaster) newer_than:7d", maxResults: 25, includeSpamTrash: true });
  return Promise.all(
    (list.data.messages ?? []).map(async ({ id }) => {
      const res = await api.users.messages.get({ userId: "me", id: id!, format: "metadata", metadataHeaders: ["Subject", "X-Failed-Recipients"] });
      const header = (name: string) => res.data.payload?.headers?.find((h) => h.name?.toLowerCase() === name)?.value ?? "";
      return {
        threadId: res.data.threadId ?? "",
        subject: header("subject"),
        snippet: res.data.snippet ?? "",
        failedRecipient: header("x-failed-recipients"),
        at: Number(res.data.internalDate ?? 0),
      };
    })
  );
}

export async function getConnectedEmail(auth: OAuth2Client): Promise<string | null> {
  const res = await gmailClient(auth).users.getProfile({ userId: "me" });
  return res.data.emailAddress ?? null;
}

export type ThreadMessage = {
  id: string;
  labelIds: string[];
  messageId: string; // RFC 2822 Message-ID header, with angle brackets
  references: string;
  subject: string;
  at: number; // when it was sent or received, in milliseconds
  to: string;
};

// Reads only headers and labels of one thread (format=metadata) — never
// message bodies. Needs the gmail.readonly scope; gmail.compose alone cannot
// read threads. Returns null if the thread no longer exists.
export async function getThreadMessages(auth: OAuth2Client, threadId: string): Promise<ThreadMessage[] | null> {
  const api = gmailClient(auth);
  try {
    const res = await api.users.threads.get({
      userId: "me",
      id: threadId,
      format: "metadata",
      metadataHeaders: ["Message-ID", "References", "Subject", "To"],
    });
    return (res.data.messages ?? []).map((m) => {
      const headers = m.payload?.headers ?? [];
      const get = (name: string) => headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
      return {
        id: m.id ?? "",
        labelIds: m.labelIds ?? [],
        messageId: get("Message-ID"),
        references: get("References"),
        subject: get("Subject"),
        at: Number(m.internalDate ?? 0),
        to: get("To"),
      };
    });
  } catch (err: any) {
    if (err?.code === 404 || err?.response?.status === 404) return null;
    throw err;
  }
}

export type FetchedDraft = {
  id: string;
  threadId: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  bodyPlainText: string;
  changedAt: number; // last change, in milliseconds
};

function decodeBase64Url(data: string): string {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

export async function getDraft(auth: OAuth2Client, draftId: string): Promise<FetchedDraft | null> {
  const api = gmailClient(auth);
  try {
    const res = await api.users.drafts.get({ userId: "me", id: draftId, format: "full" });
    const message = res.data.message;
    if (!message) return null;

    const headerList = message.payload?.headers ?? [];
    const getHeader = (name: string) =>
      headerList.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";

    let bodyPlainText = "";
    // The text sits deeper when a file is attached.
    const findPlain = (parts: gmail_v1.Schema$MessagePart[]): gmail_v1.Schema$MessagePart | undefined => {
      for (const p of parts) {
        if (p.mimeType === "text/plain" && p.body?.data) return p;
        const inside = findPlain(p.parts ?? []);
        if (inside) return inside;
      }
    };
    const plainPart = findPlain(message.payload?.parts ?? []);
    if (plainPart?.body?.data) {
      bodyPlainText = decodeBase64Url(plainPart.body.data);
    } else if (message.payload?.body?.data) {
      bodyPlainText = decodeBase64Url(message.payload.body.data);
    }

    return {
      id: draftId,
      threadId: message.threadId ?? "",
      to: getHeader("To"),
      cc: getHeader("Cc"),
      bcc: getHeader("Bcc"),
      subject: getHeader("Subject"),
      bodyPlainText,
      changedAt: Number(message.internalDate ?? 0),
    };
  } catch (err: any) {
    if (err?.code === 404 || err?.response?.status === 404) return null;
    throw err;
  }
}
