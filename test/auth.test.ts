import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCredentials, writeCredentials, type Credentials } from "../src/credentials.js";
import { discover, resourceMetadataUrls, type Discovered } from "../src/discovery.js";
import { CliError, EXIT } from "../src/exit.js";
import { deviceLogin, loopbackLogin, pkcePair } from "../src/oauth.js";
import { classifyRef } from "../src/refs.js";
import { Tokens } from "../src/session.js";

const D: Discovered = {
  resource: "https://mcp.example/mcp",
  issuer: "https://studio.example",
  authorization_endpoint: "https://studio.example/oauth/authorize",
  token_endpoint: "https://studio.example/oauth/token",
  revocation_endpoint: "https://studio.example/oauth/revoke",
  device_authorization_endpoint: "https://studio.example/oauth/device",
  iss_parameter_supported: true,
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("discovery", () => {
  const prm = { resource: "https://mcp.example/mcp", authorization_servers: ["https://studio.example"] };
  const asm = {
    issuer: "https://studio.example",
    authorization_endpoint: "https://studio.example/oauth/authorize",
    token_endpoint: "https://studio.example/oauth/token",
    revocation_endpoint: "https://studio.example/oauth/revoke",
    device_authorization_endpoint: "https://studio.example/oauth/device",
    authorization_response_iss_parameter_supported: true,
  };
  const fake = (p: unknown, a: unknown) =>
    (async (url: string) =>
      String(url).includes("oauth-protected-resource") ? json(p) : json(a)) as unknown as typeof fetch;

  it("the well-known name goes between host and path", () => {
    expect(resourceMetadataUrls("https://mcp.example/mcp")).toEqual([
      "https://mcp.example/.well-known/oauth-protected-resource/mcp",
      "https://mcp.example/.well-known/oauth-protected-resource",
    ]);
  });

  it("follows resource → issuer → endpoints", async () => {
    expect(await discover("https://mcp.example/mcp", fake(prm, asm))).toEqual(D);
  });

  it("refuses a resource that is not the address asked", async () => {
    await expect(discover("https://mcp.example/mcp", fake({ ...prm, resource: "https://evil.example/mcp" }, asm))).rejects.toThrow(/says it is/);
  });

  it("refuses an issuer whose document names another", async () => {
    await expect(discover("https://mcp.example/mcp", fake(prm, { ...asm, issuer: "https://evil.example" }))).rejects.toThrow(/different name/);
  });

  it("refuses a plain-http endpoint", async () => {
    await expect(discover("https://mcp.example/mcp", fake(prm, { ...asm, token_endpoint: "http://studio.example/t" }))).rejects.toThrow(/not https/);
  });
});

describe("PKCE", () => {
  it("a 43-character verifier and its S256 challenge", async () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const { createHash } = await import("node:crypto");
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
  });
});

