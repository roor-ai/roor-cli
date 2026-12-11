import { createHash, randomUUID } from "node:crypto";
import { readFile, unlink, readdir, stat } from "node:fs/promises";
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

export class Journal {
  private readonly path: string;
  private entry: Pending | null = null;

  constructor(
    dir: string,
    private readonly key: string,
    private readonly now: () => number = Date.now
  ) {
    this.path = join(dir, "pending", `${key}.json`);
  }

  /** The earlier run's entry, or a new one. `resumed` says which. */
  async open(): Promise<{ entry: Pending; resumed: boolean }> {
    await this.sweep();
    try {
      const raw = JSON.parse(await readFile(this.path, "utf8")) as Pending;
      if (
        typeof raw.request_id === "string" &&
        typeof raw.created_at === "number" &&
        this.now() - raw.created_at < PENDING_TTL_MS
      ) {
        this.entry = { ...raw, refs: raw.refs ?? {} };
        return { entry: this.entry, resumed: true };
      }
    } catch {
      // none, or unreadable: start fresh
    }
    this.entry = {
      request_id: `cli_${randomUUID()}`,
      created_at: this.now(),
      refs: {},
    };
    return { entry: this.entry, resumed: false };
  }

  async save(): Promise<void> {
    if (this.entry)
      await writeFileAtomic(this.path, JSON.stringify(this.entry), 0o600);
  }

  async remember(key: string, ref: ToolRef): Promise<void> {
    if (!this.entry) return;
    this.entry.refs[key] = ref;
    await this.save();
  }

  /** The command is over: the next run is a new request. */
  async close(): Promise<void> {
    await unlink(this.path).catch(() => {});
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
      names.map(async (n) => {
        const p = join(dir, n);
        const s = await stat(p).catch(() => null);
        if (s && this.now() - s.mtimeMs > PENDING_TTL_MS)
          await unlink(p).catch(() => {});
      })
    );
  }
}
