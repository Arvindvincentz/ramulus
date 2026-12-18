import type { ComputerStreamConnection } from "@ramulus/client";
import type { ComputerControlEnvelope } from "@ramulus/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useLiveAudio } from "./use-live-audio.ts";

vi.mock("../i18n.tsx", () => ({ useT: () => (key: string) => key }));
vi.mock("../shell/context.ts", () => ({ useShell: () => ({ overlays: { toast: vi.fn() } }) }));
vi.mock("./computer-audio.ts", () => ({
  createComputerAudioPlayer: () => ({ unlock: vi.fn(), setEnabled: vi.fn(), dispose: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stalledWrite() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function start(write?: () => Promise<void>, rate = 48000) {
  const tap = {
    connect: vi.fn(),
    disconnect: vi.fn(),
    onaudioprocess: null as ((event: AudioProcessingEvent) => void) | null,
  };
  const createProcessor = vi.fn(() => tap);
  const stream = { getTracks: () => [{ stop: vi.fn() }] };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => stream } });
  vi.stubGlobal(
    "AudioContext",
    class {
      state = "running";
      sampleRate = rate;
      createScriptProcessor = createProcessor;
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      async close() {}
    },
  );
  const sent: ComputerControlEnvelope[] = [];
  const connection = {
    current: {
      sendControl: async (e: ComputerControlEnvelope) => {
        sent.push(e);
        if (e.type === "live.audio.input") await write?.();
      },
    } as ComputerStreamConnection,
  };
  const { result } = renderHook(() => useLiveAudio("run", connection));
  await act(() => result.current.toggle());
  expect(createProcessor).toHaveBeenCalledWith(512, 1, 1);
  const open = sent[0];
  if (open?.type !== "live.audio.open") throw new Error("Expected audio channel");
  const ready = () => act(() => result.current.receive({ ...open, type: "live.audio.state", state: "ready" }));
  const push = (value: number, size = 512) =>
    tap.onaudioprocess?.({
      inputBuffer: { getChannelData: () => new Float32Array(size).fill(value) },
    } as unknown as AudioProcessingEvent);
  const packets = () => sent.filter((e) => e.type === "live.audio.input");
  const bytes = () =>
    packets()
      .map((p) => atob(p.pcm16))
      .join("");
  return { sent, push, ready, result, packets, bytes };
}

it("sends only the latest 320 ms of opening audio exactly once after authentication", async () => {
  const { sent, push, ready, packets, bytes } = await start();
  for (let i = 0; i < 36; i++) push(i < 6 ? -1 : i < 21 ? 0.25 : 0.5);
  expect(sent).toHaveLength(1);
  await ready();
  await ready();
  expect(packets().map((p) => p.seq)).toEqual([0, 1]);
  expect(bytes()).toBe("\x00\x20".repeat(2560) + "\x00\x40".repeat(2560));
});

it.each([44100, 48000])("keeps the sample clock through speech, silence and more speech at %i Hz", async (rate) => {
  const { ready, push, bytes, result } = await start(undefined, rate);
  await ready();
  for (const value of [0.25, 0, -0.25]) {
    await act(async () => {
      for (let n = 0; n < rate; n += 512) {
        push(value, Math.min(512, rate - n));
        await Promise.resolve();
      }
    });
  }
  expect(bytes()).toBe("\x00\x20".repeat(16000) + "\x00\x00".repeat(16000) + "\x00\xe0".repeat(16000));
  expect(result.current.phase).toBe("listening");
});

it("sends immediately, then catches up in order after a stalled write without dropping a correction", async () => {
  const gate = stalledWrite();
  const { ready, push, packets, bytes, result } = await start(() => gate.promise);
  await ready();
  act(() => {
    push(0.25);
    for (let i = 1; i < 24; i++) push(i < 12 ? 0.25 : -0.25);
  });
  expect(packets()).toHaveLength(1);
  expect(bytes()).toHaveLength(342);
  await act(async () => gate.resolve());
  expect(packets().map((p) => p.seq)).toEqual([0, 1, 2]);
  expect(bytes()).toBe("\x00\x20".repeat(2048) + "\x00\xe0".repeat(2048));
  expect(result.current.phase).toBe("listening");
});

it("drops queued input when muted, even if the previous write fails on the same open speaker channel", async () => {
  const gate = stalledWrite();
  const { ready, push, packets, result } = await start(vi.fn().mockReturnValueOnce(gate.promise));
  await ready();
  act(() => {
    push(0.25);
    push(0.5);
  });
  await act(() => result.current.toggle());
  await act(() => result.current.toggle());
  await act(async () => gate.reject(new Error("stale write")));
  await act(async () => push(-0.25));
  expect(result.current.phase).toBe("listening");
  expect(packets().map((p) => p.seq)).toEqual([0, 1]);
  expect(atob(packets()[1]!.pcm16)).toBe("\x00\xe0".repeat(171));
});

it("discards a stalled queue on overload and ignores a late failure after a fresh activation", async () => {
  const gate = stalledWrite();
  const { ready, push, packets, result } = await start(() => gate.promise);
  await ready();
  act(() => {
    for (let i = 0; i < 33; i++) push(0.25);
  });
  expect(result.current.phase).toBe("idle");
  expect(packets()).toHaveLength(1);
  await act(() => result.current.toggle());
  await act(async () => gate.reject(new Error("stale write")));
  expect(result.current.phase).toBe("starting");
  expect(packets()).toHaveLength(1);
});

it("discards opening audio when the microphone closes before acknowledgement", async () => {
  const { sent, push, ready, result } = await start();
  push(0.25);
  await act(() => result.current.toggle());
  ready();
  expect(sent).toHaveLength(1);
  expect(result.current.phase).toBe("idle");
});
