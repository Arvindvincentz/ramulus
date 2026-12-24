import type { HostClient } from "@ramulus/client";
import { expect, it, vi } from "vitest";
import { startLiveDictation } from "./live-dictation.ts";

function setup(id = "x-asr-160ms") {
  const send = vi.fn<NonNullable<HostClient["previewVoiceDictation"]>>().mockResolvedValue("draft");
  const transcribe = vi.fn<NonNullable<HostClient["transcribeVoiceAudio"]>>();
  const show = vi.fn();
  const session = startLiveDictation(
    { previewVoiceDictation: send, transcribeVoiceAudio: transcribe } as unknown as HostClient,
    "auto",
    id,
    show,
  )!;
  const append = (value: number, ms = 260) => session.append(new Uint8Array(ms * 32).fill(value), value ? 0.1 : 0);
  return { session, send, transcribe, append, show };
}

it("sends each PCM byte once and flushes an empty tail on Done", async () => {
  const { session, send, append, transcribe, show } = setup();
  send.mockResolvedValueOnce("partial").mockResolvedValueOnce("complete");
  append(1);
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith("partial"));
  expect((await session.finish())?.text).toBe("complete");
  expect(send.mock.calls.map(([c]) => [c.index, c.pcm.length, c.final])).toEqual([
    [0, 8320, false],
    [1, 0, true],
  ]);
  expect(transcribe).not.toHaveBeenCalled();
});

it("bounds outstanding deltas and rotates after each pause without dropping speech", async () => {
  const { session, send, append } = setup();
  let resolveGate!: (value: string) => void;
  const gate = new Promise<string>((resolve) => {
    resolveGate = resolve;
  });
  send.mockReturnValueOnce(gate).mockResolvedValueOnce("First").mockResolvedValueOnce("second");
  append(1);
  append(2);
  append(0, 600);
  append(3);
  await Promise.resolve();
  expect(send).toHaveBeenCalledOnce();
  resolveGate("late");
  expect((await session.finish())?.text).toBe("First second");
  const chunks = send.mock.calls.map(([c]) => c);
  expect(chunks.map((c) => [c.index, c.pcm[0], c.final])).toEqual([
    [0, 1, false],
    [1, 2, true],
    [0, 3, true],
  ]);
  expect(chunks[0]?.session).not.toEqual(chunks[2]?.session);
});

it("replaces the preview with selected-model results in phrase order", async () => {
  const { session, send, append, show, transcribe } = setup("qwen3-asr-0.6b");
  const result = { modelId: "qwen3-asr-0.6b", engine: "sherpa_onnx", durationMs: 123, language: null } as const;
  transcribe
    .mockResolvedValueOnce({ ...result, text: "在 Ramulus" })
    .mockResolvedValueOnce({ ...result, text: "打开 Workbench" });
  append(2);
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith("draft"));
  append(0, 580);
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith("在 Ramulus"));
  send.mockRejectedValueOnce(new Error("preview offline"));
  append(1);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
  expect(await session.finish()).toEqual({ ...result, text: "在 Ramulus打开 Workbench" });
  expect(transcribe).toHaveBeenCalledTimes(2);
});

it("uses whole-recording recovery on failed finalization and suppresses cancelled results", async () => {
  const a = setup();
  a.send.mockRejectedValueOnce(new Error("expired"));
  a.append(1);
  expect(await a.session.finish()).toBeNull();
  const b = setup();
  b.append(1);
  await Promise.resolve();
  b.session.cancel();
  expect(await b.session.finish()).toBeNull();
  expect(b.show).not.toHaveBeenCalled();
});

const senseVoice = {
  modelId: "sensevoice-small-int8",
  engine: "sherpa_onnx",
  durationMs: 100,
  language: "en",
} as const;

// Let both serialized queues drain their already-resolved mock requests.
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

it("recovers X-ASR captions after an expired delta but requires the original WAV on Done", async () => {
  const { session, send, append, show } = setup();
  send
    .mockRejectedValueOnce({ status: 409, code: "preview_expired" })
    .mockResolvedValueOnce("resumed")
    .mockResolvedValueOnce("finished");
  append(1);
  append(0, 560);
  await flush();
  append(2);
  await flush();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[0].session).not.toBe(send.mock.calls[0]?.[0].session);
  expect(send.mock.calls[1]?.[0].index).toBe(0);
  expect(show).toHaveBeenLastCalledWith("resumed");
  expect(await session.finish()).toBeNull();
});

it("keeps previewing and finalizing through noise in a multi-minute recording", async () => {
  const { session, send, transcribe, append, show } = setup(senseVoice.modelId);
  const words = ["One", "", "two", "three", "  ", "four", "five", "six", ""];
  const expected: string[] = [];
  for (const word of words) {
    transcribe.mockResolvedValueOnce({ ...senseVoice, text: word, durationMs: word.trim() ? 100 : 10 });
    append(1);
    await flush();
    expect(show).toHaveBeenLastCalledWith([...expected, "draft"].join(" "));
    if (word.trim()) {
      append(1, 20_000);
      expected.push(word);
    }
    append(0, 560);
    await flush();
    expect(show).toHaveBeenLastCalledWith(expected.join(" "));
  }
  expect(new Set(send.mock.calls.map(([chunk]) => chunk.session)).size).toBe(words.length);
  expect(await session.finish()).toEqual({ ...senseVoice, text: "One two three four five six" });
});

