/**
 * Spotting an expired Gmail login, and picking up a fresh token.json without restarting. These
 * tests use a temporary token file and fake credentials; they never contact Google.
 */
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isLoginExpired, loadAuthorizedClient, reloadTokensIfChanged } from "./gmail/auth.js";

describe("Gmail login expiry", () => {
  it("recognises Google rejecting the saved login", () => {
    expect(isLoginExpired({ message: "invalid_grant" })).toBe(true);
    expect(isLoginExpired({ message: "Request failed", response: { data: { error: "invalid_grant" } } })).toBe(true);
    expect(isLoginExpired(new Error("Token has been expired or revoked. invalid_grant"))).toBe(true);
  });

  it("does not mistake other failures for an expired login", () => {
    expect(isLoginExpired(new Error("Quota exceeded for quota metric"))).toBe(false);
    expect(isLoginExpired(new Error("getaddrinfo ENOTFOUND gmail.googleapis.com"))).toBe(false);
    expect(isLoginExpired(undefined)).toBe(false);
  });
});

describe("picking up a fresh login without a restart", () => {
  let dir: string;
  let file: string;
  const saved = { ...process.env };

  // Point the auth code at a temp token file with fake credentials (restored in afterEach).
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rachi-auth-"));
    file = join(dir, "token.json");
    Object.assign(process.env, {
      GOOGLE_CLIENT_ID: "id",
      GOOGLE_CLIENT_SECRET: "secret",
      GOOGLE_REDIRECT_URI: "http://localhost:3001/cb",
      GOOGLE_TOKEN_PATH: file,
    });
  });

  afterEach(() => {
    process.env = { ...saved };
    rmSync(dir, { recursive: true, force: true });
  });

  it("reloads token.json only after it changes on disk", () => {
    writeFileSync(file, JSON.stringify({ access_token: "old", refresh_token: "old-refresh" }));
    const client = loadAuthorizedClient();
    expect(client.credentials.refresh_token).toBe("old-refresh");
    expect(reloadTokensIfChanged(client)).toBe(false);

    // "npm run auth" writes a new login a moment later.
    writeFileSync(file, JSON.stringify({ access_token: "new", refresh_token: "new-refresh" }));
    // Push the file's modified time forward; two writes in the same instant could look unchanged.
    const later = new Date(Date.now() + 5000);
    utimesSync(file, later, later);

    expect(reloadTokensIfChanged(client)).toBe(true);
    expect(client.credentials.refresh_token).toBe("new-refresh");
    expect(reloadTokensIfChanged(client)).toBe(false); // already picked up
  });
});
