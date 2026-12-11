import { readFile } from "node:fs/promises";
import {
  TAKE_FLAGS,
  int,
  noPositionals,
  one,
  oneOf,
  parse,
  str,
  type Values,
} from "./args.js";
import {
  mcpUrl as resolveMcpUrl,
  readSettings,
  writeSettings,
} from "./config.js";
import {
  deleteCredentials,
  lockCredentials,
  readCredentials,
  writeCredentials,
} from "./credentials.js";
import { discover } from "./discovery.js";
import {
  CliError,
  EXIT,
  exitForStatus,
  exitForStatuses,
  usage,
  type ExitCode,
} from "./exit.js";
import { HELP, MAIN_HELP } from "./help.js";
import type { Fetch } from "./http.js";
import { Journal, hasPending, intentKey } from "./journal.js";
import * as M from "./mapping.js";
import {
  deviceLogin,
  loopbackLogin,
  revokeTokens,
  toCredentials,
} from "./oauth.js";
import {
  classifyRef,
  fileExists,
  memoKey,
  mimeOf,
  resolveRef,
  uploadFile,
  type RefMemo,
  type ToolRef,
} from "./refs.js";
import { ToolRefusal, isTransient, type ToolResult, type Tools } from "./session.js";
import {
  costLine,
  credits,
  downloadTake,
  isDone,
  outputDir,
  sizeText,
  statusLine,
  waitForTakes,
  type Take,
} from "./takes.js";
import { VERSION } from "./version.js";

export interface Io {
  /** stdout: results (JSON with --json). */
  out(text: string): void;
  /** stderr: progress and messages for the person. */
  err(text: string): void;
}

export interface Deps {
  io: Io;
  env: Record<string, string | undefined>;
  configDir: string;
  fetch: Fetch;
  /** Sign in with the saved credentials and open the MCP session. */
  connect(): Promise<Tools>;
  openBrowser(url: string): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

interface Ctx extends Deps {
  json: boolean;
  say(line: string): void;
  tools(): Promise<Tools>;
}

const DEFAULT_TIMEOUT_S = 600;

/**
 * Retries with the same arguments (so the same request_id): twice more
 * on a lost or broken answer, and for up to three minutes when roor says
 * "ask again in N seconds" (a request still being started, or a full
 * bucket). A request still being started may already have charged, so
 * giving up there would invite a second charge on the next run.
 */
async function callRetrying(
  ctx: Ctx,
  name: string,
  args: Record<string, unknown>,
  timeoutMs?: number
): Promise<ToolResult> {
  const tools = await ctx.tools();
  let lost = 0;
  let waited = 0;
  for (;;) {
    try {
      return await tools.call(name, args, { timeoutMs });
    } catch (e) {
      const after = retryAfterSeconds(e);
      if (after !== undefined && waited + after <= 180) {
        ctx.say(`roor asked to try again in ${after} s; waiting…`);
        waited += after;
        await ctx.sleep(after * 1000);
        continue;
      }
      if (++lost >= 3 || !isTransient(e)) throw e;
      ctx.say("roor did not answer; trying again with the same request…");
      await ctx.sleep(lost * 2000);
    }
  }
}

function retryAfterSeconds(e: unknown): number | undefined {
  if (!(e instanceof ToolRefusal) || e.code !== "rate_limited") return undefined;
  const s = Number(e.structured.retry_after_seconds);
  return Number.isFinite(s) && s > 0 ? Math.min(60, Math.ceil(s)) : undefined;
}

/**
 * Whether a failed spending call certainly started nothing, so the next
 * run may be a new request. Only roor's own refusals say so, and not all
 * of them: "unavailable" may follow a start, "rate_limited" can mean the
 * request is still being started, and "request_conflict" means something
 * already started under this id. A local usage mistake (before anything
 * was sent) also starts nothing. Everything else (a lost answer, a
 * network or sign-in failure) keeps the request for the next run.
 */
function startedNothing(e: unknown): boolean {
  if (e instanceof ToolRefusal)
    return !["unavailable", "rate_limited", "request_conflict"].includes(e.code);
  return e instanceof CliError && e.exitCode === EXIT.USAGE;
}

function printJson(ctx: Ctx, v: unknown) {
  ctx.io.out(JSON.stringify(v, null, 2));
}

// ── references inside a plan ─────────────────────────────────────────

type Walker = (v: Record<string, unknown>) => Promise<unknown> | unknown;

async function walk(v: unknown, at: Walker): Promise<unknown> {
  // One at a time: uploads in parallel would race on the journal and
  // upload the same file twice.
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (const x of v) out.push(await walk(x, at));
    return out;
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if ("$ref" in o || "$voice" in o || "$file" in o) return at(o);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = await walk(x, at);
    return out;
  }
  return v;
}

