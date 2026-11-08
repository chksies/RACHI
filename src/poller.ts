/**
 * Runs the whole sync on a schedule. Each cycle: poll Gmail for new job mail (pass 1, pipeline.ts),
 * and every few hours also run the status sweep (pass 2, sweep.ts). It also publishes its own
 * state (pollStatus) so the dashboard can show a countdown, an error, or a "check now" button.
 */
import { isLoginExpired, REAUTH_MESSAGE, reloadTokensIfChanged, type createOAuthClient } from "./gmail/auth.js";
import type { Db } from "./db.js";
import { fetchEmail, listJobMessageIds } from "./gmail/fetch.js";
import { processEmail, type Outcome } from "./pipeline.js";
import { sweepOpenApplications, type SweepSummary } from "./sweep.js";

// Derived from the factory because googleapis bundles its own copy of google-auth-library.
type OAuth2Client = ReturnType<typeof createOAuthClient>;

/** How many emails ended in each Outcome during one poll. */
export type PollSummary = Record<Outcome, number>;

/**
 * One poll cycle. The first run looks back 30 days; later runs look back a day past the
 * last successful poll. Overlap is harmless because processed_messages makes every
 * message idempotent.
 *
 * "last_poll" only moves forward once the whole loop finishes, so a poll that dies halfway
 * (quota, network) is simply retried over the same window next time.
 */
export async function pollOnce(db: Db, auth: OAuth2Client): Promise<PollSummary> {
  const last = db.prepare("SELECT value FROM sync_state WHERE key = 'last_poll'").get() as { value: string } | undefined;
  // Gmail searches by whole days (newer_than:Nd), so round up and add one for safety.
  const days = last ? Math.max(1, Math.ceil((Date.now() - Date.parse(last.value)) / 86_400_000) + 1) : 30;

  const summary: PollSummary = { skipped: 0, noise: 0, created: 0, updated: 0, queued: 0 };
  const isSeen = db.prepare("SELECT 1 FROM processed_messages WHERE gmail_message_id = ?");

  // Skip already-handled IDs before downloading anything, and process each message as it
  // arrives so a mid-run failure keeps the progress made so far.
  for (const id of await listJobMessageIds(auth, days)) {
    if (isSeen.get(id)) {
      summary.skipped++;
      continue;
    }
    summary[processEmail(db, await fetchEmail(auth, id))]++;
    // A short pause between downloads keeps us under Gmail's per-minute quota.
    await new Promise((r) => setTimeout(r, 150));
  }

  db.prepare("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('last_poll', ?)").run(new Date().toISOString());
  return summary;
}

/**
 * Pass 2 is heavier (one Gmail search per open company), so it runs every few hours, not every poll.
 * Returns null when it isn't due yet, otherwise the sweep's counts.
 */
export async function sweepIfDue(db: Db, auth: OAuth2Client, everyHours: number): Promise<SweepSummary | null> {
  const last = db.prepare("SELECT value FROM sync_state WHERE key = 'last_sweep'").get() as { value: string } | undefined;
  if (last && Date.now() - Date.parse(last.value) < everyHours * 3_600_000) return null;
  const summary = await sweepOpenApplications(db, auth);
  db.prepare("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('last_sweep', ?)").run(new Date().toISOString());
  return summary;
}

/** What the dashboard shows in its sync indicator. Timestamps are ISO strings. */
export interface PollStatus {
  enabled: boolean;
  running: boolean;
  intervalMinutes: number;
  lastPollAt: string | null;
  nextPollAt: string | null;
  /** Changes whenever a poll or sweep actually added or moved something, so the page can offer a refresh. */
  lastChangeAt: string | null;
  lastError: string | null;
  /** The saved Gmail login was rejected; nothing will sync until the user signs in again. */
  needsReauth: boolean;
}

// The one shared copy of the state. startPolling updates it; server.ts reads it for /api/status.
export const pollStatus: PollStatus = {
  enabled: false,
  running: false,
  intervalMinutes: 15,
  lastPollAt: null,
  nextPollAt: null,
  lastChangeAt: null,
  lastError: null,
  needsReauth: false,
};

/** While waiting for the user to sign in again, retry every minute (one cheap request) so sync resumes quickly. */
const REAUTH_RETRY_MS = 60_000;

// Set by startPolling so the "Check now" button can start a cycle. Null while sync is off.
let runNow: (() => boolean) | null = null;

/** Start a check right now ("Check now" button). False when sync is off or a check is already running. */
export function triggerPoll(): boolean {
  return runNow ? runNow() : false;
}

/**
 * Poll, then schedule the next poll for `intervalMinutes` after this one *finishes*. Chaining
 * timeouts (instead of a fixed interval) means cycles never overlap and the countdown shown on
 * the dashboard is exact.
 */
export function startPolling(db: Db, auth: OAuth2Client, intervalMinutes: number, log: (msg: string) => void) {
  // Show the last real poll time straight away, before the first cycle of this run finishes.
  const stored = db.prepare("SELECT value FROM sync_state WHERE key = 'last_poll'").get() as { value: string } | undefined;
  Object.assign(pollStatus, { enabled: true, intervalMinutes, lastPollAt: stored?.value ?? null });

  let timer: NodeJS.Timeout | undefined;

  // One cycle: poll, maybe sweep, record the result, schedule the next. Never throws.
  const tick = async () => {
    // "Check now" can start a cycle while one is already scheduled; cancel the scheduled one.
    clearTimeout(timer);
    pollStatus.running = true;
    try {
      // "npm run auth" rewrites token.json; pick that up without a restart.
      if (reloadTokensIfChanged(auth)) log("picked up a fresh Gmail login");
      const summary = await pollOnce(db, auth);
      log(`poll: ${JSON.stringify(summary)}`);
      // "changed" drives the dashboard's "New mail was processed. Refresh" prompt.
      let changed = summary.created + summary.updated + summary.queued > 0;
      const sweep = await sweepIfDue(db, auth, Number(process.env.SWEEP_INTERVAL_HOURS ?? 6));
      if (sweep) {
        log(`sweep: ${JSON.stringify(sweep)}`);
        changed ||= sweep.updated + sweep.queued > 0;
      }
      pollStatus.lastPollAt = new Date().toISOString();
      pollStatus.lastError = null;
      pollStatus.needsReauth = false;
      if (changed) pollStatus.lastChangeAt = pollStatus.lastPollAt;
    } catch (err) {
      // An expired Gmail login gets a plain-English message; anything else shows Google's own error.
      pollStatus.needsReauth = isLoginExpired(err);
      pollStatus.lastError = pollStatus.needsReauth ? REAUTH_MESSAGE : err instanceof Error ? err.message : String(err);
      log(`poll failed: ${pollStatus.lastError}`);
    } finally {
      // The next cycle starts `delay` after this one *finished*, so cycles can't overlap. While
      // waiting for the user to sign in again, retry quickly so sync resumes as soon as they do.
      const delay = pollStatus.needsReauth ? REAUTH_RETRY_MS : intervalMinutes * 60_000;
      pollStatus.running = false;
      pollStatus.nextPollAt = new Date(Date.now() + delay).toISOString();
      timer = setTimeout(() => void tick(), delay);
    }
  };

  runNow = () => {
    // Already mid-cycle: the button does nothing (the caller answers 409).
    if (pollStatus.running) return false;
    void tick();
    return true;
  };

  void tick(); // first cycle immediately; later ones schedule themselves
  return () => clearTimeout(timer); // call to stop polling
}
