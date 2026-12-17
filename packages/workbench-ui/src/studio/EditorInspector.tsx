import {
  isStudioArt,
  type StudioClip,
  StudioCursorStyle,
  type StudioProject,
  type StudioTake,
  type StudioTimeline,
  studioBackdrop,
  studioBackdropPreset,
  studioCursorShapes,
  type studioPalettes,
} from "@ramulus/core";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { Seg } from "../settings/controls.tsx";
import { useShell } from "../shell/context.ts";
import { newId } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { Slider } from "./EditorTools.tsx";
import { cutSpeech, defaultCamera, duration, timecode, trim } from "./timeline.ts";

import "./gallery.css";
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
type Props = {
  panel: Panel;
  project: StudioProject;
  timeline: StudioTimeline;
  index: number;
  take: StudioTake;
  clip: StudioClip;
  change: (p: Partial<StudioTimeline>) => void;
  replace: (patch: Partial<StudioClip>) => void;
  jump: (i: number, time?: number) => void;
  trigger: () => void;
  picker: ReactNode;
  agentId: string | undefined;
  draft: boolean;
  instructions: string;
  setInstructions: (v: string) => void;
  localWalls: File[];
  setLocalWalls: (files: File[]) => void;
  wallInput: string;
  setWallInput: (v: string) => void;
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
type Preset = keyof typeof studioPalettes;
const collections = {
  flow: ["lagoon", "indigo", "nectar", "citron", "cascade", "waves"],
  spring: ["sorbet", "azalea", "lime", "peony", "blossom", "iris"],
  sunset: ["ember", "persimmon", "tangerine", "crimson", "peach", "marigold"],
  peaks: ["alpenglow", "solstice", "sierra", "fjord", "summit", "dawn"],
  glass: ["satin", "aurora", "pulse", "river", "prism", "ribbons"],
  soft: ["mint", "dusk", "apricot", "ocean", "glow", "graphite"],
} as const satisfies Record<string, readonly Preset[]>;
const categories = ["favorites", "all", "flow", "spring", "sunset", "peaks", "glass", "soft"] as const;
const allWallpapers = Object.values(collections).flat();
const favoritesKey = "ramulus.studio.favoriteWallpapers.v1";
function readFavorites(): Preset[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(favoritesKey) ?? "[]");
    if (Array.isArray(saved)) return allWallpapers.filter((name) => saved.includes(name));
  } catch {
    // Preferences may be unavailable in private browsing.
  }
  return [];
}

function Star({ filled }: { filled: boolean }) {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
      fill={filled ? "currentColor" : "none"}
    >
      <path d="M12 2.7l2.9 6.1 6.7.8-4.9 4.7 1.2 6.7-5.9-3.2L6.1 21l1.2-6.7-4.9-4.7 6.7-.8Z" />
    </svg>
  );
}

function Gallery({ active, choose }: { active: Preset | undefined; choose: (name: Preset) => void }) {
  const t = useT();
  const [category, setCategory] = useState<(typeof categories)[number]>("all");
  const [favorites, setFavorites] = useState(readFavorites);
  const selected = !!active && favorites.includes(active);
  const favoriteAction = t(selected ? "studio.gallery.remove" : "studio.gallery.add");
  const toggleFavorite = () => {
    if (!active) return;
    const next = selected ? favorites.filter((p) => p !== active) : [...favorites, active];
    setFavorites(next);
    try {
      localStorage.setItem(favoritesKey, JSON.stringify(next));
    } catch {
      // Keep the gallery usable for the session when storage is unavailable.
    }
  };
  const presets: readonly Preset[] =
    category === "all" ? allWallpapers : category === "favorites" ? favorites : collections[category];
  const others = presets.filter((p) => p !== active);
  return (
    <div className="vse-gallery">
      <div className="vse-collections">
        {categories.map((key) => {
          const name = t(`studio.gallery.${key}`);
          return (
            <button
              type="button"
              key={key}
              title={name}
              aria-label={name}
              aria-pressed={category === key}
              onClick={() => setCategory(key)}
            >
              {key === "favorites" ? <Star filled={category === key} /> : name}
            </button>
          );
        })}
      </div>
      <div className="vse-gallery-actions">
        <button
          type="button"
          className="btn sm"
          disabled={!others.length}
          onClick={() => {
            const pick = others[Math.floor(Math.random() * others.length)];
            if (pick) choose(pick);
          }}
        >
          <Icon name="sparkles" cls="sm" />
          {t("studio.gallery.random")}
        </button>
        <button
          type="button"
          className="ibtn"
          disabled={!active}
          title={favoriteAction}
          aria-label={favoriteAction}
          aria-pressed={selected}
          onClick={toggleFavorite}
        >
          <Star filled={selected} />
        </button>
      </div>
      {presets.length ? (
        <div className="vse-swatches">
          {presets.map((preset) => {
            const name = isStudioArt(preset) ? t(`studio.gallery.${preset}`) : t(`studio.edit.${preset}`);
            return (
              <button
                type="button"
                key={preset}
                style={{ background: studioBackdrop({ backdrop: preset }) }}
                title={name}
                aria-label={name}
                aria-pressed={active === preset}
                onClick={() => choose(preset)}
              >
                {active === preset ? <Icon name="check" cls="sm" /> : null}
              </button>
            );
          })}
        </div>
      ) : (
        <small>{t("studio.gallery.empty")}</small>
      )}
    </div>
  );
}