/** The plan with each typed reference replaced by its identity. */
async function intentOf(args: Record<string, unknown>): Promise<unknown> {
  return walk(args, async (o) => {
    const raw = String(o.$ref ?? o.$voice ?? o.$file);
    const input = classifyRef(raw, await fileExists(raw));
    return { ...o, $ref: undefined, $voice: undefined, $file: undefined, is: await memoKey(raw, input).catch(() => raw) };
  });
}

/** Every local file the plan names exists and is a kind roor takes. */
async function checkFiles(args: Record<string, unknown>): Promise<void> {
  await walk(args, async (o) => {
    if (typeof o.$file === "string") {
      if (!(await fileExists(o.$file))) throw usage(`No such file: ${o.$file}`);
      return o;
    }
    const raw = String(o.$ref ?? o.$voice);
    const input = classifyRef(raw, await fileExists(raw));
    if (input.kind === "path") {
      if (!(await fileExists(input.path))) throw usage(`No such file: ${input.path}`);
      if (!mimeOf(input.path))
        throw usage(`roor cannot tell what kind of file ${input.path} is. Use a picture, video, audio or 3D file.`);
    }
    return o;
  });
}

async function resolvePlan(
  ctx: Ctx,
  args: Record<string, unknown>,
  memo: RefMemo,
  remember: (key: string, ref: ToolRef) => Promise<void>
): Promise<Record<string, unknown>> {
  await checkFiles(args);
  const tools = await ctx.tools();
  const say = (l: string) => ctx.say(l);
  return (await walk(args, async (o) => {
    if (typeof o.$file === "string") {
      try {
        return await readFile(o.$file, "utf8");
      } catch {
        throw usage(`Cannot read ${o.$file}.`);
      }
    }
    const raw = String(o.$ref ?? o.$voice);
    const ref = await resolveRef(tools, raw, memo, remember, say, ctx.fetch);
    const { $ref: _r, $voice, ...rest } = o;
    if ($voice !== undefined) {
      if ("asset_id" in ref) return { asset_id: ref.asset_id };
      // A take as a voice sample: its file.
      const t = (await tools.call("get_generation", { id: ref.generation_id }))
        .structured as unknown as Take;
      const out = t.outputs[ref.index ?? 0];
      if (!out) throw usage(`Take ${ref.generation_id} has no file to use as a voice.`);
      return { asset_id: out.asset_id };
    }
    return { ...ref, ...rest };
  })) as Record<string, unknown>;
}

// ── making a take ────────────────────────────────────────────────────

function timeoutOf(v: Values): number {
  return (int(v, "timeout", 1, 7 * 24 * 3600) ?? DEFAULT_TIMEOUT_S) * 1000;
}

async function applyDefaultWorkspace(ctx: Ctx, cmd: M.Command, plan: M.Plan) {
  if (!("workspace" in cmd.specs) || plan.args.workspace_id) return;
  const s = await readSettings(ctx.configDir);
  if (s.workspace_id) plan.args.workspace_id = s.workspace_id;
}

async function estimate(ctx: Ctx, plan: M.Plan): Promise<ExitCode> {
  const memo: RefMemo = {};
  const est = M.toEstimate(plan);
  // The price does not depend on the words; estimate_cost reads at most
  // 5,000 characters of them.
  if (typeof est.prompt === "string") est.prompt = est.prompt.slice(0, 5000);
  const args = await resolvePlan(ctx, est, memo, async () => {});
  const r = await callRetrying(ctx, "estimate_cost", args);
  const e = r.structured as {
    credits: number;
    likely_credits?: number | null;
    settles?: boolean;
    breakdown?: string[];
    balance: number;
    enough: boolean;
    model?: string;
    wallet?: string;
  };
  if (ctx.json) printJson(ctx, r.structured);
  else {
    const likely =
      e.settles && typeof e.likely_credits === "number"
        ? ` (likely ${credits(e.likely_credits)}; settled on what is used)`
        : "";
    ctx.io.out(`${credits(e.credits)}${likely} on ${e.model ?? "the default model"}`);
    for (const b of e.breakdown ?? []) ctx.io.out(`  ${b}`);
    ctx.io.out(
      `Balance ${credits(e.balance)}${e.wallet ? ` (${e.wallet})` : ""}${e.enough ? "" : " · not enough"}`
    );
  }
  return e.enough ? EXIT.OK : EXIT.CREDITS;
}