it("clears empty X-ASR finals without discarding earlier speech or blocking the next phrase", async () => {
  const { session, send, append, show } = setup();
  send.mockResolvedValueOnce("First").mockResolvedValueOnce("noise").mockResolvedValueOnce("  ");
  append(1, 120);
  append(0, 560);
  await flush();
  append(1);
  await flush();
  expect(show).toHaveBeenLastCalledWith("First noise");
  append(0, 560);
  await flush();
  expect(show).toHaveBeenLastCalledWith("First");
  send.mockResolvedValueOnce("next").mockResolvedValueOnce("second");
  append(2);
  await flush();
  expect(show).toHaveBeenLastCalledWith("First next");
  expect((await session.finish())?.text).toBe("First second");
});

it("returns null when all X-ASR finals are empty despite a non-empty preview", async () => {
  const { session, send, append } = setup();
  send.mockResolvedValueOnce("noise").mockResolvedValueOnce("");
  append(1);
  await flush();
  expect(await session.finish()).toBeNull();
});

it.each(["", "final"])("ignores delayed deltas after SenseVoice finalizes a phrase as %j", async (text) => {
  const { session, send, transcribe, append, show } = setup(senseVoice.modelId);
  let release!: (value: string) => void;
  send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  transcribe.mockResolvedValueOnce({ ...senseVoice, text }).mockResolvedValueOnce({ ...senseVoice, text: "next" });
  append(1);
  append(0, 560);
  await flush();
  expect(show).toHaveBeenLastCalledWith(text);
  release("stale");
  await flush();
  expect(show).toHaveBeenCalledOnce();
  append(2);
  expect((await session.finish())?.text).toBe(text ? "final next" : "next");
});

it("retires an expired preview including its queued seal and starts the next stream at index zero", async () => {
  const { session, send, transcribe, append, show } = setup(senseVoice.modelId);
  send.mockRejectedValueOnce({ status: 409, code: "preview_expired" });
  transcribe
    .mockResolvedValueOnce({ ...senseVoice, text: "First" })
    .mockResolvedValueOnce({ ...senseVoice, text: "second" });
  append(1);
  append(0, 560);
  await flush();
  expect(send).toHaveBeenCalledOnce();
  append(2);
  await flush();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[0]).toMatchObject({ index: 0, final: false });
  expect(send.mock.calls[1]?.[0].session).not.toBe(send.mock.calls[0]?.[0].session);
  expect(show).toHaveBeenLastCalledWith("First draft");
  expect((await session.finish())?.text).toBe("First second");
});

it.each([{ code: "preview_unavailable" }, { status: 403 }, { status: 404 }, { status: 503 }])(
  "stops preview immediately on %j while retaining selected-model finals",
  async (error) => {
    const { session, send, transcribe, append } = setup(senseVoice.modelId);
    send.mockRejectedValueOnce(error);
    transcribe.mockResolvedValue({ ...senseVoice, text: "ok" });
    append(1);
    await flush();
    append(0, 560);
    append(2);
    await flush();
    expect(send).toHaveBeenCalledOnce();
    expect((await session.finish())?.text).toBe("ok ok");
  },
);

it("counts failures once per phrase, resets on success and cuts off after three consecutive failures", async () => {
  const { session, send, transcribe, append } = setup(senseVoice.modelId);
  const offline = new Error("offline");
  send
    .mockRejectedValueOnce(offline)
    .mockRejectedValueOnce(offline)
    .mockResolvedValueOnce("")
    .mockRejectedValue(offline);
  transcribe.mockResolvedValue({ ...senseVoice, text: "ok" });
  for (let i = 0; i < 7; i++) {
    append(1, 120);
    append(0, 560);
  }
  await flush();
  expect(send).toHaveBeenCalledTimes(6);
  expect(new Set(send.mock.calls.map(([chunk]) => chunk.session)).size).toBe(6);
  expect((await session.finish())?.text).toBe("ok ok ok ok ok ok ok");
});

it.each(["rejection", "model change"])(
  "keeps live captions after a final %s and falls back on Done",
  async (failure) => {
    const { session, send, transcribe, append, show } = setup(senseVoice.modelId);
    if (failure === "rejection") transcribe.mockRejectedValueOnce(new Error("offline"));
    else transcribe.mockResolvedValueOnce({ ...senseVoice, modelId: "qwen3-asr-0.6b", text: "wrong model" });
    append(1);
    append(0, 560);
    await flush();
    send.mockResolvedValueOnce("still live");
    append(2);
    await flush();
    expect(show).toHaveBeenLastCalledWith("draft still live");
    expect(await session.finish()).toBeNull();
    expect(transcribe).toHaveBeenCalledOnce();
  },
);

it("rotates continuous speech at 25 s across non-aligned callbacks and keeps emitting past 75 s", async () => {
  const { session, transcribe, append, show } = setup(senseVoice.modelId);
  transcribe.mockResolvedValue({ ...senseVoice, text: "word" });
  for (let i = 0; i < 80; i++) {
    append(1, 970);
    if (i % 10 === 9) await flush();
  }
  expect(show).toHaveBeenLastCalledWith("word word word draft");
  expect((await session.finish())?.text).toBe("word word word word");
  expect(transcribe.mock.calls.map(([request]) => (request.audioBlob!.size - 44) / 32)).toEqual([
    25_000, 25_000, 25_000, 2600,
  ]);
});
