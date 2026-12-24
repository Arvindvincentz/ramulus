import {
  parseStudioPointer,
  type StudioClip,
  type StudioPointerSample,
  type StudioPointingHand,
  type StudioTake,
  type StudioTimeline,
  studioClipPointer,
  studioCursorMotion,
  studioCursorShapes,
  studioCursorSize,
  studioHandFrame,
  studioPointerLimit,
  studioPointerSampler,
  studioPressScale,
  studioRipple,
  studioSystemCursors,
} from "@ramulus/core";
import { useEffect, useId, useMemo, useState } from "react";
import { useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";

// A take, including all its cuts, owns one scoped events download. Never
// refetch for playback, an inspector edit or a seek within this take.
export function useStudioEvents(workspace: string, path: string | undefined) {
  const { host } = useShell();
  const t = useT();
  const [attempt, retry] = useState(0);
  const key = useMemo(() => ({ workspace, path, host, attempt }), [workspace, path, host, attempt]);
  const [result, setResult] = useState<{ key: typeof key; events?: StudioPointerSample[] }>();
  useEffect(() => {
    const { path, workspace, host } = key;
    if (!path) return;
    const ac = new AbortController();
    async function load(file: string) {
      // A replaced take can unmount before its first effect gets to read.
      await Promise.resolve();
      if (ac.signal.aborted) return;
      const blob = await host.client.readFilePreview(workspace, file, ac.signal, undefined, { download: true });
      if (ac.signal.aborted) return;
      if (blob.size > studioPointerLimit) throw new Error("studio_events_unavailable");
      const text = await blob.text();
      if (!ac.signal.aborted) setResult({ key, events: parseStudioPointer(text) });
    }
    void load(path).catch(() => {
      if (!ac.signal.aborted) setResult({ key });
    });
    return () => ac.abort();
  }, [key]);
  const events = result?.key === key ? result.events : undefined;
  const hasShapes = useMemo(
    () => events?.some((e) => e.kind !== "leave" && (e.shape === "hand" || e.shape === "text")) ?? false,
    [events],
  );
  if (result?.key !== key) return;
  return { events, hasShapes, error: events ? undefined : t("studio.previewFailed"), retry: () => retry((n) => n + 1) };
}

// The main view and magnifier share one clip index. Scrubbing, lens
// motion and adjustments to the glyph must not rebuild the trajectory.
export function usePointerTrack(
  events: StudioPointerSample[] | undefined,
  take: StudioTake,
  clip: StudioClip,
  timeline: StudioTimeline,
  index: number,
) {
  const { width, height } = take;
  const { startMs, endMs, masks } = clip;
  const track = useMemo(
    () => (events ? studioClipPointer(events, { startMs, endMs, masks }) : undefined),
    [events, startMs, endMs, masks],
  );
  const smooth = !clip.cursorRaw && timeline.cursorSmooth !== false;
  const level = timeline.cursorEffects?.smoothing;
  const positions = useMemo(
    () => (track ? studioPointerSampler(track, width, height, smooth, level) : undefined),
    [track, width, height, smooth, level],
  );
  const sample = useMemo(
    () =>
      track && events ? studioCursorMotion(events, track, clip, timeline, width, height, index, positions) : undefined,
    [events, track, clip, timeline, width, height, index, positions],
  );
  return { sample, track };
}

export function PointerPreview({
  track,
  pointingHand,
  sample,
  take,
  clip,
  timeline,
  time,
  screenWidth,
  zoom,
  lens,
}: {
  track: ReturnType<typeof studioClipPointer>;
  pointingHand: StudioPointingHand | undefined;
  sample: ReturnType<typeof studioCursorMotion>;
  take: StudioTake;
  clip: StudioClip;
  timeline: StudioTimeline;
  time: number;
  screenWidth: number;
  zoom: number;
  lens?: { x: number; y: number; size: number };
}) {
  const { width, height } = take;
  const frame = Math.floor(((time - clip.startMs) * timeline.fps) / (1000 * clip.rate));
  const filterId = useId();
  const point = take.cursorEmbedded === false ? sample(frame) : undefined;
  const style = timeline.cursorStyle ?? "classic";
  const { path, hotspot } = studioCursorShapes[style];
  const hand = point?.shape === "hand" ? studioSystemCursors.hand : undefined;
  const { fill, outline } = hand ?? studioCursorShapes[style];
  const glyph = point && point.shape !== "arrow" ? studioSystemCursors[point.shape] : undefined;
  const [hx, hy] = glyph?.tip ?? [hotspot, hotspot];
  const base = studioCursorSize(width, height, screenWidth, timeline.cursorScale);
  const native = hand && pointingHand ? studioHandFrame(pointingHand, base) : undefined;
  const now = frame / timeline.fps;
  const effect = timeline.clickEffect;
  const clicks = effect && effect !== "none" ? track.clicks.slice(0, studioRipple.limit) : [];
  const press = effect === "ripple" && timeline.motion !== "instant" ? studioPressScale(clicks, clip, now) : 1;
  const size = Math.max(2, 2 * Math.round((base * press) / (2 * zoom)));
  const blur = point ? (Math.min(base * 0.24, point.blur) * size) / base : 0;
  const direction = blur && point ? point.direction : 0;
  const translate = point ? `translate(${point.x} ${point.y})` : "";
  const tilt = (point?.angle ?? 0) - direction;
  const transform = [
    blur ? "" : translate,
    tilt ? `rotate(${tilt})` : "",
    native
      ? `scale(${size / base}) translate(${-native.x} ${-native.y})`
      : `scale(${size / 100}) translate(${-hx} ${-hy})`,
  ]
    .filter(Boolean)
    .join(" ");
  const ringSize = Math.max(12, 2 * Math.floor(Math.min(width, height) * 0.03));
  const view = lens ? [lens.x, lens.y, lens.size, lens.size] : [0, 0, width, height];
  return (
    <svg className="vse-pointer-track" viewBox={view.join(" ")} preserveAspectRatio="none" aria-hidden="true">
      {clicks.map((click) => {
        const age = now - (click.ms - clip.startMs) / clip.rate / 1000;
        if (age < 0 || age > 0.4) return null;
        const ripple = effect === "ripple";
        const diameter = ripple ? 2 * Math.floor((ringSize * (1.3 - 0.95 * (1 - age / 0.4) ** 2)) / 2) : ringSize;
        return (
          <circle
            key={`${click.ms}-${click.x}-${click.y}`}
            cx={width * click.x}
            cy={height * click.y}
            r={diameter * 0.4725}
            stroke="#ffc156"
            strokeWidth={diameter * 0.035}
            fill="#ffc156"
            fillOpacity={48 / 255}
            opacity={ripple ? Math.min(1, (0.4 - age) / 0.32) : 1}
          />
        );
      })}
      {point ? (
        <>
          {blur > 0 ? (
            <defs>
              <filter
                id={filterId}
                filterUnits="userSpaceOnUse"
                x={-2 * size}
                y={-2 * size}
                width={4 * size}
                height={4 * size}
              >
                <feGaussianBlur stdDeviation={`${blur * 0.55} 0`} />
              </filter>
            </defs>
          ) : null}
          <g transform={blur ? `${translate} rotate(${direction})` : undefined}>
            <g filter={blur ? `url(#${filterId})` : undefined}>
              <g
                data-cursor={point.shape === "arrow" ? style : point.shape}
                data-native={native ? "true" : undefined}
                transform={transform}
                fill={fill}
                stroke={outline}
                strokeWidth={hand?.stroke ?? 7}
                strokeLinejoin="round"
              >
                {native && pointingHand ? (
                  <image
                    href={`data:image/png;base64,${pointingHand.png}`}
                    width={native.width}
                    height={native.height}
                  />
                ) : style === "dot" ? (
                  <circle cx="50" cy="50" r="37" fillOpacity=".72" />
                ) : (
                  <>
                    <polygon points={(glyph?.path ?? path).map((pair) => pair.join(",")).join(" ")} />
                    {hand?.folds.map(([x1, y1, x2, y2]) => (
                      <line
                        key={x1}
                        x1={x1}
                        y1={y1}
                        x2={x2}
                        y2={y2}
                        strokeWidth={3.8}
                        strokeOpacity={0.28}
                        strokeLinecap="round"
                      />
                    ))}
                  </>
                )}
              </g>
            </g>
          </g>
        </>
      ) : null}
    </svg>
  );
}
