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
