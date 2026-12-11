import { mkdtemp, readdir, readFile, stat, writeFile, chmod, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { configDir } from "../src/config.js";
import {
  credentialsPath,
  deleteCredentials,
  lockCredentials,
  needsRefresh,
  readCredentials,
  writeCredentials,
  type Credentials,
} from "../src/credentials.js";
import { withLock, writeFileAtomic } from "../src/fsutil.js";

const posix = process.platform !== "win32";

const sample = (over: Partial<Credentials> = {}): Credentials => ({
  version: 1,
  mcp_url: "https://mcp.example/mcp",
  resource: "https://mcp.example/mcp",
  issuer: "https://studio.example",
  token_endpoint: "https://studio.example/oauth/token",
  revocation_endpoint: "https://studio.example/oauth/revoke",
  client_id: "roor-cli",
  access_token: "roor_at_test",
  refresh_token: "roor_rt_test",
  expires_at: Date.now() + 3600_000,
  ...over,
});

const tmp = () => mkdtemp(join(tmpdir(), "roor-cli-"));

describe("where the files live", () => {
  it("ROOR_CONFIG_DIR wins", () => {
    expect(configDir({ ROOR_CONFIG_DIR: "/x", XDG_CONFIG_HOME: "/y" }, "linux", "/h")).toBe("/x");
  });
  it("XDG_CONFIG_HOME, then ~/.config", () => {
    expect(configDir({ XDG_CONFIG_HOME: "/y" }, "linux", "/h")).toBe(join("/y", "roor"));
    expect(configDir({}, "darwin", "/h")).toBe(join("/h", ".config", "roor"));
  });
  it("%APPDATA% on Windows", () => {
    expect(configDir({ APPDATA: "C:\\AppData" }, "win32", "/h")).toBe(join("C:\\AppData", "roor"));
  });
});

describe("credentials file", () => {
  it("round-trips and is written with mode 0600 in a 0700 folder", async () => {
    const dir = join(await tmp(), "nested", "roor");
    await writeCredentials(dir, sample());
    expect(await readCredentials(dir)).toEqual(sample({ expires_at: (await readCredentials(dir))!.expires_at }));
    if (posix) {
      expect((await stat(credentialsPath(dir))).mode & 0o777).toBe(0o600);
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
    }
  });

  it("tightens a file someone loosened", async () => {
    if (!posix) return;
    const dir = await tmp();
    await writeCredentials(dir, sample());
    await chmod(credentialsPath(dir), 0o644);
    await readCredentials(dir);
    expect((await stat(credentialsPath(dir))).mode & 0o777).toBe(0o600);
  });

  it("missing or broken file reads as signed out", async () => {
    const dir = await tmp();
    expect(await readCredentials(dir)).toBeNull();
    await writeFile(credentialsPath(dir), "{not json");
    expect(await readCredentials(dir)).toBeNull();
    await writeFile(credentialsPath(dir), JSON.stringify({ version: 1 }));
    expect(await readCredentials(dir)).toBeNull();
  });

  it("writes atomically: no temporary file is left, a reader never sees half", async () => {
    const dir = await tmp();
    await writeCredentials(dir, sample({ access_token: "a" }));
    const big = sample({ access_token: "b".repeat(200_000) });
    const reads: (Credentials | null)[] = [];
    await Promise.all([
      writeCredentials(dir, big),
      ...Array.from({ length: 20 }, async () => reads.push(await readCredentials(dir))),
    ]);
    for (const r of reads) expect(["a", big.access_token]).toContain(r?.access_token);
    expect((await readdir(dir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("an atomic write replaces, it does not append", async () => {
    const dir = await tmp();
    const p = join(dir, "f.txt");
    await writeFileAtomic(p, "long long long");
    await writeFileAtomic(p, "short");
    expect(await readFile(p, "utf8")).toBe("short");
  });

  it("delete says whether there was anything", async () => {
    const dir = await tmp();
    await writeCredentials(dir, sample());
    expect(await deleteCredentials(dir)).toBe(true);
    expect(await deleteCredentials(dir)).toBe(false);
  });

  it("refreshes when under five minutes remain", () => {
    const now = 1_000_000;
    expect(needsRefresh(sample({ expires_at: now + 6 * 60_000 }), now)).toBe(false);
    expect(needsRefresh(sample({ expires_at: now + 4 * 60_000 }), now)).toBe(true);
  });
});

describe("lock", () => {
  it("lets one process at a time through", async () => {
    const dir = await tmp();
    let inside = 0;
    let most = 0;
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3, 4].map((n) =>
        lockCredentials(
          dir,
          async () => {
            inside++;
            most = Math.max(most, inside);
            await new Promise((r) => setTimeout(r, 20));
            order.push(n);
            inside--;
          },
          { pollMs: 5 }
        )
      )
    );
    expect(most).toBe(1);
    expect(order.sort()).toEqual([1, 2, 3, 4]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("releases on error", async () => {
    const dir = await tmp();
    await expect(lockCredentials(dir, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await readdir(dir)).toEqual([]);
  });

  it("takes over at once a lock whose holder is gone", async () => {
    const dir = await tmp();
    const lock = join(dir, "x.lock");
    await writeFile(lock, "2147483646 2026-12-11T00:00:00Z"); // no such process
    expect(await withLock(lock, async () => "ran", { waitMs: 50 })).toBe("ran");
  });

  it("takes over a lock left by a process that died", async () => {
    const dir = await tmp();
    const lock = join(dir, "x.lock");
    await writeFile(lock, "12345");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    expect(await withLock(lock, async () => "ran", { staleMs: 30_000 })).toBe("ran");
  });

  it("gives up waiting on a live lock", async () => {
    const dir = await tmp();
    const lock = join(dir, "x.lock");
    await writeFile(lock, String(process.pid)); // a holder that is running
    await expect(withLock(lock, async () => "ran", { waitMs: 50, pollMs: 10 })).rejects.toThrow(
      /Another roor command/
    );
  });
});
