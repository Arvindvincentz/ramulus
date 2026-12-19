import type { ReactNode } from "react";
import { useLocale } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";

export function Tool({
  label,
  icon,
  disabled,
  active,
  onClick,
  children,
  cls = "",
}: {
  label: string;
  icon?: IconName | undefined;
  disabled?: boolean | undefined;
  active?: boolean | undefined;
  onClick: () => void;
  children?: ReactNode;
  cls?: string;
}) {
  return (
    <button
      className={`ibtn ${cls}`}
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      {icon ? <Icon name={icon} /> : children}
    </button>
  );
}

export function Slider({
  title,
  value,
  min = 0,
  max = 1,
  step = 0.01,
  change,
  unit = "number",
}: {
  title: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  change: (v: number) => void;
  unit?: "number" | "rate" | "percent" | "ms";
}) {
  const locale = useLocale();
  const fmt =
    unit === "percent"
      ? value.toLocaleString(locale, { style: "percent", maximumFractionDigits: step < 0.01 ? 1 : 0 })
      : value.toLocaleString(locale, { maximumFractionDigits: 2 }) + (unit === "rate" ? "×" : "");
  return (
    <label className="vse-slider">
      <span>{title}</span>
      <output>{fmt}</output>
      <input
        type="range"
        style={{
          backgroundSize: `${Math.max(0, Math.min(100, ((value - min) / Math.max(0.001, max - min)) * 100))}% 100%`,
        }}
        min={min}
        max={max}
        value={value}
        aria-label={title}
        step={step}
        aria-valuetext={fmt}
        onChange={(e) => change(e.currentTarget.valueAsNumber)}
      />
    </label>
  );
}

export function SplitIcon() {
  return (
    <svg className="i" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="6" cy="6" r="3.1" />
      <circle cx="6" cy="18" r="3.1" />
      <path d="m8.4 8 12 11M8.4 16 20.4 5" />
    </svg>
  );
}
export function StepIcon({ previous = false }: { previous?: boolean }) {
  return (
    <svg
      className="i"
      viewBox="0 0 24 24"
      aria-hidden="true"
      style={{ transform: previous ? "scaleX(-1)" : undefined }}
    >
      <path d="M18 5v14M5 5.9v12.2a.8.8 0 001.2.7l9.3-6.1a.8.8 0 000-1.4L6.2 5.2a.8.8 0 00-1.2.7Z" />
    </svg>
  );
}
