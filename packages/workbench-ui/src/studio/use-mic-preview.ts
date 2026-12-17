import { useCallback, useEffect, useRef, useState } from "react";
import { isStudioDesktop } from "./camera.ts";
import { recorder } from "./float.ts";

export function useMicPreview(onError: () => void) {
  const [enabled, setEnabled] = useState(false);
  const [label, setLabel] = useState("");
  const [pending, setPending] = useState(false);
  const meter = useRef<HTMLMeterElement>(null);
  const generation = useRef(0);
  const cleanup = useRef<() => void>(() => {});
  const close = useCallback(() => {
    generation.current++;
    cleanup.current();
    cleanup.current = () => {};
  }, []);
  useEffect(() => close, [close]);
  const toggle = async (checked: boolean) => {
    close();
    setEnabled(false);
    if (!checked) return;
    const token = generation.current;
    if (!isStudioDesktop()) return setEnabled(true);
    setPending(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      const stop = () => {
        for (const track of stream.getTracks()) track.stop();
      };
      if (token !== generation.current) {
        stop();
        return;
      }
      cleanup.current = stop;
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      const source = context.createMediaStreamSource(stream);
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const id = setInterval(() => {
        if (!meter.current) return;
        analyser.getFloatTimeDomainData(samples);
        let power = 0;
        for (const n of samples) power += n * n;
        meter.current.value = Math.min(1, Math.sqrt(power / samples.length) * 6);
        recorder()?.meter?.(meter.current.value);
      }, 100);
      cleanup.current = () => {
        clearInterval(id);
        source.disconnect();
        stop();
        void context.close();
      };
      stream.getAudioTracks()[0]?.addEventListener("ended", () => {
        if (token !== generation.current) return;
        close();
        setEnabled(false);
        onError();
      });
      setLabel(stream.getAudioTracks()[0]?.label ?? "");
      setEnabled(true);
    } catch {
      if (token === generation.current) {
        cleanup.current();
        onError();
      }
    } finally {
      if (token === generation.current) setPending(false);
    }
  };
  return {
    meter,
    label: enabled ? label : "",
    enabled,
    pending,
    toggle,
    end: () => {
      close();
      setEnabled(false);
      setPending(false);
    },
  };
}
