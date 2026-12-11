import { homedir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "./fsutil.js";

export const DEFAULT_MCP_URL = "https://mcp.roor.ai/mcp";
export const CLIENT_ID = "roor-cli";
export const SCOPES = "roor:read roor:generate roor:assets";

type Env = Record<string, string | undefined>;

/**
 * Where the CLI keeps its files (brief 4.7): `ROOR_CONFIG_DIR`, else
 * `%APPDATA%\roor` on Windows, else `$XDG_CONFIG_HOME/roor`, else
 * `~/.config/roor`.
 */
export function configDir(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): string {
  if (env.ROOR_CONFIG_DIR) return env.ROOR_CONFIG_DIR;
  if (platform === "win32")
    return join(env.APPDATA || join(home, "AppData", "Roaming"), "roor");
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "roor");
  return join(home, ".config", "roor");
}

/** The MCP address: `ROOR_MCP_URL`, else roor's own. No trailing slash. */
export function mcpUrl(env: Env = process.env): string {
  const raw = (env.ROOR_MCP_URL || DEFAULT_MCP_URL).trim();
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`ROOR_MCP_URL is not an address: ${raw}`);
  }
  if (u.protocol !== "https:" && !isLoopbackHost(u.hostname))
    throw new Error("ROOR_MCP_URL must be an https:// address.");
  return raw.replace(/\/+$/, "");
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

/** Settings that are not secrets: the default workspace. */
export interface Settings {
  workspace_id?: string;
  workspace_name?: string;
}

export async function readSettings(dir: string): Promise<Settings> {
  try {
    const raw = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
    return raw && typeof raw === "object" ? (raw as Settings) : {};
  } catch {
    return {};
  }
}

export async function writeSettings(dir: string, s: Settings): Promise<void> {
  await writeFileAtomic(
    join(dir, "config.json"),
    JSON.stringify(s, null, 2) + "\n",
    0o600
  );
}
