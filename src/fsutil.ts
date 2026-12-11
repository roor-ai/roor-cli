import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink, chmod, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Write a file so a reader sees the old content or the new, never half:
 * a private temporary file in the same folder (created with the final
 * mode, so the secret is never readable by others for an instant), flushed
 * to disk, then renamed over the target.
 */
export async function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  mode = 0o600
): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(
    dir,
    `.${path.slice(dir.length + 1)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  );
  const fh = await open(tmp, "wx", mode);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } catch (e) {
    await fh.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw e;
  }
  await fh.close();
  try {
    await rename(tmp, path);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
  // A file that existed before with looser bits keeps them across a
  // rename on some systems; set them again. No-op on Windows.
  if (process.platform !== "win32") await chmod(path, mode).catch(() => {});
}

export interface LockOptions {
  /** A lock older than this was left by a process that died. */
  staleMs?: number;
  /** Give up waiting after this long. */
  waitMs?: number;
  pollMs?: number;
}

/**
 * Run `fn` while holding `<path>` as an exclusive lock file, so two roor
 * processes do not both rotate the refresh token. Creating with `wx` is
 * atomic on every platform Node runs on; no native module needed. A lock
 * whose file is older than `staleMs` is taken over.
 */
export async function withLock<T>(
  path: string,
  fn: () => Promise<T>,
  { staleMs = 30_000, waitMs = 45_000, pollMs = 100 }: LockOptions = {}
): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const started = Date.now();
  for (;;) {
    try {
      const fh = await open(path, "wx", 0o600);
      await fh.writeFile(`${process.pid} ${new Date().toISOString()}\n`);
      await fh.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const age = await stat(path).then(
        (s) => Date.now() - s.mtimeMs,
        () => 0
      );
      // A holder that is gone (killed mid-refresh) frees the lock at once.
      const pid = Number(
        (await readFile(path, "utf8").catch(() => "")).split(" ")[0]
      );
      if (age > staleMs || (pid > 0 && pid !== process.pid && !running(pid))) {
        await unlink(path).catch(() => {});
        continue;
      }
      if (Date.now() - started > waitMs)
        throw new Error(
          `Another roor command is holding ${path}. If none is running, delete that file.`
        );
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(path).catch(() => {});
  }
}
