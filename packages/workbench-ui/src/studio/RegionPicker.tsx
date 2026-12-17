import type { ComputerTarget, StudioCapture } from "@ramulus/core";
import { type KeyboardEvent, type PointerEvent, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";

import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import {
  dragRegion,
  fitSelection,
  type Gesture,
  handles,
  minSize,
  normalized,
  ratioOf,
  ratios,
  type Size,
  translate,
} from "./region-geometry.ts";
import { position } from "./timeline.ts";

type Rect = NonNullable<StudioCapture["region"]>;
const storageKey = "ramulus.studio.regions.v1";
const stamp = (r: Rect) => [r.x, r.y, r.width, r.height].join(",");
function savedRegions(): Rect[] {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (!Array.isArray(values)) return [];
    return values
      .filter(
        (v): v is Rect =>
          v &&
          [v.x, v.y, v.width, v.height].every(Number.isSafeInteger) &&
          v.x >= 0 &&
          v.y >= 0 &&
          v.width >= minSize &&
          v.height >= minSize,
      )
      .slice(0, 8);
  } catch {
    return [];
  }
}

export function RegionPicker({
  target,
  value,
  onChange,
  disabled,
}: {
  target: ComputerTarget;
  value: Rect | undefined;
  onChange: (value: Rect | undefined) => void;
  disabled: boolean;
}) {
  const t = useT();
  const size = { width: Math.floor(target.bounds.width), height: Math.floor(target.bounds.height) };
  return (
    <div className="vs-stack">
      <WizardToggleList>
        <WizardToggleRow
          icon="region"
          title={t("studio.region")}
          checked={!!value}
          disabled={disabled || size.width < minSize || size.height < minSize}
          onChange={(yes) => onChange(yes ? { x: 0.1, y: 0.1, width: 0.8, height: 0.8 } : undefined)}
        />
      </WizardToggleList>
      {value ? <Selection size={size} value={value} onChange={onChange} disabled={disabled} /> : null}
    </div>
  );
}

