import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  lockCredentials,
  needsRefresh,
  readCredentials,
  writeCredentials,
  deleteCredentials,
  type Credentials,
} from "./credentials.js";
import { CliError, EXIT, exitForToolCode, signInNeeded } from "./exit.js";
import { fetchWithTimeout, networkMessage, USER_AGENT, type Fetch } from "./http.js";
import { refreshTokens } from "./oauth.js";
import { VERSION } from "./version.js";

/** The protocol revision roor speaks (brief 5.1). */
export const PROTOCOL = "2026-07-28";

/**
 * Holds the sign-in for one command: hands out a fresh access token,
 * refreshes it under the file lock (when under five minutes remain, and
 * on a 401), and adopts a pair another roor process already rotated.
 */
export class Tokens {
  constructor(
    private readonly dir: string,
    private creds: Credentials,
    private readonly f: Fetch = fetch
  ) {}

  static async load(dir: string, f: Fetch = fetch): Promise<Tokens> {
    const c = await readCredentials(dir);
    if (!c) throw signInNeeded();
    return new Tokens(dir, c, f);
  }

  get credentials(): Credentials {
    return this.creds;
  }

  async access(): Promise<string> {
    if (needsRefresh(this.creds)) await this.renew(this.creds.access_token);
    return this.creds.access_token;
  }

  /**
   * Renew unless someone else already did: inside the lock, re-read the
   * file; when its access token is not the one we were refused with and
   * is still fresh, use it instead of spending the refresh token again.
   */
  async renew(refused: string): Promise<void> {
    await lockCredentials(this.dir, async () => {
      const disk = await readCredentials(this.dir);
      if (!disk) throw signInNeeded();
      if (disk.access_token !== refused && !needsRefresh(disk)) {
        this.creds = disk;
        return;
      }
      let t;
      try {
        t = await refreshTokens(disk, this.f);
      } catch (e) {
        if (e instanceof CliError && e.exitCode === EXIT.SIGN_IN)
          await deleteCredentials(this.dir);
        throw e;
      }
      this.creds = {
        ...disk,
        access_token: t.access_token,
        refresh_token: t.refresh_token,
        expires_at: Date.now() + t.expires_in * 1000,
        scope: t.scope ?? disk.scope,
      };
      await writeCredentials(this.dir, this.creds);
    });
  }
}

export interface ToolResult {
  structured: Record<string, unknown>;
  text: string;
}

/** What commands call; a fake stands in for it in tests. */
export interface Tools {
  call(
    name: string,
    args: Record<string, unknown>,
    opts?: { timeoutMs?: number }
  ): Promise<ToolResult>;
  close(): Promise<void>;
}

/** A refusal from a tool: `isError` with `{ code, message, … }`. */
export class ToolRefusal extends CliError {
  constructor(public readonly structured: Record<string, unknown>) {
    const code = String(structured.code ?? "error");
    super(
      String(structured.message ?? "roor refused the request."),
      exitForToolCode(code),
      code,
      structured
    );
    this.name = "ToolRefusal";
  }
}

/** Errors worth one more try with the same request_id. */
export function isTransient(e: unknown): boolean {
  if (e instanceof ToolRefusal) return e.code === "unavailable";
  if (e instanceof CliError) return e.code === "network";
  return false;
}

function statusOf(e: unknown): number | undefined {
  const o = e as { status?: unknown; code?: unknown; data?: { status?: unknown } };
  if (typeof o?.status === "number") return o.status;
  if (typeof o?.data?.status === "number") return o.data.status;
  return undefined;
}

/**
 * Turn whatever the SDK threw into the CLI's words. Never a token. The
 * HTTP status decides first; words only when there is none. Anything
 * that may be a lost answer is labelled "network" so the command retries
 * with the same request_id.
 */
