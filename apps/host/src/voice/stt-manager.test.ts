import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KOKORO_EN_TTS_MODEL_ID, KOKORO_TTS_MODEL_ID, LOCAL_STT_MODELS } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Repo } from "../storage/repo.ts";
import { kokoroModelForSpeech, kokoroSpeechText } from "./kokoro.ts";
import { resolveSherpaAsrThreads } from "./recognizer.ts";
import * as sherpa from "./sherpa-worker.ts";
import { LocalVoiceManager, type VoiceError, type VoiceExecFileFn, wrapPcm16kMonoWav } from "./stt-manager.ts";

function createFakeRepo(): Repo {
  const kv = new Map<string, unknown>();
  return {
    getKv: <T>(key: string) => kv.get(key) as T | undefined,
    setKv: (key: string, value: unknown) => {
      kv.set(key, value);
    },
  } as unknown as Repo;
}

describe("LocalVoiceManager remote-safe downloads & transcription", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeModelsDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-voice-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it.each([true, false])(
    "keeps the 2.0.3 CLI offline and gates all 2.0.4 workers (bundled=%s)",
    async (hasBundledLibs) => {
      const modelsDir = makeModelsDir();
      const runtime = join(modelsDir, "_runtime", "sherpa-onnx");
      const lib = join(runtime, "lib");
      const dir = join(modelsDir, "addon");
      const path = join(dir, "sherpa-onnx.node");
      const install = (target: string, files: string[]) => {
        mkdirSync(target, { recursive: true });
        for (const file of files) writeFileSync(join(target, file), "fixture");
      };
      install(join(runtime, "bin"), ["sherpa-onnx-offline", "sherpa-onnx-offline-tts"]);
      mkdirSync(lib);
      writeFileSync(join(runtime, "version.json"), '{"version":"2.0.3"}');
      const sttDir = (id: string) => join(modelsDir, LOCAL_STT_MODELS.find((model) => model.id === id)!.dirName!);
      install(sttDir("sensevoice-small-int8"), ["model.int8.onnx", "tokens.txt"]);
      install(sttDir("x-asr-160ms"), ["encoder.int8.onnx", "decoder.onnx", "joiner.int8.onnx", "tokens.txt"]);
      install(join(modelsDir, "tts", KOKORO_TTS_MODEL_ID), [
        "model.int8.onnx",
        "voices.bin",
        "tokens.txt",
        "lexicon.txt",
      ]);
      vi.spyOn(sherpa, "resolveSherpaAddonInfo").mockReturnValue({ path, dir, version: "2.0.4", hasBundledLibs });
      const run = vi.spyOn(sherpa.SherpaWorker.prototype, "run").mockImplementation(async (_, job) => {
        if (!job) return "";
        return "pcm" in job ? '{"text":"preview"}' : null; // Exercise both CLI fallbacks.
      });
      const fetchFn = vi.fn<typeof fetch>();
      const cli: string[] = [];
      const manager = new LocalVoiceManager({
        modelsDir,
        repo: createFakeRepo(),
        platform: "darwin",
        fetchFn,
        getEnv: () => ({ DYLD_LIBRARY_PATH: "other" }),
        execFileFn: async (file, args, opts) => {
          cli.push(file);
          expect(opts.env?.DYLD_LIBRARY_PATH).toBe(`${lib}:other`);
          const output = args.find((arg) => arg.startsWith("--output-filename="));
          if (output) writeFileSync(output.slice("--output-filename=".length), Buffer.alloc(80));
          return { stdout: '{"text":"fallback"}', stderr: "" };
        },
      });
      try {
        expect(manager.getStatus()).toMatchObject({
          sherpaAvailable: true,
          incrementalDictation: hasBundledLibs,
          livePreviewReady: hasBundledLibs,
        });
        expect(await manager.prepareDictation()).toBe(hasBundledLibs);
        const preview = manager.previewDictation(
          "owner",
          { session: "session", index: 0, pcm: "AAA=", final: true },
          new AbortController().signal,
        );
        if (hasBundledLibs) await expect(preview).resolves.toBe("preview");
        else await expect(preview).rejects.toMatchObject({ code: "preview_unavailable" });
        expect(
          (await manager.transcribeAudio({ bytes: wrapPcm16kMonoWav(Buffer.alloc(128, 1)), mime: "audio/wav" })).text,
        ).toBe("fallback");
        expect((await manager.synthesizeSpeech({ text: "hello" })).bytes).toHaveLength(80);
        expect(run).toHaveBeenCalledTimes(hasBundledLibs ? 4 : 0);
        for (const [options] of run.mock.calls) {
          expect(options.addon).toBe(path);
          expect(options.env.DYLD_LIBRARY_PATH).toBe(`${dir}:other`);
        }
        expect(cli).toEqual(
          ["sherpa-onnx-offline", "sherpa-onnx-offline-tts"].map((name) => join(runtime, "bin", name)),
        );
        expect(fetchFn).not.toHaveBeenCalled();
      } finally {
        await manager.close();
      }
    },
  );

  it("only activates a complete Kokoro pack and preserves saved provider and voice choices", async () => {
    const repo = createFakeRepo();
    const modelsDir = makeModelsDir();
    const path = join(modelsDir, "tts", KOKORO_TTS_MODEL_ID);
    mkdirSync(path, { recursive: true });
    const manager = new LocalVoiceManager({ repo, modelsDir });
    try {
      const kokoro = () => manager.getStatus().ttsModels.find((m) => m.id === KOKORO_TTS_MODEL_ID);
      for (const name of ["voices.bin", "model.int8.onnx", "tokens.txt", "lexicon-zh.txt", "lexicon-us-en.txt"]) {
        expect(kokoro()?.installed).toBe(false);
        writeFileSync(join(path, name), "test");
      }
      expect(kokoro()).toMatchObject({ installed: true, active: true, recommended: true });
      manager.updateConfig({ ttsProvider: "edge_neural", ttsLocalSpeakerId: 59 });
    } finally {
      await manager.close();
    }
    const reopened = new LocalVoiceManager({ repo, modelsDir });
    try {
      reopened.updateConfig({ language: "zh" });
      expect(reopened.getConfig()).toMatchObject({ ttsProvider: "edge_neural", ttsLocalSpeakerId: 59 });
    } finally {
      await reopened.close();
    }
  });

  it("keeps English numbers in English and leaves other languages unassigned", async () => {
    const text = "All 12 tests passed. The update is 85% complete.";
    expect(await kokoroModelForSpeech(text)).toBe(KOKORO_EN_TTS_MODEL_ID);
    expect(kokoroSpeechText(text, KOKORO_EN_TTS_MODEL_ID)).toBe(
      "All twelve tests passed. The update is eighty five percent complete.",
    );
    expect(kokoroSpeechText("Build 101 reached 99.5%.", KOKORO_EN_TTS_MODEL_ID)).toBe(
      "Build one hundred one reached ninety nine point five percent.",
    );
    expect(kokoroSpeechText("进度达到85%。", KOKORO_TTS_MODEL_ID)).toBe("进度达到百分之85。");
    expect(kokoroSpeechText("85%", KOKORO_TTS_MODEL_ID)).toBe("百分之85");
    expect(await kokoroModelForSpeech("Bonjour tout le monde.")).toBeNull();
    expect(await kokoroModelForSpeech("今日は晴れです。")).toBeNull();
    expect(await kokoroModelForSpeech("1234")).toBeNull();
    expect(await kokoroModelForSpeech("Hello", "es-ES")).toBeNull();
  });

  it("chooses installed Kokoro defaults by language and retains explicit model and speaker choices", async () => {
    const modelsDir = makeModelsDir();
    const binary = join(modelsDir, "tts-cli");
    writeFileSync(binary, "test");
    const install = (id: string) => {
      const dir = join(modelsDir, "tts", id);
      mkdirSync(dir, { recursive: true });
      for (const f of ["voices.bin", "model.int8.onnx", "tokens.txt", "lexicon.txt"])
        writeFileSync(join(dir, f), "test");
    };
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      autoInstallRuntime: false,
      getEnv: () => ({ RAMULUS_SHERPA_ONNX_TTS_BIN: binary }),
      execFileFn: async (_bin, args) => {
        const output = args.find((a) => a.startsWith("--output-filename="))!.slice("--output-filename=".length);
        writeFileSync(output, Buffer.alloc(80));
        return { stdout: "", stderr: "" };
      },
    });
    const say = async (
      text: string,
      overrides: { language?: string; speakerId?: number; modelId?: typeof KOKORO_TTS_MODEL_ID } = {},
    ) => (await manager.synthesizeSpeech({ text, ...overrides })).voice;
    try {
      const zh = `${KOKORO_TTS_MODEL_ID}#3`;
      const en = `${KOKORO_EN_TTS_MODEL_ID}#3`;
      install(KOKORO_TTS_MODEL_ID);
      expect(await say("Hello world.")).toBe(zh);
      install(KOKORO_EN_TTS_MODEL_ID);
      expect(await say("Good morning. Your report is ready.")).toBe(en);
      expect(await say("Hello!")).toBe(en);
      expect(await say("在 GitHub 查看最新的报告。")).toBe(zh);
      expect(await say("测试")).toBe(zh);
      expect(await say("42", { language: "en-US" })).toBe(en);
      expect(await say("Test", { language: "zh-CN" })).toBe(zh);
      expect(await say("Hello world.", { language: "fr" })).toBe(zh);
      expect(await say("Bonjour tout le monde.")).toBe(zh);
      expect(await say("Hello", { modelId: KOKORO_TTS_MODEL_ID })).toBe(zh);
      expect(await say("Hello", { speakerId: 59 })).toBe(`${KOKORO_TTS_MODEL_ID}#59`);
      manager.updateConfig({ ttsLocalModelId: KOKORO_TTS_MODEL_ID, ttsLocalSpeakerId: 3 });
      expect(await say("Hello")).toBe(zh);
      manager.updateConfig({ ttsKokoroAuto: true });
      expect(await say("Hello")).toBe(en);
      manager.deleteTtsModel(KOKORO_TTS_MODEL_ID);
      expect(await say("Hello")).toBe(en);
      install(KOKORO_TTS_MODEL_ID);
      expect(await say("早上好。")).toBe(zh);
    } finally {
      await manager.close();
    }
  });

  it("prefills only missing vocabularies and persists an intentional clear", async () => {
    const repo = createFakeRepo();
    const modelsDir = makeModelsDir();
    const manager = new LocalVoiceManager({ repo, modelsDir });
    expect(manager.getConfig().terms).toContainEqual({ term: "Ramulus" });
    manager.updateConfig({ terms: [] });
    manager.updateConfig({ language: "zh" });
    await manager.close();
    const reopened = new LocalVoiceManager({ repo, modelsDir });
    expect(reopened.getConfig().terms).toEqual([]);
    expect(() => reopened.updateConfig({ terms: [{ term: "pnpm" }, { term: "PNPM" }] })).toThrow();
    await reopened.close();
  });

  it("starts STT model and Sherpa runtime downloads in the background immediately (Relay/tunnel-safe)", async () => {
    const modelsDir = makeModelsDir();
    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });

    const mockFetch: typeof fetch = async () => {
      await downloadGate;
      return new Response(Buffer.from("fake-archive-bytes"), {
        status: 200,
        headers: { "content-length": "18" },
      });
    };

    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      fetchFn: mockFetch,
      autoInstallRuntime: false,
      extractArchiveFn: async (_archive, destDir) => {
        mkdirSync(destDir, { recursive: true });
        writeFileSync(join(destDir, "model.int8.onnx"), Buffer.from("onnx"));
        writeFileSync(join(destDir, "tokens.txt"), "a\n");
      },
    });

    const started = manager.startDownloadModel("sensevoice-small-int8", "cn_mirror");
    expect(started.downloading).toBe(true);
    expect(started.installed).toBe(false);
    expect(manager.getStatus().models.find((m) => m.id === "sensevoice-small-int8")?.downloading).toBe(true);

    releaseDownload();
    await vi.waitFor(() => {
      const st = manager.getStatus().models.find((m) => m.id === "sensevoice-small-int8");
      expect(st?.downloading).toBe(false);
      expect(st?.installed).toBe(true);
    });
    expect(manager.getConfig().activeModelId).toBe("sensevoice-small-int8");
    await manager.close();
  });

  it("rejects header-only 44-byte WAV uploads with empty_audio instead of running ASR", async () => {
    const modelsDir = makeModelsDir();
    const modelDir = join(modelsDir, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "model.int8.onnx"), Buffer.from("onnx"));
    writeFileSync(join(modelDir, "tokens.txt"), "a\n");
    const fakeBin = join(modelsDir, "fake-sherpa");
    writeFileSync(fakeBin, "#!/bin/sh\n");

    const execSpy = vi.fn();
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      getEnv: () => ({ RAMULUS_SHERPA_ONNX_BIN: fakeBin }),
      execFileFn: execSpy,
      autoInstallRuntime: false,
    });

    await expect(
      manager.transcribeAudio({
        bytes: Buffer.alloc(44),
        mime: "audio/wav",
        fileName: "empty.wav",
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "empty_audio",
    } satisfies Partial<VoiceError>);
    expect(execSpy).not.toHaveBeenCalled();
    await manager.close();
  });

  it("parses Sherpa-ONNX JSON from stderr fallback and forwards AbortSignal to execFile", async () => {
    const modelsDir = makeModelsDir();
    const modelDir = join(modelsDir, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "model.int8.onnx"), Buffer.from("onnx"));
    writeFileSync(join(modelDir, "tokens.txt"), "a\n");
    const fakeBin = join(modelsDir, "fake-sherpa");
    writeFileSync(fakeBin, "#!/bin/sh\n");

    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      getEnv: () => ({ RAMULUS_SHERPA_ONNX_BIN: fakeBin }),
      autoInstallRuntime: false,
      execFileFn: async (_file, args, opts) => {
        expect(args.filter((arg) => arg.startsWith("--num-threads="))).toEqual(["--num-threads=2"]);
        observedSignal = opts.signal;
        return {
          stdout: "",
          stderr: 'Creating recognizer...\n{"lang":"<|zh|>","text":"<|zh|>你好远程语音"}\nDone!\n',
        };
      },
    });

    const res = await manager.transcribeAudio({
      bytes: wrapPcm16kMonoWav(Buffer.alloc(128, 1)),
      mime: "audio/wav",
      fileName: "speech.wav",
      signal: controller.signal,
    });
    expect(observedSignal).toBe(controller.signal);
    expect(res.text).toBe("你好远程语音");
    expect(res.language).toBe("zh");
    expect(res.engine).toBe("sherpa_onnx");
    await manager.close();
  });

  it("passes exactly one adaptive thread count to the Qwen3-ASR CLI fallback", async () => {
    const modelsDir = makeModelsDir();
    const model = LOCAL_STT_MODELS.find((m) => m.id === "qwen3-asr-0.6b")!;
    const modelDir = join(modelsDir, model.dirName!);
    mkdirSync(join(modelDir, "tokenizer"), { recursive: true });
    writeFileSync(join(modelDir, "tokenizer", "vocab.json"), "{}");
    for (const file of ["conv_frontend.onnx", "encoder.int8.onnx", "decoder.int8.onnx"]) {
      writeFileSync(join(modelDir, file), "fixture");
    }
    const fakeBin = join(modelsDir, "fake-sherpa");
    writeFileSync(fakeBin, "fixture");
    const execFileFn = vi.fn<VoiceExecFileFn>().mockResolvedValue({ stdout: '{"text":""}', stderr: "" });
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      getEnv: () => ({ RAMULUS_SHERPA_ONNX_BIN: fakeBin }),
      autoInstallRuntime: false,
      execFileFn,
    });
    try {
      const result = await manager.transcribeAudio({ bytes: wrapPcm16kMonoWav(Buffer.alloc(128)), mime: "audio/wav" });
      expect(result.modelId).toBe(model.id);
      expect(execFileFn).toHaveBeenCalledTimes(1);
      const [file, args] = execFileFn.mock.calls[0]!;
      expect(file).toBe(fakeBin);
      expect(args.filter((arg) => arg.startsWith("--num-threads="))).toEqual([
        `--num-threads=${resolveSherpaAsrThreads("qwen_asr")}`,
      ]);
    } finally {
      await manager.close();
    }
  });

  it("uses macOS afconvert fallback for m4a clips when ffmpeg is not installed", async () => {
    const modelsDir = makeModelsDir();
    const modelDir = join(modelsDir, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "model.int8.onnx"), Buffer.from("onnx"));
    writeFileSync(join(modelDir, "tokens.txt"), "a\n");
    const fakeBin = join(modelsDir, "fake-sherpa");
    writeFileSync(fakeBin, "#!/bin/sh\n");

    const calls: Array<{ file: string; args: readonly string[] }> = [];
    writeFileSync(join(modelsDir, "afconvert"), "#!/bin/sh\n", { mode: 0o755 });
    let sherpaInputHeaderSubchunk1Size: number | null = null;
    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      platform: "darwin",
      getEnv: () => ({ PATH: modelsDir, RAMULUS_SHERPA_ONNX_BIN: fakeBin }),
      autoInstallRuntime: false,
      execFileFn: async (file, args) => {
        calls.push({ file, args });
        if (file.endsWith("afconvert")) {
          const outWav = args[args.length - 1]!;
          // Simulate real macOS `afconvert -f WAVE` output with 40-byte WAVE_FORMAT_EXTENSIBLE fmt chunk + FLLR chunk
          const pcm = Buffer.alloc(64, 7);
          const extensibleWav = Buffer.alloc(12 + 8 + 40 + 8 + 4 + 8 + pcm.byteLength);
          let off = 0;
          extensibleWav.write("RIFF", off, "ascii");
          extensibleWav.writeUInt32LE(extensibleWav.byteLength - 8, off + 4);
          extensibleWav.write("WAVE", off + 8, "ascii");
          off += 12;
          extensibleWav.write("fmt ", off, "ascii");
          extensibleWav.writeUInt32LE(40, off + 4); // WAVE_FORMAT_EXTENSIBLE (rejected by sherpa-onnx unless normalized!)
          extensibleWav.writeUInt16LE(0xfffe, off + 8);
          extensibleWav.writeUInt16LE(1, off + 10);
          extensibleWav.writeUInt32LE(16_000, off + 12);
          off += 8 + 40;
          extensibleWav.write("FLLR", off, "ascii");
          extensibleWav.writeUInt32LE(4, off + 4);
          off += 8 + 4;
          extensibleWav.write("data", off, "ascii");
          extensibleWav.writeUInt32LE(pcm.byteLength, off + 4);
          pcm.copy(extensibleWav, off + 8);
          writeFileSync(outWav, extensibleWav);
          return { stdout: "", stderr: "" };
        }
        const wavArg = args[args.length - 1]!;
        const normalized = readFileSync(wavArg);
        sherpaInputHeaderSubchunk1Size = normalized.readUInt32LE(16);
        return {
          stdout: '{"lang":"<|en|>","text":"Converted from m4a"}\n',
          stderr: "",
        };
      },
    });

    const res = await manager.transcribeAudio({
      bytes: Buffer.from("fake-m4a-data"),
      mime: "audio/mp4",
      fileName: "dictation.m4a",
    });
    expect(res.text).toBe("Converted from m4a");
    expect(calls[0]?.file).toContain("afconvert");
    expect(calls[1]?.file).toBe(fakeBin);
    expect(sherpaInputHeaderSubchunk1Size).toBe(16);
    await manager.close();
  });
});
