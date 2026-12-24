import { type StudioClip, StudioCursorStyle, type StudioTake, studioBackdrop, studioCursorShapes } from "@ramulus/core";
import { type ReactNode, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { Seg } from "../settings/controls.tsx";
import { newId } from "../state/ui-store.ts";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { Backdrop, type BackdropProps } from "./EditorBackdrop.tsx";
import { Slider } from "./EditorTools.tsx";
import { cutSpeech, defaultCamera, duration, timecode, trim } from "./timeline.ts";
import "./pointer.css";

export const icons = {
  frame: "palette",
  clip: "film",
  zoom: "zoom",
  camera: "camera",
  caption: "type",
  audio: "volume",
  cursor: "cursor",
  mask: "shield",
  agent: "sparkles",
  options: "sliders",
  export: "download",
} as const satisfies Record<string, IconName>;
export type Panel = keyof typeof icons;
export function usePanelNames() {
  const t = useT();
  return {
    frame: t("studio.background"),
    clip: t("studio.clip"),
    zoom: t("studio.zoom"),
    camera: t("studio.camera"),
    caption: t("studio.subtitles"),
    audio: t("studio.edit.audio"),
    cursor: t("studio.edit.pointer"),
    mask: t("studio.masks"),
    options: t("studio.edit.advanced"),
    agent: t("studio.analyze"),
    export: t("studio.exportSettings"),
  } satisfies Record<Panel, string>;
}
type Props = BackdropProps & {
  panel: Panel;
  pointerEditing: boolean;
  hasShapes: boolean;
  index: number;
  take: StudioTake;
  clip: StudioClip;
  replace: (patch: Partial<StudioClip>) => void;
  jump: (i: number, time?: number) => void;
  trigger: () => void;
  picker: ReactNode;
  agentId: string | undefined;
  draft: boolean;
  instructions: string;
  setInstructions: (v: string) => void;
  addZoom: () => void;
  panEnd: boolean;
  setPanEnd: (v: boolean) => void;
};
function Options<V extends string | number>({
  label,
  value,
  choices,
  update,
}: {
  label: string;
  value: V;
  choices: readonly (readonly [V, ReactNode])[];
  update: (v: V) => void;
}) {
  return (
    <div className="vse-options">
      <span>{label}</span>
      <Seg label={label} value={value} options={choices} onChange={update} />
    </div>
  );
}
export function EditorInspector(props: Props) {
  const {
    panel,
    project: p,
    timeline,
    index: i,
    take,
    clip,
    change,
    replace,
    jump,
    trigger,
    picker,
    agentId,
    draft,
    instructions,
    setInstructions,
    addZoom,
    panEnd,
    setPanEnd,
  } = props;
  const t = useT(),
    locale = useLocale();
  const cam: NonNullable<StudioClip["camera"]> = clip.camera ?? defaultCamera;
  const camera = (patch: Partial<NonNullable<StudioClip["camera"]>>) => replace({ camera: { ...cam, ...patch } });
  const { clips } = timeline;
  const z = clip.zoom;
  const end = duration(clip);
  const locked = clip.locked && ["clip", "zoom", "camera", "caption", "mask", "audio"].includes(panel);
  const speaker = p.speech.filter((s) => s.take === take.id && s.startMs < clip.endMs && s.endMs > clip.startMs);
  const updateZoom = (patch: Partial<NonNullable<StudioClip["zoom"]>>) => {
    if (z) replace({ zoom: { ...z, ...patch } });
  };
  const seek = (ms: number) => jump(i, ms);
  return (
    <>
      {locked ? (
        <button className="btn" type="button" onClick={() => replace({ locked: false })}>
          <Icon name="lock" cls="sm" />
          {t("studio.edit.unlock")}
        </button>
      ) : null}
      <fieldset className="vse-section" disabled={!!locked}>
        {panel === "frame" ? <Backdrop {...props} /> : null}
        {panel === "clip" ? (
          <>
            <div className="vse-source-info">
              <Icon name="film" />
              <span className="ell" title={take.screen}>
                {take.screen.split("/").at(-1)}
              </span>
              <small>
                {take.width} × {take.height}
              </small>
            </div>
            {clip.reason ? <small>{clip.reason}</small> : null}
            <Slider
              title={t("studio.in")}
              value={clip.startMs}
              max={clip.endMs - 1}
              step={1}
              change={(v) => {
                replace(trimWithZoom(clip, v, clip.endMs));
                seek(v);
              }}
            />
            <Slider
              title={t("studio.out")}
              value={clip.endMs}
              min={clip.startMs + 1}
              max={take.durationMs}
              step={1}
              change={(v) => {
                replace(trimWithZoom(clip, clip.startMs, v));
                seek(v);
              }}
            />
            <Slider
              title={t("studio.rate")}
              min={0.25}
              max={16}
              step={0.25}
              unit="rate"
              value={clip.rate}
              change={(rate) => replace(trimWithZoom(clip, clip.startMs, clip.endMs, rate))}
            />
            <div className="vse-rates">
              {[0.5, 1, 1.5, 2, 4].map((rate) => (
                <button
                  className="btn sm"
                  type="button"
                  key={rate}
                  aria-pressed={clip.rate === rate}
                  onClick={() => replace(trimWithZoom(clip, clip.startMs, clip.endMs, rate))}
                >
                  {rate.toLocaleString(locale)}×
                </button>
              ))}
            </div>
            <WizardToggleList>
              <WizardToggleRow
                title={t("studio.mute")}
                checked={!!clip.muted}
                onChange={(muted) => replace({ muted })}
              />
            </WizardToggleList>
          </>
        ) : null}
        {panel === "zoom" ? (
          <>
            <WizardToggleList>
              <WizardToggleRow
                title={t("studio.zoom")}
                checked={!!z}
                onChange={(enable) => (enable ? addZoom() : replace({ zoom: undefined }))}
              />
            </WizardToggleList>
            {z ? (
              <>
                <Options
                  label={t("studio.edit.zoomStyle")}
                  value={z.style ?? "classic"}
                  update={(style) => updateZoom({ style })}
                  choices={(["classic", "loupe", "instant"] as const).map((v) => [v, t(`studio.${v}`)] as const)}
                />
                <Slider
                  title={t("studio.scale")}
                  value={z.scale}
                  change={(scale) => updateZoom({ scale })}
                  min={1}
                  max={6}
                  step={0.05}
                  unit="rate"
                />
                <Options
                  label={t("studio.edit.focus")}
                  value={panEnd ? "end" : "start"}
                  choices={[
                    ["start", t("studio.edit.from")],
                    ["end", t("studio.edit.to")],
                  ]}
                  update={(value) => setPanEnd(value === "end")}
                />
                <small>{t("studio.edit.aim")}</small>
                {(["x", "y"] as const).map((key) => {
                  const dest = key === "x" ? "toX" : "toY";
                  return (
                    <Slider
                      key={key}
                      title={t(`studio.${key}`)}
                      value={panEnd ? (z[dest] ?? z[key]) : z[key]}
                      change={(v) => updateZoom({ [panEnd ? dest : key]: v })}
                      unit="percent"
                    />
                  );
                })}
                {z.toX !== undefined || z.toY !== undefined ? (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => updateZoom({ toX: undefined, toY: undefined })}
                  >
                    {t("studio.edit.clearPan")}
                  </button>
                ) : null}
                <Slider
                  title={t("studio.in")}
                  value={z.startMs ?? 0}
                  step={1}
                  max={Math.max(0, (z.endMs ?? end) - 1)}
                  change={(startMs) => updateZoom({ startMs })}
                />
                <Slider
                  title={t("studio.out")}
                  value={z.endMs ?? end}
                  step={1}
                  min={Math.min(end, (z.startMs ?? 0) + 1)}
                  max={end}
                  change={(endMs) => updateZoom({ endMs })}
                />
              </>
            ) : null}
            <Options
              label={t("studio.edit.motion")}
              value={timeline.motion ?? "smooth"}
              choices={[
                ["smooth", t("studio.classic")],
                ["focused", t("studio.edit.focused")],
                ["instant", t("studio.instant")],
              ]}
              update={(motion) => change({ motion })}
            />
          </>
        ) : null}
        {panel === "camera" ? (
          take.camera ? (
            <>
              <div className="vse-camera-options">
                {(["overlay", "split", "cutout", "fullscreen", "hidden"] as const).map((layout) => (
                  <button
                    type="button"
                    key={layout}
                    aria-pressed={cam.layout === layout}
                    onClick={() => camera({ layout })}
                  >
                    <span className={`vse-camera-option is-${layout}`} style={{ background: studioBackdrop(timeline) }}>
                      <i />
                      <Icon name="user" />
                    </span>
                    {t(`studio.${layout}`)}
                  </button>
                ))}
              </div>
              {cam.layout === "overlay" || cam.layout === "cutout" ? (
                <>
                  <div className="vse-position">
                    {Array.from({ length: 9 }, (_, k) => ({ x: (k % 3) / 2, y: Math.floor(k / 3) / 2 })).map(
                      ({ x, y }) => (
                        <button
                          key={`${x}-${y}`}
                          type="button"
                          aria-label={t("studio.edit.anchor", { x: x * 100, y: y * 100 })}
                          aria-pressed={Math.round(cam.x * 2) === x * 2 && Math.round(cam.y * 2) === y * 2}
                          onClick={() => camera({ x, y })}
                        >
                          <i />
                        </button>
                      ),
                    )}
                  </div>
                  <small>{t("studio.edit.dragCamera")}</small>
                  {(["size", "zoomFactor", "x", "y"] as const).map((key) => (
                    <Slider
                      key={key}
                      title={t(`studio.${key}`)}
                      value={cam[key] ?? 0.67}
                      min={key === "size" ? 0.1 : 0}
                      change={(value) => camera({ [key]: value })}
                      unit="percent"
                    />
                  ))}
                </>
              ) : null}
              {cam.layout !== "hidden" ? (
                <WizardToggleList>
                  {cam.layout === "overlay" ? (
                    <WizardToggleRow
                      title={t("studio.round")}
                      checked={!!cam.round}
                      onChange={(round) => camera({ round })}
                    />
                  ) : null}
                  <WizardToggleRow
                    title={t("studio.mirror")}
                    checked={!!cam.mirror}
                    onChange={(mirror) => camera({ mirror })}
                  />
                </WizardToggleList>
              ) : null}
            </>
          ) : (
            <small>{t("studio.camera_unavailable")}</small>
          )
        ) : null}
        {panel === "caption" ? (
          <>
            <WizardToggleList>
              <WizardToggleRow
                title={t("studio.subtitles")}
                checked={timeline.subtitles !== false}
                onChange={(subtitles) => change({ subtitles })}
              />
            </WizardToggleList>
            <label>
              {t("studio.caption")}
              <textarea
                className="input"
                rows={3}
                value={clip.caption ?? ""}
                maxLength={1200}
                onChange={(e) => replace({ caption: e.target.value })}
              />
            </label>
            <strong>{t("studio.transcript")}</strong>
            {!speaker.length ? <small>{t("studio.noSpeech")}</small> : null}
            {speaker.map((s) => (
              <div className="vse-sentence" key={s.startMs}>
                <button type="button" onClick={() => seek(Math.max(clip.startMs, s.startMs))}>
                  <time>{timecode(s.startMs, locale)}</time>
                  {s.text}
                </button>
                <div className="vs-row">
                  <button type="button" className="btn sm" onClick={() => replace({ caption: s.text.slice(0, 1200) })}>
                    {t("studio.caption")}
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={
                      clips.length >= 2000 || (clips.length === 1 && s.startMs <= clip.startMs && s.endMs >= clip.endMs)
                    }
                    onClick={() => {
                      change({ clips: cutSpeech(clips, i, s, newId("clip")) });
                      seek(clip.startMs);
                    }}
                  >
                    {t("studio.cut")}
                  </button>
                </div>
              </div>
            ))}
          </>
        ) : null}
        {panel === "audio" ? (
          <WizardToggleList>
            <WizardToggleRow
              title={t("studio.mute")}
              checked={!!clip.muted}
              onChange={(muted) => replace({ muted })}
              icon="volume"
            />
            <WizardToggleRow
              title={t("studio.normalize")}
              checked={timeline.normalize !== false}
              onChange={(normalize) => change({ normalize })}
              icon="mic"
            />
          </WizardToggleList>
        ) : null}
        {panel === "cursor" ? <PointerControls {...props} /> : null}
        {panel === "mask" ? (
          <>
            {(clip.masks ?? []).map((m, index) => (
              <div key={index.toString()} className="vs-stack">
                <button
                  className="btn sm"
                  type="button"
                  onClick={() => replace({ masks: clip.masks?.toSpliced(index, 1) })}
                >
                  {t("common.delete")} · {t(m.kind === "cover" ? "studio.mask" : "studio.highlight")}
                </button>
                {(["x", "y", "width", "height"] as const).map((k) => (
                  <Slider
                    key={k}
                    title={t(`studio.${k}`)}
                    min={k === "width" || k === "height" ? 0.01 : 0}
                    max={1 - m[({ x: "width", y: "height", width: "x", height: "y" } as const)[k]]}
                    value={m[k]}
                    change={(v) => replace({ masks: clip.masks?.with(index, { ...m, [k]: v }) })}
                  />
                ))}
              </div>
            ))}
            <div className="vs-row">
              {(["cover", "highlight"] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  className="btn sm"
                  disabled={(clip.masks?.length ?? 0) >= 32}
                  onClick={() =>
                    replace({
                      masks: [...(clip.masks ?? []), { kind, x: 0.2, y: 0.2, width: 0.3, height: 0.15 }],
                    })
                  }
                >
                  <Icon name="plus" />
                  {t(kind === "cover" ? "studio.mask" : "studio.highlight")}
                </button>
              ))}
            </div>
          </>
        ) : null}
        {panel === "agent" ? (
          draft ? (
            <small>{t("studio.unsaved")}</small>
          ) : (
            <>
              {picker}
              {agentId ? (
                <textarea
                  className="input"
                  value={instructions}
                  placeholder={t("studio.instructions")}
                  aria-label={t("studio.instructions")}
                  maxLength={4000}
                  rows={5}
                  onChange={(e) => setInstructions(e.target.value)}
                />
              ) : null}
              <button type="button" className="btn primary" onClick={trigger}>
                <Icon name="sparkles" cls="sm" />
                {t("studio.analyze")}
              </button>
            </>
          )
        ) : null}
        {panel === "export" ? (
          <>
            <Options
              label={t("studio.format")}
              value={timeline.format ?? "mp4"}
              choices={[
                ["mp4", "MP4"],
                ["gif", "GIF"],
              ]}
              update={(format) => change({ format })}
            />
            <Options
              label={t("studio.fps")}
              value={timeline.fps}
              choices={([30, 60] as const).map((v) => [v, v.toLocaleString(locale)] as const)}
              update={(fps) => change({ fps })}
            />
            <Options
              label={t("studio.aspect")}
              value={timeline.aspect}
              choices={(["source", "16:9", "9:16", "1:1"] as const).map(
                (a) => [a, a === "source" ? t("studio.source") : a] as const,
              )}
              update={(aspect) => change({ aspect })}
            />
            {timeline.format === "gif" ? <small>{t("studio.gif_no_audio")}</small> : null}
            <WizardToggleList>
              <WizardToggleRow
                title={t("studio.subtitles")}
                checked={timeline.subtitles !== false}
                onChange={(subtitles) => change({ subtitles })}
              />
              <WizardToggleRow
                title={t("studio.normalize")}
                checked={timeline.normalize !== false}
                onChange={(normalize) => change({ normalize })}
              />
            </WizardToggleList>
          </>
        ) : null}
      </fieldset>
    </>
  );
}

