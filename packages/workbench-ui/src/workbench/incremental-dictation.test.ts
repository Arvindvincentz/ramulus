import type { HostClient } from "@ramulus/client";
import { expect, it, vi } from "vitest";
import { downsampleTo16k, encodeWavPcm16, startWavRecorder } from "./audio-wav.ts";
import { startIncrementalDictation } from "./incremental-dictation.ts";
import { splitSpeechChunks } from "./voice-player.ts";

const modelId = "sensevoice-small-int8";
function result(text: string) {
  return { text, modelId, language: "zh", durationMs: 100, engine: "sherpa_onnx" } as const;
}

function begin() {
  const prepareVoiceDictation = vi.fn(async () => true);
  const transcribeVoiceAudio = vi.fn<NonNullable<HostClient["transcribeVoiceAudio"]>>();
  const show = vi.fn();
  const session = startIncrementalDictation(
    { prepareVoiceDictation, transcribeVoiceAudio } as unknown as HostClient,
    "zh",
    modelId,
    show,
  )!;
  function append(ms: number, level = 0.2) {
    session.append(new Uint8Array(ms * 32), level);
  }
  return { prepareVoiceDictation, transcribeVoiceAudio, show, session, append };
}

it("replaces interim text and only decodes the remaining speech on completion", async () => {
  const { session, prepareVoiceDictation, transcribeVoiceAudio, show, append } = begin();
  expect(prepareVoiceDictation).toHaveBeenCalledOnce();
  transcribeVoiceAudio
    .mockResolvedValueOnce(result("临时"))
    .mockResolvedValueOnce(result("你好"))
    .mockResolvedValueOnce(result("世界"));
  append(800);
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith("临时"));
  append(200);
  append(600, 0);
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith("你好"));
  append(400);
  expect(await session.finish()).toMatchObject({ text: "你好世界" });
  expect(transcribeVoiceAudio).toHaveBeenCalledTimes(3);
  expect(transcribeVoiceAudio.mock.calls[2]?.[0].audioBlob?.size).toBe(44 + 400 * 32);
});

it("keeps a single in-flight decode and does not lose audio crossing a pending pause", async () => {
  const { session, transcribeVoiceAudio, show, append } = begin();
  let complete!: (data: ReturnType<typeof result>) => void;
  transcribeVoiceAudio
    .mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      }),
    )
    .mockResolvedValueOnce(result("Hello"))
    .mockResolvedValueOnce(result("again"));
  append(800);
  await vi.waitFor(() => expect(transcribeVoiceAudio).toHaveBeenCalledOnce());
  append(600, 0);
  append(500);
  expect(transcribeVoiceAudio).toHaveBeenCalledOnce();
  complete(result("Hel"));
  await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith("Hello"));
  expect(await session.finish()).toMatchObject({ text: "Hello again" });
  expect(transcribeVoiceAudio.mock.calls[2]?.[0].audioBlob?.size).toBe(44 + 500 * 32);
});

it("ignores late previews after cancel and signals whole-recording fallback after failure", async () => {
  const { session, transcribeVoiceAudio, show, append } = begin();
  let complete!: (data: ReturnType<typeof result>) => void;
  transcribeVoiceAudio.mockReturnValueOnce(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  append(900);
  await vi.waitFor(() => expect(transcribeVoiceAudio).toHaveBeenCalledOnce());
  session.cancel();
  expect(transcribeVoiceAudio.mock.calls[0]?.[1]?.aborted).toBe(true);
  complete(result("late"));
  expect(await session.finish()).toBeNull();
  expect(show).not.toHaveBeenCalled();
  const next = begin();
  next.transcribeVoiceAudio.mockRejectedValueOnce(new Error("offline"));
  next.append(900);
  await vi.waitFor(() => expect(next.transcribeVoiceAudio).toHaveBeenCalledOnce());
  expect(await next.session.finish()).toBeNull();
});

it("does not repeatedly decode trailing silence or re-submit the last sealed phrase", async () => {
  const { session, transcribeVoiceAudio, show, append } = begin();
  transcribeVoiceAudio.mockResolvedValue(result("done"));
  append(600);
  append(600, 0);
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith("done"));
  append(1200, 0);
  expect(await session.finish()).toMatchObject({ text: "done" });
  expect(transcribeVoiceAudio).toHaveBeenCalledOnce();
});

it("recovers after a failed speculative decode without losing a successful final", async () => {
  const { session, transcribeVoiceAudio, append, show } = begin();
  transcribeVoiceAudio
    .mockRejectedValueOnce(new Error("busy"))
    .mockResolvedValueOnce(result("first"))
    .mockResolvedValueOnce(result("second"));
  append(900);
  await vi.waitFor(() => expect(transcribeVoiceAudio).toHaveBeenCalledOnce());
  append(560, 0);
  await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith("first"));
  append(500);
  expect((await session.finish())?.text).toBe("first second");
});

it("keeps previewing after a failed sealed phrase and falls back on Done", async () => {
  const { session, transcribeVoiceAudio, append, show } = begin();
  transcribeVoiceAudio.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(result("resumed"));
  append(500);
  append(560, 0);
  append(900);
  await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith("resumed"));
  expect(await session.finish()).toBeNull();
});

