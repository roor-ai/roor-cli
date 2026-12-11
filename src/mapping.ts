/**
 * Flags → tool arguments, for every command that makes something. Pure:
 * no network, no files. A reference the person typed (a path, an
 * address, an id) is left as `{ $ref: "<typed>" }`; the command resolves
 * it (uploading files) just before the call.
 */
import {
  TAKE_FLAGS,
  WALLET_FLAGS,
  bool,
  compact,
  int,
  list,
  one,
  oneOf,
  str,
  type Specs,
  type Values,
} from "./args.js";
import { usage } from "./exit.js";

export interface RefSlot {
  $ref: string;
}
export const slot = (raw: string): RefSlot => ({ $ref: raw });
export const isSlot = (v: unknown): v is RefSlot =>
  !!v && typeof v === "object" && typeof (v as RefSlot).$ref === "string";

export type EstimateKind = "image" | "video" | "audio" | "3d" | "upscale" | "final";

export interface Plan {
  tool: string;
  args: Record<string, unknown>;
  /** estimate_cost's `kind` for this plan. */
  kind: EstimateKind;
  /** generate_image returns { takes: [...] }; the others one take. */
  many: boolean;
}

export interface Command {
  specs: Specs;
  build(values: Values, positionals: string[]): Plan;
}

const MODEL: Specs = { model: { type: "string", short: "m" } };

// ── image ────────────────────────────────────────────────────────────
export const image: Command = {
  specs: {
    ...TAKE_FLAGS,
    ...WALLET_FLAGS,
    ...MODEL,
    size: { type: "string" },
    width: { type: "string" },
    height: { type: "string" },
    aspect: { type: "string" },
    count: { type: "string", short: "n" },
    ref: { type: "string", multiple: true },
    transparent: { type: "boolean" },
    seed: { type: "string" },
    set: { type: "string" },
  },
  build(v, pos) {
    const prompt = one(pos, "prompt")!;
    const width = int(v, "width", 1, 20000);
    const height = int(v, "height", 1, 20000);
    if ((width === undefined) !== (height === undefined))
      throw usage("Give --width and --height together.");
    const size = str(v, "size");
    if (size && width !== undefined)
      throw usage("Use --size or --width/--height, not both.");
    const refs = list(v, "ref");
    if (refs.length > 20) throw usage("At most 20 --ref.");
    return {
      tool: "generate_image",
      kind: "image",
      many: true,
      args: compact({
        prompt,
        model: str(v, "model"),
        size,
        width,
        height,
        aspect_ratio: str(v, "aspect"),
        count: int(v, "count", 1, 4),
        references: refs.length ? refs.map(slot) : undefined,
        transparent_background: bool(v, "transparent"),
        image_set: int(v, "set", 1, 15),
        seed: int(v, "seed", 0, 4294967295),
        workspace_id: str(v, "workspace"),
        project_id: str(v, "project"),
      }),
    };
  },
};