const appliedImages = new WeakMap<File, string>();
const previews = new WeakMap<File, string>();
function validImage(file: File) {
  return (
    /\.(png|jpe?g|webp)$/i.test(file.name) &&
    (!file.type || ["image/png", "image/jpeg", "image/webp"].includes(file.type)) &&
    file.size > 0 &&
    file.size <= 32 * 1024 * 1024
  );
}

// Decode one original at a time and keep only small previews in this editor.
function LocalWallpapers({
  files,
  pick,
  clear,
  active,
  pending,
}: {
  files: File[];
  pick: (file: File) => void;
  clear: () => void;
  active: string | undefined;
  pending: boolean;
}) {
  const t = useT();
  const [, refresh] = useState(0);
  useEffect(() => {
    let cancelled = false;
    async function render() {
      if (typeof createImageBitmap !== "function") return;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 144;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      for (const f of files) {
        if (cancelled) return;
        if (previews.has(f)) continue;
        try {
          const bitmap = await createImageBitmap(f, { resizeWidth: 192, resizeQuality: "medium" });
          try {
            if (cancelled) return;
            const edge = Math.min(bitmap.width, bitmap.height);
            ctx.clearRect(0, 0, 144, 144);
            ctx.drawImage(bitmap, (bitmap.width - edge) / 2, (bitmap.height - edge) / 2, edge, edge, 0, 0, 144, 144);
            previews.set(f, canvas.toDataURL("image/jpeg", 0.88));
            refresh((v) => v + 1);
          } finally {
            bitmap.close();
          }
        } catch {
          /* The file name and the normal Host validation remain available. */
        }
      }
    }
    void render();
    return () => {
      cancelled = true;
    };
  }, [files]);
  return (
    <div className="vse-gallery">
      <div className="vs-row">
        <strong>{t("studio.gallery.local")}</strong>
        <button
          type="button"
          className="ibtn"
          aria-label={t("studio.gallery.clear")}
          title={t("studio.gallery.clear")}
          onClick={clear}
        >
          <Icon name="x" />
        </button>
      </div>
      <div className="vse-swatches">
        {files.map((file) => {
          const src = previews.get(file);
          const current = !!active && appliedImages.get(file) === active;
          return (
            <button
              type="button"
              key={`${file.name}:${file.lastModified}:${file.size}`}
              aria-label={file.name}
              title={file.name}
              aria-pressed={current}
              disabled={pending}
              style={src ? { backgroundImage: `url("${src}")`, backgroundSize: "cover" } : undefined}
              onClick={() => pick(file)}
            >
              {current ? <Icon name="check" cls="sm" /> : !src ? <Icon name="image" cls="sm" /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Backdrop({ timeline, change, wallInput, setWallInput, project, localWalls, setLocalWalls }: Props) {
  const t = useT();
  const { host } = useShell();
  const upload = host.client.studioWallpaper;
  const chooser = useRef<HTMLInputElement>(null);
  const uploading = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const apply = useRef(change);
  apply.current = change;
  useEffect(() => () => uploading.current?.abort(), []);
  const importWallpaper = async (file: File) => {
    if (!upload) return;
    if (!validImage(file)) {
      setError(t("studio.edit.uploadType"));
      return;
    }
    uploading.current?.abort();
    const ac = new AbortController();
    uploading.current = ac;
    setPending(true);
    setInvalid(false);
    setError("");
    try {
      const path = appliedImages.get(file) ?? (await upload(project.workspaceId, project.id, file, ac.signal)).path;
      if (ac.signal.aborted) return;
      appliedImages.set(file, path);
      setWallInput(path);
      apply.current({ wallpaper: path });
    } catch {
      if (!ac.signal.aborted) setError(t("studio.edit.uploadError"));
    } finally {
      if (!ac.signal.aborted) {
        setPending(false);
        uploading.current = null;
      }
    }
  };
  const [invalid, setInvalid] = useState(false);
  const preset = studioBackdropPreset(timeline);
  const solid = timeline.background ?? "#557e79";
  const choose = (backdrop: NonNullable<StudioTimeline["backdrop"]>, background = solid) => {
    uploading.current?.abort();
    setPending(false);
    setError("");
    change({ backdrop, background, wallpaper: undefined, wallpaperBlur: undefined });
    setInvalid(false);
  };
  return (
    <>
      <input
        type="file"
        multiple
        ref={chooser}
        hidden
        accept="image/png,image/jpeg,image/webp"
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (files.length === 1 && files[0]) void importWallpaper(files[0]);
          else if (files.length > 1) {
            const valid = files.filter(validImage);
            setError(valid.length === files.length ? "" : t("studio.edit.uploadType"));
            if (valid.length) setLocalWalls(valid);
          }
        }}
      />
      <button
        type="button"
        className="btn"
        disabled={!upload || pending}
        title={!upload ? t("studio.edit.unsupported") : t("studio.edit.uploadType")}
        onClick={() => chooser.current?.click()}
      >
        <Icon name="image" cls="sm" />
        {pending ? t("common.loading") : t("studio.edit.upload")}
      </button>
      {error ? <small role="alert">{error}</small> : null}
      {localWalls.length ? (
        <LocalWallpapers
          files={localWalls}
          pick={importWallpaper}
          clear={() => setLocalWalls([])}
          active={timeline.wallpaper}
          pending={pending}
        />
      ) : null}
      <Gallery active={timeline.wallpaper || preset === "solid" ? undefined : preset} choose={choose} />
      <div className="vse-color">
        <label>
          <input
            type="color"
            value={solid}
            aria-label={t("studio.edit.color")}
            onChange={(e) => choose("solid", e.currentTarget.value)}
          />
        </label>
        <button
          type="button"
          aria-pressed={!timeline.wallpaper && studioBackdropPreset(timeline) === "solid"}
          onClick={() => choose("solid")}
        >
          {t("studio.edit.color")}
        </button>
        <code>{solid}</code>
      </div>
      <Disclosure summary={t("studio.edit.image")} bodyClassName="vs-stack">
        <div className="vse-wall">
          <label>
            {t("studio.edit.image")}
            <input
              className="input"
              value={wallInput}
              placeholder={t("studio.edit.relative")}
              onChange={(e) => {
                setInvalid(false);
                setWallInput(e.target.value);
              }}
            />
          </label>
          <button
            type="button"
            className="btn sm"
            disabled={pending || !wallInput.trim()}
            onClick={() => {
              const path = wallInput.trim();
              if (
                !/\.(?:png|jpe?g|webp)$/i.test(path) ||
                path.startsWith("/") ||
                path.includes("\\") ||
                path.split("/").some((p) => !p || p === ".." || p === ".git")
              ) {
                setInvalid(true);
                return;
              }
              change({ wallpaper: path });
            }}
          >
            {t("studio.edit.apply")}
          </button>
        </div>
        {invalid ? <small role="alert">{t("studio.edit.relative")}</small> : null}
      </Disclosure>
      {timeline.wallpaper ? (
        <Slider
          title={t("studio.edit.blur")}
          min={0}
          max={48}
          step={1}
          value={timeline.wallpaperBlur ?? 0}
          change={(wallpaperBlur) => change({ wallpaperBlur })}
        />
      ) : null}
      <Slider
        title={t("studio.padding")}
        max={0.2}
        step={0.005}
        value={timeline.padding ?? 0.05}
        change={(padding) => change({ padding })}
        unit="percent"
      />
      <Slider
        title={t("studio.radius")}
        max={120}
        step={1}
        value={timeline.radius ?? 22}
        change={(radius) => change({ radius })}
      />
      <Slider
        title={t("studio.edit.shadow")}
        value={timeline.shadow ?? 0.48}
        change={(shadow) => change({ shadow })}
        unit="percent"
      />
    </>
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
        {panel === "cursor" ? (
          take.events ? (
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
                  <WizardToggleList>
                    <WizardToggleRow
                      title={t("studio.pointer.smooth")}
                      checked={timeline.cursorSmooth !== false}
                      onChange={(cursorSmooth) => change({ cursorSmooth })}
                    />
                    <WizardToggleRow
                      title={t("studio.pointer.idle")}
                      checked={!!timeline.cursorHideIdle}
                      onChange={(cursorHideIdle) => change({ cursorHideIdle })}
                    />
                  </WizardToggleList>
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
            </>
          ) : (
            <small>{t("studio.clicks_unavailable")}</small>
          )
        ) : null}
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
