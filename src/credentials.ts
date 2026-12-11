import { readFile, unlink, chmod, stat } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic, withLock, type LockOptions } from "./fsutil.js";

/**
 * What `roor login` keeps (brief 4.7): the tokens and the endpoints they
 * belong to, so later commands neither rediscover nor send a token
 * anywhere but where it came from. Mode 0600, written atomically, never
 * printed or logged.
 */
export interface Credentials {
  version: 1;
  mcp_url: string;
  resource: string;
  issuer: string;
  token_endpoint: string;
  revocation_endpoint?: string;
  client_id: string;
  access_token: string;
  refresh_token: string;
  /** Milliseconds since the epoch. */
  expires_at: number;
  scope?: string;
}

export const CREDENTIALS_FILE = "credentials.json";
export const LOCK_FILE = "credentials.lock";

export const credentialsPath = (dir: string) => join(dir, CREDENTIALS_FILE);

function valid(c: unknown): c is Credentials {
  if (!c || typeof c !== "object") return false;
  const o = c as Record<string, unknown>;
  return (
    o.version === 1 &&
    typeof o.mcp_url === "string" &&
    typeof o.resource === "string" &&
    typeof o.issuer === "string" &&
    typeof o.token_endpoint === "string" &&
    typeof o.client_id === "string" &&
    typeof o.access_token === "string" &&
    typeof o.refresh_token === "string" &&
    typeof o.expires_at === "number"
  );
}

/** The saved sign-in, or null when there is none (or it is unreadable). */
export async function readCredentials(
  dir: string
): Promise<Credentials | null> {
  const path = credentialsPath(dir);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  // Someone loosened the file's bits: put them back before using it.
  if (process.platform !== "win32") {
    const s = await stat(path).catch(() => null);
    if (s && (s.mode & 0o077) !== 0) await chmod(path, 0o600).catch(() => {});
  }
  try {
    const c = JSON.parse(raw);
    return valid(c) ? c : null;
  } catch {
    return null;
  }
}

export async function writeCredentials(
  dir: string,
  c: Credentials
): Promise<void> {
  await writeFileAtomic(
    credentialsPath(dir),
    JSON.stringify(c, null, 2) + "\n",
    0o600
  );
}

export async function deleteCredentials(dir: string): Promise<boolean> {
  try {
    await unlink(credentialsPath(dir));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

export function lockCredentials<T>(
  dir: string,
  fn: () => Promise<T>,
  opts?: LockOptions
): Promise<T> {
  return withLock(join(dir, LOCK_FILE), fn, opts);
}

/** Refresh when less than this is left (brief 4.7: five minutes). */
export const REFRESH_MARGIN_MS = 5 * 60_000;

export function needsRefresh(c: Credentials, now = Date.now()): boolean {
  return c.expires_at - now < REFRESH_MARGIN_MS;
}