// ── video ────────────────────────────────────────────────────────────
export const video: Command = {
  specs: {
    ...TAKE_FLAGS,
    ...WALLET_FLAGS,
    ...MODEL,
    resolution: { type: "string" },
    duration: { type: "string" },
    aspect: { type: "string" },
    start: { type: "string" },
    end: { type: "string" },
    ref: { type: "string", multiple: true },
    audio: { type: "boolean" },
    "no-audio": { type: "boolean" },
    format: { type: "string" },
    extend: { type: "string" },
    edit: { type: "string" },
    draft: { type: "boolean" },
    negative: { type: "string" },
    seed: { type: "string" },
    "camera-fixed": { type: "boolean" },
  },
  build(v, pos) {
    const prompt = one(pos, "prompt")!;
    if (v.audio && v["no-audio"])
      throw usage("Use --audio or --no-audio, not both.");
    const extend = str(v, "extend")?.replace(/^take:/, "");
    const edit = str(v, "edit")?.replace(/^take:/, "");
    if (extend && edit) throw usage("Use --extend or --edit, not both.");
    let duration: number | "auto" | undefined;
    const d = str(v, "duration");
    if (d !== undefined) {
      if (d.toLowerCase() === "auto") duration = "auto";
      else if (/^\d+$/.test(d) && +d >= 1 && +d <= 120) duration = +d;
      else throw usage("--duration must be whole seconds (1 to 120) or auto.");
    }
    const start = str(v, "start");
    const end = str(v, "end");
    const refs = list(v, "ref");
    if (refs.length > 20) throw usage("At most 20 --ref.");
    return {
      tool: "generate_video",
      kind: "video",
      many: false,
      args: compact({
        prompt,
        model: str(v, "model"),
        resolution: str(v, "resolution"),
        duration_seconds: duration,
        aspect_ratio: str(v, "aspect"),
        start_frame: start ? slot(start) : undefined,
        end_frame: end ? slot(end) : undefined,
        references: refs.length ? refs.map(slot) : undefined,
        audio: v["no-audio"] ? false : v.audio ? true : undefined,
        negative_prompt: str(v, "negative"),
        seed: int(v, "seed", 0, 4294967295),
        camera_fixed: bool(v, "camera-fixed"),
        output_format: oneOf(v, "format", ["mp4", "mov"] as const),
        mode: extend ? "extend" : edit ? "edit" : undefined,
        source_generation_id: extend ?? edit,
        draft: bool(v, "draft"),
        workspace_id: str(v, "workspace"),
        project_id: str(v, "project"),
      }),
    };
  },
};

// ── audio ────────────────────────────────────────────────────────────
const AUDIO_COMMON: Specs = {
  ...TAKE_FLAGS,
  ...WALLET_FLAGS,
  ...MODEL,
  format: { type: "string" },
};

/** A voice: an id from `roor voices`, or a sample (file, address, asset:). */
function voiceArg(raw: string): Record<string, unknown> {
  const s = raw.trim();
  if (s.startsWith("voice:")) return { voice_id: s.slice(6) };
  if (
    /^https?:\/\//i.test(s) ||
    s.startsWith("asset:") ||
    s.startsWith("take:") ||
    /[\\/.~]/.test(s)
  )
    return { $voice: s };
  return { voice_id: s };
}

export const audioSpeak: Command = {
  specs: {
    ...AUDIO_COMMON,
    voice: { type: "string", multiple: true },
    direction: { type: "string" },
    language: { type: "string" },
    length: { type: "string" },
    "sample-rate": { type: "string" },
    "speech-rate": { type: "string" },
    "loudness-rate": { type: "string" },
    "pitch-rate": { type: "string" },
    subtitles: { type: "boolean" },
  },
  build(v, pos) {
    const script = one(pos, "script")!;
    const voices = list(v, "voice");
    if (voices.length > 10) throw usage("At most 10 --voice.");
    return {
      tool: "generate_audio",
      kind: "audio",
      many: false,
      args: compact({
        task: "speak",
        script,
        model: str(v, "model"),
        voices: voices.length ? voices.map(voiceArg) : undefined,
        direction: str(v, "direction"),
        language: str(v, "language"),
        length_seconds: int(v, "length", 1, 600),
        format: str(v, "format"),
        sample_rate: int(v, "sample-rate", 1, 400000),
        speech_rate: int(v, "speech-rate", -100, 100),
        loudness_rate: int(v, "loudness-rate", -100, 100),
        pitch_rate: int(v, "pitch-rate", -100, 100),
        subtitles: bool(v, "subtitles"),
        workspace_id: str(v, "workspace"),
        project_id: str(v, "project"),
      }),
    };
  },
};

