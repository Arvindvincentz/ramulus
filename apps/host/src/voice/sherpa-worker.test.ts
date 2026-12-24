import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_TTS_MODELS } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { inspectSherpaAddon, resolveSherpaAddonInfo, SherpaWorker } from "./sherpa-worker.ts";
import { synthesizeWithSherpaLocal } from "./tts-service.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "voice-child-"));
  dirs.push(dir);
  const addon = join(dir, "fixture.cjs");
  writeFileSync(
    addon,
    `
    let id = 0;
    module.exports={
      createOfflineRecognizer(){return {}},
      createOfflineStream(){return {id:++id}},
      readWave(path){if(path==="exit")process.exit(1);return path},
      acceptWaveformOffline(s, path){s.path=path},
      decodeOfflineStream(_,s){if(s.path==="slow")Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5000)},
      getOfflineStreamResultAsJson(s){return JSON.stringify({...s,pid:process.pid})}
    };
  `,
  );
  return { addon, env: process.env, config: { modelConfig: { tokens: "test" } } };
}

it("reuses a process with fresh streams, isolates queued audio and replaces it on a model change", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const options = fixture();
  const worker = new SherpaWorker();
  try {
    expect(await worker.run(options)).toBe("");
    const rows = await Promise.all(["a", "b"].map(async (wav) => JSON.parse((await worker.run(options, { wav }))!)));
    expect(rows[0].pid).toEqual(rows[1].pid);
    expect(rows.map((r) => [r.id, r.path])).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    options.config.modelConfig.tokens = "next";
    const next = JSON.parse((await worker.run(options, { wav: "new" }))!);
    expect(next.id).toBe(1);
    expect(next.pid).not.toBe(rows[0].pid);
    expect(await worker.run(options, { wav: "exit" })).toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith("Sherpa worker execution failed");
    expect(worker.available).toBe(false);
  } finally {
    await worker.close();
  }
});

it("honors active cancellation, recovers and releases an idle recognizer", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const options = fixture();
  const worker = new SherpaWorker();
  try {
    await worker.run(options);
    const cancel = new AbortController();
    const job = worker.run(options, { wav: "slow" }, cancel.signal);
    setTimeout(() => cancel.abort(), 70);
    await expect(job).rejects.toMatchObject({ name: "AbortError" });
    expect(warn).not.toHaveBeenCalled();
    expect(worker.available).toBe(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const a = JSON.parse((await worker.run(options, { wav: "recover" }))!);
    vi.advanceTimersByTime(60_001);
    const b = JSON.parse((await worker.run(options, { wav: "idle" }))!);
    expect(a.pid).not.toBe(b.pid);
  } finally {
    await worker.close();
  }
});

it("passes the same bilingual Kokoro lexicons, normalized numbers and speaker to the worker and CLI", async () => {
  const { addon } = fixture();
  const dir = dirs[0]!;
  for (const file of ["model.int8.onnx", "voices.bin", "tokens.txt", "lexicon-zh.txt", "lexicon-us-en.txt"]) {
    writeFileSync(join(dir, file), "test");
  }
  const worker = new SherpaWorker();
  const run = vi.spyOn(worker, "run").mockResolvedValue(null);
  const spec = LOCAL_TTS_MODELS.find((model) => model.kind === "kokoro")!;
  try {
    const clip = await synthesizeWithSherpaLocal({
      worker,
      workerOptions: { addon, env: process.env },
      spec,
      env: {},
      ttsBin: "cli",
      modelDir: dir,
      text: "Ramulus 进度 85%，GitHub 90.5%",
      rate: 1,
      speakerId: spec.defaultSpeakerId,
      execFileFn: async (_bin, args) => {
        const lexicon = args.find((arg) => arg.startsWith("--kokoro-lexicon="))!.slice("--kokoro-lexicon=".length);
        const paths = lexicon.split(",");
        expect(paths.slice(0, 2)).toEqual([join(dir, "lexicon-us-en.txt"), join(dir, "lexicon-zh.txt")]);
        expect(readFileSync(paths[2]!, "utf8")).toMatch(/^ramulus .+\ngithub /);
        expect(args).toContain("--sid=3");
        expect(args.at(-1)).toBe("Ramulus 进度 百分之85，GitHub 百分之90.5");
        expect(run.mock.calls[0]?.[0].config).toMatchObject({ model: { kokoro: { lexicon } } });
        expect(run.mock.calls[0]?.[1]).toMatchObject({ sid: 3, text: args.at(-1) });
        const output = args.find((arg) => arg.startsWith("--output-filename="))!.slice("--output-filename=".length);
        writeFileSync(output, Buffer.alloc(80));
        return { stdout: "", stderr: "" };
      },
    });
    expect(clip.voice).toBe(`${spec.id}#3`);
  } finally {
    await worker.close();
  }
});