it.each([16_000, 44_100, 48_000])(
  "resamples %i Hz across non-aligned callbacks with no accumulated drift",
  async (sampleRate) => {
    const proc = { connect() {}, disconnect() {}, onaudioprocess: null as null | ((ev: unknown) => void) };
    const audioContext = {
      sampleRate,
      createScriptProcessor: () => proc,
      createMediaStreamSource: () => proc,
      createGain: () => ({ ...proc, gain: {} }),
      close: async () => {},
    } as unknown as AudioContext;
    const captured: Uint8Array[] = [];
    const recorder = startWavRecorder({} as MediaStream, { audioContext, onPcm: (pcm) => captured.push(pcm) })!;
    const samples = Float32Array.from({ length: sampleRate }, (_, i) => Math.sin(i / 40));
    for (let n = 0; n < samples.length; n += 4096) {
      proc.onaudioprocess!({ inputBuffer: { getChannelData: () => samples.subarray(n, n + 4096) } });
    }
    const actual = await (await recorder.stop()).arrayBuffer();
    const expected = await encodeWavPcm16(downsampleTo16k(samples, sampleRate)).arrayBuffer();
    expect(actual.byteLength).toBe(32044);
    expect(Buffer.compare(Buffer.from(actual), Buffer.from(expected))).toBe(0);
    expect(Buffer.compare(Buffer.concat(captured), Buffer.from(actual, 44))).toBe(0);
  },
);

it("starts long read-aloud requests with a short complete phrase and preserves the rest", () => {
  const first = "我已经整理好今天的会议记录。";
  const text = first + "接下来会逐项介绍会上的重点和还需要你确认的事项。".repeat(12);
  const chunks = splitSpeechChunks(text, 96, 32);
  expect(chunks[0]).toBe(first);
  expect(chunks.join("")).toBe(text);
  expect(chunks.every((s) => s.length <= 96)).toBe(true);
});

it("keeps an identifier together across a short Relay opening", () => {
  const text = "正在检查TypeScript的类型错误，请稍等。";
  const chunks = splitSpeechChunks(text, 80, 8);
  expect(chunks[0]).toBe("正在检查TypeScript");
  expect(chunks.join("")).toBe(text);
});

it("skips empty sealed noise and keeps the last non-empty result when the tail is also empty", async () => {
  const { session, transcribeVoiceAudio, show, append } = begin();
  transcribeVoiceAudio
    .mockResolvedValueOnce(result("First"))
    .mockResolvedValueOnce(result("  "))
    .mockResolvedValueOnce(result("draft"))
    .mockResolvedValueOnce(result("second"))
    .mockResolvedValueOnce({ ...result(""), durationMs: 1 });
  append(500);
  append(560, 0);
  append(150);
  append(560, 0);
  append(800);
  await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith("First draft"));
  append(560, 0);
  await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith("First second"));
  append(150);
  expect(await session.finish()).toEqual(result("First second"));
  expect(transcribeVoiceAudio).toHaveBeenCalledTimes(5);
});

it("rotates continuous speech every 25 s without losing the remainder of a callback", async () => {
  const { session, transcribeVoiceAudio, show, append } = begin();
  transcribeVoiceAudio.mockResolvedValue(result("word"));
  for (let i = 0; i < 80; i++) append(970);
  await vi.waitFor(() => expect(show).toHaveBeenLastCalledWith("word word word word"));
  expect(transcribeVoiceAudio.mock.calls.map(([request]) => (request.audioBlob!.size - 44) / 32)).toEqual([
    25_000, 25_000, 25_000, 2600,
  ]);
  expect((await session.finish())?.text).toBe("word word word word");
});

it("drains all bounded phrases on Done even when an earlier preview is still in flight", async () => {
  const { session, transcribeVoiceAudio, append } = begin();
  let release!: (value: ReturnType<typeof result>) => void;
  transcribeVoiceAudio
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValueOnce(result("First"))
    .mockResolvedValueOnce(result(""))
    .mockResolvedValueOnce(result("second"))
    .mockResolvedValueOnce(result("last"));
  append(800);
  await vi.waitFor(() => expect(transcribeVoiceAudio).toHaveBeenCalledOnce());
  append(75_000);
  const done = session.finish();
  release(result("draft"));
  expect((await done)?.text).toBe("First second last");
  expect(transcribeVoiceAudio.mock.calls.map(([request]) => (request.audioBlob!.size - 44) / 32)).toEqual([
    800, 25_000, 25_000, 25_000, 800,
  ]);
});

it("falls back on a model mismatch even when the tail is empty", async () => {
  const { session, transcribeVoiceAudio, append } = begin();
  transcribeVoiceAudio
    .mockResolvedValueOnce(result("First"))
    .mockResolvedValueOnce({ ...result(""), modelId: "qwen3-asr-0.6b" });
  append(500);
  append(560, 0);
  append(150);
  expect(await session.finish()).toBeNull();
});
