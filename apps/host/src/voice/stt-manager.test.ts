import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Repo } from "../storage/repo.ts";
import { LocalVoiceManager, type VoiceError } from "./stt-manager.ts";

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
      execFileFn: async (_file, _args, opts) => {
        observedSignal = opts.signal;
        return {
          stdout: "",
          stderr: 'Creating recognizer...\n{"lang":"<|zh|>","text":"<|zh|>你好远程语音"}\nDone!\n',
        };
      },
    });

    const res = await manager.transcribeAudio({
      bytes: Buffer.alloc(128, 1),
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
