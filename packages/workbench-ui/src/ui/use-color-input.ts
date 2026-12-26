import { type FormEvent, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { motionTime } from "./gesture-motion.ts";

/** Keep continuous picker samples in the swatch. Apply a selection on change, blur or a short pause. */
export function useColorInput(value: string, onCommit: (hex: string) => void) {
  const ref = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<{ hex: string; delay: number } | null>(null);
  const commit = useEffectEvent((hex: string) => {
    setDraft(null);
    if (hex !== value) onCommit(hex);
  });

  useLayoutEffect(() => {
    const input = ref.current;
    if (!input) return;
    // React's onChange also fires for intermediate input events and can omit
    // the native change when the final color matches the last sample.
    const finish = () => commit(input.value);
    input.addEventListener("change", finish);
    return () => input.removeEventListener("change", finish);
  }, []);

  useLayoutEffect(() => {
    const input = ref.current;
    if (!input || draft === null) return;
    const finish = () => commit(draft.hex);
    const timer = window.setTimeout(finish, draft.delay);
    input.addEventListener("blur", finish);
    return () => {
      window.clearTimeout(timer);
      input.removeEventListener("blur", finish);
    };
  }, [draft]);

  return {
    ref,
    type: "color" as const,
    value: draft?.hex ?? value,
    onInput: (event: FormEvent<HTMLInputElement>) => {
      const input = event.currentTarget;
      const delay = draft?.delay ?? motionTime(getComputedStyle(input), "--motion-feedback", 120);
      setDraft(input.value === value ? null : { hex: input.value, delay });
    },
  };
}