async function make(ctx: Ctx, cmd: M.Command, argv: string[]): Promise<ExitCode> {
  const { values: v, positionals } = parse(argv, cmd.specs);
  const plan = cmd.build(v, positionals);
  await applyDefaultWorkspace(ctx, cmd, plan);
  const timeoutMs = timeoutOf(v);
  if (v["dry-run"]) return estimate(ctx, plan);
  const out = str(v, "output");
  if (v.async && out) throw usage("Use --async or -o, not both.");
  const dir = out ? await outputDir(out) : undefined;

  // One request_id per command, kept across its own retries and across
  // a killed run of the same command (journal.ts).
  const given = str(v, "request-id");
  let journal: Journal | undefined;
  let memo: RefMemo = {};
  let requestId: string;
  if (given) {
    if (given.length > 64) throw usage("--request-id is at most 64 characters.");
    requestId = given;
  } else {
    const creds = await readCredentials(ctx.configDir);
    journal = new Journal(
      ctx.configDir,
      intentKey({
        mcp: creds?.mcp_url ?? "",
        tool: plan.tool,
        args: await intentOf(plan.args),
      }),
      ctx.now
    );
    const { entry, resumed, busy } = await journal.open();
    requestId = entry.request_id;
    memo = entry.refs;
    if (resumed)
      ctx.say(
        "The same command was stopped before it finished: sending the same request again, so roor does not charge twice."
      );
    if (busy)
      ctx.say("The same command is running in another window; this one is a new take.");
    await journal.save();
  }
  try {
    return await makeWith(ctx, plan, v, requestId, memo, journal, timeoutMs, dir);
  } finally {
    await journal?.release();
  }
}

async function makeWith(
  ctx: Ctx,
  plan: M.Plan,
  v: Values,
  requestId: string,
  memo: RefMemo,
  journal: Journal | undefined,
  timeoutMs: number,
  dir: string | undefined
): Promise<ExitCode> {
  let r: ToolResult;
  try {
    const args = await resolvePlan(ctx, plan.args, memo, async (k, ref) => {
      await journal?.remember(k, ref);
    });
    r = await callRetrying(
      ctx,
      plan.tool,
      { ...args, request_id: requestId },
      180_000
    );
  } catch (e) {
    // Refused before anything started: nothing was charged, so the next
    // run is a new request. Anything else keeps the entry: a take may
    // have started, and the next run must find it, not pay again.
    if (startedNothing(e)) await journal?.close();
    else if (journal && e instanceof ToolRefusal && e.code === "unavailable")
      ctx.say(
        "If this keeps happening, check roor takes; to start over as a new take, add --request-id <any new id>."
      );
    throw e;
  }
  const started = r.structured as Record<string, unknown>;
  let takes: Take[] = plan.many
    ? ((started.takes as Take[]) ?? [])
    : [started as unknown as Take];
  const notes = (started.notes as string[] | undefined) ?? [];
  if (!ctx.json) for (const n of notes) ctx.say(n);
  if (!ctx.json && r.text && /request_id|charges nothing|nothing new was charged/i.test(r.text))
    ctx.say(r.text.split("\n")[0]!);

  if (v.async) {
    await journal?.close();
    if (ctx.json) printJson(ctx, started);
    else {
      for (const t of takes) ctx.io.out(t.id);
      for (const t of takes) ctx.say(`${statusLine(t)} · follow it with: roor take ${t.id} --wait`);
    }
    return EXIT.OK;
  }

  for (const t of takes) if (!isDone(t)) ctx.say(statusLine(t));
  takes = await waitForTakes(await ctx.tools(), takes, {
    timeoutMs,
    say: (l) => ctx.say(l),
    now: ctx.now,
    sleep: ctx.sleep,
  });
  return finish(ctx, takes, plan.many ? { takes, notes } : takes[0], dir, journal);
}