export const audioSound: Command = {
  specs: {
    ...AUDIO_COMMON,
    picture: { type: "string" },
    video: { type: "string" },
    length: { type: "string" },
    "return-video": { type: "boolean" },
  },
  build(v, pos) {
    const direction = one(pos, "description of the sound", false);
    const picture = str(v, "picture");
    const vid = str(v, "video");
    if (!picture && !vid && !direction)
      throw usage("Say what it should sound like, or give --picture or --video.");
    return {
      tool: "generate_audio",
      kind: "audio",
      many: false,
      args: compact({
        task: "reference",
        direction,
        model: str(v, "model"),
        picture: picture ? slot(picture) : undefined,
        video: vid ? slot(vid) : undefined,
        length_seconds: int(v, "length", 1, 600),
        return_video: bool(v, "return-video"),
        format: str(v, "format"),
        workspace_id: str(v, "workspace"),
        project_id: str(v, "project"),
      }),
    };
  },
};

export const audioDub: Command = {
  specs: {
    ...AUDIO_COMMON,
    to: { type: "string" },
    language: { type: "string" },
    srt: { type: "string" },
    glossary: { type: "string", multiple: true },
    "return-video": { type: "boolean" },
    subtitles: { type: "boolean" },
  },
  build(v, pos) {
    const source = one(pos, "video (a take, file or address)")!;
    const to = str(v, "to");
    if (!to) throw usage("Give the language to dub into: --to es");
    const glossary = list(v, "glossary").map((g) => {
      const i = g.indexOf("=");
      return i < 0
        ? { source: g }
        : { source: g.slice(0, i).trim(), target: g.slice(i + 1).trim() };
    });
    return {
      tool: "generate_audio",
      kind: "audio",
      many: false,
      args: compact({
        task: "dub",
        video: slot(source),
        target_language: to,
        language: str(v, "language"),
        model: str(v, "model"),
        // Read from the file by the command, never sent as a path.
        srt: str(v, "srt") ? { $file: str(v, "srt")! } : undefined,
        glossary: glossary.length ? glossary : undefined,
        return_video: bool(v, "return-video"),
        subtitles: bool(v, "subtitles"),
        format: str(v, "format"),
        workspace_id: str(v, "workspace"),
        project_id: str(v, "project"),
      }),
    };
  },
};

const PART_KINDS = ["speech", "music", "effects", "other"] as const;

export const audioSplit: Command = {
  specs: {
    ...AUDIO_COMMON,
    part: { type: "string", multiple: true },
  },
  build(v, pos) {
    const clip = one(pos, "clip (a take, file or address)")!;
    const parts = list(v, "part").map((p) => {
      const [k, ...rest] = p.split(":");
      const kind = PART_KINDS.find((x) => x === k!.trim().toLowerCase());
      if (!kind)
        throw usage(`--part must start with one of: ${PART_KINDS.join(", ")}.`);
      const description = rest.join(":").trim();
      return description ? { kind, description } : { kind };
    });
    return {
      tool: "generate_audio",
      kind: "audio",
      many: false,
      args: compact({
        task: "split",
        clip: slot(clip),
        parts: parts.length ? parts : undefined,
        model: str(v, "model"),
        format: str(v, "format"),
        workspace_id: str(v, "workspace"),
        project_id: str(v, "project"),
      }),
    };
  },
};

// ── 3d ───────────────────────────────────────────────────────────────
const VIEWS = ["front", "back", "left", "right"] as const;

