import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CliError, EXIT, exitForStatus, exitForStatuses, exitForToolCode } from "../src/exit.js";
import { writeCredentials } from "../src/credentials.js";
import { run, type Deps } from "../src/run.js";
import { ToolRefusal, type Tools } from "../src/session.js";

type Handler = (args: Record<string, unknown>) => Record<string, unknown>;

function take(over: Record<string, unknown> = {}) {
  return {
    id: "t1",
    kind: "image",
    status: "completed",
    credits: { charged: 40, refunded: 0 },
    balance_after: 960,
    outputs: [],
    studio_url: "https://studio.example/take/t1",
    error: null,
    ...over,
  };
}

async function harness(handlers: Record<string, Handler>, opts: { signedIn?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "roor-run-"));
  if (opts.signedIn !== false)
    await writeCredentials(dir, {
      version: 1,
      mcp_url: "https://mcp.example/mcp",
      resource: "https://mcp.example/mcp",
      issuer: "https://studio.example",
      token_endpoint: "https://studio.example/oauth/token",
      client_id: "roor-cli",
      access_token: "roor_at_x",
      refresh_token: "roor_rt_x",
      expires_at: Date.now() + 3600_000,
    });
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  let clock = 0;
  const tools: Tools = {
    async call(name, args) {
      calls.push({ name, args });
      const h = handlers[name];
      if (!h) throw new Error(`unexpected tool ${name}`);
      return { structured: h(args), text: "" };
    },
    async close() {},
  };
  const deps: Deps = {
    io: { out: (t) => out.push(t), err: (t) => err.push(t) },
    env: {},
    configDir: dir,
    fetch: (async () => new Response("")) as unknown as typeof fetch,
    connect: async () => {
      if (opts.signedIn === false) {
        const { signInNeeded } = await import("../src/exit.js");
        throw signInNeeded();
      }
      return tools;
    },
    openBrowser: async () => false,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
  return { dir, calls, out, err, deps, advance: (ms: number) => (clock += ms) };
}

const refuse = (code: string, message = "No.") => () => {
  throw new ToolRefusal({ code, message });
};

describe("exit code tables", () => {
  it("tool codes", () => {
    expect(exitForToolCode("insufficient_credits")).toBe(4);
    expect(exitForToolCode("allowance_exhausted")).toBe(4);
    expect(exitForToolCode("refused_by_policy")).toBe(5);
    expect(exitForToolCode("invalid_params")).toBe(2);
    expect(exitForToolCode("not_found")).toBe(1);
    expect(exitForToolCode("rate_limited")).toBe(1);
  });
  it("take statuses", () => {
    expect(exitForStatus("completed")).toBe(0);
    expect(exitForStatus("failed")).toBe(5);
    expect(exitForStatus("cancelled")).toBe(5);
    expect(exitForStatus("running")).toBe(6);
    expect(exitForStatuses(["completed", "running"])).toBe(6);
    expect(exitForStatuses(["running", "failed"])).toBe(5);
    expect(exitForStatuses(["completed", "completed"])).toBe(0);
  });
});

