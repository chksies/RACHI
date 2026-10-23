import type { Db } from "./db.js";
import { companyKey } from "./dedup.js";
import type { Application, ApplicationStatus } from "./types.js";

export const STATUSES: readonly ApplicationStatus[] = ["applied", "interviewing", "rejected", "offer", "withdrawn"];

export class EditError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

/** Fields the user may change by hand. Anything left out (undefined) stays as it is. */
export interface ApplicationPatch {
  company?: unknown;
  role?: unknown;
  status?: unknown;
  date_applied?: unknown;
}

const text = (v: unknown, field: string, max: number): string => {
  if (typeof v !== "string") throw new EditError(`${field} must be text`);
  const t = v.trim();
  if (t.length > max) throw new EditError(`${field} is too long (max ${max} characters)`);
  return t;
};

function validDate(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * Apply a manual correction to one application. A rename keeps the old name as an alias so
 * the next email addressed to the old name still lands on this row instead of creating a
 * duplicate. Every change is noted on the application.
 */
export function editApplication(db: Db, id: number, patch: ApplicationPatch): Application {
  const app = db.prepare("SELECT * FROM applications WHERE id = ?").get(id) as Application | undefined;
  if (!app) throw new EditError("application not found", 404);

  const next = { company: app.company, role: app.role, status: app.status, date_applied: app.date_applied };
  const changes: string[] = [];

  if (patch.company !== undefined) {
    const company = text(patch.company, "company", 120);
    if (!company) throw new EditError("company can't be empty");
    if (company !== app.company) changes.push(`company "${app.company}" → "${company}"`);
    next.company = company;
  }
  if (patch.role !== undefined) {
    const role = patch.role === null ? "" : text(patch.role, "role", 200);
    if ((role || null) !== app.role) changes.push(`role "${app.role ?? ""}" → "${role}"`);
    next.role = role || null;
  }
  if (patch.status !== undefined) {
    if (!STATUSES.includes(patch.status as ApplicationStatus)) throw new EditError(`status must be one of ${STATUSES.join(", ")}`);
    if (patch.status !== app.status) changes.push(`status ${app.status} → ${patch.status}`);
    next.status = patch.status as ApplicationStatus;
  }
  if (patch.date_applied !== undefined) {
    const date = patch.date_applied === null ? "" : text(patch.date_applied, "date", 10);
    if (date && !validDate(date)) throw new EditError("date must look like 2026-10-31");
    if ((date || null) !== app.date_applied) changes.push(`date ${app.date_applied ?? "none"} → ${date || "none"}`);
    next.date_applied = date || null;
  }

  if (!changes.length) return app;

  const oldKey = app.company_key;
  const newKey = companyKey(next.company);
  const today = new Date().toISOString().slice(0, 10);
  const note = `${today} manual edit: ${changes.join("; ")}`;

  db.transaction(() => {
    if (newKey !== oldKey) {
      if (oldKey) db.prepare("INSERT OR IGNORE INTO application_aliases (company_key, application_id) VALUES (?, ?)").run(oldKey, id);
      // Renaming back to a name this row used before: it is the real name again, not an alias.
      db.prepare("DELETE FROM application_aliases WHERE company_key = ? AND application_id = ?").run(newKey, id);
    }
    db.prepare("UPDATE applications SET company = ?, company_key = ?, role = ?, status = ?, date_applied = ?, notes = ? WHERE id = ?").run(
      next.company,
      newKey,
      next.role,
      next.status,
      next.date_applied,
      app.notes ? `${app.notes}\n${note}` : note,
      id,
    );
  })();

  return db.prepare("SELECT * FROM applications WHERE id = ?").get(id) as Application;
}
