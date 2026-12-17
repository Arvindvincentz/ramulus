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

async function start() {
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
      sampleRate = 48000;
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
      },
    } as ComputerStreamConnection,
  };
  const { result } = renderHook(() => useLiveAudio("run", connection));
  await act(() => result.current.toggle());
  expect(createProcessor).toHaveBeenCalledWith(512, 1, 1);
  const open = sent[0];
  if (open?.type !== "live.audio.open") throw new Error("Expected audio channel");
  const ready = () => act(() => result.current.receive({ ...open, type: "live.audio.state", state: "ready" }));
  const push = (value: number) =>
    tap.onaudioprocess?.({
      inputBuffer: { getChannelData: () => new Float32Array(512).fill(value) },
    } as unknown as AudioProcessingEvent);
  return { sent, push, ready, result };
}

it("keeps only seven opening packets in order and sends them exactly once after authentication", async () => {
  const { sent, push, ready } = await start();
  for (let i = 0; i < 10; i++) push(i / 16);
  expect(sent).toHaveLength(1);
  ready();
  ready();
  const packets = sent.filter((e) => e.type === "live.audio.input");
  expect(packets.map((p) => p.seq)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  expect(packets.map((p) => atob(p.pcm16).charCodeAt(1))).toEqual([24, 32, 40, 48, 56, 64, 71]);
});

it("discards opening audio when the microphone closes before acknowledgement", async () => {
  const { sent, push, ready, result } = await start();
  push(0.25);
  await act(() => result.current.toggle());
  ready();
  expect(sent).toHaveLength(1);
  expect(result.current.phase).toBe("idle");
});
