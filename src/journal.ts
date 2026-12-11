import { createHash, randomUUID } from "node:crypto";
import { mkdir, open as openFile, readFile, unlink, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "./fsutil.js";
import type { RefMemo, ToolRef } from "./refs.js";

/**
 * "A killed and retried command does not charge twice" (brief 4.7,
 * Phase 8). Each command that spends gets one request_id. It is written
 * here before the first call, with every upload the command made, and
 * removed once the command is over (finished, failed, or handed back
 * with --async). A command killed in between leaves its entry: the same
 * command run again within a day finds it and sends the same request_id
 * with the same file ids, and roor answers with the take already started
 * instead of charging again.
 */
export interface Pending {
  request_id: string;
  created_at: number;
  refs: RefMemo;
}

export const PENDING_TTL_MS = 24 * 60 * 60_000;

/** Key order does not matter; undefined is left out. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, canonical(x)])
    );
  return v;
}

/**
 * What makes two runs "the same command": the account's address, the
 * command, what it makes and from which inputs (files by path, size and
 * time). How the result is delivered (-o, --json, --timeout, --async)
 * is not part of it.
 */
export function intentKey(parts: Record<string, unknown>): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(parts)))
    .digest("hex")
    .slice(0, 32);
}

/** Is a process with this id running? (Signal 0 only asks.) */
function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Entries left by commands that were stopped. */
export async function hasPending(dir: string): Promise<boolean> {
  try {
    return (await readdir(join(dir, "pending"))).some((n) => n.endsWith(".json"));
  } catch {
    return false;
  }
}

export class Journal {
  private path: string;
  private claim: string;
  private entry: Pending | null = null;
  private writes: Promise<void> = Promise.resolve();
  private claimed = false;

  constructor(
    private readonly dir: string,
    private readonly key: string,
    private readonly now: () => number = Date.now
  ) {
    this.path = join(dir, "pending", `${key}.json`);
    this.claim = join(dir, "pending", `${key}.run`);
  }

  /**
   * Claim the command's entry for this process. A live process already
   * holding it means the same command is running twice on purpose (two
   * variations): this run gets its own, new request.
   */
  private async takeClaim(): Promise<boolean> {
    await mkdir(join(this.dir, "pending"), { recursive: true, mode: 0o700 });
    for (let i = 0; i < 3; i++) {
      try {
        const fh = await openFile(this.claim, "wx", 0o600);
        await fh.writeFile(String(process.pid));
        await fh.close();
        this.claimed = true;
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const pid = Number(await readFile(this.claim, "utf8").catch(() => ""));
        if (alive(pid)) return false; // our own pid: another run in this process
        await unlink(this.claim).catch(() => {});
      }
    }
    return false;
  }

  /**
   * The earlier run's entry, or a new one. `resumed`: it is the earlier
   * run's; `busy`: the same command is running elsewhere, so this run is
   * a separate request.
   */
  async open(): Promise<{ entry: Pending; resumed: boolean; busy: boolean }> {
    await this.sweep();
    if (!(await this.takeClaim())) {
      const own = `${this.key}-${randomUUID().slice(0, 8)}`;
      this.path = join(this.dir, "pending", `${own}.json`);
      this.claim = join(this.dir, "pending", `${own}.run`);
      await this.takeClaim();
      this.entry = { request_id: `cli_${randomUUID()}`, created_at: this.now(), refs: {} };
      return { entry: this.entry, resumed: false, busy: true };
    }
    try {
      const raw = JSON.parse(await readFile(this.path, "utf8")) as Pending;
      if (
        typeof raw.request_id === "string" &&
        typeof raw.created_at === "number" &&
        this.now() - raw.created_at < PENDING_TTL_MS
      ) {
        this.entry = { ...raw, refs: raw.refs ?? {} };
        return { entry: this.entry, resumed: true, busy: false };
      }
    } catch {
      // none, or unreadable: start fresh
    }
    this.entry = {
      request_id: `cli_${randomUUID()}`,
      created_at: this.now(),
      refs: {},
    };
    return { entry: this.entry, resumed: false, busy: false };
  }

  /** Saves run one after another, so a later state never loses to an earlier one. */
  save(): Promise<void> {
    const snapshot = this.entry ? JSON.stringify(this.entry) : null;
    this.writes = this.writes.then(async () => {
      if (snapshot !== null && this.entry)
        await writeFileAtomic(this.path, snapshot, 0o600);
    });
    return this.writes;
  }

  async remember(key: string, ref: ToolRef): Promise<void> {
    if (!this.entry) return;
    this.entry.refs[key] = ref;
    await this.save();
  }

  /** The command is over: the next run is a new request. */
  async close(): Promise<void> {
    await this.writes.catch(() => {});
    this.entry = null;
    await unlink(this.path).catch(() => {});
  }

  /** This process is done with the entry (kept or not). */
  async release(): Promise<void> {
    await this.writes.catch(() => {});
    if (this.claimed) await unlink(this.claim).catch(() => {});
    this.claimed = false;
  }

  /** Old entries are dropped so the folder stays small. */
  private async sweep(): Promise<void> {
    const dir = join(this.path, "..");
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    await Promise.all(
      names.filter((n) => n.endsWith(".json")).map(async (n) => {
        const p = join(dir, n);
        const s = await stat(p).catch(() => null);
        if (s && this.now() - s.mtimeMs > PENDING_TTL_MS)
          await unlink(p).catch(() => {});
      })
    );
  }
}