it("falls back to the CLI, skipping a Git LFS model pointer and forwarding cancellation", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { addon } = fixture();
  const dir = dirs[0]!;
  writeFileSync(join(dir, "model.int8.onnx"), "version https://git-lfs.github.com/spec/v1\n");
  writeFileSync(join(dir, "model.onnx"), "model");
  writeFileSync(join(dir, "tokens.txt"), "hello");
  const worker = new SherpaWorker();
  const signal = new AbortController().signal;
  try {
    const result = await synthesizeWithSherpaLocal({
      worker,
      workerOptions: { addon, env: process.env },
      signal,
      env: process.env,
      ttsBin: "cli",
      text: "hello",
      rate: 1,
      speakerId: 0,
      modelDir: dir,
      spec: LOCAL_TTS_MODELS.find((m) => m.id === "vits-melo-tts-zh_en")!,
      execFileFn: async (_bin, args, opts) => {
        expect(opts.signal).toBe(signal);
        expect(args).toContain(`--vits-model=${join(dir, "model.onnx")}`);
        const output = args.find((a) => a.startsWith("--output-filename="))!.slice("--output-filename=".length);
        writeFileSync(output, Buffer.alloc(80));
        return { stdout: "", stderr: "" };
      },
    });
    expect(result.bytes).toHaveLength(80);
  } finally {
    await worker.close();
  }
});

it("isolates online streams, rejects stale deltas and drains lookahead on release", async () => {
  const { addon, env } = fixture();
  writeFileSync(
    addon,
    `
 module.exports={
  createOnlineRecognizer(){return {}},createOnlineStream(){return {samples:0}},
  acceptWaveformOnline(s,a){s.samples+=a.samples.length},
  isOnlineStreamReady(){return false}, inputFinished(s){s.done=true},
  getOnlineStreamResultAsJson(_,s){return JSON.stringify(s)}
 };`,
  );
  const worker = new SherpaWorker();
  const options = { addon, env, config: { modelConfig: { transducer: {} } } };
  const send = (key: string, index: number, final = false) => worker.run(options, { key, index, final, pcm: "AAA=" });
  try {
    expect(await send("a", 0)).toBe('{"samples":1}');
    expect(await send("b", 1)).toBe("");
    expect(await send("a", 0)).toBe("");
    expect(await send("b", 0)).toBe('{"samples":1}');
    expect(await send("a", 1, true)).toBe('{"samples":22402,"done":true}');
    expect(await send("a", 2)).toBe("");
    expect(await send("b", 1)).toBe('{"samples":2}');
    expect(await send("temporary", 0)).toBe('{"samples":1}');
    worker.discardPreview("temporary");
    expect(await send("temporary", 1)).toBe("");
    expect(await send("temporary", 0)).toBe('{"samples":1}');
    const controller = new AbortController();
    const cancelled = worker.run(options, { key: "other", index: 0, pcm: "AAA=", final: false }, controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(await send("b", 2, true)).toBe('{"samples":22403,"done":true}');
  } finally {
    await worker.close();
  }
});

it.each([
  ["darwin", "libsherpa-onnx-c-api.dylib", "libonnxruntime.dylib"],
  ["linux", "libsherpa-onnx-c-api.so", "libonnxruntime.so"],
  ["win32", "sherpa-onnx-c-api.dll", "onnxruntime.dll"],
] as const)("requires both %s sibling libraries and reads the adjacent manifest", (platform, api, ort) => {
  const { addon } = fixture();
  const dir = dirs[0]!;
  const inspect = () => inspectSherpaAddon(addon, platform);
  expect(inspect()).toEqual({ dir, path: addon, version: null, hasBundledLibs: false });
  writeFileSync(join(dir, "package.json"), '{"version":"2.0.4"}');
  writeFileSync(join(dir, api), "api");
  expect(inspect()).toMatchObject({ version: "2.0.4", hasBundledLibs: false });
  writeFileSync(join(dir, ort), "ort");
  expect(inspect().hasBundledLibs).toBe(true);
  expect(inspectSherpaAddon(addon, platform === "darwin" ? "linux" : "darwin").hasBundledLibs).toBe(false);
  rmSync(join(dir, api));
  expect(inspect().hasBundledLibs).toBe(false);
  expect(resolveSherpaAddonInfo(platform, "missing-arch")).toBeNull();
});

it("logs only one bounded native diagnostic from the last 2 KiB on startup failure", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const options = fixture();
  writeFileSync(
    options.addon,
    `
    module.exports = {createOfflineRecognizer() {
      require("node:fs").writeSync(2, "MODULE_NOT_FOUND" + "语".repeat(800) +
        "\\noffline-recognizer.cc:Validate:88\\nPlease use --decoding-method=modified_beam_search if you provide --hotwords-file\\n");
      return null;
    }};
  `,
  );
  const worker = new SherpaWorker();
  try {
    expect(await worker.run(options)).toBeNull();
    expect(await worker.run(options)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]?.[0]);
    expect(message).toContain("initialization failed: offline-recognizer.cc:Validate:88 Please use --decoding-method");
    expect(message).not.toMatch(/MODULE_NOT_FOUND|[\r\n]/);
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(2048);
  } finally {
    await worker.close();
  }
});

it("does not forward speech, audio or arbitrary stderr from a failing job", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const options = fixture();
  writeFileSync(
    options.addon,
    `
    module.exports = {
      createOfflineRecognizer(){ return {}; },
      createOfflineStream(){ return {}; },
      readWave(wav){
        console.error("undefined symbol", wav, '{"text":"private speech","pcm":"AAAA"}');
        throw Error(wav);
      }
    };
  `,
  );
  const worker = new SherpaWorker();
  try {
    expect(await worker.run(options, { wav: "private.wav" })).toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith("Sherpa worker execution failed: undefined symbol");
  } finally {
    await worker.close();
  }
});
