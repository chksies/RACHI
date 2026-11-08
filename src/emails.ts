/**
 * The emails behind each application, shown in the panel that opens when you click a row.
 * Emails are remembered as they are processed; their text is fetched from Gmail (read-only) the
 * first time it is viewed and cached here afterwards.
 */
import type { Db } from "./db.js";
import type { RawEmail } from "./types.js";

/** One row of application_emails. `body` is null until the text has been fetched once. */
export interface StoredEmail {
  gmail_message_id: string;
  application_id: number;
  kind: string | null;
  sender: string | null;
  subject: string | null;
  received_at: string | null;
  body: string | null;
}

/** Fetches one message from Gmail by id. Absent when Gmail sync is off. */
export type EmailFetcher = (id: string) => Promise<RawEmail>;

// Cap on stored text per email (characters), so one huge newsletter-style message can't bloat the database.
const MAX_BODY = 20_000;

/** Remember an email against an application. A later call with a body fills one saved without it. */
export function recordEmail(
  db: Db,
  applicationId: number,
  email: { id: string; from: string | null; subject: string | null; date: Date | string | null; kind: string | null; body?: string | null },
) {
  // The poller passes a Date; the review queue passes an ISO string. Store ISO text either way.
  const received = email.date instanceof Date ? email.date.toISOString() : email.date;
  db.prepare(
    `INSERT INTO application_emails (gmail_message_id, application_id, kind, sender, subject, received_at, body)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(gmail_message_id) DO UPDATE SET
       application_id = excluded.application_id,
       kind = COALESCE(excluded.kind, kind),
       body = COALESCE(excluded.body, body)`,
  ).run(email.id, applicationId, email.kind, email.from, email.subject, received, email.body?.slice(0, MAX_BODY) ?? null);
}

/**
 * Every email filed under an application, oldest first. Applications from before this table
 * existed only know their first message id, so that one is adopted here, and any email saved
 * without a body is fetched from Gmail on first view (read-only) and cached.
 */
export async function emailsFor(db: Db, applicationId: number, fetchById?: EmailFetcher): Promise<StoredEmail[]> {
  const app = db.prepare("SELECT gmail_message_id FROM applications WHERE id = ?").get(applicationId) as
    | { gmail_message_id: string | null }
    | undefined;
  if (!app) return [];
  if (app.gmail_message_id) {
    db.prepare(
      `INSERT OR IGNORE INTO application_emails (gmail_message_id, application_id) VALUES (?, ?)`,
    ).run(app.gmail_message_id, applicationId);
  }

  const load = () =>
    db
      .prepare("SELECT * FROM application_emails WHERE application_id = ? ORDER BY received_at IS NULL, received_at, rowid")
      .all(applicationId) as StoredEmail[];

  let rows = load();
  if (fetchById) {
    for (const row of rows.filter((r) => r.body === null)) {
      try {
        const e = await fetchById(row.gmail_message_id);
        recordEmail(db, applicationId, { id: e.id, from: e.from, subject: e.subject, date: e.date, kind: row.kind, body: e.body || "(no text content)" });
      } catch {
        // Deleted in Gmail or throttled: show what we have rather than failing the whole view.
      }
    }
    rows = load();
  }
  return rows;
}
