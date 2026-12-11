import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CLIENT_ID, SCOPES } from "./config.js";
import type { Credentials } from "./credentials.js";
import type { Discovered } from "./discovery.js";
import { CliError, EXIT, signInNeeded } from "./exit.js";
import { networkMessage, postForm, type Fetch } from "./http.js";

const b64url = (b: Buffer) => b.toString("base64url");

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32)); // 43 characters
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export interface TokenAnswer {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope?: string;
}

function readTokens(body: Record<string, unknown>): TokenAnswer {
  if (
    typeof body.access_token !== "string" ||
    typeof body.refresh_token !== "string"
  )
    throw new CliError(
      "roor answered the sign-in without tokens. Try again.",
      EXIT.ERROR
    );
  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_in: typeof body.expires_in === "number" ? body.expires_in : 3600,
    scope: typeof body.scope === "string" ? body.scope : undefined,
  };
}

/** An OAuth error, in words, with no token in it. */
function oauthWords(body: Record<string, unknown>): string {
  const d = body.error_description;
  return typeof d === "string" && d ? d : String(body.error ?? "unknown error");
}

export function toCredentials(
  d: Discovered,
  t: TokenAnswer,
  now = Date.now()
): Credentials {
  return {
    version: 1,
    mcp_url: d.resource,
    resource: d.resource,
    issuer: d.issuer,
    token_endpoint: d.token_endpoint,
    revocation_endpoint: d.revocation_endpoint,
    client_id: CLIENT_ID,
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_at: now + t.expires_in * 1000,
    scope: t.scope,
  };
}

async function tokenCall(
  f: Fetch,
  endpoint: string,
  fields: Record<string, string | undefined>
) {
  try {
    return await postForm(f, endpoint, fields);
  } catch (e) {
    throw new CliError(
      networkMessage(e, new URL(endpoint).host),
      EXIT.ERROR,
      "network"
    );
  }
}

const CLOSE_PAGE = (title: string, line: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>` +
  `<meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c0c0e;color:#ecebe6;` +
  `font:16px/1.5 system-ui,sans-serif}main{max-width:28rem;padding:2rem;text-align:center}` +
  `h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;color:#a3a29c}</style></head>` +
  `<body><main><h1>${title}</h1><p>${line}</p></main></body></html>`;

export interface LoopbackOptions {
  fetch?: Fetch;
  /** Opens the address in a browser; false when it could not. */
  openBrowser?: (url: string) => Promise<boolean>;
  /** Lines for the person (stderr). */
  say: (line: string) => void;
  timeoutMs?: number;
}

/**
 * Sign in with PKCE on a loopback redirect (brief 4.7): listen on
 * 127.0.0.1 at a free port for exactly one callback, open the browser,
 * check `state` and `iss`, exchange the code, answer the browser with a
 * plain page, give up after five minutes.
 */
export async function loopbackLogin(
  d: Discovered,
  opts: LoopbackOptions
): Promise<TokenAnswer> {
  const f = opts.fetch ?? fetch;
  const { verifier, challenge } = pkcePair();
  const state = b64url(randomBytes(24));
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;

  let server: Server | undefined;
  const result = await new Promise<{ code: string; redirectUri: string }>(
    (resolve, reject) => {
      let redirectUri = "";
      let done = false;
      const finish = (err: Error | null, code?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve({ code: code!, redirectUri });
      };
      const timer = setTimeout(
        () =>
          finish(
            new CliError(
              "Sign-in timed out after 5 minutes. Run roor login again.",
              EXIT.ERROR
            )
          ),
        timeoutMs
      );
      timer.unref?.();

      server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== "/callback" || done) {
          res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
          return;
        }
        const p = url.searchParams;
        const answer = (status: number, title: string, line: string) =>
          res
            .writeHead(status, {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "referrer-policy": "no-referrer",
            })
            .end(CLOSE_PAGE(title, line));
        if (p.get("state") !== state) {
          // Not our request: do not spend the one callback on it.
          answer(400, "Wrong sign-in", "This page was not from your roor login. Close this tab.");
          return;
        }
        if (d.iss_parameter_supported && p.get("iss") !== d.issuer) {
          answer(400, "Wrong sign-in", "This answer did not come from roor. Close this tab.");
          finish(
            new CliError(
              "The sign-in answer did not come from roor. Nothing was saved.",
              EXIT.ERROR
            )
          );
          return;
        }
        const error = p.get("error");
        if (error) {
          answer(200, "Not connected", "You can close this tab.");
          finish(
            new CliError(
              error === "access_denied"
                ? "You chose Cancel, so roor login did not connect."
                : `Sign-in failed: ${p.get("error_description") || error}`,
              EXIT.ERROR
            )
          );
          return;
        }
        const code = p.get("code");
        if (!code) {
          answer(400, "Sign-in failed", "No code came back. Run roor login again.");
          finish(new CliError("No code came back from roor.", EXIT.ERROR));
          return;
        }
        answer(200, "roor is connected", "You can close this tab.");
        finish(null, code);
      });
      server.on("error", (e) => finish(e));
      server.listen(0, "127.0.0.1", async () => {
        const port = (server!.address() as AddressInfo).port;
        redirectUri = `http://127.0.0.1:${port}/callback`;
        const auth = new URL(d.authorization_endpoint);
        auth.search = new URLSearchParams({
          response_type: "code",
          client_id: CLIENT_ID,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          scope: SCOPES,
          state,
          resource: d.resource,
        }).toString();
        const opened = opts.openBrowser
          ? await opts.openBrowser(auth.toString()).catch(() => false)
          : false;
        opts.say(
          opened
            ? "Opened roor in your browser. Approve there to finish signing in."
            : "Open this address in a browser on this computer to sign in:"
        );
        opts.say(`  ${auth.toString()}`);
        if (!opened)
          opts.say(
            "On a server or over SSH, run roor login --device instead."
          );
        opts.say("Waiting for you to approve (up to 5 minutes)…");
      });
    }
  ).finally(() => {
    server?.closeAllConnections?.();
    server?.close();
  });

  const { status, body } = await tokenCall(f, d.token_endpoint, {
    grant_type: "authorization_code",
    code: result.code,
    client_id: CLIENT_ID,
    redirect_uri: result.redirectUri,
    code_verifier: verifier,
    resource: d.resource,
  });
  if (status !== 200)
    throw new CliError(`Sign-in failed: ${oauthWords(body)}`, EXIT.ERROR);
  return readTokens(body);
}

