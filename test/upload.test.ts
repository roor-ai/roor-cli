import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CliError } from "../src/exit.js";
import { uploadFile, uploadParts } from "../src/refs.js";
import type { Tools } from "../src/session.js";

/**
 * Uploads go to roor's own address in parts (MCP security F1): part n of
 * part_count to upload_url/n, each part_size bytes but the last, then
 * complete_upload. One part, or a server that names no parts, is one PUT.
 */

async function file(bytes: number) {
  const dir = await mkdtemp(join(tmpdir(), "roor-up-"));
  const path = join(dir, "clip.png");
  await writeFile(path, Buffer.from(Array.from({ length: bytes }, (_, i) => i % 251)));
  return path;
}

function fakeTools(slot: Record<string, unknown>) {
  const calls: string[] = [];
  const tools: Tools = {
    async call(name, args) {
      calls.push(name);
      if (name === "create_upload") return { structured: slot, text: "" };
      if (name === "complete_upload") return { structured: { asset: { id: `asset_${args.key}` } }, text: "" };
      throw new Error(`unexpected tool ${name}`);
    },
    async close() {},
  };
  return { tools, calls };
}

function fakeFetch(answer: (url: string, attempt: number) => number = () => 200) {
  const puts: { url: string; bytes: number[]; type: string | null }[] = [];
  const tries = new Map<string, number>();
  const f = (async (url: string, init: RequestInit) => {
    const n = (tries.get(url) ?? 0) + 1;
    tries.set(url, n);
    const body = new Uint8Array(await (init.body as Blob).arrayBuffer());
    puts.push({ url, bytes: [...body], type: new Headers(init.headers).get("content-type") });
    return new Response("", { status: answer(url, n) });
  }) as unknown as typeof fetch;
  return { f, puts, tries };
}

const BASE = "https://dl.example/u/k1.tok";

describe("uploadParts", () => {
  it("names each part and its byte range", () => {
    expect(uploadParts({ upload_url: BASE, key: "h", part_size: 10, part_count: 3 }, 25)).toEqual([
      { url: `${BASE}/1`, start: 0, end: 10 },
      { url: `${BASE}/2`, start: 10, end: 20 },
      { url: `${BASE}/3`, start: 20, end: 25 },
    ]);
  });

  it("one part, or no part plan, is one PUT to the address", () => {
    expect(uploadParts({ upload_url: BASE, key: "h", part_size: 10, part_count: 1 }, 7)).toEqual([
      { url: BASE, start: 0, end: 7 },
    ]);
    expect(uploadParts({ upload_url: BASE, key: "h" }, 7)).toEqual([{ url: BASE, start: 0, end: 7 }]);
  });

  it("refuses a part plan that does not add up to the file", () => {
    expect(() => uploadParts({ upload_url: BASE, key: "h", part_size: 10, part_count: 2 }, 25)).toThrow(CliError);
    expect(() => uploadParts({ upload_url: BASE, key: "h", part_size: 10, part_count: 4 }, 25)).toThrow(CliError);
    expect(() => uploadParts({ upload_url: BASE, key: "h", part_size: 0, part_count: 3 }, 25)).toThrow(CliError);
  });
});

describe("uploadFile", () => {
  it("sends every part with its own bytes and type, then completes", async () => {
    const path = await file(25);
    const { tools, calls } = fakeTools({
      upload_url: BASE,
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      part_size: 10,
      part_count: 3,
      key: "k1.handle",
    });
    const { f, puts } = fakeFetch();
    const asset = await uploadFile(tools, path, f);
    expect(asset.id).toBe("asset_k1.handle");
    expect(calls).toEqual(["create_upload", "complete_upload"]);
    const byUrl = Object.fromEntries(puts.map((p) => [p.url, p]));
    expect(Object.keys(byUrl).sort()).toEqual([`${BASE}/1`, `${BASE}/2`, `${BASE}/3`]);
    expect(byUrl[`${BASE}/1`]!.bytes).toEqual(Array.from({ length: 10 }, (_, i) => i));
    expect(byUrl[`${BASE}/3`]!.bytes).toEqual(Array.from({ length: 5 }, (_, i) => 20 + i));
    expect(puts.every((p) => p.type === "image/png")).toBe(true);
  });

  it("an old server with no part plan gets the whole file in one PUT", async () => {
    const path = await file(7);
    const { tools } = fakeTools({ upload_url: "https://store.example/put?sig", key: "up/u/x.png" });
    const { f, puts } = fakeFetch();
    await uploadFile(tools, path, f);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.url).toBe("https://store.example/put?sig");
    expect(puts[0]!.bytes).toHaveLength(7);
  });

  it("a server error on a part is tried again", async () => {
    const path = await file(25);
    const { tools, calls } = fakeTools({ upload_url: BASE, part_size: 10, part_count: 3, key: "h" });
    const { f, tries } = fakeFetch((url, n) => (url.endsWith("/2") && n === 1 ? 503 : 200));
    await uploadFile(tools, path, f);
    expect(tries.get(`${BASE}/2`)).toBe(2);
    expect(calls).toContain("complete_upload");
  });

  it("a refusal is final: no retry and no complete_upload", async () => {
    const path = await file(25);
    const { tools, calls } = fakeTools({ upload_url: BASE, part_size: 10, part_count: 3, key: "h" });
    const { f, tries } = fakeFetch((url) => (url.endsWith("/1") ? 403 : 200));
    await expect(uploadFile(tools, path, f)).rejects.toThrow(/took too long or was refused/);
    expect(tries.get(`${BASE}/1`)).toBe(1);
    expect(calls).not.toContain("complete_upload");
  });

  it("gives up after three tries of a failing part", async () => {
    const path = await file(25);
    const { tools, calls } = fakeTools({ upload_url: BASE, part_size: 10, part_count: 3, key: "h" });
    const { f, tries } = fakeFetch((url) => (url.endsWith("/3") ? 500 : 200));
    await expect(uploadFile(tools, path, f)).rejects.toThrow(/failed \(500\)/);
    expect(tries.get(`${BASE}/3`)).toBe(3);
    expect(calls).not.toContain("complete_upload");
  });
});