describe("run: exit codes end to end", () => {
  it("0: a finished picture, with its cost", async () => {
    const h = await harness({ generate_image: () => ({ takes: [take()], notes: [] }) });
    expect(await run(["image", "a red kite"], h.deps)).toBe(EXIT.OK);
    expect(h.out.join("\n")).toContain("✦40 charged · balance ✦960");
    expect(h.calls[0]!.args.request_id).toMatch(/^cli_/);
  });

  it("2: usage, before any call", async () => {
    const h = await harness({});
    expect(await run(["image"], h.deps)).toBe(EXIT.USAGE);
    expect(await run(["nope"], h.deps)).toBe(EXIT.USAGE);
    expect(h.calls).toEqual([]);
  });

  it("3: not signed in", async () => {
    const h = await harness({}, { signedIn: false });
    expect(await run(["models"], h.deps)).toBe(EXIT.SIGN_IN);
  });

  it("4: not enough credits, with the tool's words and JSON", async () => {
    const h = await harness({
      generate_image: () => {
        throw new ToolRefusal({ code: "insufficient_credits", message: "You need ✦40 and have ✦10.", top_up_url: "https://studio.example/wallet" });
      },
    });
    expect(await run(["image", "x", "--json"], h.deps)).toBe(EXIT.CREDITS);
    expect(JSON.parse(h.out.join("\n"))).toEqual({
      error: { code: "insufficient_credits", message: "You need ✦40 and have ✦10.", top_up_url: "https://studio.example/wallet" },
    });
    expect(h.err.join("\n")).toContain("Top up: https://studio.example/wallet");
  });

  it("5: refused by policy, and a failed take", async () => {
    const a = await harness({ generate_image: refuse("refused_by_policy") });
    expect(await run(["image", "x"], a.deps)).toBe(EXIT.TAKE_FAILED);
    const b = await harness({
      generate_video: () => take({ kind: "video", status: "failed", credits: { charged: 100, refunded: 100 }, error: { title: "It did not render", guidance: "Try again." } }),
    });
    expect(await run(["video", "x"], b.deps)).toBe(EXIT.TAKE_FAILED);
    expect(b.out.join("\n")).toContain("✦100 refunded");
  });

  it("6: timed out while the take still runs, and the id is printed", async () => {
    const h = await harness({
      generate_video: () => take({ kind: "video", status: "running" }),
      get_generation: () => {
        h.advance(50_000);
        return take({ kind: "video", status: "running", progress: 40 });
      },
    });
    expect(await run(["video", "x", "--timeout", "60"], h.deps)).toBe(EXIT.TIMED_OUT);
    expect(h.out.join("\n")).toContain("roor take t1 --wait");
  });

  it("--async prints the id and returns 0 at once", async () => {
    const h = await harness({ generate_video: () => take({ kind: "video", status: "queued" }) });
    expect(await run(["video", "x", "--async"], h.deps)).toBe(EXIT.OK);
    expect(h.out).toEqual(["t1"]);
    expect(h.calls.map((c) => c.name)).toEqual(["generate_video"]);
  });

  it("--dry-run prices and spends nothing; not enough is 4", async () => {
    const h = await harness({
      estimate_cost: (a) => ({ kind: a.kind, model: "m", credits: 120, balance: 50, enough: false, breakdown: [] }),
    });
    expect(await run(["video", "x", "--resolution", "1080p", "--dry-run"], h.deps)).toBe(EXIT.CREDITS);
    expect(h.calls).toEqual([{ name: "estimate_cost", args: { kind: "video", prompt: "x", resolution: "1080p" } }]);
  });

  it("roor cost audio speak … prices the audio plan", async () => {
    const h = await harness({ estimate_cost: () => ({ credits: 5, balance: 50, enough: true }) });
    expect(await run(["cost", "audio", "speak", "hello", "--voice", "v1"], h.deps)).toBe(EXIT.OK);
    expect(h.calls[0]!.args).toEqual({ kind: "audio", task: "speak", script: "hello", voices: [{ voice_id: "v1" }] });
  });

  it("--json prints the tool's structuredContent unchanged", async () => {
    const answer = { takes: [take()], notes: ["one note"] };
    const h = await harness({ generate_image: () => answer });
    expect(await run(["image", "x", "--json"], h.deps)).toBe(EXIT.OK);
    expect(JSON.parse(h.out.join("\n"))).toEqual(answer);
  });

  it("a default workspace is charged unless --workspace says otherwise", async () => {
    const h = await harness({ generate_image: () => ({ takes: [take()] }) });
    await writeFile(join(h.dir, "config.json"), JSON.stringify({ workspace_id: "ws_default" }));
    await run(["image", "x"], h.deps);
    await run(["image", "y", "--workspace", "ws_other"], h.deps);
    expect(h.calls.map((c) => c.args.workspace_id)).toEqual(["ws_default", "ws_other"]);
  });
});