function trimWithZoom(c: StudioClip, start: number, end: number, rate = c.rate) {
  const next = trim(c, start, end, rate);
  return { ...next, zoom: next.zoom };
}

function PointerControls({ pointerEditing, hasShapes, take, clip, project, timeline, index, change, replace }: Props) {
  const t = useT();
  const [scope, setScope] = useState<"all" | "clip">("all");
  if (!take.events) return <small>{t("studio.clicks_unavailable")}</small>;
  const separate = take.cursorEmbedded === false;
  const effects = timeline.cursorEffects ?? {};
  const update = (patch: Partial<typeof effects>) => change({ cursorEffects: { ...effects, ...patch } });
  const dot = timeline.cursorStyle === "dot",
    instant = timeline.motion === "instant";
  const first = timeline.clips[0],
    last = timeline.clips.at(-1);
  const tail = project.takes.find((t) => t.id === last?.take);
  const canEnd = tail?.cursorEmbedded === false && !!tail.events && !last?.cursorHidden;
  const canLoop = canEnd && first?.take === last?.take && !first?.cursorHidden;
  return (
    <>
      {pointerEditing && separate ? (
        <Seg
          label={t("studio.edit.pointer")}
          className="vse-pointer-scope"
          value={scope}
          options={[
            ["all", t("studio.pointer.all")],
            ["clip", t("studio.edit.segment", { n: index + 1 })],
          ]}
          onChange={setScope}
        />
      ) : null}
      {pointerEditing && separate && scope === "clip" ? (
        <>
          {clip.locked ? (
            <button type="button" className="btn" onClick={() => replace({ locked: false })}>
              <Icon name="lock" cls="sm" />
              {t("studio.edit.unlock")}
            </button>
          ) : null}
          <WizardToggleList>
            <WizardToggleRow
              title={t("studio.pointer.hidden")}
              checked={!!clip.cursorHidden}
              disabled={!!clip.locked}
              onChange={(hidden) => replace({ cursorHidden: hidden || undefined })}
            />
            <WizardToggleRow
              title={t("studio.pointer.raw")}
              checked={!!clip.cursorRaw}
              disabled={!!clip.locked || !!clip.cursorHidden}
              onChange={(raw) => replace({ cursorRaw: raw || undefined })}
            />
          </WizardToggleList>
        </>
      ) : (
        <>
          {take.cursorEmbedded === false ? (
            <>
              <Slider
                title={t("studio.cursor")}
                min={0.5}
                max={4}
                value={timeline.cursorScale ?? 1}
                unit="rate"
                change={(cursorScale) => change({ cursorScale })}
              />
              <div className="vse-options">
                <span>{t("studio.pointer.style")}</span>
                <div className="vse-pointer-styles">
                  {StudioCursorStyle.options.map((style) => {
                    const { fill, outline, path } = studioCursorShapes[style];
                    const name = t(`studio.pointer.${style}`);
                    return (
                      <button
                        type="button"
                        key={style}
                        aria-label={name}
                        title={name}
                        aria-pressed={style === (timeline.cursorStyle ?? "classic")}
                        onClick={() => change({ cursorStyle: style })}
                      >
                        <svg
                          viewBox="-7 -6 114 114"
                          width="30"
                          height="30"
                          aria-hidden="true"
                          stroke={outline}
                          strokeWidth="7"
                          strokeLinejoin="round"
                          fill={fill}
                        >
                          {style === "dot" ? (
                            <circle cx="50" cy="50" r="37" fillOpacity=".72" />
                          ) : (
                            <polygon points={path.map((pair) => pair.join(",")).join(" ")} />
                          )}
                        </svg>
                      </button>
                    );
                  })}
                </div>
              </div>
              {pointerEditing ? (
                <Options
                  label={t("studio.pointer.smooth")}
                  value={timeline.cursorSmooth === false ? "off" : (effects.smoothing ?? "balanced")}
                  choices={[
                    ["off", t("studio.none")],
                    ["light", t("studio.pointer.light")],
                    ["balanced", t("studio.pointer.balanced")],
                    ["strong", t("studio.pointer.strong")],
                  ]}
                  update={(mode) =>
                    change(
                      mode === "off"
                        ? { cursorSmooth: false }
                        : { cursorSmooth: true, cursorEffects: { ...effects, smoothing: mode } },
                    )
                  }
                />
              ) : null}
              <WizardToggleList>
                {pointerEditing ? (
                  <>
                    {hasShapes ? (
                      <WizardToggleRow
                        title={t("studio.pointer.follow")}
                        checked={!dot && effects.followShape !== false}
                        disabled={dot}
                        onChange={(followShape) => update({ followShape })}
                      />
                    ) : null}
                    <WizardToggleRow
                      title={t("studio.pointer.rotate")}
                      checked={!dot && !instant && !!effects.rotate}
                      disabled={dot || instant}
                      onChange={(rotate) => update({ rotate })}
                    />
                  </>
                ) : (
                  <WizardToggleRow
                    title={t("studio.pointer.smooth")}
                    checked={timeline.cursorSmooth !== false}
                    onChange={(cursorSmooth) => change({ cursorSmooth })}
                  />
                )}
                <WizardToggleRow
                  title={t("studio.pointer.idle")}
                  checked={!!timeline.cursorHideIdle}
                  onChange={(cursorHideIdle) => change({ cursorHideIdle })}
                />
              </WizardToggleList>
              {pointerEditing && !instant ? (
                <Slider
                  title={t("studio.pointer.blur")}
                  value={effects.blur ?? 0}
                  unit="percent"
                  step={0.05}
                  change={(blur) => update({ blur })}
                />
              ) : null}
              {pointerEditing && instant ? <small>{t("studio.pointer.instant")}</small> : null}
            </>
          ) : (
            <small>{t("studio.pointer.embedded")}</small>
          )}
          <Options
            label={t("studio.click")}
            value={timeline.clickEffect ?? "none"}
            choices={(["none", "circle", "ripple"] as const).map((mode) => [mode, t(`studio.${mode}`)] as const)}
            update={(clickEffect) => change({ clickEffect })}
          />
          <WizardToggleList>
            <WizardToggleRow
              title={t("studio.clickSound")}
              checked={!!timeline.clickSound}
              onChange={(clickSound) => change({ clickSound })}
            />
          </WizardToggleList>

          {pointerEditing && separate ? (
            <div className="vse-options">
              <span>{t("studio.pointer.ending")}</span>
              <Seg
                label={t("studio.pointer.ending")}
                value={effects.ending ?? "normal"}
                options={[
                  ["normal", t("studio.pointer.normal")],
                  ["freeze", t("studio.pointer.freeze"), !canEnd],
                  ["loop", t("studio.pointer.loop"), !canLoop],
                ]}
                onChange={(ending) => update({ ending: ending === "normal" ? undefined : ending })}
              />
              {!canLoop ? <small>{t("studio.pointer.loopHint")}</small> : null}
            </div>
          ) : null}
        </>
      )}
    </>
  );
}
