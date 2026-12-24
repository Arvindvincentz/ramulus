import type { StudioClip, StudioTake } from "@ramulus/core";
import {
  type CSSProperties,
  memo,
  type PointerEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Tool } from "./EditorTools.tsx";
import { dragTrim, dragZoom, duration, locate, position, type segments, timecode } from "./timeline.ts";

type Span = ReturnType<typeof segments>["spans"][number];
type Lane = "clip" | "zoom" | "camera" | "caption";
type Drag = {
  lane: "clip" | "zoom";
  part: "left" | "right" | "move";
  x: number;
  width: number;
  span: Span;
  index: number;
  clip: StudioClip;
  anchor: number;
  source: number;
  limit: number;
};

export type TrimPreview = { original: StudioClip; clip: StudioClip; time: number };

const Wave = memo(function Wave({ clip, take }: { clip: StudioClip; take: StudioTake }) {
  const wave = take.waveform;
  if (!wave?.length || clip.muted) return null;
  const sample = (ms: number) => Math.min(wave.length - 1, Math.floor((ms / take.durationMs) * wave.length));
  const start = sample(clip.startMs),
    end = sample(clip.endMs);
  // Keep short transients visible even when a long take is fitted to the ruler.
  const resolution = Math.min(512, end - start + 1);
  const bin = (k: number) => start + Math.floor((k / resolution) * (end - start + 1));
  let path = "M0 100";
  let prev = 100;
  for (let k = 0; k < resolution; k++) {
    let peak = 0;
    for (let i = bin(k); i < bin(k + 1); i++) peak = Math.max(peak, Math.abs(wave[i] ?? 0));
    const y = 97 - Math.round(95 * Math.sqrt(Math.min(1, peak)));
    if (!k) path += `V${y}`;
    else path += `Q${k - 0.5} ${prev} ${k} ${(y + prev) / 2}`;
    prev = y;
  }
  path += `L${resolution - 0.5} ${prev}H${resolution}V100Z`;
  return (
    <svg className="vse-waveform" viewBox={`0 0 ${resolution} 100`} preserveAspectRatio="none" aria-hidden="true">
      <path d={path} fill="currentColor" />
    </svg>
  );
});

const percent = (ratio: number) => `${100 * ratio}%`;
const laneIcon = { clip: "film", zoom: "zoom", caption: "type", camera: "camera" } as const;