/** Report finished (or still running) takes, save files, pick the exit. */
async function finish(
  ctx: Ctx,
  takes: Take[],
  structured: unknown,
  dir: string | undefined,
  journal?: Journal
): Promise<ExitCode> {
  const code = exitForStatuses(takes.map((t) => t.status));
  if (code !== EXIT.TIMED_OUT) await journal?.close();
  const tools = await ctx.tools();
  const saved: string[] = [];
  for (const t of takes) {
    if (t.status === "completed" && dir)
      for (const s of await downloadTake(tools, t, dir, ctx.fetch)) {
        saved.push(s.path);
        ctx.say(`Saved ${s.path} (${sizeText(s.bytes)})`);
      }
  }
  if (ctx.json) printJson(ctx, structured);
  else
    for (const t of takes) {
      ctx.io.out(`${t.status === "completed" ? "Done" : t.status === "failed" || t.status === "cancelled" ? "Not made" : "Still running"}: take ${t.id} · ${costLine(t)}`);
      if (t.error) ctx.io.out(`  ${t.error.title}. ${t.error.guidance}`);
      if (t.status === "completed" && !dir)
        for (const o of t.outputs) if (o.download_url) ctx.io.out(`  ${o.download_url}`);
      if (t.studio_url) ctx.io.out(`  In the studio: ${t.studio_url}`);
      if (!isDone(t))
        ctx.io.out(`  Still running when the wait ended. Pick it up with: roor take ${t.id} --wait${dir ? ` -o ${dir}` : ""}`);
    }
  if (ctx.json && saved.length) ctx.say(`Saved: ${saved.join(", ")}`);
  return code;
}

// ── sign-in ──────────────────────────────────────────────────────────

async function login(ctx: Ctx, argv: string[]): Promise<ExitCode> {
  const { values: v, positionals } = parse(argv, {
    device: { type: "boolean" },
    "no-browser": { type: "boolean" },
  });
  noPositionals(positionals);
  const url = resolveMcpUrl(ctx.env);
  const d = await discover(url, ctx.fetch);
  const say = (l: string) => ctx.say(l);
  const t = v.device
    ? await deviceLogin(d, { fetch: ctx.fetch, say, sleep: ctx.sleep, now: ctx.now })
    : await loopbackLogin(d, {
        fetch: ctx.fetch,
        say,
        openBrowser: v["no-browser"] ? undefined : ctx.openBrowser,
      });
  const old = await readCredentials(ctx.configDir);
  if (old && (await hasPending(ctx.configDir)))
    ctx.say(
      "A command that was stopped may already have started a take. After signing in again, a rerun cannot recognise it: check roor takes before running it again."
    );
  await lockCredentials(ctx.configDir, () =>
    writeCredentials(ctx.configDir, toCredentials(d, t, ctx.now()))
  );
  // The earlier sign-in on this computer is replaced: end it at roor too.
  if (old) await revokeTokens(old, ctx.fetch).catch(() => false);
  const acct = (await callRetrying(ctx, "get_account", {})).structured as {
    display_name: string;
    email: string | null;
    balance: { credits: number };
  };
  if (ctx.json) printJson(ctx, acct);
  else
    ctx.io.out(
      `Signed in as ${acct.display_name}${acct.email ? ` (${acct.email})` : ""} · balance ${credits(acct.balance.credits)}`
    );
  return EXIT.OK;
}

async function logout(ctx: Ctx, argv: string[]): Promise<ExitCode> {
  const { positionals } = parse(argv, {});
  noPositionals(positionals);
  const c = await readCredentials(ctx.configDir);
  if (!c) {
    if (ctx.json) printJson(ctx, { signed_out: true, was_signed_in: false });
    else ctx.io.out("Not signed in.");
    return EXIT.OK;
  }
  let revoked = false;
  try {
    revoked = await revokeTokens(c, ctx.fetch);
  } catch {
    revoked = false;
  }
  // Under the lock, so a refresh running at this moment cannot write the
  // file back.
  await lockCredentials(ctx.configDir, () => deleteCredentials(ctx.configDir));
  if (!revoked) {
    const message =
      "Signed out on this computer, but roor could not be reached to end the connection. End it in Settings > Connected apps.";
    if (ctx.json) printJson(ctx, { error: { code: "network", message } });
    ctx.io.err(message);
    return EXIT.ERROR;
  }
  if (ctx.json) printJson(ctx, { signed_out: true });
  else ctx.io.out("Signed out. This computer's connection to roor has ended.");
  return EXIT.OK;
}