export function sdkError(e: unknown, host: string): CliError {
  if (e instanceof CliError) return e;
  const status = statusOf(e);
  const msg = String((e as Error)?.message ?? "");
  const scopeWords = /insufficient[_ ]scope/i.test(msg);
  if (status === 401 || (status === undefined && !scopeWords && /\b401\b|unauthori[sz]ed/i.test(msg)))
    return signInNeeded("roor did not accept this sign-in. Run: roor login");
  if (status === 403 || (status === undefined && scopeWords))
    return signInNeeded(
      "This sign-in is not allowed to do that. Run roor login and approve everything it asks."
    );
  if (status === 404) return switchedOff(host);
  if (status === 429)
    return new CliError("Too many requests. Wait a minute and try again.", EXIT.ERROR, "network");
  if (status !== undefined && status >= 500)
    return new CliError("roor had a problem on its side. Try again in a moment.", EXIT.ERROR, "network");
  if (status !== undefined)
    return new CliError(`roor answered ${status}. Try again in a moment.`, EXIT.ERROR, "network");
  if (/timed? ?out/i.test(msg))
    return new CliError(`roor did not answer in time (${host}). Try again.`, EXIT.ERROR, "network");
  return new CliError(networkMessage(e, host), EXIT.ERROR, "network");
}

/**
 * roor answers 404 on every app address while its app access is switched
 * off (the studio's kill switch). Not worth a retry with the same request.
 */
export function switchedOff(host: string): CliError {
  return new CliError(
    `roor has switched off access for apps and the CLI for now (${host} answered 404). Try again later.`,
    EXIT.ERROR,
    "off"
  );
}

/**
 * The status a plain POST to the server gets, or undefined when it can't
 * be reached. Used only after a failed connect: the SDK reports a 404
 * during version negotiation as a negotiation failure without the status.
 */
async function probeStatus(f: Fetch, url: string): Promise<number | undefined> {
  try {
    const res = await fetchWithTimeout(
      f,
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: "{}",
      },
      10_000
    );
    await res.body?.cancel().catch(() => {});
    return res.status;
  } catch {
    return undefined;
  }
}

/** The real thing: the official MCP client over Streamable HTTP. */
export async function connectTools(
  tokens: Tokens,
  f: Fetch = fetch
): Promise<Tools> {
  const url = tokens.credentials.mcp_url;
  const host = new URL(url).host;
  let lastToken = "";
  const client = new Client(
    { name: "roor-cli", version: VERSION },
    { versionNegotiation: { mode: { pin: PROTOCOL } } }
  );
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    authProvider: {
      token: async () => (lastToken = await tokens.access()),
      onUnauthorized: async () => tokens.renew(lastToken),
    },
    requestInit: { headers: { "user-agent": USER_AGENT } },
    fetch: f,
  });
  try {
    await client.connect(transport);
  } catch (e) {
    await client.close().catch(() => {});
    if ((e as { code?: unknown })?.code === "ERA_NEGOTIATION_FAILED") {
      if ((await probeStatus(f, url)) === 404) throw switchedOff(host);
    }
    throw sdkError(e, host);
  }
  return {
    async call(name, args, opts) {
      let r;
      try {
        r = await client.callTool(
          { name, arguments: args },
          { timeout: opts?.timeoutMs ?? 120_000 }
        );
      } catch (e) {
        throw sdkError(e, host);
      }
      const res = r as {
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
        content?: { type: string; text?: string }[];
      };
      // The first text block is roor's one-line summary; the server
      // repeats the structured answer as JSON in a second text block for
      // apps that show the model only text, which the CLI does not need.
      const text =
        (res.content ?? []).find(
          (c) => c.type === "text" && typeof c.text === "string"
        )?.text ?? "";
      if (res.isError)
        throw new ToolRefusal(
          res.structuredContent ?? { code: "error", message: text }
        );
      return { structured: res.structuredContent ?? {}, text };
    },
    async close() {
      await client.close().catch(() => {});
    },
  };
}
