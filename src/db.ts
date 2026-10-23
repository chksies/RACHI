import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Db = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS applications (
  id INTEGER PRIMARY KEY,
  company TEXT NOT NULL,
  company_key TEXT NOT NULL,
  role TEXT,
  location TEXT,
  date_applied DATE,
  status TEXT NOT NULL DEFAULT 'applied',   -- applied, interviewing, rejected, offer
  source TEXT,                              -- ashby, lever, workday, ... or manual
  gmail_message_id TEXT UNIQUE,
  notes TEXT
);
CREATE INDEX IF NOT EXISTS idx_applications_company_key ON applications(company_key);

-- Every Gmail message we've handled, so status updates are never applied twice.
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

-- Job-related emails no parser understood. Never silently dropped.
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

CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  return db;
}
