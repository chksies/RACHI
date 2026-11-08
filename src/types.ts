/**
 * The shared vocabulary of RACHI. Everything else (classifier, parsers, pipeline, dashboard)
 * speaks in these types.
 */

/**
 * What a job-related email is, decided by classifier.ts from phrases in templates.ts.
 * "noise" means not job mail at all (newsletters, promotions, account chores).
 */
export type EmailKind = "confirmation" | "rejection" | "interview" | "status" | "noise";

/**
 * Where an application stands. "rejected", "offer" and "withdrawn" are terminal: nothing more
 * is checked once an application reaches one (see isTerminalState in templates.ts).
 */
export type ApplicationStatus = "applied" | "interviewing" | "rejected" | "offer" | "withdrawn";

/** One Gmail message, flattened to the few fields RACHI reads. Built in gmail/fetch.ts. */
export interface RawEmail {
  /** Gmail's message id; the key that makes polling idempotent. */
  id: string;
  /** The raw From header, e.g. `Stripe Recruiting <jobs@stripe.com>`. */
  from: string;
  subject: string;
  /** Plain text if the message has it, otherwise the HTML with tags stripped. */
  body: string;
  date: Date;
}

/** Every parser returns this shape, or null when it can't make sense of the email. */
export interface ParsedApplication {
  company: string;
  role: string | null;
  /** Only some ATSs put a location in the subject (iCIMS: `CA-ON-Toronto`). */
  location: string | null;
  source: string; // which parser matched: ashby, lever, workday, icims, greenhouse, ...
}

/** One row of the `applications` table: a single job application and its current state. */
export interface Application {
  id: number;
  /** The name shown on the dashboard, exactly as parsed or as the user typed it. */
  company: string;
  /** Normalised company name used only for matching (see companyKey in dedup.ts). */
  company_key: string;
  role: string | null;
  location: string | null;
  /** `YYYY-MM-DD`. Null when the row was first created from a rejection or interview mail. */
  date_applied: string | null;
  status: ApplicationStatus;
  /** Which ATS or path created the row: lever, ashby, ..., or "review" for hand-filed ones. */
  source: string | null;
  /** The email that first created this row. Later emails live in `application_emails`. */
  gmail_message_id: string | null;
  /** Append-only log, one line per change, e.g. `2026-10-22 rejection: Update on Your Application`. */
  notes: string | null;
}
