import { type CSSProperties, type PointerEvent, useEffect, useRef, useState } from "react";
import { motionTime } from "./gesture-motion.ts";

export function RangeSlider({
  label,
  value: committed,
  onChange,
  deferWhileDragging = false,
  min,
  max,
  step,
  defaultValue,
  unit = "",
  formatValue,
  disabled,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  /** Preview pointer edits locally and notify on pause or release. Keyboard edits stay immediate. */
  deferWhileDragging?: boolean;
  min: number;
  max: number;
  step: number;
  defaultValue?: number;
  unit?: string;
  formatValue?: (value: number) => string;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const drag = useRef<{ id: number; delay: number; timer?: number; commit?: () => void } | null>(null);
  const value = draft ?? committed;
  const flush = () => {
    const pending = drag.current;
    if (!pending?.commit) return;
    window.clearTimeout(pending.timer);
    const commit = pending.commit;
    delete pending.commit;
    setDraft(null);
    commit();
  };
  const finish = (event?: PointerEvent<HTMLInputElement>) => {
    if (event && event.pointerId !== drag.current?.id) return;
    flush();
    drag.current = null;
  };
  useEffect(() => () => window.clearTimeout(drag.current?.timer), []);

  const ratio = (n: number) => (n - min) / (max - min);
  const fmt = (n: number) => (formatValue ? formatValue(n) : `${n}${unit}`);
  const text = fmt(value);
  const sampleMaxLen = Math.max(
    text.length,
    fmt(min).length,
    fmt(max).length,
    fmt(Math.min(max, Number((min + step).toFixed(6)))).length,
    defaultValue !== undefined ? fmt(defaultValue).length : 0,
  );
  const valWidthCh = `${Math.max(4, sampleMaxLen + 0.5)}ch`;
  return (
    <span
      className="sl"
      data-disabled={disabled ? "true" : undefined}
      style={{ "--r": ratio(value), "--sl-val-w": valWidthCh } as CSSProperties}
    >
      <span className="sl-ctl">
        <input
          type="range"
          className="slider"
          min={min}
          max={max}
          step={step}
          value={value}
          disabled={disabled}
          aria-label={label}
          aria-valuetext={text}
          onPointerDown={(event) => {
            if (!deferWhileDragging || event.button !== 0 || drag.current) return;
            const delay = motionTime(getComputedStyle(event.currentTarget), "--motion-feedback", 120);
            drag.current = { id: event.pointerId, delay };
          }}
          onPointerUp={finish}
          onPointerCancel={finish}
          onLostPointerCapture={finish}
          onBlur={() => finish()}
          onChange={(event) => {
            const next = event.currentTarget.valueAsNumber;
            const pending = drag.current;
            if (!pending) return onChange(next);
            setDraft(next);
            // Use the callback for this edit even if its target changes before release.
            pending.commit = () => onChange(next);
            window.clearTimeout(pending.timer);
            pending.timer = window.setTimeout(flush, pending.delay);
          }}
        />
        {defaultValue !== undefined ? (
          <i className="sl-def" style={{ "--d": ratio(defaultValue) } as CSSProperties} aria-hidden="true" />
        ) : null}
      </span>
      <output className="sl-value" aria-hidden="true">
        {text}
      </output>
    </span>
  );
}