describe("a killed and retried command does not charge twice", () => {
  it("the same command after a lost answer sends the same request_id", async () => {
    let n = 0;
    const h = await harness({
      generate_video: () => {
        n++;
        if (n <= 3) {
          // The answer is lost (the process was killed): simulate with a
          // network error the CLI gives up on after its own retries.
          throw new CliError("lost", EXIT.ERROR, "network");
        }
        return take({ kind: "video" });
      },
    });
    expect(await run(["video", "a kite", "--resolution", "720p"], h.deps)).toBe(EXIT.ERROR);
    const first = h.calls.map((c) => c.args.request_id);
    expect(new Set(first).size).toBe(1); // its own retries share the id
    expect(await run(["video", "a kite", "--resolution", "720p", "--timeout", "30"], h.deps)).toBe(EXIT.OK);
    expect(h.calls.at(-1)!.args.request_id).toBe(first[0]);
    expect(h.err.join("\n")).toContain("does not charge twice");
    // Done: the next run is a new request.
    await run(["video", "a kite", "--resolution", "720p"], h.deps);
    expect(h.calls.at(-1)!.args.request_id).not.toBe(first[0]);
  });

  it("a timed-out wait keeps the request for the next run", async () => {
    let status = "running";
    const h = await harness({
      generate_video: () => take({ kind: "video", status }),
      get_generation: () => {
        h.advance(100_000);
        return take({ kind: "video", status });
      },
    });
    expect(await run(["video", "x", "--timeout", "10"], h.deps)).toBe(EXIT.TIMED_OUT);
    status = "completed";
    expect(await run(["video", "x"], h.deps)).toBe(EXIT.OK);
    const ids = h.calls.filter((c) => c.name === "generate_video").map((c) => c.args.request_id);
    expect(ids[0]).toBe(ids[1]);
  });

  it("a refusal before anything started does not hold the request", async () => {
    let refuseIt = true;
    const h = await harness({
      generate_image: () => {
        if (refuseIt) throw new ToolRefusal({ code: "insufficient_credits", message: "low" });
        return { takes: [take()] };
      },
    });
    await run(["image", "x"], h.deps);
    refuseIt = false;
    await run(["image", "x"], h.deps);
    expect(h.err.join("\n")).not.toContain("does not charge twice");
    expect(await readdir(join(h.dir, "pending"))).toEqual([]);
  });

  it("a different command is a different request", async () => {
    const h = await harness({
      generate_video: () => {
        throw new CliError("lost", EXIT.ERROR, "network");
      },
    });
    await run(["video", "one"], h.deps);
    await run(["video", "two"], h.deps);
    const ids = new Set(h.calls.map((c) => c.args.request_id));
    expect(ids.size).toBe(2);
  });

  it("'still being started' is waited out with the same id, and the request is kept", async () => {
    let n = 0;
    const h = await harness({
      generate_video: () => {
        if (++n <= 2)
          throw new ToolRefusal({ code: "rate_limited", message: "This request is still being started.", retry_after_seconds: 5 });
        return take({ kind: "video" });
      },
    });
    expect(await run(["video", "x"], h.deps)).toBe(EXIT.OK);
    expect(new Set(h.calls.map((c) => c.args.request_id)).size).toBe(1);
    expect(n).toBe(3);
  });

  it("an answer cut off mid-way keeps the request for the next run", async () => {
    let fail = true;
    const h = await harness({
      generate_video: () => {
        if (fail) throw new CliError("terminated", EXIT.ERROR, "error");
        return take({ kind: "video" });
      },
    });
    expect(await run(["video", "x"], h.deps)).toBe(EXIT.ERROR);
    fail = false;
    expect(await run(["video", "x"], h.deps)).toBe(EXIT.OK);
    const ids = h.calls.map((c) => c.args.request_id);
    expect(ids[0]).toBe(ids.at(-1));
  });

  it("request_conflict keeps the request (something started under that id)", async () => {
    const h = await harness({ generate_video: refuse("request_conflict") });
    await run(["video", "x"], h.deps);
    expect((await readdir(join(h.dir, "pending"))).filter((n) => n.endsWith(".json"))).toHaveLength(1);
  });

  it("two of the same command running at once are two requests", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const h = await harness({ generate_image: () => ({ takes: [take({ id: `t${++calls}` })] }) });
    const slow = { ...h.deps, connect: async () => { await gate; return h.deps.connect(); } };
    const a = run(["image", "logo"], slow);
    await new Promise((r) => setTimeout(r, 30));
    const b = run(["image", "logo"], h.deps);
    await b;
    release();
    await a;
    expect(new Set(h.calls.map((c) => c.args.request_id)).size).toBe(2);
  });

  it("--request-id is used as given", async () => {
    const h = await harness({ generate_image: () => ({ takes: [take()] }) });
    await run(["image", "x", "--request-id", "mine-1"], h.deps);
    expect(h.calls[0]!.args.request_id).toBe("mine-1");
  });

  it("several files: each uploaded once, all remembered for the retry", async () => {
    let n = 0;
    const h = await harness({
      create_upload: () => ({ upload_url: "https://up.example/x", method: "PUT", headers: {}, key: `k${++n}` }),
      complete_upload: (a) => ({ asset: { id: `asset_${a.key}` } }),
      generate_image: () => {
        throw new CliError("lost", EXIT.ERROR, "network");
      },
    });
    const files = ["a.png", "b.png", "c.png"].map((f) => join(h.dir, f));
    for (const f of files) await writeFile(f, f);
    const args = ["image", "x", ...files.flatMap((f) => ["--ref", f]), "--ref", files[0]!];
    await run(args, h.deps);
    expect(h.calls.filter((c) => c.name === "create_upload")).toHaveLength(3);
    await run(args, h.deps);
    expect(h.calls.filter((c) => c.name === "create_upload")).toHaveLength(3);
  });

  it("a missing file is a usage error before anything is uploaded", async () => {
    const h = await harness({});
    const f = join(h.dir, "real.png");
    await writeFile(f, "x");
    expect(await run(["image", "x", "--ref", f, "--ref", join(h.dir, "typo.png")], h.deps)).toBe(EXIT.USAGE);
    expect(h.calls).toEqual([]);
  });

  it("uploads made by the first run are reused, not repeated", async () => {
    let n = 0;
    const h = await harness({
      create_upload: () => ({ upload_url: "https://up.example/x", method: "PUT", headers: {}, key: `k${++n}` }),
      complete_upload: (a) => ({ asset: { id: `asset_${a.key}` } }),
      generate_image: () => {
        throw new CliError("lost", EXIT.ERROR, "network");
      },
    });
    const file = join(h.dir, "kite.png");
    await writeFile(file, "png bytes");
    await run(["image", "x", "--ref", file], h.deps);
    await run(["image", "x", "--ref", file], h.deps);
    expect(h.calls.filter((c) => c.name === "create_upload")).toHaveLength(1);
    const refs = h.calls.filter((c) => c.name === "generate_image").map((c) => JSON.stringify(c.args.references));
    expect(new Set(refs)).toEqual(new Set([JSON.stringify([{ asset_id: "asset_k1" }])]));
  });
});

