import { describe, expect, it } from "vitest";
import { parse } from "../src/args.js";
import * as M from "../src/mapping.js";
import { CliError, EXIT } from "../src/exit.js";

function plan(cmd: M.Command, argv: string[]) {
  const { values, positionals } = parse(argv, cmd.specs);
  return cmd.build(values, positionals);
}

function usageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CliError);
    expect((e as CliError).exitCode).toBe(EXIT.USAGE);
    return (e as CliError).message;
  }
  throw new Error("expected a usage error");
}

describe("roor image", () => {
  it("maps every flag to generate_image", () => {
    const p = plan(M.image, [
      "a red kite",
      "-m", "seedream-5",
      "--size", "2K",
      "--aspect", "16:9",
      "-n", "3",
      "--ref", "./kite.png",
      "--ref", "https://example.com/a.jpg",
      "--transparent",
      "--seed", "42",
      "--set", "4",
      "--workspace", "ws1",
      "--project", "film1",
      "-o", ".",
    ]);
    expect(p.tool).toBe("generate_image");
    expect(p.many).toBe(true);
    expect(p.args).toEqual({
      prompt: "a red kite",
      model: "seedream-5",
      size: "2K",
      aspect_ratio: "16:9",
      count: 3,
      references: [{ $ref: "./kite.png" }, { $ref: "https://example.com/a.jpg" }],
      transparent_background: true,
      image_set: 4,
      seed: 42,
      workspace_id: "ws1",
      project_id: "film1",
    });
  });

  it("sends only what was given", () => {
    expect(plan(M.image, ["a red kite"]).args).toEqual({ prompt: "a red kite" });
  });

  it("takes an exact size as two numbers", () => {
    expect(plan(M.image, ["x", "--width", "1024", "--height", "768"]).args).toMatchObject({
      width: 1024,
      height: 768,
    });
  });

  it.each([
    [["x", "--width", "100"], "together"],
    [["x", "--size", "2K", "--width", "1", "--height", "1"], "not both"],
    [["x", "-n", "5"], "1 to 4"],
    [["x", "-n", "two"], "whole number"],
    [["x", "--seed", "-1"], "0 to"],
    [[], "prompt"],
    [["a", "b"], "quotes"],
  ])("refuses %j", (argv, words) => {
    expect(usageOf(() => plan(M.image, argv))).toContain(words);
  });

  it("an unknown flag is a usage error", () => {
    expect(usageOf(() => plan(M.image, ["x", "--colour", "red"]))).toContain("--colour");
  });
});

describe("roor video", () => {
  it("maps frames, references, sound and format", () => {
    const p = plan(M.video, [
      "a kite at dusk",
      "--resolution", "720p",
      "--duration", "5",
      "--aspect", "9:16",
      "--start", "take:abc123#1",
      "--end", "./end.png",
      "--ref", "asset:def456",
      "--no-audio",
      "--format", "MOV",
      "--negative", "rain",
      "--camera-fixed",
      "--draft",
    ]);
    expect(p).toMatchObject({ tool: "generate_video", kind: "video", many: false });
    expect(p.args).toEqual({
      prompt: "a kite at dusk",
      resolution: "720p",
      duration_seconds: 5,
      aspect_ratio: "9:16",
      start_frame: { $ref: "take:abc123#1" },
      end_frame: { $ref: "./end.png" },
      references: [{ $ref: "asset:def456" }],
      audio: false,
      output_format: "mov",
      negative_prompt: "rain",
      camera_fixed: true,
      draft: true,
    });
  });

  it("--duration auto and --extend", () => {
    expect(plan(M.video, ["x", "--duration", "auto", "--extend", "t1"]).args).toMatchObject({
      duration_seconds: "auto",
      mode: "extend",
      source_generation_id: "t1",
    });
    expect(plan(M.video, ["x", "--extend", "take:t3"]).args.source_generation_id).toBe("t3");
    expect(plan(M.video, ["x", "--edit", "t2", "--audio"]).args).toMatchObject({
      mode: "edit",
      source_generation_id: "t2",
      audio: true,
    });
  });

  it.each([
    [["x", "--duration", "5.5"], "whole seconds"],
    [["x", "--duration", "0"], "whole seconds"],
    [["x", "--extend", "a", "--edit", "b"], "not both"],
    [["x", "--audio", "--no-audio"], "not both"],
    [["x", "--format", "avi"], "mp4, mov"],
  ])("refuses %j", (argv, words) => {
    expect(usageOf(() => plan(M.video, argv))).toContain(words);
  });
});

