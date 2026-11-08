/**
 * "Is this the same application?" Everything about matching one email to an existing row, and
 * about which status wins when two emails disagree. It is what stops a rejection from creating
 * a second row for a company that is already on the list.
 */
import type { Db } from "./db.js";
import type { Application, ApplicationStatus } from "./types.js";

// Words dropped before comparing company names, so "Acme Inc", "Acme Canada" and "Acme" are one
// company. The trade-off: "Acme Canada" and "Acme USA" also merge. Applying to both is rare.
const SUFFIXES = /\b(inc|incorporated|llc|ltd|limited|corp|corporation|co|company|software|technologies|technology|group|canada|usa)\b\.?/g;

/**
 * A normalised form of a company name, used only for matching (the dashboard shows the original).
 * "Greenhouse Software, Inc." and "greenhouse" both become "greenhouse".
 */
export function companyKey(company: string): string {
  // lower-case, "&" -> "and", punctuation -> space, drop suffixes like Inc/LLC, squash spaces.
  return company
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(SUFFIXES, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Two roles are "the same" if either is unknown or they match ignoring case. */
function sameRole(a: string | null, b: string | null): boolean {
  if (!a || !b) return true; // unknown role: assume the same application
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Find the existing application this email belongs to. Same company and a matching
 * (or unknown) role is a match; same company with a different known role is a
 * separate application (you can apply to two roles at one company).
 *
 * The company is compared by its key and also against names the user renamed rows from
 * (application_aliases), so a rename in the edit panel doesn't make new mail create a duplicate.
 * When several rows match, the newest wins.
 */
export function findExisting(db: Db, company: string, role: string | null): Application | null {
  const key = companyKey(company);
  // An application matches by its current name or by any name the user renamed it from.
  const rows = db
    .prepare(
      `SELECT * FROM applications WHERE company_key = ?
       UNION
       SELECT a.* FROM applications a JOIN application_aliases x ON x.application_id = a.id WHERE x.company_key = ?
       ORDER BY id DESC`,
    )
    .all(key, key) as Application[];
  return rows.find((r) => sameRole(r.role, role)) ?? null;
}

/**
 * Look for a company we already track mentioned in free text (sender or subject), for mail no
 * template could name. Whole-name matches only (padding with spaces stops "ea" matching "team"),
 * and the longest name is tried first so "Bank of America" wins over a shorter name inside it.
 * Renamed-from aliases count as names too.
 */
export function findByText(db: Db, text: string): Application | null {
  const haystack = ` ${companyKey(text)} `;
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT a.*, a.company_key AS match_key FROM applications a
         UNION ALL
         SELECT a.*, x.company_key AS match_key FROM application_aliases x JOIN applications a ON a.id = x.application_id
       ) ORDER BY length(match_key) DESC, id DESC`,
    )
    .all() as (Application & { match_key: string })[];
  const hit = rows.find((r) => r.match_key && haystack.includes(` ${r.match_key} `));
  if (!hit) return null;
  const { match_key: _ignored, ...app } = hit;
  return app;
}

// How far along each status is. Rejected and withdrawn share the top rank: both end the process.
const RANK: Record<ApplicationStatus, number> = { applied: 0, interviewing: 1, offer: 2, rejected: 3, withdrawn: 3 };

/**
 * A late confirmation must not overwrite a rejection or withdrawal; an offer is never
 * downgraded by a rejection; otherwise the newer, further-along signal wins.
 */
export function nextStatus(current: ApplicationStatus, incoming: ApplicationStatus): ApplicationStatus {
  // A rejection or withdrawal ends it, unless an offer is already in hand.
  if (incoming === "rejected" || incoming === "withdrawn") return current === "offer" ? current : incoming;
  // Once ended, only an offer reopens it. A late "thank you for applying" must not undo a rejection.
  if (current === "rejected" || current === "withdrawn") return incoming === "offer" ? "offer" : current;
  // Otherwise only ever move forward (applied -> interviewing -> offer).
  return RANK[incoming] > RANK[current] ? incoming : current;
}
