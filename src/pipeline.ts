/**
 * Pass 1: what happens to one email. classify -> parse -> match an existing row -> write.
 * Also the review page's "file this email" action (resolveReview) and the company guess it uses.
 */
import { classify } from "./classifier.js";
import type { Db } from "./db.js";
import { companyKey, findByText, findExisting, nextStatus } from "./dedup.js";
import { recordEmail } from "./emails.js";
import { parseEmail } from "./parsers/index.js";
import type { ApplicationStatus, EmailKind, RawEmail } from "./types.js";

/**
 * What processEmail did with an email:
 * skipped = already handled before; noise = not job mail; created = new application;
 * updated = moved an existing application; queued = sent to the review page.
 */
export type Outcome = "skipped" | "noise" | "created" | "updated" | "queued";

// The status each kind of email implies. "status" mails ("your application is under review") imply none.
const KIND_TO_STATUS: Partial<Record<EmailKind, ApplicationStatus>> = {
  confirmation: "applied",
  interview: "interviewing",
  rejection: "rejected",
};

/** Remember this Gmail message so it is never downloaded or applied again (the idempotency guard). */
function markProcessed(db: Db, id: string, kind: string) {
  db.prepare("INSERT OR IGNORE INTO processed_messages (gmail_message_id, kind) VALUES (?, ?)").run(id, kind);
}

/** Add one line to an application's change log. Notes only ever grow; nothing is rewritten. */
function appendNote(existing: string | null, line: string): string {
  return existing ? `${existing}\n${line}` : line;
}

/**
 * Handle one email end to end. Safe to call twice with the same email: the second call returns
 * "skipped". Every outcome except "skipped" is recorded in processed_messages.
 */
export function processEmail(db: Db, email: RawEmail): Outcome {
  // Already handled on an earlier poll (polls overlap on purpose, see pollOnce).
  const seen = db.prepare("SELECT 1 FROM processed_messages WHERE gmail_message_id = ?").get(email.id);
  if (seen) return "skipped";

  const { kind } = classify(email);
  // Not job mail. Still recorded, so it isn't downloaded and re-judged on every poll.
  if (kind === "noise") {
    markProcessed(db, email.id, kind);
    return "noise";
  }

  const date = email.date.toISOString().slice(0, 10);
  // The status this email would set. A "status" mail falls back to "applied" here, but that value
  // is never used for it: the update branch keeps the old status and the create guard excludes it.
  const status: ApplicationStatus = KIND_TO_STATUS[kind] ?? "applied";
  const parsed = parseEmail(email, kind);

  // One transaction, so a crash can't leave an email half-applied (row updated, email not recorded).
  const run = db.transaction((): Outcome => {
    // Which row is this about? The parsed company (and role) if the templates named one; otherwise
    // look for a company we already track mentioned in the sender or subject.
    const existing = parsed
      ? findExisting(db, parsed.company, parsed.role)
      : findByText(db, `${email.from} ${email.subject}`);

    if (existing) {
      // A generic "status" mail carries no new information beyond a note.
      const newStatus = kind === "status" ? existing.status : nextStatus(existing.status, status);
      // COALESCE only fills a blank role or location; it never overwrites one we already have.
      db.prepare(
        `UPDATE applications
         SET status = ?, role = COALESCE(role, ?), location = COALESCE(location, ?), notes = ?
         WHERE id = ?`,
      ).run(
        newStatus,
        parsed?.role ?? null,
        parsed?.location ?? null,
        appendNote(existing.notes, `${date} ${kind}: ${email.subject}`),
        existing.id,
      );
      recordEmail(db, existing.id, { ...email, kind, date: email.date });
      markProcessed(db, email.id, kind);
      return "updated";
    }

    // A rejection or interview for a company we never saw means we missed the confirmation
    // (it predates the lookback window, or was sent from another address). Still log it.
    if (parsed && (kind === "confirmation" || kind === "rejection" || kind === "interview")) {
      const applied = kind === "confirmation" ? date : null;
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO applications (company, company_key, role, location, date_applied, status, source, gmail_message_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(parsed.company, companyKey(parsed.company), parsed.role, parsed.location, applied, status, parsed.source, email.id);
      recordEmail(db, Number(lastInsertRowid), { ...email, kind, date: email.date });
      markProcessed(db, email.id, kind);
      return "created";
    }

    // No template could place this email, so park it on /review for the user. It is marked
    // processed too, so it won't be queued again.
    db.prepare(
      `INSERT OR IGNORE INTO review_queue (gmail_message_id, sender, subject, kind, received_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(email.id, email.from, email.subject, kind, email.date.toISOString());
    markProcessed(db, email.id, kind);
    return "queued";
  });

  return run();
}

/** What the user chose for a queued email on /review. Everything but the status is optional. */
export interface ReviewDecision {
  company?: string;
  role?: string | null;
  status: ApplicationStatus;
}

/**
 * The user decided what a queued email is. Attach it to an existing application (same
 * dedup rules as the poller) or create one, set the chosen status, and close the item.
 * An explicit choice overrides the automatic status ordering.
 */
export function resolveReview(db: Db, id: string, decision: ReviewDecision): "created" | "updated" | "not_found" {
  const item = db
    .prepare("SELECT sender, subject, received_at, kind FROM review_queue WHERE gmail_message_id = ? AND resolved = 0")
    .get(id) as { sender: string | null; subject: string | null; received_at: string | null; kind: string | null } | undefined;
  if (!item) return "not_found";

  const company = decision.company?.trim() || guessCompany(db, item.sender ?? "", item.subject ?? "");
  const role = decision.role?.trim() || null;
  const today = new Date().toISOString().slice(0, 10);

  return db.transaction((): "created" | "updated" => {
    const existing = findExisting(db, company, role);
    let outcome: "created" | "updated";
    let appId: number;
    if (existing) {
      appId = existing.id;
      db.prepare("UPDATE applications SET status = ?, role = COALESCE(role, ?), notes = ? WHERE id = ?").run(
        decision.status,
        role,
        appendNote(existing.notes, `${today} manual ${decision.status}: ${item.subject ?? ""}`),
        existing.id,
      );
      outcome = "updated";
    } else {
      const applied = decision.status === "applied" ? (item.received_at ?? "").slice(0, 10) || today : null;
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO applications (company, company_key, role, location, date_applied, status, source, gmail_message_id)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`,
        )
        .run(company, companyKey(company), role, applied, decision.status, "review", id);
      appId = Number(lastInsertRowid);
      outcome = "created";
    }
    // Body isn't kept in the queue; it is fetched from Gmail the first time the email is viewed.
    recordEmail(db, appId, { id, from: item.sender, subject: item.subject, date: item.received_at, kind: item.kind });
    db.prepare("UPDATE review_queue SET resolved = 1 WHERE gmail_message_id = ?").run(id);
    return outcome;
  })();
}

/**
 * Best-effort company for a queued email when the user does not type one: a company we
 * already track that appears in the email, then the same sender and subject templates the
 * poller uses (sender name, subject, sender domain). "Unknown" rather than a wrong employer.
 */
export function guessCompany(db: Db, sender: string, subject: string): string {
  const known = findByText(db, `${sender} ${subject}`);
  if (known) return known.company;
  const parsed = parseEmail({ id: "", from: sender, subject, body: "", date: new Date() }, "confirmation");
  return parsed?.company ?? "Unknown";
}
