/**
 * Talking to Gmail, read-only: search for message ids, download a message, and flatten it into
 * a RawEmail. Also holds the job-mail search query and the retry-on-throttle logic.
 */
import { google, type gmail_v1 } from "googleapis";

import type { createOAuthClient } from "./auth.js";

type OAuth2Client = ReturnType<typeof createOAuthClient>;
import type { RawEmail } from "../types.js";

/** One header value (From, Subject...), matched case-insensitively. Empty string if absent. */
function header(msg: gmail_v1.Schema$Message, name: string): string {
  return msg.payload?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
}

/** Gmail sends message text as URL-safe base64. */
function decode(data: string): string {
  return Buffer.from(data, "base64url").toString("utf8");
}

/**
 * Crude HTML to text for classification: drop script/style, drop tags, turn the two commonest
 * entities back into characters, collapse whitespace. Not a renderer, just good enough to read.
 */
function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** Prefer text/plain, fall back to stripped text/html, walking nested multipart parts. */
function extractBody(part: gmail_v1.Schema$MessagePart | undefined): string {
  if (!part) return "";
  const plain: string[] = [];
  const html: string[] = [];
  const walk = (p: gmail_v1.Schema$MessagePart) => {
    if (p.body?.data && p.mimeType === "text/plain") plain.push(decode(p.body.data));
    else if (p.body?.data && p.mimeType === "text/html") html.push(stripHtml(decode(p.body.data)));
    p.parts?.forEach(walk);
  };
  walk(part);
  return (plain.length ? plain : html).join("\n").trim();
}

/** Flatten a Gmail API message into the few fields RACHI reads. */
export function toRawEmail(msg: gmail_v1.Schema$Message): RawEmail {
  return {
    id: msg.id!,
    from: header(msg, "From"),
    subject: header(msg, "Subject"),
    body: extractBody(msg.payload),
    // internalDate is when Gmail received the message, in milliseconds since 1970.
    date: new Date(Number(msg.internalDate ?? Date.now())),
  };
}

// Narrow the mailbox to likely job mail so we spend quota on relevant messages only.
// This list only controls what the Gmail search returns. The classifier has its own, longer
// list of ATS domains (ATS_DOMAINS in templates.ts), so a new ATS may need adding to both.
const ATS_SENDERS = ["lever.co", "ashbyhq.com", "myworkday.com", "greenhouse.io", "greenhouse-mail.io", "icims.com", "smartrecruiters.com", "workable.com"];
const JOB_TERMS = ["application", "applying", "applied", "interview", "candidacy", "candidate", "recruiter", "assessment", "your candidacy"];

/**
 * The Gmail search for job mail: recent, from a known ATS or with a job word in the subject,
 * and not in the Promotions or Social tabs. Example result:
 * `newer_than:3d (from:lever.co OR ... OR subject:application) -category:promotions -category:social`
 */
export function jobQuery(newerThanDays: number): string {
  const from = ATS_SENDERS.map((d) => `from:${d}`).join(" OR ");
  const terms = JOB_TERMS.map((t) => (t.includes(" ") ? `"${t}"` : `subject:${t}`)).join(" OR ");
  return `newer_than:${newerThanDays}d (${from} OR ${terms}) -category:promotions -category:social`;
}

/** users.messages.list: IDs only, which is cheap. Full messages are fetched one at a time later. */
export async function listJobMessageIds(auth: OAuth2Client, newerThanDays: number): Promise<string[]> {
  return searchMessageIds(auth, jobQuery(newerThanDays));
}

/**
 * Any Gmail search query, paged (100 ids a page). Used by the job-mail poll and by the per-company
 * status sweep. `maxPages` caps the work so a very broad query can't run away.
 */
export async function searchMessageIds(auth: OAuth2Client, q: string, maxPages = 5): Promise<string[]> {
  const gmail = google.gmail({ version: "v1", auth });
  const ids: string[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  do {
    const res = await withBackoff(() => gmail.users.messages.list({ userId: "me", q, maxResults: 100, pageToken }));
    res.data.messages?.forEach((m) => m.id && ids.push(m.id));
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken && ++pages < maxPages);
  return ids;
}

/** Download one message in full (headers and body) and flatten it. */
export async function fetchEmail(auth: OAuth2Client, id: string): Promise<RawEmail> {
  const gmail = google.gmail({ version: "v1", auth });
  const res = await withBackoff(() => gmail.users.messages.get({ userId: "me", id, format: "full" }));
  return toRawEmail(res.data);
}

/** Did Gmail throttle us? Either HTTP 429 or an error message mentioning quota or rate limits. */
function isRateLimit(err: unknown): boolean {
  const e = err as { code?: number; message?: string };
  return e?.code === 429 || /quota|rate limit/i.test(e?.message ?? "");
}

/**
 * Retry with exponential backoff when Gmail throttles us (per-minute quota): waits 2s, 4s, 8s...
 * capped at 60s, up to `attempts` tries. Any other kind of error is thrown straight away.
 */
async function withBackoff<T>(fn: () => Promise<T>, attempts = 6): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimit(err) || i >= attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, Math.min(60_000, 2_000 * 2 ** i)));
    }
  }
}
