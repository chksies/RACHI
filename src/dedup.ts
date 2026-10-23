import type { Db } from "./db.js";
import type { Application, ApplicationStatus } from "./types.js";

const SUFFIXES = /\b(inc|incorporated|llc|ltd|limited|corp|corporation|co|company|software|technologies|technology|group|canada|usa)\b\.?/g;

/** "Greenhouse Software, Inc." and "greenhouse" both become "greenhouse". */
export function companyKey(company: string): string {
  return company
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(SUFFIXES, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sameRole(a: string | null, b: string | null): boolean {
  if (!a || !b) return true; // unknown role: assume the same application
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Find the existing application this email belongs to. Same company and a matching
 * (or unknown) role is a match; same company with a different known role is a
 * separate application.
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

/** Look for a known company mentioned in free text (sender or subject) when no parser matched. */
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

const RANK: Record<ApplicationStatus, number> = { applied: 0, interviewing: 1, offer: 2, rejected: 3, withdrawn: 3 };

/**
 * A late confirmation must not overwrite a rejection or withdrawal; an offer is never
 * downgraded by a rejection; otherwise the newer, further-along signal wins.
 */
export function nextStatus(current: ApplicationStatus, incoming: ApplicationStatus): ApplicationStatus {
  if (incoming === "rejected" || incoming === "withdrawn") return current === "offer" ? current : incoming;
  if (current === "rejected" || current === "withdrawn") return incoming === "offer" ? "offer" : current;
  return RANK[incoming] > RANK[current] ? incoming : current;
}
