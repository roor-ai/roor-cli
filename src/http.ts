import { VERSION } from "./version.js";

export type Fetch = typeof fetch;

export const USER_AGENT = `roor-cli/${VERSION} node/${process.versions.node}`;

/** A fetch with a deadline and our user agent. */
export async function fetchWithTimeout(
  f: Fetch,
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = 15_000
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("user-agent")) headers.set("user-agent", USER_AGENT);
  return f(url, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(timeoutMs),
  });
}

/** POST a form (OAuth endpoints accept nothing else) and read JSON back. */
export async function postForm(
  f: Fetch,
  url: string,
  fields: Record<string, string | undefined>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(fields))
    if (v !== undefined) form.set(k, v);
  const res = await fetchWithTimeout(f, url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: form.toString(),
  });
  let body: Record<string, unknown> = {};
  try {
    const parsed = await res.json();
    if (parsed && typeof parsed === "object")
      body = parsed as Record<string, unknown>;
  } catch {
    // Not JSON: leave the body empty; callers read the status.
  }
  return { status: res.status, body };
}

export async function getJson(
  f: Fetch,
  url: string
): Promise<{ status: number; body: unknown }> {
  const res = await fetchWithTimeout(f, url, {
    headers: { accept: "application/json" },
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

/** Network failures read as one plain sentence, never a stack. */
export function networkMessage(e: unknown, where: string): string {
  const err = e as { name?: string; cause?: { code?: string } };
  if (err?.name === "TimeoutError" || err?.name === "AbortError")
    return `roor did not answer in time (${where}). Try again in a moment.`;
  const code = err?.cause?.code;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN")
    return `Could not find ${where}. Check your connection.`;
  return `Could not reach ${where}. Check your connection and try again.`;
}