describe("loopback sign-in", () => {
  async function start(opts: { tokenStatus?: number } = {}) {
    let authUrl = "";
    const said: string[] = [];
    const tokenBodies: string[] = [];
    const f = (async (_u: string, init: RequestInit) => {
      tokenBodies.push(String(init.body));
      return opts.tokenStatus && opts.tokenStatus !== 200
        ? json({ error: "invalid_grant", error_description: "The code was used." }, opts.tokenStatus)
        : json({ access_token: "roor_at_new", refresh_token: "roor_rt_new", expires_in: 3600, scope: "roor:read" });
    }) as unknown as typeof fetch;
    const p = loopbackLogin(D, {
      fetch: f,
      say: (l) => said.push(l),
      openBrowser: async (u) => {
        authUrl = u;
        return true;
      },
      timeoutMs: 5000,
    });
    p.catch(() => {});
    while (!authUrl) await new Promise((r) => setTimeout(r, 5));
    const a = new URL(authUrl);
    const redirect = a.searchParams.get("redirect_uri")!;
    return { p, a, redirect, said, tokenBodies };
  }

  it("asks for code + S256 + state + resource on 127.0.0.1, and exchanges the code", async () => {
    const { p, a, redirect, tokenBodies } = await start();
    expect(a.origin + a.pathname).toBe(D.authorization_endpoint);
    expect(a.searchParams.get("client_id")).toBe("roor-cli");
    expect(a.searchParams.get("code_challenge_method")).toBe("S256");
    expect(a.searchParams.get("resource")).toBe(D.resource);
    expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const state = a.searchParams.get("state")!;
    const res = await fetch(`${redirect}?code=abc&state=${state}&iss=${encodeURIComponent(D.issuer)}`);
    expect(await res.text()).toContain("You can close this tab");
    const t = await p;
    expect(t.access_token).toBe("roor_at_new");
    const body = new URLSearchParams(tokenBodies[0]);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("abc");
    expect(body.get("redirect_uri")).toBe(redirect);
    expect(body.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("ignores a callback with the wrong state, then accepts the right one", async () => {
    const { p, a, redirect } = await start();
    const bad = await fetch(`${redirect}?code=evil&state=nope&iss=${encodeURIComponent(D.issuer)}`);
    expect(bad.status).toBe(400);
    await fetch(`${redirect}?code=good&state=${a.searchParams.get("state")}&iss=${encodeURIComponent(D.issuer)}`);
    expect((await p).refresh_token).toBe("roor_rt_new");
  });

  it("refuses an answer from another issuer", async () => {
    const { p, a, redirect } = await start();
    await fetch(`${redirect}?code=abc&state=${a.searchParams.get("state")}&iss=https://evil.example`);
    await expect(p).rejects.toThrow(/did not come from roor/);
  });

  it("Cancel in the browser ends with a plain message", async () => {
    const { p, a, redirect } = await start();
    await fetch(`${redirect}?error=access_denied&state=${a.searchParams.get("state")}&iss=${encodeURIComponent(D.issuer)}`);
    await expect(p).rejects.toThrow(/chose Cancel/);
  });

  it("gives up after the timeout", async () => {
    await expect(
      loopbackLogin(D, { say: () => {}, openBrowser: async () => true, timeoutMs: 50 })
    ).rejects.toThrow(/timed out/);
  });
});

describe("device sign-in", () => {
  function server(answers: unknown[]) {
    const bodies: URLSearchParams[] = [];
    const f = (async (url: string, init: RequestInit) => {
      bodies.push(new URLSearchParams(String(init.body)));
      if (String(url).endsWith("/oauth/device"))
        return json({
          device_code: "roor_dc_x",
          user_code: "BCDF-GHJK",
          verification_uri: "https://studio.example/device",
          verification_uri_complete: "https://studio.example/device?code=BCDFGHJK",
          expires_in: 600,
          interval: 5,
        });
      const a = answers.shift() as { error?: string };
      return a.error ? json(a, 400) : json(a);
    }) as unknown as typeof fetch;
    return { f, bodies };
  }

  it("shows the code, waits the interval, slows down by 5 s when told", async () => {
    const { f, bodies } = server([
      { error: "authorization_pending" },
      { error: "slow_down" },
      { error: "authorization_pending" },
      { access_token: "roor_at_d", refresh_token: "roor_rt_d", expires_in: 3600 },
    ]);
    const waits: number[] = [];
    let clock = 0;
    const said: string[] = [];
    const t = await deviceLogin(D, {
      fetch: f,
      say: (l) => said.push(l),
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
      now: () => clock,
    });
    expect(t.access_token).toBe("roor_at_d");
    expect(waits).toEqual([5000, 5000, 10000, 10000]);
    expect(said.join("\n")).toContain("BCDF-GHJK");
    expect(bodies[0]!.get("client_id")).toBe("roor-cli");
    expect(bodies[1]!.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
    expect(bodies[1]!.get("device_code")).toBe("roor_dc_x");
  });

  it.each([
    ["access_denied", /chose Cancel/],
    ["expired_token", /expired/],
  ])("%s ends the wait", async (error, words) => {
    const { f } = server([{ error }]);
    await expect(deviceLogin(D, { fetch: f, say: () => {}, sleep: async () => {} })).rejects.toThrow(words);
  });

  it("stops polling when the code's time is up", async () => {
    const { f } = server(Array.from({ length: 500 }, () => ({ error: "authorization_pending" })));
    let clock = 0;
    await expect(
      deviceLogin(D, { fetch: f, say: () => {}, sleep: async (ms) => void (clock += ms), now: () => clock })
    ).rejects.toThrow(/expired/);
    expect(clock).toBeLessThanOrEqual(605_000);
  });
});

describe("token refresh", () => {
  const creds = (over: Partial<Credentials> = {}): Credentials => ({
    version: 1,
    mcp_url: D.resource,
    resource: D.resource,
    issuer: D.issuer,
    token_endpoint: D.token_endpoint,
    client_id: "roor-cli",
    access_token: "roor_at_old",
    refresh_token: "roor_rt_old",
    expires_at: Date.now() + 60_000, // under five minutes: refresh
    ...over,
  });

  it("refreshes when close to expiry and saves the rotated pair", async () => {
    const dir = await mkdtemp(join(tmpdir(), "roor-tok-"));
    await writeCredentials(dir, creds());
    let calls = 0;
    const f = (async () => {
      calls++;
      return json({ access_token: "roor_at_new", refresh_token: "roor_rt_new", expires_in: 3600 });
    }) as unknown as typeof fetch;
    const t = await Tokens.load(dir, f);
    expect(await t.access()).toBe("roor_at_new");
    expect((await readCredentials(dir))!.refresh_token).toBe("roor_rt_new");
    expect(await t.access()).toBe("roor_at_new");
    expect(calls).toBe(1);
  });

  it("two processes refreshing at once spend the refresh token once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "roor-tok-"));
    await writeCredentials(dir, creds());
    let calls = 0;
    const f = (async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return json({ access_token: `roor_at_${calls}`, refresh_token: `roor_rt_${calls}`, expires_in: 3600 });
    }) as unknown as typeof fetch;
    const [a, b] = await Promise.all([Tokens.load(dir, f), Tokens.load(dir, f)]);
    const got = await Promise.all([a.access(), b.access()]);
    expect(calls).toBe(1);
    expect(got[0]).toBe(got[1]);
  });

  it("a 401 renews even a token that looked fresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "roor-tok-"));
    await writeCredentials(dir, creds({ expires_at: Date.now() + 3600_000 }));
    const f = (async () => json({ access_token: "roor_at_2", refresh_token: "roor_rt_2", expires_in: 3600 })) as unknown as typeof fetch;
    const t = await Tokens.load(dir, f);
    expect(await t.access()).toBe("roor_at_old");
    await t.renew("roor_at_old");
    expect(await t.access()).toBe("roor_at_2");
  });

  it("a dead refresh token (invalid_grant) is exit 3 and the file goes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "roor-tok-"));
    await writeCredentials(dir, creds());
    const f = (async () => json({ error: "invalid_grant" }, 400)) as unknown as typeof fetch;
    const t = await Tokens.load(dir, f);
    const e = await t.access().catch((x) => x);
    expect(e).toBeInstanceOf(CliError);
    expect((e as CliError).exitCode).toBe(EXIT.SIGN_IN);
    expect(await readCredentials(dir)).toBeNull();
  });
});

describe("references", () => {
  it.each([
    ["https://example.com/a.png", { kind: "url", url: "https://example.com/a.png" }],
    ["asset:abc123def", { kind: "asset", id: "abc123def" }],
    ["take:abc123def", { kind: "take", id: "abc123def" }],
    ["take:abc123def#2", { kind: "take", id: "abc123def", index: 2 }],
    ["./kite.png", { kind: "path", path: "./kite.png" }],
    ["kite.png", { kind: "path", path: "kite.png" }],
    ["cmh1x2y3z4", { kind: "id", id: "cmh1x2y3z4" }],
    ["cmh1x2y3z4#1", { kind: "id", id: "cmh1x2y3z4", index: 1 }],
  ])("%s", (raw, want) => {
    expect(classifyRef(raw, false)).toEqual(want);
  });

  it("a file that exists wins over an id", () => {
    expect(classifyRef("cmh1x2y3z4", true)).toEqual({ kind: "path", path: "cmh1x2y3z4" });
  });

  it("nonsense is a usage error", () => {
    expect(() => classifyRef("a b", false)).toThrow(/Not a file/);
  });
});
