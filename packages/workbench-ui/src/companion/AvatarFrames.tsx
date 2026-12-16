import { avatarFrame } from "@ramulus/companion";
import { type CompanionAppearance, CompanionAvatarCrop, type CompanionAvatarStyle } from "@ramulus/core";
import { useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import type { SubjectPoint } from "./portrait-subject.ts";

const shapes = ["subject", "blend", "circle", "square"] as const;
export function AvatarFrames({
  appearance,
  companionId,
  selected,
  sceneCrop,
  onChange,
  urls,
  disabled = false,
}: {
  appearance: CompanionAppearance;
  companionId: string;
  selected: CompanionAvatarStyle;
  sceneCrop?: Pick<CompanionAvatarCrop, "scale" | "offsetX" | "offsetY"> | null;
  onChange: (style: CompanionAvatarStyle) => void;
  urls?: Readonly<Record<string, string>> | undefined;
  disabled?: boolean;
}) {
  const t = useT();
  const custom = appearance.customAvatar;
  return (
    <div className="companion-framing">
      <div className="companion-section-head">
        <b>{t("companion.custom.frameTitle")}</b>
        {custom ? (
          <button
            type="button"
            className="companion-pose-pill"
            aria-pressed={selected === "original"}
            disabled={disabled}
            onClick={() => onChange("original")}
          >
            {t("companion.custom.frame.cutout")}
          </button>
        ) : null}
      </div>
      <fieldset className="companion-frame-options" disabled={disabled} aria-label={t("companion.custom.frameTitle")}>
        {shapes.map((style) => {
          const next = custom ? { ...custom, ...avatarFrame(style, custom.crop) } : null;
          if (next && sceneCrop && style !== "subject") Object.assign(next.crop, sceneCrop);
          const active = selected === style;
          return (
            <button key={style} type="button" data-shape={style} aria-pressed={active} onClick={() => onChange(style)}>
              <CompanionAvatar
                size={58}
                companionId={companionId}
                previewUrls={urls}
                appearance={{ ...appearance, customAvatar: next, frameStyle: style }}
              />
              <span>{t(`companion.custom.shape.${style}`)}</span>
              {active ? (
                <i aria-hidden="true">
                  <Icon name="check" cls="xs" />
                </i>
              ) : null}
            </button>
          );
        })}
      </fieldset>
    </div>
  );
}

export function SubjectEditor({
  src,
  crop,
  onChange,
  ready,
  preview,
  trace,
  setTrace,
  fallback,
  gaze,
}: {
  src: string;
  crop: CompanionAvatarCrop;
  onChange: (crop: CompanionAvatarCrop) => void;
  ready: boolean | undefined;
  trace: boolean;
  setTrace: (value: boolean) => void;
  fallback: () => void;
  gaze: React.ReactNode;
  preview: React.ReactNode;
}) {
  const t = useT();

  const [points, setPoints] = useState<SubjectPoint[]>([]);
  const [cursor, setCursor] = useState<SubjectPoint>();
  const hint = trace ? t("companion.custom.shape.traceHint") : t("companion.custom.shape.pickHint");
  const add = (point: SubjectPoint) => {
    if (trace) {
      if (points.length < 128) setPoints((prev) => [...prev, point]);
    } else onChange({ ...crop, focus: point, outline: undefined });
  };
  const line = trace ? points : crop.outline;
  const focus = trace ? null : crop.focus;
  const valid = CompanionAvatarCrop.shape.outline.safeParse(points).success;
  const unit = (x: number) => Math.min(1, Math.max(0, x));
  return (
    <div className="companion-gaze-editor companion-subject-editor">
      <div className="companion-custom-toggle-bar">
        <fieldset className="seg" aria-label={t("companion.custom.shape.subject")}>
          <button type="button" aria-pressed={!trace} onClick={() => setTrace(false)}>
            {t("companion.custom.shape.pick")}
          </button>
          <button
            type="button"
            aria-pressed={trace}
            onClick={() => {
              if (trace) return;
              setTrace(true);
              setPoints([]);
            }}
          >
            {t("companion.custom.shape.trace")}
          </button>
        </fieldset>
        {trace ? (
          <>
            <button
              type="button"
              className="btn sm ghost"
              disabled={!points.length}
              onClick={() => setPoints((p) => p.slice(0, -1))}
            >
              {t("companion.custom.shape.undo")}
            </button>
            <button
              type="button"
              className="btn sm primary"
              disabled={!valid}
              onClick={() => {
                onChange({ ...crop, focus: undefined, outline: points });
                setTrace(false);
              }}
            >
              {t("companion.custom.shape.finish")}
            </button>
          </>
        ) : null}
        <button
          type="button"
          className="btn sm ghost"
          onClick={() => {
            onChange({ ...crop, focus: undefined, outline: undefined });
            setPoints([]);
            setTrace(false);
          }}
        >
          <Icon name="reset" cls="xs" />
          {t("companion.custom.shape.auto")}
        </button>
        {gaze}
      </div>
      {ready === false && !trace ? (
        <button type="button" className="btn sm" onClick={fallback}>
          {t("companion.custom.shape.useBlend")}
        </button>
      ) : null}
      <p className="companion-custom-hint" role="status">
        {!trace && ready === false ? t("companion.custom.shape.missing") : hint}
      </p>
      <div className="companion-gaze-pair">
        <div className="companion-gaze-source">
          <button
            type="button"
            className="companion-gaze-map"
            aria-label={hint}
            onClick={(e) => {
              if (!e.detail) {
                add(cursor ?? [0.5, 0.5]);
                return;
              }
              const r = e.currentTarget.getBoundingClientRect();
              setCursor(undefined);
              add([unit((e.clientX - r.left) / r.width), unit((e.clientY - r.top) / r.height)]);
            }}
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
          >
            <img src={src} alt="" draggable={false} />
            {line?.length ? (
              <svg
                className="companion-subject-line"
                aria-hidden="true"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
              >
                <polygon
                  points={line.map(([x, y]) => `${x * 100},${y * 100}`).join(" ")}
                  vectorEffect="non-scaling-stroke"
                />
                {trace &&
                  [...new Map(line.map((p) => [p.join(","), p])).values()].map(([x, y]) => (
                    <circle key={`${x}-${y}`} cx={x * 100} cy={y * 100} r="1.25" />
                  ))}
              </svg>
            ) : null}
            {focus ? <span style={{ left: `${focus[0] * 100}%`, top: `${focus[1] * 100}%` }} /> : null}
            <span
              className="is-cursor"
              style={{ left: `${(cursor?.[0] ?? 0.5) * 100}%`, top: `${(cursor?.[1] ?? 0.5) * 100}%` }}
            />
          </button>
          <span>{t("companion.custom.frame.cutout")}</span>
        </div>
        <div className="companion-gaze-result">
          {ready === undefined ? <span className="spin" /> : preview}
          <span>{t("companion.custom.shape.preview")}</span>
        </div>
      </div>
    </div>
  );
}