function Selection({
  size,
  value,
  onChange,
  disabled,
}: {
  size: Size;
  value: Rect;
  onChange: (value: Rect) => void;
  disabled: boolean;
}) {
  const t = useT();
  const locale = useLocale();

  const [aspect, setAspect] = useState("");
  const [saved, setSaved] = useState(savedRegions);
  const [error, setError] = useState("");
  const drag = useRef<Gesture | null>(null);

  const ratio = ratioOf(aspect);
  const viewport = fitSelection(size, value.width * size.width, value.height * size.height, 0);
  const r = translate(
    { ...viewport, x: Math.round(value.x * size.width), y: Math.round(value.y * size.height) },
    0,
    0,
    size,
  );
  const rect = normalized(r, size);
  const update = (next: Rect) => onChange(normalized(next, size));
  const preset = saved.find((v) => stamp(v) === stamp(r));
  function toggleSave() {
    const next = preset ? saved.filter((item) => item !== preset) : [r, ...saved].slice(0, 8);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      setSaved(next);
      setError("");
    } catch {
      setError(t("studio.region.saveError"));
    }
  }

  function point(event: PointerEvent<HTMLDivElement>) {
    const p = position(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect());
    return { x: Math.round(p.x * size.width), y: Math.round(p.y * size.height) };
  }
  function begin(event: PointerEvent<HTMLDivElement>) {
    if (disabled || drag.current || event.button !== 0) return;
    event.preventDefault();
    const hit = (event.target as HTMLElement).closest<HTMLButtonElement>("button");
    const kind = (hit?.dataset.handle ?? "draw") as Gesture["kind"];
    hit?.focus({ preventScroll: true });
    drag.current = { kind, from: point(event), initial: r, pointerId: event.pointerId };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (disabled || !active || event.pointerId !== active.pointerId) return;
    update(dragRegion(active, point(event), size, ratio));
  }
  function nudge(event: KeyboardEvent<HTMLButtonElement>, kind: Gesture["kind"]) {
    if (disabled || !["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const n = event.shiftKey ? 10 : 1;
    const x = event.key === "ArrowLeft" ? -n : event.key === "ArrowRight" ? n : 0;
    const y = event.key === "ArrowUp" ? -n : event.key === "ArrowDown" ? n : 0;
    update(dragRegion({ kind, initial: r, from: { x: 0, y: 0 }, pointerId: 0 }, { x, y }, size, ratio));
  }
  function numeric(key: keyof Rect, v: number) {
    if (!Number.isFinite(v)) return;
    const next = { ...r, [key]: Math.round(v) };
    if (key === "width" || key === "height")
      Object.assign(
        next,
        fitSelection(size, key === "height" && ratio ? next.height * ratio : next.width, next.height, ratio),
      );
    update(translate(next, 0, 0, size));
  }
  const describe = (v: Rect) =>
    `${v.width.toLocaleString(locale)} × ${v.height.toLocaleString(locale)} · ${v.x.toLocaleString(locale)}, ${v.y.toLocaleString(locale)}`;
  return (
    <div className="vs-region-panel">
      <div className="vs-stack">
        <div
          className="vs-region"
          style={{ aspectRatio: size.width / size.height, width: `min(100%,${(size.width / size.height) * 240}px)` }}
          onPointerDown={begin}
          onPointerMove={move}
          onPointerUp={(e) => {
            if (drag.current?.pointerId === e.pointerId) drag.current = null;
          }}
          onPointerCancel={() => {
            if (drag.current) update(drag.current.initial);
            drag.current = null;
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
        >
          <div
            className="vs-box"
            style={{
              left: `${rect.x * 100}%`,
              top: `${rect.y * 100}%`,
              width: `${rect.width * 100}%`,
              height: `${rect.height * 100}%`,
            }}
          >
            <button
              type="button"
              className="vs-move"
              data-handle="move"
              aria-label={t("studio.region.move")}
              onKeyDown={(e) => nudge(e, "move")}
            />
            {handles.map((h) => (
              <button
                type="button"
                key={h}
                className="vs-handle"
                data-handle={h}
                title={t(`studio.region.${h}`)}
                aria-label={t(`studio.region.${h}`)}
                onKeyDown={(e) => nudge(e, h)}
                style={{
                  cursor: `${h}-resize`,
                  left: h.includes("w") ? 0 : h.includes("e") ? "100%" : "50%",
                  top: h.includes("n") ? 0 : h.includes("s") ? "100%" : "50%",
                }}
              />
            ))}
          </div>
        </div>
        <div className="vs-row">
          <small>
            {t("studio.regionNote", {
              width: size.width.toLocaleString(locale),
              height: size.height.toLocaleString(locale),
            })}
          </small>
        </div>
      </div>
      <div className="vs-stack">
        <div className="vs-row">
          <label className="vs-inline">
            {t("studio.aspect")}
            <select
              className="input"
              value={aspect}
              onChange={(e) => {
                const next = ratioOf(e.target.value);
                setAspect(e.target.value);
                if (!next) return;
                const d = fitSelection(size, Math.min(r.width, r.height * next), r.height, next);
                update(
                  translate(
                    { ...r, ...d },
                    Math.round((r.width - d.width) / 2),
                    Math.round((r.height - d.height) / 2),
                    size,
                  ),
                );
              }}
            >
              <option value="">{t("studio.free")}</option>
              {ratios.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              setAspect("");
              onChange({ x: 0.1, y: 0.1, width: 0.8, height: 0.8 });
            }}
          >
            <Icon name="reset" cls="sm" />
            {t("studio.region.reset")}
          </button>
        </div>
        <div className="vs-numbers">
          {(["width", "height", "x", "y"] as const).map((k) => (
            <label key={k}>
              {t(`studio.${k}`)}
              <input
                className="input"
                type="number"
                step="1"
                min={k === "width" || k === "height" ? minSize : 0}
                max={k === "x" ? size.width - r.width : k === "y" ? size.height - r.height : size[k]}
                key={r[k]}
                defaultValue={r[k]}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
                onBlur={(e) => {
                  numeric(k, e.target.valueAsNumber);
                  e.target.value = String(r[k]);
                }}
              />
            </label>
          ))}
        </div>
        <div className="vs-row">
          <label className="vs-inline">
            {t("studio.region.saved")}
            <select
              className="input"
              value={preset ? stamp(preset) : ""}
              disabled={!saved.length}
              onChange={(e) => {
                const item = saved.find((v) => stamp(v) === e.target.value);
                if (item) {
                  setAspect("");
                  update(item);
                }
              }}
            >
              <option value="" disabled>
                {describe(r)}
              </option>
              {saved.map((item) => (
                <option
                  key={stamp(item)}
                  value={stamp(item)}
                  disabled={item.x + item.width > size.width || item.y + item.height > size.height}
                >
                  {describe(item)}
                </option>
              ))}
            </select>
          </label>
          <button className="btn sm" type="button" onClick={toggleSave}>
            {t(preset ? "common.delete" : "common.save")}
          </button>
        </div>
        <small>{t("studio.region.help")}</small>
        {error ? (
          <small className="vs-alert" role="alert">
            {error}
          </small>
        ) : null}
      </div>
    </div>
  );
}
