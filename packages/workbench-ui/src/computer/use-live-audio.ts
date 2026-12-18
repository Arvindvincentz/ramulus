import { type ComputerStreamConnection, newCommandId } from "@ramulus/client";
import type { ComputerControlEnvelope } from "@ramulus/core";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";
import {
  closeAudioContextQuietly,
  createPcmEncoder,
  createUnlockedAudioContext,
  LIVE_PCM_QUEUE_BYTES,
} from "../workbench/audio-wav.ts";
import { type ComputerAudioPlayer, createComputerAudioPlayer } from "./computer-audio.ts";

type Microphone = {
  context: AudioContext;
  source?: MediaStreamAudioSourceNode;
  processor?: ScriptProcessorNode;
  stream?: MediaStream;
  sending: boolean;
  pending: string;
};
type Channel = {
  id: string;
  run: string;
  connection: ComputerStreamConnection;
  player: ComputerAudioPlayer;
  timer?: ReturnType<typeof setTimeout>;
  ready: boolean;
  lastOutput: number;
  nextInput: number;
  mic?: Microphone;
};

/** Authenticated, run-scoped realtime audio. No offline recording, upload,
 * transcription model, or automatic microphone restart after reconnection. */
export function useLiveAudio(run: string | undefined, connection: RefObject<ComputerStreamConnection | null>) {
  const api = useShell();
  const t = useT();
  const [phase, setPhase] = useState<"idle" | "starting" | "listening">("idle");
  const [levels, setLevels] = useState<number[]>([]);
  const [speaker, setSpeaker] = useState(false);
  const channel = useRef<Channel | null>(null);
  const owner = useRef(run);
  owner.current = run;
  const stopMic = useCallback(() => {
    const current = channel.current;
    const mic = current?.mic;
    if (!current || !mic) return;
    delete current.mic;
    mic.pending = "";
    if (mic.processor) {
      mic.processor.onaudioprocess = null;
      mic.processor.disconnect();
    }
    mic.source?.disconnect();
    for (const track of mic.stream?.getTracks() ?? []) track.stop();
    closeAudioContextQuietly(mic.context);
    setLevels([]);
    setPhase("idle");
  }, []);

  const cancel = useCallback(() => {
    const current = channel.current;
    if (!current) return;
    clearTimeout(current.timer);
    stopMic();
    channel.current = null;
    current.player.dispose();
    setSpeaker(false);
    void current.connection
      .sendControl({ type: "live.audio.close", channelId: current.id, liveRunId: current.run })
      .catch(() => {});
  }, [stopMic]);

  useEffect(() => {
    if (channel.current?.run !== run) cancel();
    return cancel;
  }, [run, cancel]);
  const fail = (current: Channel, denied = false) => {
    if (current !== channel.current) return;
    cancel();
    api.overlays.toast(t(denied ? "chat.dictateMicDenied" : "computer.liveTask.audioFailed"), { kind: "err" });
  };
  function join(): Channel | null {
    const transport = connection.current;
    if (!run || !transport || run !== owner.current) return null;
    if (channel.current?.run === run && channel.current.connection === transport) return channel.current;
    cancel();
    const next: Channel = {
      id: newCommandId(),
      run,
      connection: transport,
      ready: false,
      lastOutput: -1,
      nextInput: 0,
      player: createComputerAudioPlayer("speech"),
    };
    channel.current = next;
    next.player.unlock();
    next.player.setEnabled(true);
    setSpeaker(true);
    next.timer = setTimeout(() => fail(next), 3000);
    void transport.sendControl({ type: "live.audio.open", channelId: next.id, liveRunId: run }).catch(() => fail(next));
    return next;
  }
  function toggleSpeaker() {
    if (!channel.current) {
      join();
      return;
    }
    const next = !speaker;
    if (!next && !channel.current.mic) {
      cancel();
      return;
    }
    channel.current.player.setEnabled(next);
    setSpeaker(next);
  }
  async function toggle() {
    if (channel.current?.mic) {
      stopMic();
      if (!speaker) cancel();
      return;
    }
    const current = join();
    if (!current) return;
    const context = createUnlockedAudioContext();
    if (!context) {
      fail(current);
      return;
    }
    const mic: Microphone = { context, sending: false, pending: "" };
    current.mic = mic;
    setPhase("starting");
    const valid = () =>
      current === channel.current &&
      current.mic === mic &&
      current.run === owner.current &&
      connection.current === current.connection;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      if (!valid()) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      mic.stream = stream;
      for (const track of stream.getTracks()) {
        track.addEventListener?.(
          "ended",
          () => {
            if (valid()) stopMic();
          },
          { once: true },
        );
      }
      if (context.state === "suspended") await context.resume();
      if (!valid()) return;
      mic.source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(context.sampleRate >= 32000 ? 512 : 256, 1, 1);
      mic.processor = processor;
      const encode = createPcmEncoder(context.sampleRate);
      let callbacks = 0;
      processor.onaudioprocess = (event) => {
        if (!valid()) return;
        const samples = event.inputBuffer.getChannelData(0);
        if (!samples.length) return;
        const pcm = encode(samples);
        if (!pcm.length) return;
        if (current.ready && callbacks++ % 6 === 0) {
          let peak = 0;
          for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
          setLevels([Math.min(1, peak)]);
        }
        // Store raw bytes until dispatch so consecutive callbacks can share one
        // envelope without concatenating independently padded base64 strings.
        mic.pending += String.fromCharCode(...pcm);
        if (!current.ready) {
          // Only the recent lead-in is eligible once this channel is authorized.
          if (mic.pending.length > LIVE_PCM_QUEUE_BYTES) mic.pending = mic.pending.slice(-LIVE_PCM_QUEUE_BYTES);
          return;
        }
        if (mic.pending.length > LIVE_PCM_QUEUE_BYTES) return fail(current);
        void drainMic(current, mic);
      };
      mic.source.connect(processor);
      processor.connect(context.destination);
      if (current.ready) setPhase("listening");
    } catch (err) {
      if (valid()) fail(current, err instanceof Error && err.name === "NotAllowedError");
    }
  }

  async function drainMic(current: Channel, mic: Microphone) {
    if (mic.sending || !current.ready) return;
    const active = () =>
      current === channel.current &&
      current.mic === mic &&
      current.run === owner.current &&
      connection.current === current.connection;
    mic.sending = true;
    try {
      // Send the first callback immediately. Only batch audio that arrived
      // during an outstanding write, up to 160 ms (below the 6144-byte limit).
      while (mic.pending && active()) {
        const raw = mic.pending.slice(0, 5120);
        mic.pending = mic.pending.slice(raw.length);
        await current.connection.sendControl({
          type: "live.audio.input",
          liveRunId: current.run,
          channelId: current.id,
          seq: current.nextInput++,
          pcm16: btoa(raw),
        });
      }
    } catch {
      if (active()) fail(current);
    } finally {
      mic.sending = false;
    }
  }

  function receive(message: ComputerControlEnvelope) {
    if (message.type !== "live.audio.output" && message.type !== "live.audio.state") return;
    const current = channel.current;
    if (
      !current ||
      current.run !== owner.current ||
      message.channelId !== current.id ||
      message.liveRunId !== current.run ||
      connection.current !== current.connection
    )
      return;
    if (message.type === "live.audio.state") {
      if (message.state === "ready") {
        clearTimeout(current.timer);
        current.ready = true;
        const mic = current.mic;
        if (mic?.processor) {
          void drainMic(current, mic);
          setPhase("listening");
        }
      } else if (message.state === "clear") current.player.clear?.();
      else if (message.state === "denied") fail(current);
      else cancel();
      return;
    }
    if (!current.ready || message.seq <= current.lastOutput) return;
    current.lastOutput = message.seq;
    try {
      const bytes = Uint8Array.from(atob(message.pcm16), (x) => x.charCodeAt(0));
      if (bytes.byteLength % 2 === 0)
        current.player.pushFrame({
          sampleRate: message.sampleRateHz,
          channels: 1,
          seq: message.seq,
          timestampUs: Math.round(performance.now() * 1000),
          pcm16: bytes,
        });
    } catch {
      fail(current);
    }
  }
  return { phase, levels, speaker, toggleSpeaker, toggle, cancel, receive, interimText: "", bargeInActive: false };
}