// ── reading ──────────────────────────────────────────────────────────

async function simple(
  ctx: Ctx,
  tool: string,
  args: Record<string, unknown>,
  human: (s: Record<string, unknown>) => string[]
): Promise<ExitCode> {
  const r = await callRetrying(ctx, tool, args);
  if (ctx.json) printJson(ctx, r.structured);
  else for (const l of human(r.structured)) ctx.io.out(l);
  return EXIT.OK;
}

function table(rows: string[][]): string[] {
  if (!rows.length) return [];
  const widths = rows[0]!.map((_, i) =>
    Math.min(60, Math.max(...rows.map((r) => (r[i] ?? "").length)))
  );
  return rows.map((r) =>
    r
      .map((c, i) => (i === r.length - 1 ? c : c.slice(0, 60).padEnd(widths[i]!)))
      .join("  ")
      .trimEnd()
  );
}

const short = (s: string | null | undefined, n = 48) =>
  !s ? "" : s.length > n ? s.slice(0, n - 1) + "…" : s;

const KINDS = ["image", "video", "audio", "3d", "upscale"] as const;
const TAKE_KINDS = ["image", "video", "audio", "3d"] as const;
const STATUSES = ["queued", "running", "completed", "failed", "cancelled"] as const;

async function whoami(ctx: Ctx, argv: string[]) {
  noPositionals(parse(argv, {}).positionals);
  const s = await readSettings(ctx.configDir);
  const c = await readCredentials(ctx.configDir);
  return simple(ctx, "get_account", {}, (a) => {
    const acct = a as { display_name: string; email: string | null; balance: { credits: number }; workspaces: number };
    return [
      `${acct.display_name}${acct.email ? ` (${acct.email})` : ""}`,
      `Balance ${credits(acct.balance.credits)}`,
      `Default wallet: ${s.workspace_id ? `workspace ${s.workspace_name ?? s.workspace_id}` : "your own"}`,
      `roor server: ${c?.mcp_url ?? resolveMcpUrl(ctx.env)}`,
    ];
  });
}

async function models(ctx: Ctx, argv: string[]) {
  const { values: v, positionals } = parse(argv, { kind: { type: "string" } });
  noPositionals(positionals);
  const kind = oneOf(v, "kind", KINDS);
  return simple(ctx, "list_models", kind ? { kind } : {}, (s) => {
    const ms = (s.models as { id: string; name: string; kind: string; recommended: boolean; from_price: number | null }[]) ?? [];
    return [
      ...table([
        ["ID", "NAME", "KIND", "FROM"],
        ...ms.map((m) => [
          m.id,
          m.name + (m.recommended ? " *" : ""),
          m.kind,
          m.from_price == null ? "" : credits(m.from_price),
        ]),
      ]),
      "* recommended. Details: roor model <id>",
    ];
  });
}

async function model(ctx: Ctx, argv: string[]) {
  const id = one(parse(argv, {}).positionals, "model id")!;
  return simple(ctx, "get_model", { id }, (m) => {
    const lines = [`${m.name} (${m.id}) · ${m.kind}`];
    if (m.description) lines.push(String(m.description));
    const list = (k: string, label: string) => {
      const x = m[k];
      if (Array.isArray(x) && x.length) lines.push(`${label}: ${x.join(", ")}`);
    };
    list("sizes", "Sizes");
    list("resolutions", "Resolutions");
    list("aspect_ratios", "Shapes");
    const sec = m.seconds as { min: number; max: number; stops: number[] } | null;
    if (sec) lines.push(`Length: ${sec.stops?.length ? sec.stops.join(", ") : `${sec.min} to ${sec.max}`} s${m.auto_length ? " or auto" : ""}`);
    if (m.start_frame) lines.push(`Start frame: yes${m.end_frame ? " · End frame: yes" : ""}`);
    const prices = (m.prices as { tier: string; credits: number; unit: string }[]) ?? [];
    if (prices.length) {
      lines.push("Prices:");
      for (const p of prices) lines.push(`  ${p.tier}: ${credits(p.credits)} ${p.unit}`);
    }
    for (const n of (m.notes as string[]) ?? []) lines.push(`Note: ${n}`);
    return lines;
  });
}

