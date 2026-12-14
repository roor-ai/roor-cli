import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeCredentials, type Credentials } from "../src/credentials.js";
import { CliError, EXIT } from "../src/exit.js";
import { connectTools, isTransient, sdkError, Tokens } from "../src/session.js";

const URL_ = "https://mcp.example/mcp";

const creds = (): Credentials => ({
  version: 1,
  mcp_url: URL_,
  resource: URL_,
  issuer: "https://studio.example",
  token_endpoint: "https://studio.example/oauth/token",
  client_id: "roor-cli",
  access_token: "at",
  refresh_token: "rt",
  expires_at: Date.now() + 3600_000,
});

async function tokens(f: typeof fetch): Promise<Tokens> {
  const dir = await mkdtemp(join(tmpdir(), "roor-session-"));
  await writeCredentials(dir, creds());
  return Tokens.load(dir, f);
}

async function failure(p: Promise<unknown>): Promise<CliError> {
  try {
    await p;
  } catch (e) {
    return e as CliError;
  }
  throw new Error("expected a failure");
}

describe("when roor has switched app access off", () => {
  it("says so instead of blaming the connection, and does not retry", async () => {
    // roor's kill switch: every app address answers 404.
    const f = (async () =>
      new Response("<html>Not Found</html>", {
        status: 404,
        headers: { "content-type": "text/html" },
      })) as typeof fetch;
    const e = await failure(connectTools(await tokens(f), f));
    expect(e).toBeInstanceOf(CliError);
    expect(e.message).toBe(
      "roor has switched off access for apps and the CLI for now (mcp.example answered 404). Try again later."
    );
    expect(e.exitCode).toBe(EXIT.ERROR);
    expect(isTransient(e)).toBe(false);
  });

  it("a 404 on a later call reads the same way", () => {
    const e = sdkError({ status: 404, message: "Not Found" }, "mcp.example");
    expect(e.message).toMatch(/^roor has switched off access for apps/);
    expect(isTransient(e)).toBe(false);
  });

  it("a server that can't be reached still reads as a connection problem", async () => {
    const f = (async () => {
      throw new TypeError("fetch failed", {
        cause: { code: "ECONNREFUSED" },
      });
    }) as typeof fetch;
    const e = await failure(connectTools(await tokens(f), f));
    expect(e.message).toBe(
      "Could not reach mcp.example. Check your connection and try again."
    );
    expect(isTransient(e)).toBe(true);
  });
});
