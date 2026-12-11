import { parseArgs } from "node:util";
import { usage } from "./exit.js";

export type OptSpec = {
  type: "string" | "boolean";
  short?: string;
  multiple?: boolean;
};
export type Specs = Record<string, OptSpec>;
export type Values = Record<string, string | boolean | string[] | boolean[] | undefined>;

/** Flags every command understands. */
export const GLOBAL: Specs = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
};

/** Flags on anything that starts a take (brief 4.7). */
export const TAKE_FLAGS: Specs = {
  output: { type: "string", short: "o" },
  async: { type: "boolean" },
  "dry-run": { type: "boolean" },
  timeout: { type: "string" },
  "request-id": { type: "string" },
};

/** Commands that charge a wallet choose which. */
export const WALLET_FLAGS: Specs = {
  workspace: { type: "string" },
  project: { type: "string" },
};

/**
 * node's parser reads "--seed -1" as two flags. A string flag followed by
 * a negative number takes it as its value ("--speech-rate -10").
 */
function negativesJoined(argv: string[], specs: Specs): string[] {
  const shorts = new Map(
    Object.entries(specs)
      .filter(([, s]) => s.short)
      .map(([k, s]) => [s.short!, k])
  );
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = argv[i + 1];
    const name = a.startsWith("--") ? a.slice(2) : a.length === 2 && a[0] === "-" ? shorts.get(a[1]!) : undefined;
    if (name && !a.includes("=") && specs[name]?.type === "string" && next !== undefined && /^-\d+(\.\d+)?$/.test(next)) {
      out.push(`--${name}=${next}`);
      i++;
    } else out.push(a);
  }
  return out;
}

/** Parse with node's own parser; any mistake is exit 2 with its words. */
export function parse(
  argv: string[],
  specs: Specs
): { values: Values; positionals: string[] } {
  const all = { ...GLOBAL, ...specs };
  try {
    const r = parseArgs({
      args: negativesJoined(argv, all),
      options: { ...GLOBAL, ...specs },
      allowPositionals: true,
      strict: true,
    });
    return { values: r.values as Values, positionals: r.positionals };
  } catch (e) {
    const msg = String((e as Error).message)
      .replace(/^TypeError \[[A-Z_]+\]: /, "")
      .replace(/\. To specify a positional argument.*$/s, ".");
    throw usage(msg);
  }
}

export function str(v: Values, k: string): string | undefined {
  const x = v[k];
  if (x === undefined) return undefined;
  if (typeof x !== "string") throw usage(`--${k} needs a value.`);
  const t = x.trim();
  if (!t) throw usage(`--${k} needs a value.`);
  return t;
}

export function list(v: Values, k: string): string[] {
  const x = v[k];
  if (x === undefined) return [];
  return (Array.isArray(x) ? x : [x]).map(String).filter((s) => s.trim());
}

export function bool(v: Values, k: string): boolean | undefined {
  return v[k] === true ? true : undefined;
}

export function int(
  v: Values,
  k: string,
  min: number,
  max: number
): number | undefined {
  const s = str(v, k);
  if (s === undefined) return undefined;
  if (!/^-?\d+$/.test(s)) throw usage(`--${k} must be a whole number.`);
  const n = Number(s);
  if (n < min || n > max)
    throw usage(`--${k} must be from ${min} to ${max}.`);
  return n;
}

export function oneOf<T extends string>(
  v: Values,
  k: string,
  allowed: readonly T[]
): T | undefined {
  const s = str(v, k);
  if (s === undefined) return undefined;
  const hit = allowed.find((a) => a.toLowerCase() === s.toLowerCase());
  if (!hit) throw usage(`--${k} must be one of: ${allowed.join(", ")}.`);
  return hit;
}

/** Exactly one positional (the prompt, a take id, …). */
export function one(
  positionals: string[],
  what: string,
  required = true
): string | undefined {
  if (positionals.length > 1)
    throw usage(
      `Give one ${what}. Put a prompt with spaces in quotes: roor image "a red kite"`
    );
  const p = positionals[0]?.trim();
  if (required && !p) throw usage(`Give the ${what}.`);
  return p || undefined;
}

export function noPositionals(positionals: string[]): void {
  if (positionals.length)
    throw usage(`Unexpected: ${positionals.join(" ")}`);
}

/** Drop undefined so tool arguments stay minimal. */
export function compact<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined)
  ) as T;
}