async function voices(ctx: Ctx, argv: string[]) {
  noPositionals(parse(argv, {}).positionals);
  return simple(ctx, "list_voices", {}, (s) => {
    const vs = (s.voices as { id: string; name: string; description: string | null; kind: string }[]) ?? [];
    if (!vs.length) return ["No voices yet. Add one in the studio's Audio page."];
    return table([
      ["ID", "NAME", "KIND", "ABOUT"],
      ...vs.map((x) => [x.id, x.name, x.kind, short(x.description, 60)]),
    ]);
  });
}

async function takesCmd(ctx: Ctx, argv: string[]) {
  const { values: v, positionals } = parse(argv, {
    kind: { type: "string" },
    status: { type: "string" },
    limit: { type: "string" },
    cursor: { type: "string" },
  });
  noPositionals(positionals);
  const args = Object.fromEntries(
    Object.entries({
      kind: oneOf(v, "kind", TAKE_KINDS),
      status: oneOf(v, "status", STATUSES),
      limit: int(v, "limit", 1, 50),
      cursor: str(v, "cursor"),
    }).filter(([, x]) => x !== undefined)
  );
  return simple(ctx, "list_generations", args, (s) => {
    const ts = (s.takes as Take[]) ?? [];
    const lines = table([
      ["ID", "KIND", "STATUS", "CREDITS", "CREATED", "PROMPT"],
      ...ts.map((t) => [
        t.id,
        t.kind,
        t.status,
        credits((t.credits?.charged ?? 0) - (t.credits?.refunded ?? 0)),
        (t.created_at ?? "").slice(0, 16).replace("T", " "),
        short(t.prompt),
      ]),
    ]);
    if (s.next_cursor) lines.push(`More: roor takes --cursor ${s.next_cursor}`);
    return ts.length ? lines : ["No takes yet."];
  });
}

async function takeCmd(ctx: Ctx, argv: string[]): Promise<ExitCode> {
  const { values: v, positionals } = parse(argv, {
    wait: { type: "boolean" },
    output: TAKE_FLAGS.output!,
    timeout: TAKE_FLAGS.timeout!,
  });
  const id = one(positionals, "take id")!.replace(/^take:/, "");
  const out = str(v, "output");
  const dir = out ? await outputDir(out) : undefined;
  const r = await callRetrying(ctx, "get_generation", { id });
  let t = r.structured as unknown as Take;
  if ((v.wait || dir) && !isDone(t)) {
    ctx.say(statusLine(t));
    [t] = await waitForTakes(await ctx.tools(), [t], {
      timeoutMs: timeoutOf(v),
      say: (l) => ctx.say(l),
      now: ctx.now,
      sleep: ctx.sleep,
    }) as [Take];
  }
  if (v.wait || dir) return finish(ctx, [t], t, dir);
  if (ctx.json) printJson(ctx, t);
  else {
    ctx.io.out(`${statusLine(t)} · ${costLine(t)}`);
    if (t.prompt) ctx.io.out(`  ${short(t.prompt, 200)}`);
    if (t.error) ctx.io.out(`  ${t.error.title}. ${t.error.guidance}`);
    for (const o of t.outputs) if (o.download_url) ctx.io.out(`  ${o.download_url}`);
    if (t.studio_url) ctx.io.out(`  In the studio: ${t.studio_url}`);
  }
  const code = exitForStatus(t.status);
  return code === EXIT.TIMED_OUT ? EXIT.OK : code;
}

async function cancel(ctx: Ctx, argv: string[]) {
  const id = one(parse(argv, {}).positionals, "take id")!.replace(/^take:/, "");
  return simple(ctx, "cancel_generation", { id }, (t) => [
    `${statusLine(t as unknown as Take)} · ${costLine(t as unknown as Take)}`,
  ]);
}

async function upload(ctx: Ctx, argv: string[]): Promise<ExitCode> {
  const { positionals } = parse(argv, {});
  if (!positionals.length) throw usage("Give one or more files: roor upload ./a.png");
  const tools = await ctx.tools();
  const assets = [];
  for (const p of positionals) {
    ctx.say(`Uploading ${p}…`);
    const a = await uploadFile(tools, p, ctx.fetch);
    assets.push(a);
    if (!ctx.json) ctx.io.out(`${a.id}  ${a.name ?? p}`);
  }
  if (ctx.json) printJson(ctx, { assets });
  return EXIT.OK;
}

