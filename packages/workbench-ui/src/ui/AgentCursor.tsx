import "./agent-cursor.css";
import type { ComputerSettings, CursorPoseAction } from "@ramulus/core";
import { useT } from "../i18n.tsx";

export function CursorArrow({ color }: { color: string }) {
  return (
    <svg className="comp-cursor-svg is-macos" viewBox="0 0 24 24" width={22} height={22} aria-hidden="true">
      <path
        d="M4 2 L4 17.8 L7.7 14.3 L10.3 20.2 L12.7 19.2 L10.1 13.4 L15.2 13.4 Z"
        fill={color}
        stroke="#ffffff"
        strokeWidth="2.35"
        strokeLinejoin="miter"
        strokeMiterlimit="3"
        paintOrder="stroke fill"
      />
    </svg>
  );
}

export function AgentCursorBadge({
  mode,
  label,
  action,
  nx,
  ny,
  color,
}: {
  mode: ComputerSettings["cursor"]["badge"];
  label: string | undefined;
  action: CursorPoseAction | "scroll";
  nx: number;
  ny: number;
  color: string;
}) {
  const t = useT();
  if (mode === "hidden") return null;
  const name = label && !/^(?:cs-|br-|bs-|__cua_runtime_)/.test(label) ? label : t("computer.badge.agent");
  return (
    <span
      className={`comp-agent-badge${nx > 0.5 ? " is-left" : ""}${ny > 0.5 ? " is-above" : ""}`}
      style={{ ["--comp-agent-badge-color" as string]: color }}
      dir="auto"
    >
      {mode === "detailed" ? `${name} · ${t("computer.cursor.action", { action })}` : name}
    </span>
  );
}