export interface DeviceOptions {
  fetch?: Fetch;
  say: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * The device flow (RFC 8628): print the address and the code, then poll
 * at the interval roor gives, five seconds slower on each slow_down.
 */
export async function deviceLogin(
  d: Discovered,
  opts: DeviceOptions
): Promise<TokenAnswer> {
  const f = opts.fetch ?? fetch;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  if (!d.device_authorization_endpoint)
    throw new CliError(
      "This roor server does not offer sign-in with a code. Use roor login.",
      EXIT.ERROR
    );
  const start = await tokenCall(f, d.device_authorization_endpoint, {
    client_id: CLIENT_ID,
    scope: SCOPES,
  });
  if (start.status !== 200)
    throw new CliError(
      start.status === 429
        ? "Too many sign-in codes from this address. Wait a while and try again."
        : `Could not start sign-in: ${oauthWords(start.body)}`,
      EXIT.ERROR
    );
  const b = start.body;
  const deviceCode = String(b.device_code ?? "");
  const userCode = String(b.user_code ?? "");
  const verifyUri = String(b.verification_uri ?? "");
  if (!deviceCode || !userCode || !verifyUri)
    throw new CliError("roor sent an incomplete sign-in code.", EXIT.ERROR);
  let interval = Math.max(1, Number(b.interval) || 5) * 1000;
  const deadline = now() + Math.max(60, Number(b.expires_in) || 600) * 1000;

  opts.say("To sign in, open this address on any device:");
  opts.say(`  ${verifyUri}`);
  opts.say(`and enter the code  ${userCode}`);
  if (typeof b.verification_uri_complete === "string")
    opts.say(`(or open ${b.verification_uri_complete} and check the code matches)`);
  opts.say("Waiting for you to approve…");

  for (;;) {
    await sleep(interval);
    if (now() > deadline)
      throw new CliError(
        "The code expired before it was approved. Run roor login --device again.",
        EXIT.ERROR
      );
    let r;
    try {
      r = await tokenCall(f, d.token_endpoint, {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
        client_id: CLIENT_ID,
      });
    } catch (e) {
      // A blip while polling: keep polling until the code runs out.
      if (e instanceof CliError && e.code === "network") continue;
      throw e;
    }
    if (r.status === 200) return readTokens(r.body);
    switch (r.body.error) {
      case "authorization_pending":
        continue;
      case "slow_down":
        interval += 5000;
        continue;
      case "expired_token":
        throw new CliError(
          "The code expired before it was approved. Run roor login --device again.",
          EXIT.ERROR
        );
      case "access_denied":
        throw new CliError(
          "You chose Cancel, so roor login did not connect.",
          EXIT.ERROR
        );
      default:
        throw new CliError(`Sign-in failed: ${oauthWords(r.body)}`, EXIT.ERROR);
    }
  }
}

/**
 * Trade the refresh token for a new pair (roor rotates it on every use).
 * A dead refresh token means signing in again: exit 3.
 */
export async function refreshTokens(
  c: Credentials,
  f: Fetch = fetch
): Promise<TokenAnswer> {
  const r = await tokenCall(f, c.token_endpoint, {
    grant_type: "refresh_token",
    refresh_token: c.refresh_token,
    client_id: c.client_id,
    resource: c.resource,
  });
  if (r.status === 200) return readTokens(r.body);
  if (r.body.error === "invalid_grant" || r.status === 401)
    throw signInNeeded(
      "Your roor sign-in has ended (signed out, disconnected or expired). Run: roor login"
    );
  throw new CliError(
    `Could not renew the sign-in: ${oauthWords(r.body)}`,
    EXIT.ERROR
  );
}

/** RFC 7009. roor answers 200 whatever the token; the whole connection ends. */
export async function revokeTokens(
  c: Credentials,
  f: Fetch = fetch
): Promise<boolean> {
  if (!c.revocation_endpoint) return false;
  const r = await tokenCall(f, c.revocation_endpoint, {
    token: c.refresh_token,
    token_type_hint: "refresh_token",
    client_id: c.client_id,
  });
  return r.status === 200;
}
