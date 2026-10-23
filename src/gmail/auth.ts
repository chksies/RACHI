import { google } from "googleapis";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";

/** Read-only: the app cannot send, modify or delete mail. */
export const SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"];

export function tokenPath(): string {
  return process.env.GOOGLE_TOKEN_PATH ?? "token.json";
}

export function createOAuthClient() {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REDIRECT_URI) {
    throw new Error("Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI in .env");
  }
  return new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);
}

/** When token.json was last read into the running client. */
let loadedAt = 0;

const mtime = (path: string) => statSync(path).mtimeMs;

/** Load the saved tokens and persist refreshed ones, so the user never logs in twice. */
export function loadAuthorizedClient() {
  const path = tokenPath();
  if (!existsSync(path)) throw new Error(`No ${path} found. Run "npm run auth" first.`);
  const client = createOAuthClient();
  client.setCredentials(JSON.parse(readFileSync(path, "utf8")));
  loadedAt = mtime(path);
  client.on("tokens", (fresh) => {
    const merged = { ...JSON.parse(readFileSync(path, "utf8")), ...fresh };
    writeFileSync(path, JSON.stringify(merged, null, 2));
    loadedAt = mtime(path); // our own write, nothing to reload
  });
  return client;
}

/**
 * Pick up a fresh login without restarting the app: if "npm run auth" rewrote token.json since
 * it was last read, hand the new tokens to the running client. Returns true when it reloaded.
 */
export function reloadTokensIfChanged(client: ReturnType<typeof createOAuthClient>): boolean {
  const path = tokenPath();
  if (!existsSync(path) || mtime(path) <= loadedAt) return false;
  client.setCredentials(JSON.parse(readFileSync(path, "utf8")));
  loadedAt = mtime(path);
  return true;
}

export const REAUTH_MESSAGE = "Your Gmail login expired. Sign in again by double-clicking reconnect-gmail.bat (or run npm run auth).";

/** Google rejected the saved login (it expires after 7 days while the Google app is in Testing mode). */
export function isLoginExpired(err: unknown): boolean {
  const e = err as { message?: string; response?: { data?: { error?: string } } };
  return e?.response?.data?.error === "invalid_grant" || /invalid_grant|invalid_rapt/i.test(e?.message ?? "");
}