interface Props {
  spans: Span[];
  total: number;
  takes: StudioTake[];
  active: number;
  panel: string;
  at: number;
  fps: 30 | 60;
  playing: boolean;
  jump: (i: number, ms?: number, lane?: Lane) => void;
  trim: (i: number, next: StudioClip, source: number) => void;
  preview: (next?: TrimPreview) => void;
  addZoom: (i: number, sourceTime?: number) => void;
  blocked: boolean;
}
export function EditorTimebar({
  spans,
  total,
  takes,
  active,
  panel,
  at,
  playing,
  jump,
  trim,
  preview,
  addZoom,
  fps,
  blocked,
}: Props) {
  const t = useT(),
    locale = useLocale();
  const [scale, setScale] = useState(1);
  const scroll = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLFieldSetElement>(null);
  const drag = useRef<Drag | null>(null);
  const [guide, setGuide] = useState<{
    ms: number;
    value: number;
    left: number;
    width: number;
    lane: Drag["lane"];
  } | null>(null);
  const pendingZoom = useRef<{ index: number; x: number; source: number } | null>(null);
  const pointer = useRef<number | null>(null);
  const [scrub, setScrub] = useState(false);
  const byId = useMemo(() => new Map(takes.map((take) => [take.id, take])), [takes]);
  const lanes = useMemo(() => {
    const lanes: Lane[] = ["clip", "zoom"];
    if (takes.some((t) => t.camera)) lanes.push("camera");
    if (spans.some((s) => s.clip.caption)) lanes.push("caption");
    return lanes;
  }, [takes, spans]);
  const [client, setClient] = useState(780);
  useEffect(() => {
    const el = scroll.current;
    if (!el || !globalThis.ResizeObserver) return;
    const ro = new ResizeObserver(() => setClient(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const slots = Math.max(2, Math.floor((scale * client) / 92));
  const raw = total / slots;
  const unit = 10 ** Math.floor(Math.log10(Math.max(1, raw)));
  const step = ([1, 2, 5, 10].find((k) => k * unit >= raw) ?? 10) * unit;
  const center = useRef(false);
  const rescale = (value: number) => {
    center.current = true;
    setScale(value);
  };
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || scrub || scale === 1) return;
    const x = (at / total) * (surface.current?.offsetWidth ?? el.scrollWidth);
    if (center.current || x < el.scrollLeft || x > el.scrollLeft + el.clientWidth - 3)
      el.scrollLeft = Math.max(0, x - (playing ? 0.14 : 0.5) * el.clientWidth);
    center.current = false;
  }, [at, playing, total, scale, scrub]);
  const seek = (time: number) => {
    const found = locate(spans, time);
    if (found) jump(found.index, found.ms);
  };
  const start = (event: PointerEvent<HTMLFieldSetElement>) => {
    if (blocked || event.button !== 0 || !event.isPrimary || pointer.current !== null) return;
    const target = event.target as HTMLElement;
    if (target.closest("[data-marker]")) return;
    const button = target.closest<HTMLButtonElement>("[data-index]");
    const part = target.closest<HTMLElement>("[data-part]")?.dataset.part;
    const lane = button?.dataset.lane as Lane | undefined;
    const index = Number(button?.dataset.index);
    const span = spans[index];
    const rect = event.currentTarget.getBoundingClientRect();
    const ms = position(event.clientX, 0, rect).x * total;
    pointer.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    // Pointer scrubbing owns the whole ruler. Keep native range input for keyboard and assistive technology.
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    setScrub(true);
    if (!span || !lane) return seek(ms);
    const { clip } = span;
    const local = Math.max(0, Math.min(duration(clip), ms - span.start));
    const source = clip.startMs + local * clip.rate;
    if (!clip.zoom && lane === "zoom" && !clip.locked) pendingZoom.current = { index, x: event.clientX, source };
    const take = byId.get(clip.take);
    if (take && part && (lane === "clip" || lane === "zoom") && !clip.locked) {
      const z = lane === "zoom" ? clip.zoom : undefined;
      const anchor = part === "left" ? (z?.startMs ?? 0) : part === "right" ? (z?.endMs ?? duration(clip)) : local;
      const edge = clip.startMs + anchor * clip.rate;
      drag.current = {
        index,
        span,
        lane,
        x: event.clientX,
        width: rect.width,
        part: part as Drag["part"],
        clip,
        limit: take.durationMs,
        anchor,
        source: edge,
      };
      jump(index, edge, lane);
    } else jump(index, source, lane);
  };
  const move = (event: PointerEvent<HTMLFieldSetElement>) => {
    if (event.pointerId !== pointer.current || blocked) return;
    if (pendingZoom.current && Math.abs(pendingZoom.current.x - event.clientX) > 4) pendingZoom.current = null;
    const info = drag.current;
    if (!info) return seek(position(event.clientX, 0, event.currentTarget.getBoundingClientRect()).x * total);
    const { x, width, part, lane, span, limit } = info;
    const delta = Math.round(((event.clientX - x) / Math.max(1, width)) * total);
    const original = span.clip;
    const clip =
      lane === "zoom"
        ? dragZoom(original, part, delta)
        : dragTrim(original, limit, part === "left" ? "left" : "right", delta, fps);
    const left = lane === "zoom" ? (clip.zoom?.startMs ?? 0) : (clip.startMs - original.startMs) / original.rate;
    const right =
      lane === "zoom" ? (clip.zoom?.endMs ?? duration(clip)) : (clip.endMs - original.startMs) / original.rate;
    const at = part === "move" ? info.anchor + left - (original.zoom?.startMs ?? 0) : part === "left" ? left : right;
    info.clip = clip;
    info.source = original.startMs + at * original.rate;
    preview({ original, clip, time: info.source });
    setGuide({
      ms: Math.max(0, Math.min(total, span.start + at)),
      value: right - left,
      left: span.start + left,
      width: right - left,
      lane,
    });
  };
  const release = (apply = false) => {
    if (pointer.current === null) return;
    const pending = pendingZoom.current;
    const current = drag.current;
    pointer.current = null;
    pendingZoom.current = null;
    drag.current = null;
    setScrub(false);
    setGuide(null);
    preview();
    if (!apply || blocked) return;
    if (pending) addZoom(pending.index, pending.source);
    if (current && current.span.clip !== current.clip && current.span.clip === spans[current.index]?.clip)
      trim(current.index, current.clip, current.source);
  };

  const labels = useMemo(
    () => ({
      clip: t("studio.edit.clips"),
      zoom: t("studio.zoom"),
      caption: t("studio.subtitles"),
      camera: t("studio.camera"),
    }),
    [t],
  );
  const actions = useRef({ jump, addZoom });
  actions.current = { jump, addZoom };
  useEffect(() => () => preview(), [preview]);
  const seconds = useMemo(
    () =>
      new Intl.NumberFormat(locale, { style: "unit", unit: "second", unitDisplay: "narrow", maximumFractionDigits: 2 }),
    [locale],
  );
  // Keep the media clock independent from expensive waveform/label rendering.
  const marks = useMemo(() => {
    const ticks = Array.from({ length: Math.ceil(total / step) }, (_, i) => i * step).filter(
      (ms) => ms === 0 || (1 - ms / total) * scale * client > 44,
    );
    return (
      <>
        {ticks.map((x) => (
          <span key={x} style={{ left: percent(x / total) }}>
            {timecode(x, locale, step < 1000)}
          </span>
        ))}
        {spans.flatMap(({ clip, start }, index) =>
          (byId.get(clip.take)?.markers ?? [])
            .filter((ms) => ms >= clip.startMs && ms < clip.endMs)
            .map((ms) => (
              <button
                type="button"
                className="vse-marker"
                data-marker=""
                title={timecode(ms, locale)}
                aria-label={`${t("studio.mark")} ${timecode(ms, locale)}`}
                key={clip.id + ms}
                onClick={() => actions.current.jump(index, ms)}
                style={{ left: percent((start + (ms - clip.startMs) / clip.rate) / total) }}
              >
                <Icon name="mark" cls="sm" />
              </button>
            )),
        )}
      </>
    );
  }, [total, step, t, locale, spans, byId, scale, client]);
  const strips = useMemo(
    () => (
      <>
        {lanes.map((lane) => (
          <div key={lane} className={`vse-lane vse-lane-${lane}`}>
            {spans.map(({ clip, start }, index) => {
              const take = byId.get(clip.take);
              if (!take) return null;
              const highlighted = ["zoom", "camera", "caption"].includes(panel) ? panel : "clip";
              const selected = index === active && highlighted === lane;
              const zoom = lane === "zoom" ? clip.zoom : undefined;
              const len = duration(clip);
              const from = zoom?.startMs ?? 0,
                end = zoom?.endMs ?? len;
              const width = end - from;
              const empty =
                (lane === "zoom" && !zoom) ||
                (lane === "camera" && !take.camera) ||
                (lane === "caption" && !clip.caption);
              const handles =
                !empty &&
                selected &&
                !clip.locked &&
                (lane === "clip" || lane === "zoom") &&
                (width / total) * scale * client > 52;
              const lenLabel = seconds.format(width / 1000);
              const name =
                lane === "clip"
                  ? [
                      lenLabel,
                      `${clip.rate.toLocaleString(locale)}×`,
                      clip.cursorHidden ? t("studio.pointer.hidden") : clip.cursorRaw ? t("studio.pointer.raw") : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : lane === "camera"
                    ? take.camera
                      ? t(`studio.${clip.camera?.layout ?? "overlay"}`)
                      : ""
                    : lane === "caption"
                      ? clip.caption
                      : zoom
                        ? `${zoom.scale.toLocaleString(locale, { maximumFractionDigits: 2 })}×`
                        : t("studio.edit.addZoom");
              const label = [
                lane === "clip" ? t("studio.edit.segment", { n: index + 1 }) : labels[lane],
                timecode(start + from, locale),
                name,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <button
                  type="button"
                  className="vse-track"
                  key={clip.id}
                  data-index={index}
                  data-lane={lane}
                  aria-label={label}
                  title={label}
                  aria-pressed={selected}
                  data-empty={empty}
                  data-handles={handles}
                  style={
                    { "--from": percent((start + from) / total), "--length": percent(width / total) } as CSSProperties
                  }
                  onClick={(e) => {
                    if (!blocked && e.detail === 0)
                      actions.current.jump(index, clip.startMs + (from + width * 0.5) * clip.rate, lane);
                    if (e.detail === 0 && empty && lane === "zoom" && !clip.locked && !blocked)
                      actions.current.addZoom(index);
                  }}
                >
                  {lane === "clip" ? <Wave clip={clip} take={take} /> : null}
                  <span className="vse-tag" data-part={zoom && !clip.locked ? "move" : undefined}>
                    {clip.locked ? (
                      <Icon name="lock" cls="xs" />
                    ) : empty && lane === "zoom" ? (
                      <Icon name="plus" cls="xs" />
                    ) : null}
                    {zoom && !clip.locked && (width / total) * scale * client > 112 ? (
                      <Icon name="zoom" cls="xs" />
                    ) : null}
                    <span className="ell">{name}</span>
                  </span>
                  {handles ? (
                    <>
                      <i data-part="left" />
                      <i data-part="right" />
                    </>
                  ) : null}
                </button>
              );
            })}
          </div>
        ))}
      </>
    ),
    [active, panel, blocked, client, labels, lanes, locale, scale, spans, t, byId, total, seconds],
  );
  return (
    <div className="vse-timeline">
      <div className="vse-labels">
        <div className="vse-time-scale">
          <Tool
            label={t("studio.edit.reduce")}
            icon="minus"
            disabled={scale === 1}
            onClick={() => rescale(Math.max(1, scale / 2))}
          />
          <Tool
            label={t("studio.edit.enlarge")}
            icon="plus"
            disabled={scale === 16}
            onClick={() => rescale(Math.min(16, scale * 2))}
          />
        </div>
        {lanes.map((l) => (
          <div key={l} className={`vse-label vse-lane-${l}`} title={labels[l]}>
            <Icon name={laneIcon[l]} cls="sm" />
            <span className="ell">{labels[l]}</span>
          </div>
        ))}
      </div>
      <div className="vse-overflow" ref={scroll}>
        <fieldset
          className="vse-surface"
          aria-label={t("studio.edit.seek")}
          ref={surface}
          data-drag={guide?.lane}
          style={
            {
              width: percent(scale),
              "--tick": percent(step / total / 5),
              "--drag-from": guide ? percent(guide.left / total) : undefined,
              "--drag-length": guide ? percent(guide.width / total) : undefined,
            } as CSSProperties
          }
          tabIndex={-1}
          onPointerDown={start}
          onPointerMove={move}
          onPointerUp={(e) => {
            if (e.pointerId === pointer.current) release(true);
          }}
          onPointerCancel={(e) => {
            if (e.pointerId === pointer.current) release();
          }}
          onLostPointerCapture={(e) => {
            if (e.pointerId === pointer.current) release();
          }}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || pointer.current === null) return;
            e.preventDefault();
            e.stopPropagation();
            release();
          }}
        >
          <div className="vse-ruler">
            <input
              className="vse-scrubber"
              type="range"
              min={0}
              max={Math.round(total)}
              step={1}
              value={Math.round(at)}
              aria-label={t("studio.edit.seek")}
              aria-valuetext={timecode(at, locale)}
              disabled={blocked}
              onChange={(e) => seek(e.currentTarget.valueAsNumber)}
            />
            {marks}
          </div>
          {strips}
          <div className="vse-needle" style={{ left: percent((guide?.ms ?? at) / total) }} />
          {guide ? (
            <div className="vse-guide" style={{ left: `clamp(46px, ${percent(guide.ms / total)}, 100% - 46px)` }}>
              <time>{timecode(guide.value, locale)}</time>
            </div>
          ) : null}
        </fieldset>
      </div>
    </div>
  );
}
