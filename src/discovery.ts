import { isLoopbackHost } from "./config.js";
import { getJson, networkMessage, type Fetch } from "./http.js";
import { CliError, EXIT } from "./exit.js";

/**
 * How the CLI finds where to sign in (brief 4.7), the way any MCP client
 * does: the protected-resource metadata of the MCP address names the
 * issuer (RFC 9728), and the issuer's metadata names the endpoints
 * (RFC 8414). Each step is checked against the one before it, so a wrong
 * document cannot send a token somewhere else.
 */
export interface Discovered {
  resource: string;
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  revocation_endpoint?: string;
  device_authorization_endpoint?: string;
  iss_parameter_supported: boolean;
}

function fail(message: string): never {
  throw new CliError(message, EXIT.ERROR, "discovery_failed");
}

function safeUrl(v: unknown, what: string): string {
  if (typeof v !== "string") fail(`roor's sign-in details are missing ${what}.`);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    fail(`roor's sign-in details have a bad ${what}.`);
  }
  if (u.protocol !== "https:" && !isLoopbackHost(u.hostname))
    fail(`roor's ${what} is not https.`);
  return v;
}

/** RFC 9728 3.1: the well-known name goes between host and path. */
export function resourceMetadataUrls(mcpUrl: string): string[] {
  const u = new URL(mcpUrl);
  const path = u.pathname.replace(/\/+$/, "");
  const root = `${u.origin}/.well-known/oauth-protected-resource`;
  return path ? [`${root}${path}`, root] : [root];
}

export async function discover(
  mcpUrl: string,
  f: Fetch = fetch
): Promise<Discovered> {
  let prm: Record<string, unknown> | null = null;
  for (const url of resourceMetadataUrls(mcpUrl)) {
    let r;
    try {
      r = await getJson(f, url);
    } catch (e) {
      fail(networkMessage(e, new URL(mcpUrl).host));
    }
    if (r.status === 200 && r.body && typeof r.body === "object") {
      prm = r.body as Record<string, unknown>;
      break;
    }
  }
  if (!prm)
    fail(
      `${mcpUrl} does not look like a roor MCP address (no sign-in details found).`
    );
  if (prm.resource !== mcpUrl)
    fail(
      `${mcpUrl} says it is ${String(prm.resource)}. Check ROOR_MCP_URL.`
    );
  const servers = prm.authorization_servers;
  if (!Array.isArray(servers) || typeof servers[0] !== "string")
    fail("roor's sign-in details name no sign-in server.");
  const issuer = safeUrl(servers[0], "sign-in server");

  let asm: Record<string, unknown>;
  try {
    const r = await getJson(
      f,
      `${issuer.replace(/\/+$/, "")}/.well-known/oauth-authorization-server`
    );
    if (r.status !== 200 || !r.body || typeof r.body !== "object")
      fail("roor's sign-in server did not describe itself.");
    asm = r.body as Record<string, unknown>;
  } catch (e) {
    if (e instanceof CliError) throw e;
    fail(networkMessage(e, new URL(issuer).host));
  }
  if (asm.issuer !== issuer)
    fail("roor's sign-in server gave a different name for itself.");
  return {
    resource: mcpUrl,
    issuer,
    authorization_endpoint: safeUrl(
      asm.authorization_endpoint,
      "sign-in page"
    ),
    token_endpoint: safeUrl(asm.token_endpoint, "token address"),
    revocation_endpoint:
      asm.revocation_endpoint === undefined
        ? undefined
        : safeUrl(asm.revocation_endpoint, "sign-out address"),
    device_authorization_endpoint:
      asm.device_authorization_endpoint === undefined
        ? undefined
        : safeUrl(asm.device_authorization_endpoint, "device address"),
    iss_parameter_supported:
      asm.authorization_response_iss_parameter_supported === true,
  };
}
