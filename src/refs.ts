import { stat } from "node:fs/promises";
import { openAsBlob } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";
import { CliError, EXIT, usage } from "./exit.js";
import { fetchWithTimeout, networkMessage, type Fetch } from "./http.js";
import { ToolRefusal, type Tools } from "./session.js";

/**
 * A reference as typed: a file path, a web address, or an id. Ids can be
 * written `asset:<id>`, `take:<id>` or `take:<id>#<n>` (the n-th output,
 * from 0); a bare id is looked up as a take first, then used as a file.
 */
export type RefInput =
  | { kind: "path"; path: string }
  | { kind: "url"; url: string }
  | { kind: "asset"; id: string }
  | { kind: "take"; id: string; index?: number }
  | { kind: "id"; id: string; index?: number };

/** What a tool takes. */
export type ToolRef =
  | { asset_id: string }
  | { generation_id: string; index?: number };

const ID = /^[A-Za-z0-9_-]{6,64}$/;

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p;
}

function looksLikePath(s: string): boolean {
  return (
    s.startsWith(".") ||
    s.startsWith("~") ||
    s.includes("/") ||
    s.includes("\\") ||
    isAbsolute(s) ||
    /\.[A-Za-z0-9]{2,5}$/.test(s)
  );
}

function withIndex(raw: string): { id: string; index?: number } {
  const m = /^(.+?)#(\d{1,2})$/.exec(raw);
  if (!m) return { id: raw };
  return { id: m[1]!, index: Number(m[2]) };
}

/**
 * Pure: decide what a typed reference is. `exists` says whether a local
 * file of that name is there (a file always wins over an id).
 */
export function classifyRef(raw: string, exists: boolean): RefInput {
  const s = raw.trim();
  if (!s) throw usage("An empty reference was given.");
  if (/^https?:\/\//i.test(s)) return { kind: "url", url: s };
  if (s.startsWith("asset:")) {
    const id = s.slice(6);
    if (!ID.test(id)) throw usage(`Not a file id: ${s}`);
    return { kind: "asset", id };
  }
  if (s.startsWith("take:")) {
    const { id, index } = withIndex(s.slice(5));
    if (!ID.test(id)) throw usage(`Not a take id: ${s}`);
    return { kind: "take", id, index };
  }
  if (exists || looksLikePath(s)) return { kind: "path", path: s };
  const { id, index } = withIndex(s);
  if (ID.test(id)) return { kind: "id", id, index };
  throw usage(`Not a file, address or id: ${s}`);
}

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".heic": "image/heic",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".m4v": "video/x-m4v",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".obj": "model/obj",
  ".fbx": "application/octet-stream",
  ".stl": "model/stl",
};

export const EXT_FOR_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "model/gltf-binary": "glb",
  "model/obj": "obj",
  "model/stl": "stl",
  "application/zip": "zip",
};

export function mimeOf(path: string): string | undefined {
  return MIME[extname(path).toLowerCase()];
}

/** A local file's identity: same path, size and time → same file. */
export async function fileKey(path: string): Promise<string> {
  const abs = resolve(expandHome(path));
  const s = await stat(abs);
  return `${abs}|${s.size}|${Math.round(s.mtimeMs)}`;
}

export async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(resolve(expandHome(path)))).isFile();
  } catch {
    return false;
  }
}

export interface Asset {
  id: string;
  name?: string;
  kind?: string;
  bytes?: number;
}

/** What create_upload answers. part_size/part_count are absent on old servers. */
interface UploadSlot {
  upload_url: string;
  method?: string;
  headers?: Record<string, string>;
  part_size?: number;
  part_count?: number;
  key: string;
}

/** Parts in flight at once, and tries per part. */
const PARALLEL_PARTS = 3;
const PART_TRIES = 3;

/**
 * The parts to send: n from 1, each part_size bytes except the last.
 * One part (or a server that names no parts) is one PUT to upload_url.
 */
export function uploadParts(
  slot: UploadSlot,
  size: number
): { url: string; start: number; end: number }[] {
  const count = slot.part_count ?? 1;
  const partSize = slot.part_size ?? size;
  if (count <= 1) return [{ url: slot.upload_url, start: 0, end: size }];
  if (!(partSize > 0) || partSize * (count - 1) >= size || partSize * count < size)
    throw new CliError(
      "roor's upload answer did not add up. Update roor (npm i -g @roor-ai/cli) and try again.",
      EXIT.ERROR,
      "error"
    );
  return Array.from({ length: count }, (_, i) => ({
    url: `${slot.upload_url}/${i + 1}`,
    start: i * partSize,
    end: Math.min(size, (i + 1) * partSize),
  }));
}