describe("roor audio", () => {
  it("speak: script, voices by id or sample, direction", () => {
    const p = plan(M.audioSpeak, [
      "Hello there",
      "--voice", "v_warm",
      "--voice", "./me.wav",
      "--voice", "voice:v2",
      "--direction", "calm",
      "--language", "en",
      "--speech-rate", "-10",
    ]);
    expect(p.args).toEqual({
      task: "speak",
      script: "Hello there",
      voices: [{ voice_id: "v_warm" }, { $voice: "./me.wav" }, { voice_id: "v2" }],
      direction: "calm",
      language: "en",
      speech_rate: -10,
    });
  });

  it("sound: from a picture", () => {
    expect(plan(M.audioSound, ["waves", "--picture", "./sea.jpg", "--length", "8"]).args).toEqual({
      task: "reference",
      direction: "waves",
      picture: { $ref: "./sea.jpg" },
      length_seconds: 8,
    });
    expect(usageOf(() => plan(M.audioSound, []))).toContain("--picture");
  });

  it("dub: language, glossary and an srt file read later", () => {
    expect(
      plan(M.audioDub, ["take:v1", "--to", "es", "--glossary", "roor=roor", "--srt", "./a.srt", "--return-video"]).args
    ).toEqual({
      task: "dub",
      video: { $ref: "take:v1" },
      target_language: "es",
      glossary: [{ source: "roor", target: "roor" }],
      srt: { $file: "./a.srt" },
      return_video: true,
    });
    expect(usageOf(() => plan(M.audioDub, ["take:v1"]))).toContain("--to");
  });

  it("split: parts with descriptions", () => {
    expect(plan(M.audioSplit, ["./song.mp3", "--part", "speech", "--part", "music:the guitar"]).args).toEqual({
      task: "split",
      clip: { $ref: "./song.mp3" },
      parts: [{ kind: "speech" }, { kind: "music", description: "the guitar" }],
    });
    expect(usageOf(() => plan(M.audioSplit, ["./a.mp3", "--part", "drums"]))).toContain("speech");
  });
});

describe("roor 3d, upscale, final", () => {
  it("3d needs a model and takes views", () => {
    expect(usageOf(() => plan(M.threeD, ["a chair"]))).toContain("-m");
    expect(
      plan(M.threeD, ["a chair", "-m", "hunyuan-3d", "--image", "front=./f.png", "--image", "./b.png", "--no-texture", "--faces", "20000"]).args
    ).toEqual({
      model: "hunyuan-3d",
      prompt: "a chair",
      images: [{ $ref: "./f.png", view: "front" }, { $ref: "./b.png" }],
      textured: false,
      faces: 20000,
    });
  });

  it("upscale: words stay words, factors become numbers", () => {
    expect(plan(M.upscale, ["take:t1", "--to", "4K"]).args).toEqual({
      source: { $ref: "take:t1" },
      target: "4K",
    });
    expect(plan(M.upscale, ["./a.png", "--to", "2x"]).args.target).toBe(2);
  });

  it("final: draft id, 1080p or 4K", () => {
    expect(plan(M.final, ["take:d1", "--to", "4k"]).args).toEqual({ draft_id: "d1", resolution: "4K" });
    expect(usageOf(() => plan(M.final, ["d1", "--to", "720p"]))).toContain("1080p, 4K");
  });
});

describe("estimate", () => {
  it("keeps what estimate_cost reads and drops the rest", () => {
    const p = plan(M.video, ["x", "--resolution", "1080p", "--negative", "rain", "--project", "p", "--workspace", "w"]);
    expect(M.toEstimate(p)).toEqual({
      kind: "video",
      prompt: "x",
      resolution: "1080p",
      workspace_id: "w",
    });
  });

  it("final is priced as kind final", () => {
    expect(M.toEstimate(plan(M.final, ["d1"]))).toEqual({ kind: "final", draft_id: "d1" });
  });
});