describe("waiting", () => {
  it("a blip while waiting is waited out", async () => {
    let n = 0;
    const h = await harness({
      generate_video: () => take({ kind: "video", status: "running" }),
      get_generation: () => {
        if (++n === 1) throw new CliError("lost", EXIT.ERROR, "network");
        return take({ kind: "video" });
      },
    });
    expect(await run(["video", "x"], h.deps)).toBe(EXIT.OK);
  });

  it("roor out of reach while waiting: the take is printed and the exit is 6", async () => {
    const h = await harness({
      generate_video: () => take({ kind: "video", status: "running" }),
      get_generation: () => {
        throw new CliError("lost", EXIT.ERROR, "network");
      },
    });
    expect(await run(["video", "x", "--json"], h.deps)).toBe(EXIT.TIMED_OUT);
    expect(JSON.parse(h.out.join("\n")).id).toBe("t1");
  });
});

describe("take, cancel, upload, logout", () => {
  it("--json never prints plain words on stdout", async () => {
    const h = await harness({ list_workspaces: () => ({ workspaces: [{ id: "w1", name: "Team" }] }) });
    await run(["workspace", "use", "w1", "--json"], h.deps);
    await run(["workspace", "clear", "--json"], h.deps);
    for (const o of h.out) expect(() => JSON.parse(o)).not.toThrow();
  });

  it("take --wait follows to the end", async () => {
    let polls = 0;
    const h = await harness({
      get_generation: (a) => take({ status: a.wait_seconds === undefined ? "running" : ++polls < 2 ? "running" : "completed" }),
    });
    expect(await run(["take", "t1", "--wait"], h.deps)).toBe(EXIT.OK);
    expect(polls).toBe(2);
  });

  it("take of a failed take is 5, a running one is 0 without --wait", async () => {
    const a = await harness({ get_generation: () => take({ status: "failed" }) });
    expect(await run(["take", "t1"], a.deps)).toBe(EXIT.TAKE_FAILED);
    const b = await harness({ get_generation: () => take({ status: "running" }) });
    expect(await run(["take", "t1"], b.deps)).toBe(EXIT.OK);
  });

  it("cancel that cannot is 1 with the tool's words", async () => {
    const h = await harness({ cancel_generation: refuse("not_cancellable", "It already finished.") });
    expect(await run(["cancel", "t1"], h.deps)).toBe(EXIT.ERROR);
    expect(h.err).toContain("It already finished.");
  });

  it("logout when signed out says so", async () => {
    const h = await harness({}, { signedIn: false });
    expect(await run(["logout"], h.deps)).toBe(EXIT.OK);
    expect(h.out).toEqual(["Not signed in."]);
  });

  it("logout revokes, then deletes the file", async () => {
    const h = await harness({});
    const posted: string[] = [];
    h.deps.fetch = (async (url: string, init: RequestInit) => {
      posted.push(`${url} ${init.body}`);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const { writeCredentials: w } = await import("../src/credentials.js");
    await w(h.dir, {
      version: 1,
      mcp_url: "https://mcp.example/mcp",
      resource: "https://mcp.example/mcp",
      issuer: "https://studio.example",
      token_endpoint: "https://studio.example/oauth/token",
      revocation_endpoint: "https://studio.example/oauth/revoke",
      client_id: "roor-cli",
      access_token: "roor_at_x",
      refresh_token: "roor_rt_x",
      expires_at: Date.now() + 3600_000,
    });
    expect(await run(["logout"], h.deps)).toBe(EXIT.OK);
    expect(posted[0]).toContain("https://studio.example/oauth/revoke");
    expect(posted[0]).toContain("token=roor_rt_x");
    await expect(readFile(join(h.dir, "credentials.json"))).rejects.toThrow();
  });

  it("no output ever carries a token", async () => {
    const h = await harness({ get_account: () => ({ display_name: "Kite", email: null, balance: { credits: 5 }, workspaces: 0 }) });
    await run(["whoami"], h.deps);
    await run(["whoami", "--json"], h.deps);
    expect([...h.out, ...h.err].join("\n")).not.toMatch(/roor_(at|rt)_/);
  });
});