async function assets(ctx: Ctx, argv: string[]) {
  const { values: v, positionals } = parse(argv, {
    kind: { type: "string" },
    limit: { type: "string" },
    cursor: { type: "string" },
  });
  noPositionals(positionals);
  const args = Object.fromEntries(
    Object.entries({
      kind: oneOf(v, "kind", TAKE_KINDS),
      limit: int(v, "limit", 1, 50),
      cursor: str(v, "cursor"),
    }).filter(([, x]) => x !== undefined)
  );
  return simple(ctx, "list_assets", args, (s) => {
    const as = (s.assets as { id: string; kind: string; name: string; bytes: number; created_at: string }[]) ?? [];
    const lines = table([
      ["ID", "KIND", "SIZE", "ADDED", "NAME"],
      ...as.map((a) => [a.id, a.kind, sizeText(a.bytes), a.created_at.slice(0, 10), short(a.name)]),
    ]);
    if (s.next_cursor) lines.push(`More: roor assets --cursor ${s.next_cursor}`);
    return as.length ? lines : ["Your library is empty."];
  });
}

async function workspace(ctx: Ctx, argv: string[]): Promise<ExitCode> {
  const { positionals } = parse(argv, {});
  const [sub, id, ...rest] = positionals;
  if (rest.length) throw usage(`Unexpected: ${rest.join(" ")}`);
  const settings = await readSettings(ctx.configDir);
  if (!sub || sub === "list") {
    return simple(ctx, "list_workspaces", {}, (s) => {
      const ws = (s.workspaces as { id: string; name: string; role: string; balance: number | null }[]) ?? [];
      if (!ws.length) return ["You are not in any workspace."];
      return table([
        ["", "ID", "NAME", "ROLE", "BALANCE"],
        ...ws.map((w) => [
          w.id === settings.workspace_id ? "*" : "",
          w.id,
          w.name,
          w.role,
          w.balance == null ? "" : credits(w.balance),
        ]),
      ]);
    });
  }
  if (sub === "use") {
    if (!id) throw usage("Give the workspace id: roor workspace use <id>");
    const r = await callRetrying(ctx, "list_workspaces", {});
    const ws = (r.structured.workspaces as { id: string; name: string }[]) ?? [];
    const w = ws.find((x) => x.id === id);
    if (!w) throw new CliError(`You are not in a workspace with id ${id}. See: roor workspace list`, EXIT.ERROR, "not_found");
    await writeSettings(ctx.configDir, { ...settings, workspace_id: w.id, workspace_name: w.name });
    if (ctx.json) printJson(ctx, { workspace_id: w.id, workspace_name: w.name });
    else ctx.io.out(`Takes now charge ${w.name}'s wallet. Back to your own: roor workspace clear`);
    return EXIT.OK;
  }
  if (sub === "clear") {
    if (id) throw usage(`Unexpected: ${id}`);
    const { workspace_id: _w, workspace_name: _n, ...rest2 } = settings;
    await writeSettings(ctx.configDir, rest2);
    if (ctx.json) printJson(ctx, { workspace_id: null });
    else ctx.io.out("Takes now charge your own wallet.");
    return EXIT.OK;
  }
  throw usage("roor workspace list | use <id> | clear");
}

function mcpHelp(ctx: Ctx, argv: string[]): ExitCode {
  noPositionals(parse(argv, {}).positionals);
  const url = resolveMcpUrl(ctx.env);
  const lines = [
    `roor's MCP address: ${url}`,
    "",
    "Claude (claude.ai, Desktop): Customize > Connectors > + Add > Add custom connector, paste the address, choose Connect.",
    "ChatGPT (web; Business, Enterprise, Edu): Plugins > + > Add custom MCP server, paste the address, choose OAuth.",
    "",
    "Claude Code:",
    `  claude mcp add --transport http roor ${url}`,
    "  then /mcp in claude, pick roor and sign in",
    "",
    "Codex:",
    `  codex mcp add roor --url ${url}`,
    "  codex mcp login roor",
    "",
    "Cursor (~/.cursor/mcp.json):",
    `  { "mcpServers": { "roor": { "url": "${url}" } } }`,
    "",
    "Each app signs in to roor and can be disconnected in Settings > Connected apps.",
  ];
  if (ctx.json) printJson(ctx, { url });
  else for (const l of lines) ctx.io.out(l);
  return EXIT.OK;
}

