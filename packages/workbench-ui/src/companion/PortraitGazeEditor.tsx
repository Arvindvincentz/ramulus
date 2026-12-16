import type { CompanionAppearance, CompanionCustomAvatar, CompanionPoseState } from "@ramulus/core";
import { type ReactNode, useEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import type { PortraitEyes } from "./portrait-depth.ts";
import { canModelPortrait } from "./portrait-model.ts";

type Point = PortraitEyes[0];

function unit(value: number) {
  return Math.max(0, Math.min(1, value));
}

export function PortraitGazeEditor({
  src,
  eyes,
  onChange,
  appearance,
  avatar,
  pose,
  children,
  disabled,
}: {
  src: string;
  eyes: PortraitEyes | undefined;
  onChange: (eyes?: PortraitEyes) => void;
  appearance: CompanionAppearance;
  avatar: CompanionCustomAvatar;
  pose: CompanionPoseState;
  children: (toggle: ReactNode) => ReactNode;
  disabled?: boolean;
}) {
  const t = useT();
  const [ready, setReady] = useState(false);
  const [open, setOpen] = useState(false);
  const [first, setFirst] = useState<Point>();
  const [cursor, setCursor] = useState<Point>();
  useEffect(() => {
    let disposed = false;
    void canModelPortrait(src).then((ok) => {
      if (!disposed) setReady(ok);
    });
    return () => {
      disposed = true;
    };
  }, [src]);

  if (!ready) return children(null);
  const mark = (point: Point) => {
    if (!first) {
      setFirst(point);
      return;
    }
    if (Math.hypot(first[0] - point[0], first[1] - point[1]) < 0.04) return;
    onChange([first, point]);
    setFirst(undefined);
  };
  const label = t("companion.custom.gaze");
  const hint = first
    ? t("companion.custom.gazeNext")
    : eyes
      ? t("companion.custom.gazeReady")
      : t("companion.custom.gazeHint");

  const toggle = (
    <button
      type="button"
      className="btn sm"
      aria-expanded={open}
      aria-pressed={open}
      disabled={disabled}
      onClick={() => {
        setFirst(undefined);
        setOpen(!open);
      }}
    >
      <Icon name={eyes ? "check" : "sparkles"} cls="xs" />
      {label}
    </button>
  );
  if (!open) return children(toggle);
  return (
    <div className="companion-gaze-editor">
      <div className="companion-custom-subhead">
        {toggle}
        {eyes || first ? (
          <button
            className="btn sm ghost"
            type="button"
            onClick={() => {
              setFirst(undefined);
              onChange();
            }}
          >
            <Icon name="reset" cls="xs" />
            {t("companion.custom.gazeClear")}
          </button>
        ) : null}
      </div>

      <p className="companion-custom-hint" role="status">
        {hint}
      </p>
      <div className="companion-gaze-pair">
        <div className="companion-gaze-source">
          <button
            type="button"
            className="companion-gaze-map"
            aria-label={hint}
            onBlur={() => setCursor(undefined)}
            onKeyDown={(e) => {
              if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
              e.preventDefault();
              const [x, y] = cursor ?? [0.5, 0.5];
              const step = e.shiftKey ? 0.05 : 0.01;
              setCursor([
                unit(x + (e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0)),
                unit(y + (e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0)),
              ]);
            }}
            onClick={(e) => {
              if (e.detail === 0) {
                mark(cursor ?? [0.5, 0.5]);
                return;
              }
              const rect = e.currentTarget.getBoundingClientRect();
              setCursor(undefined);
              mark([unit((e.clientX - rect.left) / rect.width), unit((e.clientY - rect.top) / rect.height)]);
            }}
          >
            <img src={src} alt="" draggable={false} />
            {(first ? [first] : eyes)?.map(([x, y]) => (
              <span key={`${x}/${y}`} style={{ left: `${x * 100}%`, top: `${y * 100}%` }} />
            ))}
            <span
              className="is-cursor"
              style={{ left: `${(cursor?.[0] ?? 0.5) * 100}%`, top: `${(cursor?.[1] ?? 0.5) * 100}%` }}
            />
          </button>
          <span>{t("companion.custom.frame.cutout")}</span>
        </div>
        <div className="companion-gaze-result">
          <CompanionAvatar
            appearance={{ ...appearance, customAvatar: avatar }}
            previewUrls={{ idle: src }}
            size={144}
            state={pose}
            motion="hero"
          />
          <span>{t("companion.custom.shape.preview")}</span>
        </div>
      </div>
    </div>
  );
}
