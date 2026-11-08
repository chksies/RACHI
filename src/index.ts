/**
 * Start-up. Opens the database, builds the dashboard server and, if there is a saved Gmail login,
 * starts the background sync. Run by `npm run dev` and start-rachi.bat.
 */
import { openDb } from "./db.js";
import { loadAuthorizedClient } from "./gmail/auth.js";
import { fetchEmail } from "./gmail/fetch.js";
import { startPolling } from "./poller.js";
import { buildServer } from "./server.js";

const db = openDb(process.env.DATABASE_PATH ?? "data/rachi.db");

// Without Gmail credentials the dashboard still works, it just can't fetch email text it hasn't saved yet.
let auth: ReturnType<typeof loadAuthorizedClient> | null = null;
let authError: unknown;
try {
  auth = loadAuthorizedClient();
} catch (err) {
  authError = err;
}

// The second argument lets the dashboard's email panel download an email's text on first view.
const server = buildServer(db, auth ? (id) => fetchEmail(auth, id) : undefined);

// 127.0.0.1 means this computer only: nothing else on the network can open the dashboard.
await server.listen({ port: Number(process.env.PORT ?? 8000), host: "127.0.0.1" });

if (auth) {
  startPolling(db, auth, Number(process.env.POLL_INTERVAL_MINUTES ?? 15), (m) => server.log.info(m));
} else {
  // The dashboard still works without Gmail, so run degraded rather than crash.
  server.log.warn(`Polling disabled: ${authError instanceof Error ? authError.message : String(authError)}`);
}
