import { createWriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { CliError, EXIT, usage } from "./exit.js";
import { fetchWithTimeout, networkMessage, type Fetch } from "./http.js";
import { EXT_FOR_MIME } from "./refs.js";
import type { Tools } from "./session.js";

/** A take as the tools return it (brief 4.6). */
export interface Take {
  id: string;
  kind: string;
  status: string;
  model?: string | null;
  prompt?: string | null;
  created_at?: string;
  progress?: number | null;
  queue_position?: number | null;
  eta_seconds?: number | null;
  credits: { charged: number; refunded: number };
  balance_after?: number | null;
  outputs: Output[];
  studio_url?: string;
  error?: { title: string; guidance: string; detail?: string | null } | null;
}

export interface Output {
  asset_id: string;
  kind: string;
  mime: string;
  bytes: number;
  download_url?: string | null;
  download_expires_at?: string | null;
}

export const TERMINAL = new Set(["completed", "failed", "cancelled"]);
export const isDone = (t: Take) => TERMINAL.has(t.status);

/** Credits the way the studio writes them: ✦1,250. */
export const credits = (n: number) =>
  `✦${Math.round(n).toLocaleString("en-US")}`;

export function statusLine(t: Take): string {
  const bits = [`Take ${t.id}`, t.status];
  if (t.status === "queued" && t.queue_position)
    bits.push(`number ${t.queue_position} in line`);
  if (t.status === "running" && typeof t.progress === "number")
    bits.push(`${Math.round(t.progress)}%`);
  if (!isDone(t) && t.eta_seconds) bits.push(`about ${t.eta_seconds} s left`);
  return bits.join(" · ");
}

export function costLine(t: Take): string {
  const charged = t.credits?.charged ?? 0;
  const refunded = t.credits?.refunded ?? 0;
  let s = `${credits(charged)} charged`;
  if (refunded > 0) s += `, ${credits(refunded)} refunded`;
  if (typeof t.balance_after === "number")
    s += ` · balance ${credits(t.balance_after)}`;
  return s;
}

export interface WaitOptions {
  timeoutMs: number;
  say: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Failures worth waiting out while following a take. */
function passing(e: unknown): boolean {
  const code = (e as { code?: string })?.code;
  return code === "network" || code === "unavailable" || code === "rate_limited";
}

/**
 * Follow takes until each is finished or the time is up. Uses the
 * tool's own long wait (up to 50 s per call), so it does not hammer.
 */
export async function waitForTakes(
  tools: Tools,
  takes: Take[],
  {
    timeoutMs,
    say,
    now = Date.now,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  }: WaitOptions
): Promise<Take[]> {
  let failures = 0;
  const deadline = now() + timeoutMs;
  const current = new Map(takes.map((t) => [t.id, t]));
  const lastSaid = new Map<string, string>();
  for (const t of takes) lastSaid.set(t.id, statusLine(t));
  for (;;) {
    const open = [...current.values()].filter((t) => !isDone(t));
    if (!open.length) break;
    const left = deadline - now();
    if (left <= 0) break;
    for (const t of open) {
      const wait = Math.max(0, Math.min(50, Math.floor((deadline - now()) / 1000)));
      let r;
      try {
        r = await tools.call(
          "get_generation",
          { id: t.id, wait_seconds: wait },
          { timeoutMs: (wait + 30) * 1000 }
        );
        failures = 0;
      } catch (e) {
        // A blip while waiting does not lose the take: wait and ask again;
        // if roor stays out of reach, stop as if the time were up (the
        // take is printed and the exit is 6).
        if (!passing(e)) throw e;
        if (++failures >= 6 || deadline - now() <= 0) {
          say(`Lost touch with roor while waiting for take ${t.id}.`);
          return takes.map((x) => current.get(x.id)!);
        }
        say("roor did not answer; asking again…");
        await sleep(Math.min(10_000, failures * 2000));
        break;
      }
      const next = r.structured as unknown as Take;
      current.set(t.id, next);
      const line = statusLine(next);
      if (line !== lastSaid.get(t.id)) {
        say(line);
        lastSaid.set(t.id, line);
      }
      if (deadline - now() <= 0) break;
    }
  }
  return takes.map((t) => current.get(t.id)!);
}

async function freeName(dir: string, base: string, ext: string): Promise<string> {
  for (let i = 0; ; i++) {
    const name = i === 0 ? `${base}.${ext}` : `${base}-${i + 1}.${ext}`;
    const p = join(dir, name);
    try {
      await stat(p);
    } catch {
      return p;
    }
  }
}

/** -o: a folder (made if missing). A file there is a usage mistake. */
export async function outputDir(raw: string): Promise<string> {
  const dir = resolve(raw);
  const s = await stat(dir).catch(() => null);
  if (s && !s.isDirectory())
    throw usage(`-o takes a folder, and ${raw} is a file.`);
  if (!s) await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Save every output of a finished take into `dir` as
 * `roor-<take>[-n].<ext>`, never over an existing file. A link that has
 * expired is fetched fresh once.
 */
export async function downloadTake(
  tools: Tools,
  take: Take,
  dir: string,
  f: Fetch = fetch
): Promise<{ path: string; bytes: number }[]> {
  let t = take;
  const saved: { path: string; bytes: number }[] = [];
  for (let i = 0; i < t.outputs.length; i++) {
    let o = t.outputs[i]!;
    const expired =
      !o.download_url ||
      (o.download_expires_at && Date.parse(o.download_expires_at) < Date.now() + 30_000);
    if (expired) {
      t = (await tools.call("get_generation", { id: t.id })).structured as unknown as Take;
      o = t.outputs[i] ?? o;
    }
    if (!o.download_url)
      throw new CliError(
        `Take ${t.id} has no download link for output ${i + 1}. Open it in the studio.`,
        EXIT.ERROR
      );
    const ext =
      EXT_FOR_MIME[o.mime] ??
      (o.mime.split("/")[1]?.replace(/[^a-z0-9]/gi, "").slice(0, 8) || "bin");
    // The name is built only from safe characters, so whatever the
    // server sends cannot point outside the folder.
    const id = t.id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "take";
    const base = t.outputs.length > 1 ? `roor-${id}-${i + 1}` : `roor-${id}`;
    const path = await freeName(dir, base, ext);
    const part = `${path}.part`;
    // A part left by a killed download (or a link someone put there) is
    // removed, never written through.
    await unlink(part).catch(() => {});
    let res: Response;
    try {
      res = await fetchWithTimeout(f, o.download_url, {}, 30 * 60_000);
    } catch (e) {
      throw new CliError(networkMessage(e, "roor's file storage"), EXIT.ERROR, "network");
    }
    if (!res.ok || !res.body)
      throw new CliError(
        `Downloading take ${t.id} failed (${res.status}). Run: roor take ${t.id} -o ${dir}`,
        EXIT.ERROR,
        "network"
      );
    try {
      await pipeline(
        Readable.fromWeb(res.body as unknown as WebReadableStream),
        // wx: never write through a file (or link) already there.
        createWriteStream(part, { mode: 0o644, flags: "wx" })
      );
      await rename(part, path);
    } catch (e) {
      await unlink(part).catch(() => {});
      throw new CliError(
        `Saving ${path} failed: ${(e as Error).message}`,
        EXIT.ERROR
      );
    }
    const bytes = (await stat(path)).size;
    saved.push({ path, bytes });
  }
  return saved;
}

export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}
