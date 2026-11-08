/**
 * Manual edits from the dashboard's Edit button. The key promise is that a rename sticks: after
 * "Bofa" becomes "Bank of America", mail still addressed to "Bofa" joins the same row instead
 * of creating a duplicate.
 */
import { describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { companyKey, findByText, findExisting } from "./dedup.js";
import { EditError, editApplication } from "./edit.js";
import { processEmail } from "./pipeline.js";
import type { Application, RawEmail } from "./types.js";

type Db = ReturnType<typeof openDb>;

// Insert an application directly (no email involved) and return its id.
const seed = (db: Db, company: string, over: Partial<Application> = {}): number => {
  const { lastInsertRowid } = db
    .prepare("INSERT INTO applications (company, company_key, role, status, date_applied) VALUES (?, ?, ?, ?, ?)")
    .run(company, companyKey(company), over.role ?? null, over.status ?? "applied", over.date_applied ?? "2026-10-01");
  return Number(lastInsertRowid);
};
// Read one application back, to check what an edit did.
const row = (db: Db, id: number) => db.prepare("SELECT * FROM applications WHERE id = ?").get(id) as Application;
// A test email with sensible defaults; each test overrides only the fields it cares about.
const mail = (over: Partial<RawEmail>): RawEmail => ({
  id: Math.random().toString(36).slice(2),
  from: "no-reply@example.com",
  subject: "",
  body: "",
  date: new Date("2026-10-10T12:00:00Z"),
  ...over,
});

// What an edit changes, and what it refuses.
describe("editApplication", () => {
  it("changes only the fields that were sent and notes what changed", () => {
    const db = openDb(":memory:");
    const id = seed(db, "Bofa", { status: "rejected" });
    const a = editApplication(db, id, { company: "Bank of America", role: "Analyst" });
    expect(a).toMatchObject({ company: "Bank of America", company_key: "bank of america", role: "Analyst", status: "rejected", date_applied: "2026-10-01" });
    expect(a.notes).toContain('company "Bofa" → "Bank of America"');
  });

  it("can fix the status, clear the role and clear the date", () => {
    const db = openDb(":memory:");
    const id = seed(db, "Cohere", { status: "rejected", role: "Dev" });
    const a = editApplication(db, id, { status: "applied", role: "", date_applied: "" });
    expect(a).toMatchObject({ status: "applied", role: null, date_applied: null });
  });

  it("returns the row untouched when nothing actually changes", () => {
    const db = openDb(":memory:");
    const id = seed(db, "Render");
    const a = editApplication(db, id, { company: "Render", status: "applied" });
    expect(a.notes).toBeNull();
  });

  it("rejects bad input and leaves the row alone", () => {
    const db = openDb(":memory:");
    const id = seed(db, "Render");
    expect(() => editApplication(db, id, { company: "   " })).toThrow(EditError);
    expect(() => editApplication(db, id, { company: 42 })).toThrow(EditError);
    expect(() => editApplication(db, id, { status: "hired" })).toThrow(/status must be one of/);
    expect(() => editApplication(db, id, { date_applied: "10/31/2026" })).toThrow(/date must look like/);
    expect(() => editApplication(db, id, { date_applied: "2026-02-31" })).toThrow(/date must look like/);
    expect(() => editApplication(db, id, { company: "x".repeat(121) })).toThrow(/too long/);
    expect(row(db, id)).toMatchObject({ company: "Render", status: "applied", date_applied: "2026-10-01" });
  });

  it("says not-found with a 404", () => {
    const db = openDb(":memory:");
    expect(() => editApplication(db, 999, { status: "offer" })).toThrowError(expect.objectContaining({ statusCode: 404 }));
  });
});

// The alias table: the old name keeps working after a rename.
describe("a rename sticks", () => {
  it("mail still addressed to the old name joins the renamed row instead of duplicating it", () => {
    const db = openDb(":memory:");
    const id = seed(db, "Bofa");
    editApplication(db, id, { company: "Bank of America" });

    const reject = mail({ from: "Bofa <noreply@campuscareers.bofa.com>", subject: "Bofa application update", body: "We have decided not to move forward with your application." });
    expect(processEmail(db, reject)).toBe("updated");
    expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: 1 });
    expect(row(db, id)).toMatchObject({ company: "Bank of America", status: "rejected" });
  });

  it("findExisting and findByText both see the old name", () => {
    const db = openDb(":memory:");
    const id = seed(db, "Bofa");
    editApplication(db, id, { company: "Bank of America" });
    expect(findExisting(db, "Bofa", null)?.id).toBe(id);
    expect(findExisting(db, "Bank of America", null)?.id).toBe(id);
    expect(findByText(db, "Update from Bofa Careers")?.company).toBe("Bank of America");
  });

  it("renaming back removes the alias", () => {
    const db = openDb(":memory:");
    const id = seed(db, "Bofa");
    editApplication(db, id, { company: "Bank of America" });
    editApplication(db, id, { company: "Bofa" });
    expect(db.prepare("SELECT company_key FROM application_aliases").all()).toEqual([{ company_key: "bank of america" }]);
    expect(row(db, id).company).toBe("Bofa");
  });

  it("an alias never captures a different company", () => {
    const db = openDb(":memory:");
    const a = seed(db, "Bofa");
    const b = seed(db, "Render");
    editApplication(db, a, { company: "Bank of America" });
    expect(findExisting(db, "Render", null)?.id).toBe(b);
  });
});