export const threeD: Command = {
  specs: {
    ...TAKE_FLAGS,
    ...WALLET_FLAGS,
    ...MODEL,
    image: { type: "string", multiple: true },
    format: { type: "string" },
    material: { type: "string" },
    "mesh-mode": { type: "string" },
    detail: { type: "string" },
    faces: { type: "string" },
    "texture-size": { type: "string" },
    "hd-texture": { type: "boolean" },
    "keep-alpha": { type: "boolean" },
    "t-pose": { type: "boolean" },
    "no-texture": { type: "boolean" },
    seed: { type: "string" },
    quality: { type: "string" },
  },
  build(v, pos) {
    const prompt = one(pos, "prompt", false);
    const model = str(v, "model");
    if (!model)
      throw usage("Pick a 3D model with -m (see: roor models --kind 3d).");
    const images = list(v, "image").map((raw) => {
      // "front=./a.png" names the view; a plain path does not.
      const m = /^(front|back|left|right)=(.+)$/i.exec(raw);
      if (!m) return slot(raw);
      const view = VIEWS.find((x) => x === m[1]!.toLowerCase())!;
      return { ...slot(m[2]!), view };
    });
    if (!prompt && !images.length)
      throw usage("Give a prompt, or pictures with --image.");
    if (images.length > 10) throw usage("At most 10 --image.");
    return {
      tool: "generate_3d",
      kind: "3d",
      many: false,
      args: compact({
        model,
        prompt,
        images: images.length ? images : undefined,
        format: str(v, "format"),
        material: str(v, "material"),
        mesh_mode: str(v, "mesh-mode"),
        detail: str(v, "detail"),
        faces: int(v, "faces", 1, 10_000_000),
        texture_size: str(v, "texture-size"),
        hd_texture: bool(v, "hd-texture"),
        keep_alpha: bool(v, "keep-alpha"),
        t_pose: bool(v, "t-pose"),
        textured: v["no-texture"] ? false : undefined,
        seed: int(v, "seed", 0, 4294967295),
        quality: str(v, "quality"),
        workspace_id: str(v, "workspace"),
        project_id: str(v, "project"),
      }),
    };
  },
};

// ── upscale, final ───────────────────────────────────────────────────
export const upscale: Command = {
  specs: {
    ...TAKE_FLAGS,
    ...MODEL,
    to: { type: "string" },
    version: { type: "string" },
    fps: { type: "string" },
  },
  build(v, pos) {
    const source = one(pos, "take or file to upscale")!;
    const to = str(v, "to");
    return {
      tool: "upscale",
      kind: "upscale",
      many: false,
      args: compact({
        source: slot(source),
        // "4K", "1080p" as words; "2" or "2x" as a factor.
        target:
          to === undefined
            ? undefined
            : /^\d+(\.\d+)?x?$/i.test(to)
              ? Number(to.replace(/x$/i, ""))
              : to,
        version: str(v, "version"),
        fps: int(v, "fps", 1, 240),
        model: str(v, "model"),
      }),
    };
  },
};

export const final: Command = {
  specs: {
    ...TAKE_FLAGS,
    to: { type: "string" },
    format: { type: "string" },
  },
  build(v, pos) {
    const draft = one(pos, "draft take id")!;
    return {
      tool: "finalize_draft",
      kind: "final",
      many: false,
      args: compact({
        draft_id: draft.replace(/^take:/, ""),
        resolution: oneOf(v, "to", ["1080p", "4K"] as const),
        output_format: oneOf(v, "format", ["mp4", "mov"] as const),
      }),
    };
  },
};

/** estimate_cost reads these fields; the rest only matter to the take. */
const ESTIMATE_FIELDS = new Set([
  "aspect_ratio", "audio", "clip", "count", "detail", "draft", "draft_id",
  "duration_seconds", "end_frame", "faces", "format", "fps", "hd_texture",
  "height", "image_set", "images", "keep_alpha", "length_seconds",
  "material", "mesh_mode", "mode", "model", "output_format", "parts",
  "picture", "prompt", "quality", "references", "resolution", "script",
  "seed", "size", "source", "source_generation_id", "start_frame", "t_pose",
  "target", "task", "texture_size", "textured", "transparent_background",
  "version", "video", "voices", "width", "workspace_id",
]);

/** `roor cost …` and `--dry-run`: the same flags, priced, nothing spent. */
export function toEstimate(plan: Plan): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: plan.kind };
  for (const [k, val] of Object.entries(plan.args))
    if (ESTIMATE_FIELDS.has(k)) out[k] = val;
  return out;
}

/** The commands `roor cost <kind>` accepts, by the word typed. */
export const COSTABLE: Record<string, Command> = {
  image,
  video,
  "3d": threeD,
  upscale,
  final,
  speak: audioSpeak,
  sound: audioSound,
  dub: audioDub,
  split: audioSplit,
};
