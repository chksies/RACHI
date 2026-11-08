/**
 * The SQLite database: schema and connection. One file on disk (data/rachi.db), opened once at
 * startup. better-sqlite3 is synchronous, so every query in the app is a plain function call.
 */
import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Db = Database.Database;

// Every statement is CREATE ... IF NOT EXISTS, so this runs safely on every start. There is no
// migration step: adding a column to an existing table needs an explicit ALTER TABLE.
const SCHEMA = `
-- One row per job application. The heart of the app.
CREATE TABLE IF NOT EXISTS applications (
  id INTEGER PRIMARY KEY,
  company TEXT NOT NULL,                    -- as displayed
  company_key TEXT NOT NULL,                -- normalised for matching, see companyKey() in dedup.ts
  role TEXT,
  location TEXT,
  date_applied DATE,                        -- YYYY-MM-DD; NULL if first seen via a rejection/interview mail
  status TEXT NOT NULL DEFAULT 'applied',   -- applied, interviewing, rejected, offer, withdrawn
  source TEXT,                              -- ashby, lever, workday, ... or "review" when filed by hand
  gmail_message_id TEXT UNIQUE,             -- UNIQUE: even if dedup logic slips, one email can't make two rows
  notes TEXT                                -- append-only change log, one line per event
);
CREATE INDEX IF NOT EXISTS idx_applications_company_key ON applications(company_key);

-- Every Gmail message we've handled, whatever the outcome (even noise). This is what makes polling
-- idempotent: a message in here is never downloaded or applied again.
CREATE TABLE IF NOT EXISTS processed_messages (
  gmail_message_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  processed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The emails behind each application (applied / interview / rejection), shown when a row is opened.
-- Body is NULL until fetched; sender/subject/received_at are NULL for emails adopted from before this table.
CREATE TABLE IF NOT EXISTS application_emails (
  gmail_message_id TEXT PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  kind TEXT,
  sender TEXT,
  subject TEXT,
  received_at TEXT,
  body TEXT
);
CREATE INDEX IF NOT EXISTS idx_application_emails_app ON application_emails(application_id);

-- Old names of an application the user renamed, so mail still addressed to the old name
-- (a sender called "Bofa" after the row was renamed "Bank of America") joins the same row.
CREATE TABLE IF NOT EXISTS application_aliases (
  company_key TEXT PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE
);

-- Job-related emails no template could attach to a company. Shown on /review; never silently dropped.
-- resolved = 1 once the user files or dismisses the item.
CREATE TABLE IF NOT EXISTS review_queue (
  gmail_message_id TEXT PRIMARY KEY,
  sender TEXT,
  subject TEXT,
  kind TEXT,
  received_at TEXT,
  resolved INTEGER NOT NULL DEFAULT 0
);

-- Mail the status sweep looked at and found nothing actionable in, so it is not fetched again.
CREATE TABLE IF NOT EXISTS status_checked (
  gmail_message_id TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Small key/value store for the poller: last_poll and last_sweep timestamps.
CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/**
 * Open (creating if needed) the database at `path` and make sure the schema exists.
 * Pass ":memory:" for a throwaway database; the tests do.
 */
export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  // WAL lets the dashboard read while the poller writes.
  db.pragma("journal_mode = WAL");
  // SQLite ignores FOREIGN KEY ... ON DELETE CASCADE unless this is switched on per connection.
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  return db;
}
