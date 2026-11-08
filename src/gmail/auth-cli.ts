/**
 * `npm run auth` (or reconnect-gmail.bat): sign in to Gmail and save the login to token.json.
 * Run once at setup, and again whenever the dashboard says the login expired. It opens your
 * browser to Google's consent page, then catches Google's redirect on a tiny local web server.
 */
import { google } from "googleapis";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createOAuthClient, SCOPES, tokenPath } from "./auth.js";

// One-time consent flow: prints a Google URL, catches the redirect on a local port,
// and stores the access + refresh tokens in token.json.
const client = createOAuthClient();
const redirect = new URL(process.env.GOOGLE_REDIRECT_URI!);

const authUrl = client.generateAuthUrl({
  access_type: "offline", // gives us a refresh token, so RACHI keeps working without a sign-in every hour
  prompt: "consent", // guarantees a refresh token is issued
  scope: SCOPES,
});

// Google sends the browser back to GOOGLE_REDIRECT_URI with a one-time ?code=. This server
// receives it, trades it for tokens, and stops. Anything else on the port gets a 404.
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", redirect.origin);
  if (url.pathname !== redirect.pathname) {
    res.writeHead(404).end();
    return;
  }
  const code = url.searchParams.get("code");
  if (!code) {
    res.writeHead(400).end("Missing code");
    return;
  }
  try {
    const { tokens } = await client.getToken(code);
    client.setCredentials(tokens);

    // Refuse to store tokens for any mailbox other than the configured one.
    const expected = process.env.GMAIL_ACCOUNT?.trim().toLowerCase();
    const profile = await google.gmail({ version: "v1", auth: client }).users.getProfile({ userId: "me" });
    const actual = profile.data.emailAddress?.toLowerCase();
    if (expected && actual !== expected) {
      res.writeHead(403).end("Wrong Google account. Sign in as the account set in GMAIL_ACCOUNT.");
      console.error(`Signed in as ${actual}, expected ${expected}. Tokens not saved.`);
      return;
    }

    writeFileSync(tokenPath(), JSON.stringify(tokens, null, 2));
    res.end("RACHI is connected. You can close this tab.");
    console.log(`Saved tokens for ${actual} to ${tokenPath()}`);
  } catch (err) {
    res.writeHead(500).end("Token exchange failed");
    console.error(err);
  } finally {
    // One shot: stop listening after the first answer, success or failure, so the command exits.
    server.close();
  }
});

/** Open the consent page in the default browser. Best effort: the URL is printed as a fallback. */
function openBrowser(url: string) {
  const [cmd, args]: [string, string[]] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]] // handles the & in the URL, unlike `start`
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // ignore: the user can open the printed URL
  }
}

server.listen(Number(redirect.port || 80), () => {
  console.log("Opening your browser. Approve read-only Gmail access there.");
  console.log("If it does not open, paste this URL into your browser:\n");
  console.log(authUrl);
  openBrowser(authUrl);
});
