#!/usr/bin/env node
import { configDir, mcpUrl } from "./config.js";
import { signInNeeded } from "./exit.js";
import { run } from "./run.js";
import { Tokens, connectTools } from "./session.js";

// `roor takes | head -1`: a closed pipe ends the command quietly.
for (const stream of [process.stdout, process.stderr])
  stream.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EPIPE") process.exit(process.exitCode ?? 0);
    throw e;
  });

const env = process.env;
const dir = configDir();

/** Open a browser when there is one to open; false over SSH or headless. */
async function openBrowser(url: string): Promise<boolean> {
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  if (
    process.platform === "linux" &&
    !env.DISPLAY &&
    !env.WAYLAND_DISPLAY &&
    !env.WSL_DISTRO_NAME
  )
    return false;
  try {
    const { default: open } = await import("open");
    const child = await open(url);
    return await new Promise<boolean>((resolve) => {
      child.once("error", () => resolve(false));
      setTimeout(() => resolve(true), 300).unref();
    });
  } catch {
    return false;
  }
}

const code = await run(process.argv.slice(2), {
  io: {
    out: (t) => process.stdout.write(t + "\n"),
    err: (t) => process.stderr.write(t + "\n"),
  },
  env,
  configDir: dir,
  fetch: globalThis.fetch,
  async connect() {
    const tokens = await Tokens.load(dir);
    const want = mcpUrl(env);
    if (tokens.credentials.mcp_url !== want)
      throw signInNeeded(
        `You are signed in to ${tokens.credentials.mcp_url}, not ${want}. Run: roor login`
      );
    return connectTools(tokens);
  },
  openBrowser,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: Date.now,
});

// Let stdout drain before leaving (a pipe may still be writing).
process.exitCode = code;