/** Brief 4.7: create_upload → PUT the bytes (in parts) → complete_upload. */
export async function uploadFile(
  tools: Tools,
  path: string,
  f: Fetch = fetch
): Promise<Asset> {
  const abs = resolve(expandHome(path));
  let size: number;
  try {
    const s = await stat(abs);
    if (!s.isFile()) throw usage(`Not a file: ${path}`);
    size = s.size;
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw usage(`No such file: ${path}`);
  }
  if (size === 0) throw usage(`The file is empty: ${path}`);
  const mime = mimeOf(abs);
  if (!mime)
    throw usage(
      `roor cannot tell what kind of file ${basename(abs)} is. Use a picture, video, audio or 3D file.`
    );
  const slot = (
    await tools.call("create_upload", {
      filename: basename(abs),
      mime,
      bytes: size,
    })
  ).structured as unknown as UploadSlot;
  const parts = uploadParts(slot, size);
  const file = await openAsBlob(abs);
  const name = basename(abs);

  /**
   * One part, tried again after a dropped connection or a server error.
   * A 4xx is final: the address has expired or the upload was aborted
   * (a wrong size or type aborts the whole upload), so a retry cannot help.
   */
  const sendPart = async (p: (typeof parts)[number]) => {
    for (let attempt = 1; ; attempt++) {
      let res: Response | undefined;
      let lost: unknown;
      try {
        // The address is the permission, so no token goes with it.
        res = await fetchWithTimeout(
          f,
          p.url,
          {
            method: slot.method ?? "PUT",
            headers: slot.headers ?? { "content-type": mime },
            body: file.slice(p.start, p.end),
          },
          10 * 60_000
        );
      } catch (e) {
        lost = e;
      }
      if (res?.ok) return;
      const retry = lost !== undefined || (res !== undefined && res.status >= 500);
      if (retry && attempt < PART_TRIES) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
        continue;
      }
      if (lost !== undefined)
        throw new CliError(networkMessage(lost, "roor's file storage"), EXIT.ERROR, "network");
      throw new CliError(
        res!.status === 403
          ? `Uploading ${name} took too long or was refused. Try again.`
          : `Uploading ${name} failed (${res!.status}). Try again.`,
        EXIT.ERROR,
        "network"
      );
    }
  };

  // A few parts at a time; the first failure stops the rest.
  let next = 0;
  let failed: unknown;
  const lane = async () => {
    while (failed === undefined && next < parts.length) {
      const p = parts[next++]!;
      try {
        await sendPart(p);
      } catch (e) {
        failed ??= e;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL_PARTS, parts.length) }, lane)
  );
  if (failed !== undefined) throw failed;

  const done = (await tools.call("complete_upload", { key: slot.key }))
    .structured as { asset: Asset };
  return done.asset;
}

export async function importUrl(tools: Tools, url: string): Promise<Asset> {
  const r = (await tools.call("import_asset", { url })).structured as {
    asset: Asset;
  };
  return r.asset;
}

/**
 * Remembers what each typed reference became, so a retried command sends
 * the very same ids (and the server's request_id check sees the same
 * call) instead of uploading again.
 */
export type RefMemo = Record<string, ToolRef>;

export async function memoKey(raw: string, input: RefInput): Promise<string> {
  if (input.kind === "path") return `file:${await fileKey(input.path)}`;
  return `ref:${raw.trim()}`;
}

/** Turn a typed reference into what a tool takes, uploading if needed. */
export async function resolveRef(
  tools: Tools,
  raw: string,
  memo: RefMemo,
  onNew: (key: string, ref: ToolRef) => Promise<void>,
  say: (line: string) => void,
  f: Fetch = fetch
): Promise<ToolRef> {
  const input = classifyRef(raw, await fileExists(raw));
  const key = await memoKey(raw, input).catch(() => `ref:${raw}`);
  const known = memo[key];
  if (known) return known;
  let ref: ToolRef;
  switch (input.kind) {
    case "asset":
      ref = { asset_id: input.id };
      break;
    case "take":
      ref =
        input.index === undefined
          ? { generation_id: input.id }
          : { generation_id: input.id, index: input.index };
      break;
    case "url": {
      say(`Adding ${input.url} to your library…`);
      ref = { asset_id: (await importUrl(tools, input.url)).id };
      break;
    }
    case "path": {
      say(`Uploading ${basename(input.path)}…`);
      ref = { asset_id: (await uploadFile(tools, input.path, f)).id };
      break;
    }
    case "id": {
      // A take of yours, or else a file of yours.
      try {
        await tools.call("get_generation", { id: input.id });
        ref =
          input.index === undefined
            ? { generation_id: input.id }
            : { generation_id: input.id, index: input.index };
      } catch (e) {
        if (!(e instanceof ToolRefusal) || e.code !== "not_found") throw e;
        if (input.index !== undefined)
          throw usage(`No take ${input.id} (a #index only goes with a take).`);
        ref = { asset_id: input.id };
      }
      break;
    }
  }
  memo[key] = ref;
  await onNew(key, ref);
  return ref;
}