// ── cost ─────────────────────────────────────────────────────────────

async function cost(ctx: Ctx, argv: string[]): Promise<ExitCode> {
  let [kind, ...rest] = argv;
  if (!kind || kind.startsWith("-")) throw usage(HELP.cost!);
  if (kind === "audio") {
    const [sub, ...more] = rest;
    if (!sub) throw usage("roor cost audio speak|sound|dub|split …");
    kind = sub === "reference" ? "sound" : sub;
    rest = more;
  }
  const cmd = M.COSTABLE[kind];
  if (!cmd) throw usage(`roor cost image|video|audio|3d|upscale|final …`);
  const { values: v, positionals } = parse(rest, cmd.specs);
  const plan = cmd.build(v, positionals);
  await applyDefaultWorkspace(ctx, cmd, plan);
  return estimate(ctx, plan);
}

// ── dispatch ─────────────────────────────────────────────────────────

const AUDIO: Record<string, M.Command> = {
  speak: M.audioSpeak,
  sound: M.audioSound,
  reference: M.audioSound,
  dub: M.audioDub,
  split: M.audioSplit,
};

async function dispatch(ctx: Ctx, cmd: string, rest: string[]): Promise<ExitCode> {
  switch (cmd) {
    case "login": return login(ctx, rest);
    case "logout": return logout(ctx, rest);
    case "whoami": return whoami(ctx, rest);
    case "models": return models(ctx, rest);
    case "model": return model(ctx, rest);
    case "voices": return voices(ctx, rest);
    case "cost": return cost(ctx, rest);
    case "image": return make(ctx, M.image, rest);
    case "video": return make(ctx, M.video, rest);
    case "3d": return make(ctx, M.threeD, rest);
    case "upscale": return make(ctx, M.upscale, rest);
    case "final": return make(ctx, M.final, rest);
    case "audio": {
      const [sub, ...more] = rest;
      const c = sub ? AUDIO[sub] : undefined;
      if (!c) throw usage(HELP.audio!);
      return make(ctx, c, more);
    }
    case "takes": return takesCmd(ctx, rest);
    case "take": return takeCmd(ctx, rest);
    case "cancel": return cancel(ctx, rest);
    case "upload": return upload(ctx, rest);
    case "assets": return assets(ctx, rest);
    case "workspace": return workspace(ctx, rest);
    case "mcp": return mcpHelp(ctx, rest);
    default:
      throw usage(`Unknown command: ${cmd}. See: roor --help`);
  }
}

/** The whole CLI: argv in, exit code out. Nothing here calls process.exit. */
export async function run(argv: string[], deps: Deps): Promise<ExitCode> {
  const json = argv.includes("--json");
  let tools: Tools | undefined;
  let opening: Promise<Tools> | undefined;
  const ctx: Ctx = {
    ...deps,
    json,
    say: (l) => deps.io.err(l),
    tools: () => {
      opening ??= deps.connect().then((t) => (tools = t));
      return opening;
    },
  };
  try {
    const [cmd, ...rest] = argv;
    if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
      const topic = cmd === "help" ? rest[0] : undefined;
      deps.io.out(topic && HELP[topic] ? HELP[topic]! : MAIN_HELP);
      return EXIT.OK;
    }
    if (cmd === "--version" || cmd === "-v" || cmd === "version") {
      deps.io.out(VERSION);
      return EXIT.OK;
    }
    if (rest.includes("--help") || rest.includes("-h")) {
      deps.io.out(HELP[cmd] ?? MAIN_HELP);
      return HELP[cmd] ? EXIT.OK : EXIT.USAGE;
    }
    return await dispatch(ctx, cmd, rest);
  } catch (e) {
    const err =
      e instanceof CliError
        ? e
        : new CliError((e as Error)?.message || String(e), EXIT.ERROR);
    if (json)
      deps.io.out(JSON.stringify({ error: { ...err.data, code: err.code, message: err.message } }, null, 2));
    deps.io.err(err.message);
    if (err.exitCode === EXIT.CREDITS && typeof err.data.top_up_url === "string")
      deps.io.err(`Top up: ${err.data.top_up_url}`);
    return err.exitCode;
  } finally {
    await tools?.close();
  }
}

