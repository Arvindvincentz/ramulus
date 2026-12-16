// Interactive Companion Look & Color Studio: live head-only multi-layer GPU porcelain stage with 9 pose tests,
// poised pat combo & hold squish, layered gaze and head tracking, motion temperament, 17 animal heads,
// dual-tone colorways, custom multi-zone palette + eye styles, head-native multi-slot accessories,
// chat backdrops, and full Custom Avatar Workshop (still/animated, expression packs, sprite sheet
// grid slicer, `.rmcompanion` import/export, share codes, and Agent co-creation).
import "./companion-dest-styles.ts";
import {
  COMPANION_ACCESSORIES,
  COMPANION_ACCESSORY_SLOTS,
  COMPANION_SPECIES,
  type CompanionAccessoryId,
  type CompanionAccessorySlot,
  type CompanionLocale,
  type CompanionSpeciesCategory,
  type CompanionSpeciesDef,
  defaultPersonaForSpecies,
  encodeCompanionShareCode,
  getCompanionColorway,
  getCompanionSpecies,
  resolveCompanionAccessories,
  resolveCompanionPalette,
  toggleCompanionAccessory,
} from "@ramulus/companion";
import type {
  CompanionAppearance,
  CompanionAvatarMotionStyle,
  CompanionBackdropPreset,
  CompanionCustomAvatar,
  CompanionEyeStyle,
} from "@ramulus/core";
import { DEFAULT_COMPANION_AVATAR_STYLE } from "@ramulus/core";
import {
  type CSSProperties,
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { copyClientText, saveClientFile } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { AvatarFrames } from "./AvatarFrames.tsx";
import { CompanionAvatar, type CompanionAvatarProps, type CompanionPoseState } from "./CompanionAvatar.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import {
  type CustomAvatarLivePreview,
  CustomAvatarWorkshop,
  type CustomAvatarWorkshopProps,
} from "./CustomAvatarWorkshop.tsx";
import { COMPANION_BACKDROP_PRESETS, useCompanionBackdrop } from "./companion-backdrop.ts";
import {
  toCompanionRef,
  useCompanionActions,
  useCompanionSummary,
  useCompanionsDirectory,
  usePatReaction,
  useSelectedCompanionConfig,
} from "./use-companion.ts";

const QUICK_CUSTOM_TINTS = [
  "#6fa388",
  "#c67d57",
  "#d4939d",
  "#8b7ec8",
  "#5f8fb3",
  "#c59e50",
  "#7b8480",
  "#4c566a",
] as const;

type StudioCategory = "all" | CompanionSpeciesCategory | "custom";

// Preserve memoized portraits across gesture, name and pose changes.
const speciesCards = COMPANION_SPECIES.map((item) => ({
  item,
  appearance: {
    speciesId: item.id,
    colorwayId: item.defaultColorwayId,
    accessoryId: item.defaultAccessoryId,
    customCoatColor: null,
    customAvatar: null,
    customImage: null,
    customImageKind: null,
  } satisfies CompanionAppearance,
}));

const POSES: readonly { id: CompanionPoseState; labelKey: `companion.studio.pose.${CompanionPoseState}` }[] = [
  { id: "idle", labelKey: "companion.studio.pose.idle" },
  { id: "listening", labelKey: "companion.studio.pose.listening" },
  { id: "thinking", labelKey: "companion.studio.pose.thinking" },
  { id: "running", labelKey: "companion.studio.pose.running" },
  { id: "waiting", labelKey: "companion.studio.pose.waiting" },
  { id: "celebrate", labelKey: "companion.studio.pose.celebrate" },
  { id: "wave", labelKey: "companion.studio.pose.wave" },
  { id: "failed", labelKey: "companion.studio.pose.failed" },
  { id: "sleeping", labelKey: "companion.studio.pose.sleeping" },
];

const MOTION_STYLES: readonly { id: CompanionAvatarMotionStyle; labelKey: string }[] = [
  { id: "poised", labelKey: "companion.studio.motion.poised" },
  { id: "floaty", labelKey: "companion.studio.motion.floaty" },
  { id: "bouncy", labelKey: "companion.studio.motion.bouncy" },
  { id: "still", labelKey: "companion.studio.motion.still" },
];

const EYE_STYLES: readonly { id: CompanionEyeStyle; labelKey: string }[] = [
  { id: "default", labelKey: "companion.studio.eye.default" },
  { id: "gentle", labelKey: "companion.studio.eye.gentle" },
  { id: "starry", labelKey: "companion.studio.eye.starry" },
  { id: "calm", labelKey: "companion.studio.eye.calm" },
];

// Only the active previews subscribe to pose changes. A studio can be
// open in multiple panes, each with its own selection and independent rig.
const PoseContext = createContext<{
  pose: CompanionPoseState;
  select: (pose: CompanionPoseState) => void;
}>({ pose: "idle", select: () => {} });

function StudioPose({ children }: { children: ReactNode }) {
  const [pose, select] = useState<CompanionPoseState>("idle");
  const value = useMemo(() => ({ pose, select }), [pose]);
  return (
    <PoseContext.Provider value={value}>
      <div className="companion-studio-page">{children}</div>
    </PoseContext.Provider>
  );
}

function PosePreview(props: Omit<CompanionAvatarProps, "state">) {
  const { pose } = useContext(PoseContext);
  return <CompanionAvatar {...props} state={pose} />;
}

function Workshop(props: Omit<CustomAvatarWorkshopProps, "previewPose" | "onSelectPose">) {
  const { pose, select } = useContext(PoseContext);
  return <CustomAvatarWorkshop {...props} previewPose={pose} onSelectPose={select} />;
}

// A press, hold or pat bubble only updates the stage.
function StudioCharacter({
  companionId,
  name,
  locale,
  previewAppearance,
  previewUrls,
}: {
  companionId: string;
  name: string;
  locale: CompanionLocale;
  previewAppearance: CompanionAppearance;
  previewUrls: CustomAvatarLivePreview["previewUrls"] | undefined;
}) {
  const { pose: previewPose, select: setPreviewPose } = useContext(PoseContext);
  const api = useShell();
  const t = useT();
  const species = getCompanionSpecies(previewAppearance.speciesId);
  const { patted, patTier, squished, bubble, pat, pressHandlers } = usePatReaction(
    species.id,
    locale,
    previewAppearance.customAvatar?.patLines,
  );
  return (
    <>
      <div className="companion-studio-character">
        <button
          type="button"
          className="companion-stage-companion-btn"
          {...pressHandlers}
          onClick={() => {
            triggerHaptic(api.platform, api.ui, "selection");
            pat();
          }}
          aria-label={`${name} · ${t("companion.pat")}`}
          data-tip={t("companion.studio.patHoldHint")}
        >
          <CompanionAvatar
            companionId={companionId}
            appearance={previewAppearance}
            previewUrls={previewUrls}
            state={previewPose}
            size={176}
            glow
            patted={patted}
            patTier={patTier}
            squished={squished}
            motion="hero"
          />
        </button>
        {bubble ? (
          <div className="companion-pat-bubble" role="status" aria-live="polite">
            {bubble}
          </div>
        ) : null}
      </div>
      <fieldset className="companion-pose-bar" aria-label={t("companion.studio.title")}>
        {POSES.map((pose) => (
          <button
            key={pose.id}
            type="button"
            className="companion-pose-pill"
            aria-pressed={previewPose === pose.id}
            onClick={() => setPreviewPose(pose.id)}
          >
            {t(pose.labelKey)}
          </button>
        ))}
        <button type="button" className="companion-pose-pill is-pat" onClick={pat}>
          <Icon name="spark" cls="xs" />
          {t("companion.pat")}
        </button>
      </fieldset>
    </>
  );
}

export function LookStudio({ onBack }: { onBack?: () => void }) {
  const api = useShell();
  const hostStore = useHostStore();
  const t = useT();
  const { selectedCompanion } = useCompanionsDirectory();
  const summary = useCompanionSummary(selectedCompanion ? toCompanionRef(selectedCompanion) : undefined);
  const { config } = useSelectedCompanionConfig(summary.companion?.companionId);
  const { configure, setView } = useCompanionActions();
  const { appearance, localLive, locale, name: companionName } = summary;
  const companionId = summary.companion?.companionId ?? "";
  const backdrop = useCompanionBackdrop(companionId, appearance.backdropPreset);
  const persona = config?.persona ?? {
    name: companionName,
    tone: "",
    greeting: "",
    rules: [],
  };

  const hasCustomLook = Boolean(appearance.customAvatar || appearance.customImage);
  const [category, setCategory] = useState<StudioCategory>(hasCustomLook ? "custom" : "all");
  const [accSlotFilter, setAccSlotFilter] = useState<"all" | CompanionAccessorySlot>("all");
  const [nameInput, setNameInput] = useState(persona.name);
  const [customColorDraft, setCustomColorDraft] = useState<string | null | undefined>(undefined);
  const [liveCustomPreview, setLiveCustomPreview] = useState<CustomAvatarLivePreview | null>(null);
  const [optimisticAppearance, setOptimisticAppearance] = useState<{
    seq: number;
    patch: Partial<CompanionAppearance>;
  } | null>(null);

  const appearanceSeqRef = useRef(0);
  const lastCommittedName = useRef(persona.name);
  const colorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingColorRef = useRef<string | null>(null);
  const configureRef = useRef(configure);
  configureRef.current = configure;

  const prevAppearanceRef = useRef(appearance);
  useEffect(() => {
    if (prevAppearanceRef.current === appearance) return;
    prevAppearanceRef.current = appearance;
    setOptimisticAppearance(null);
  }, [appearance]);

  const savedAppearance = useMemo<CompanionAppearance>(() => {
    const base: CompanionAppearance = {
      ...appearance,
      ...(optimisticAppearance?.patch ?? {}),
      ...(customColorDraft !== undefined
        ? {
            customCoatColor: customColorDraft,
            customAvatar: null,
            customImage: null,
            customImageKind: null,
          }
        : {}),
    };
    return base;
  }, [appearance, customColorDraft, optimisticAppearance]);

  const previewAppearance = useMemo<CompanionAppearance>(() => {
    if (liveCustomPreview) {
      return {
        ...savedAppearance,
        customAvatar: liveCustomPreview.customAvatar,
        customImage: null,
        customImageKind: null,
      };
    }
    return savedAppearance;
  }, [savedAppearance, liveCustomPreview]);

  const species = useMemo(() => getCompanionSpecies(previewAppearance.speciesId), [previewAppearance.speciesId]);
  const colorway = useMemo(
    () => getCompanionColorway(previewAppearance.speciesId, previewAppearance.colorwayId),
    [previewAppearance.colorwayId, previewAppearance.speciesId],
  );
  const activeAccessories = useMemo(() => resolveCompanionAccessories(previewAppearance), [previewAppearance]);
  const isCustomActive = Boolean(previewAppearance.customAvatar || previewAppearance.customImage);

  if (persona.name !== lastCommittedName.current) {
    lastCommittedName.current = persona.name;
    setNameInput(persona.name);
  }

  useEffect(() => {
    if (customColorDraft === undefined) return;
    if (pendingColorRef.current === null || appearance.customCoatColor === pendingColorRef.current) {
      pendingColorRef.current = null;
      setCustomColorDraft(undefined);
    }
  }, [appearance.customCoatColor, customColorDraft]);

  useEffect(
    () => () => {
      if (colorTimerRef.current !== null) {
        clearTimeout(colorTimerRef.current);
        colorTimerRef.current = null;
        const pending = pendingColorRef.current;
        pendingColorRef.current = null;
        if (pending && companionId) {
          void configureRef.current(
            companionId,
            {
              appearance: {
                customCoatColor: pending,
                customAvatar: null,
                customImage: null,
                customImageKind: null,
              },
            },
            { silent: true },
          );
        }
      }
    },
    [companionId],
  );

  const cancelPendingColor = () => {
    if (colorTimerRef.current !== null) {
      clearTimeout(colorTimerRef.current);
      colorTimerRef.current = null;
    }
    pendingColorRef.current = null;
    setCustomColorDraft(undefined);
  };

  const scheduleCustomColor = (nextColor: string) => {
    if (!companionId) return;
    setCustomColorDraft(nextColor);
    pendingColorRef.current = nextColor;
    if (colorTimerRef.current !== null) clearTimeout(colorTimerRef.current);
    colorTimerRef.current = setTimeout(() => {
      colorTimerRef.current = null;
      const toCommit = pendingColorRef.current;
      if (!toCommit) return;
      void configureRef.current(companionId, {
        appearance: {
          customCoatColor: toCommit,
          customAvatar: null,
          customImage: null,
          customImageKind: null,
        },
      });
    }, 150);
  };

  const applyOptimisticAppearance = useCallback(
    (patch: Partial<CompanionAppearance>, extra?: { persona?: Partial<typeof persona> }) => {
      if (!companionId) return Promise.resolve();
      const seq = ++appearanceSeqRef.current;
      setOptimisticAppearance((prev) => ({ seq, patch: { ...prev?.patch, ...patch } }));
      return configure(companionId, {
        configured: true,
        appearance: patch,
        ...(extra?.persona ? { persona: extra.persona } : {}),
      }).then((outcome) => {
        if (outcome.error) {
          setOptimisticAppearance((cur) => (cur?.seq === seq ? null : cur));
        }
        return outcome;
      });
    },
    [configure, companionId],
  );

  const palette = resolveCompanionPalette(previewAppearance);
  const visibleSpecies =
    category === "all" ? speciesCards : speciesCards.filter(({ item }) => item.category === category);
  const visibleAccessories = useMemo(
    () =>
      COMPANION_ACCESSORIES.filter(
        (acc) => accSlotFilter === "all" || acc.id === "none" || acc.slot === accSlotFilter,
      ).map((acc) => ({
        acc,
        appearance: {
          ...previewAppearance,
          accessoryId: acc.id,
          accessoryIds: acc.id === "none" ? [] : [acc.id],
          customAvatar: null,
          customImage: null,
          customImageKind: null,
        } satisfies CompanionAppearance,
      })),
    [accSlotFilter, previewAppearance],
  );

  const selectSpecies = (next: CompanionSpeciesDef) => {
    cancelPendingColor();
    setLiveCustomPreview(null);
    const currentDefaultZh = species.defaultPersona["zh-CN"].name;
    const currentDefaultEn = species.defaultPersona.en.name;
    const isDefaultName =
      !persona.name.trim() ||
      persona.name === currentDefaultZh ||
      persona.name === currentDefaultEn ||
      persona.name === species.name["zh-CN"] ||
      persona.name === species.name.en;
    const isDefaultGreeting =
      !persona.greeting.trim() ||
      persona.greeting === species.defaultPersona["zh-CN"].greeting ||
      persona.greeting === species.defaultPersona.en.greeting;
    const nextPersona = next.defaultPersona[locale];
    const personaPatch: Partial<typeof persona> = {};
    if (isDefaultName) personaPatch.name = nextPersona.name;
    if (isDefaultGreeting) personaPatch.greeting = nextPersona.greeting;
    const nextAccessories = next.defaultAccessoryId === "none" ? [] : [next.defaultAccessoryId];
    void applyOptimisticAppearance(
      {
        speciesId: next.id,
        colorwayId: next.defaultColorwayId,
        accessoryId: next.defaultAccessoryId,
        accessoryIds: nextAccessories,
        customCoatColor: null,
        customAccentColor: null,
        customEyeColor: null,
        customAvatar: null,
        customImage: null,
        customImageKind: null,
      },
      Object.keys(personaPatch).length ? { persona: personaPatch } : undefined,
    );
  };

  const selectColorway = (colorwayId: string) => {
    cancelPendingColor();
    setLiveCustomPreview(null);
    void applyOptimisticAppearance({
      colorwayId,
      customCoatColor: null,
      customAccentColor: null,
      customEyeColor: null,
      customAvatar: null,
      customImage: null,
      customImageKind: null,
    });
  };

  const handleToggleAccessory = (accessoryId: CompanionAccessoryId) => {
    const nextIds = toggleCompanionAccessory(activeAccessories, accessoryId);
    const preserveCustom = Boolean(previewAppearance.customAvatar?.allowAccessories);
    void applyOptimisticAppearance({
      accessoryId: nextIds[0] ?? "none",
      accessoryIds: nextIds,
      ...(preserveCustom ? {} : { customAvatar: null, customImage: null, customImageKind: null }),
    });
  };

  const selectMotionStyle = (motionStyle: CompanionAvatarMotionStyle) => {
    const patch: Partial<CompanionAppearance> = { motionStyle };
    if (savedAppearance.customAvatar) {
      patch.customAvatar = { ...savedAppearance.customAvatar, motionStyle };
    }
    void applyOptimisticAppearance(patch);
  };

  const selectBackdrop = (backdropPreset: CompanionBackdropPreset) => {
    void applyOptimisticAppearance({ backdropPreset });
  };

  const applySpeciesPersona = () => {
    if (!companionId) return;
    const next = defaultPersonaForSpecies(species.id, locale);
    void configure(companionId, { configured: true, persona: next }).then((outcome) => {
      if (!outcome.error) {
        api.overlays.toast(t("companion.studio.personaApplied", { species: species.name[locale] }), { kind: "ok" });
      }
    });
  };

  const commitName = (raw: string) => {
    if (!companionId) return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === persona.name) return;
    lastCommittedName.current = trimmed;
    void configure(companionId, { configured: true, persona: { name: trimmed } });
  };

  const handleApplyCustomAvatar = useCallback(
    async (customAvatar: CompanionCustomAvatar) => {
      const outcome = await applyOptimisticAppearance({
        customAvatar,
        motionStyle: customAvatar.motionStyle,
        customImage: null,
        customImageKind: null,
      });
      if (!outcome || outcome.error) return false;
      setLiveCustomPreview(null);
      return true;
    },
    [applyOptimisticAppearance],
  );

  const handleApplyParametricPatch = useCallback(
    async (patch: Partial<CompanionAppearance>) => {
      setLiveCustomPreview(null);
      await applyOptimisticAppearance(patch);
    },
    [applyOptimisticAppearance],
  );

  const handleClearCustom = useCallback(async () => {
    setLiveCustomPreview(null);
    await applyOptimisticAppearance({
      customAvatar: null,
      customImage: null,
      customImageKind: null,
      speciesId: getCompanionSpecies(appearance.speciesId).id,
    });
  }, [appearance.speciesId, applyOptimisticAppearance]);

  const handleCraftWithCompanion = useCallback(
    async (prompt: string) => {
      if (!companionId || !hostStore.saveCompanionDraft) return;
      const prior = hostStore.getState().companionDrafts?.[companionId];
      const text = prior?.text?.endsWith(prompt) ? prior.text : [prior?.text, prompt].filter(Boolean).join("\n\n");
      try {
        await hostStore.saveCompanionDraft(companionId, {
          text,
          matterId: prior?.matterId ?? null,
          mode: prior?.mode ?? "queue",
        });
      } catch (err) {
        api.overlays.toast(t("set.perm.saveFailed", { message: err instanceof Error ? err.message : String(err) }), {
          kind: "err",
        });
        return;
      }
      setView("talk", { companionId });
      api.overlays.toast(t("companion.custom.agentDraftReady"), { kind: "ok" });
    },
    [api.overlays, hostStore, companionId, setView, t],
  );

  const handleQuickShareCopy = async () => {
    const code = encodeCompanionShareCode(previewAppearance);
    const ok = await copyClientText(code, api.platform);
    api.overlays.toast(ok ? t("companion.custom.shareCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
  };

  const handleQuickExport = async () => {
    if (!companionId || !hostStore.client.companion?.exportAvatar) return;
    try {
      const { blob, filename } = await hostStore.client.companion.exportAvatar(companionId);
      const ok = await saveClientFile({ blob, filename, mimeType: "application/zip" }, api.platform);
      if (ok) api.overlays.toast(t("companion.custom.exported", { file: filename }), { kind: "ok" });
    } catch {
      api.overlays.toast(t("companion.custom.exportFailed"), { kind: "err" });
    }
  };

  const stageStyle = { "--studio-glow": palette.glow, "--studio-coat": palette.coat } as CSSProperties;
  const activeMotionStyle: CompanionAvatarMotionStyle =
    previewAppearance.customAvatar?.motionStyle ?? previewAppearance.motionStyle ?? "poised";
  const showAccessoriesSection =
    category !== "custom" && (!isCustomActive || Boolean(previewAppearance.customAvatar?.allowAccessories));

  return (
    <StudioPose>
      <header className="companion-page-head">
        <h2>{t("companion.studio.title")}</h2>
        <fieldset className="seg companion-studio-modes" aria-label={t("companion.studio.title")}>
          <button
            type="button"
            aria-pressed={category !== "custom"}
            onClick={() => {
              if (category === "custom") setCategory("all");
            }}
          >
            {t("companion.custom.shape.presets")}
          </button>
          <button type="button" aria-pressed={category === "custom"} onClick={() => setCategory("custom")}>
            {t("companion.studio.cat.custom")}
          </button>
        </fieldset>
        {onBack ? (
          <div className="companion-page-head-acts">
            <button type="button" className="btn sm ghost" onClick={onBack}>
              <Icon name="back" cls="xs" />
              {t("companion.backToTalk")}
            </button>
          </div>
        ) : null}
      </header>

      {!localLive ? <CompanionOfflineBanner message={t("companion.hostOfflineBanner")} /> : null}

      <div className="companion-studio-layout" data-custom={category === "custom" || undefined} style={stageStyle}>
        <section className="companion-studio-hero">
          <div
            className="companion-studio-stage"
            data-backdrop={
              previewAppearance.backdropPreset && previewAppearance.backdropPreset !== "none"
                ? previewAppearance.backdropPreset
                : undefined
            }
          >
            {previewAppearance.backdropPreset === "custom" && backdrop.customUrl ? (
              <div
                className="companion-studio-custom-bg"
                aria-hidden="true"
                style={{
                  backgroundImage: `url("${backdrop.customUrl}")`,
                  opacity: backdrop.style.opacity,
                  filter: backdrop.style.blur > 0 ? `blur(${backdrop.style.blur}px)` : undefined,
                }}
              />
            ) : null}
            <div className="companion-studio-spotlight" aria-hidden="true" />
            <StudioCharacter
              companionId={companionId}
              name={persona.name}
              locale={locale}
              previewAppearance={previewAppearance}
              previewUrls={liveCustomPreview?.previewUrls}
            />
          </div>

          <div className="companion-studio-summary">
            <div className="companion-studio-identity">
              <div className="companion-studio-badges">
                {isCustomActive ? (
                  <span className="pill">
                    <Icon name="sparkles" cls="xs" />
                    {previewAppearance.customAvatar?.label || t("companion.studio.cat.custom")}
                  </span>
                ) : (
                  <>
                    <span className="pill">{species.name[locale]}</span>
                    <span className="pill">
                      <span
                        className="companion-swatch-dot-xs"
                        style={{ background: previewAppearance.customCoatColor ?? colorway.swatch[0] }}
                      />
                      {previewAppearance.customCoatColor ? t("companion.studio.customColor") : colorway.name[locale]}
                    </span>
                  </>
                )}
                {activeAccessories.length > 0 &&
                (!isCustomActive || previewAppearance.customAvatar?.allowAccessories) ? (
                  <span className="pill num">+{activeAccessories.length}</span>
                ) : null}
              </div>
              {!isCustomActive ? <p className="companion-studio-desc">{species.desc[locale]}</p> : null}
            </div>

            <label className="companion-inline-name">
              <span>{t("companion.studio.nameLabel")}</span>
              <input
                className="input"
                value={nameInput}
                maxLength={40}
                onChange={(e) => setNameInput(e.target.value)}
                onBlur={() => commitName(nameInput)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                }}
              />
            </label>

            <div className="companion-motion-row">
              <span className="companion-motion-label">{t("companion.studio.motionTitle")}</span>
              <fieldset className="seg" aria-label={t("companion.studio.motionTitle")}>
                {MOTION_STYLES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={activeMotionStyle === m.id}
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      selectMotionStyle(m.id);
                    }}
                  >
                    {t(m.labelKey as Parameters<typeof t>[0])}
                  </button>
                ))}
              </fieldset>
            </div>

            <div className="companion-studio-footer-bar">
              <div className="companion-rail-preview-chip">
                <span className="companion-rail-preview-box">
                  <PosePreview
                    companionId={companionId}
                    appearance={previewAppearance}
                    previewUrls={liveCustomPreview?.previewUrls}
                    size={28}
                  />
                </span>
                <span>{t("companion.studio.railPreview")}</span>
              </div>
              <div className="companion-studio-footer-acts">
                {!isCustomActive ? (
                  <button type="button" className="btn xs ghost" onClick={() => void handleQuickShareCopy()}>
                    <Icon name="copy" cls="xs" />
                    <span>{t("companion.custom.copyShareCode")}</span>
                  </button>
                ) : null}
                <button type="button" className="btn xs ghost" onClick={() => void handleQuickExport()}>
                  <Icon name="download" cls="xs" />
                  <span>.rmcompanion</span>
                </button>
                {!isCustomActive ? (
                  <button type="button" className="btn sm" onClick={applySpeciesPersona}>
                    <Icon name="spark" cls="xs" />
                    {t("companion.studio.applyPersona", { species: species.name[locale] })}
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        </section>

        <div className="companion-studio-tools">
          {category !== "custom" && !previewAppearance.customAvatar ? (
            <AvatarFrames
              companionId={companionId}
              appearance={previewAppearance}
              selected={previewAppearance.frameStyle ?? DEFAULT_COMPANION_AVATAR_STYLE}
              disabled={!localLive}
              onChange={(frameStyle) => void applyOptimisticAppearance({ frameStyle })}
            />
          ) : null}

          {!isCustomActive && category !== "custom" ? (
            <section className="companion-studio-section">
              <div className="companion-section-head">
                <h2>{t("companion.studio.colorwayTitle")}</h2>
                <span className="dim">
                  {species.name[locale]} · {species.colorways.length}
                </span>
              </div>
              <fieldset className="companion-colorway-dock" aria-label={t("companion.studio.colorwayTitle")}>
                {species.colorways.map((item) => {
                  const selected = !previewAppearance.customCoatColor && previewAppearance.colorwayId === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="companion-colorway-btn"
                      aria-pressed={selected}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        selectColorway(item.id);
                      }}
                    >
                      <span
                        className="companion-swatch-circle"
                        style={{
                          background: `linear-gradient(135deg, ${item.swatch[0]} 0 54%, ${item.swatch[1]} 54% 100%)`,
                        }}
                      >
                        {selected ? <Icon name="check" cls="xs" /> : null}
                      </span>
                      <span>{item.name[locale]}</span>
                    </button>
                  );
                })}

                <label
                  className={`companion-colorway-btn is-picker${previewAppearance.customCoatColor ? " is-selected" : ""}`}
                  aria-label={t("companion.studio.customColor")}
                >
                  <span
                    className="companion-swatch-circle is-rainbow"
                    style={
                      previewAppearance.customCoatColor ? { background: previewAppearance.customCoatColor } : undefined
                    }
                  >
                    <Icon name="palette" cls="xs" />
                  </span>
                  <span>{t("companion.studio.customColor")}</span>
                  <input
                    type="color"
                    value={previewAppearance.customCoatColor ?? colorway.palette.coat}
                    onChange={(e) => scheduleCustomColor(e.target.value)}
                  />
                </label>

                {previewAppearance.customCoatColor ? (
                  <button
                    type="button"
                    className="btn xs ghost"
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      cancelPendingColor();
                      if (companionId) void configure(companionId, { appearance: { customCoatColor: null } });
                    }}
                  >
                    {t("companion.studio.resetColor")}
                  </button>
                ) : null}
              </fieldset>
              <fieldset className="companion-tint-rail" aria-label={t("companion.studio.customColor")}>
                {QUICK_CUSTOM_TINTS.map((hex) => {
                  const activeTint = previewAppearance.customCoatColor?.toLowerCase() === hex.toLowerCase();
                  return (
                    <button
                      key={hex}
                      type="button"
                      className="companion-tint-swatch"
                      aria-label={`${t("companion.studio.customColor")} ${hex}`}
                      aria-pressed={activeTint}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        scheduleCustomColor(hex);
                      }}
                    >
                      <span className="companion-tint-dot" style={{ background: hex }}>
                        {activeTint ? <Icon name="check" cls="xs" /> : null}
                      </span>
                    </button>
                  );
                })}
              </fieldset>

              <Disclosure variant="card" summary={t("companion.studio.fineTuneTitle")}>
                <div className="companion-finetune-grid">
                  <div className="companion-finetune-group">
                    <span className="companion-motion-label">{t("companion.studio.eyeStyleTitle")}</span>
                    <fieldset className="seg" aria-label={t("companion.studio.eyeStyleTitle")}>
                      {EYE_STYLES.map((es) => (
                        <button
                          key={es.id}
                          type="button"
                          aria-pressed={(previewAppearance.eyeStyle ?? "default") === es.id}
                          onClick={() => {
                            triggerHaptic(api.platform, api.ui, "selection");
                            void applyOptimisticAppearance({ eyeStyle: es.id });
                          }}
                        >
                          {t(es.labelKey as Parameters<typeof t>[0])}
                        </button>
                      ))}
                    </fieldset>
                  </div>
                  <div className="companion-finetune-colors">
                    <label className="companion-colorway-btn is-picker">
                      <span
                        className="companion-swatch-circle"
                        style={{ background: previewAppearance.customAccentColor ?? palette.accent }}
                      />
                      <span>{t("companion.studio.accentColor")}</span>
                      <input
                        type="color"
                        value={previewAppearance.customAccentColor ?? palette.accent}
                        onChange={(e) => void applyOptimisticAppearance({ customAccentColor: e.target.value })}
                      />
                    </label>
                    <label className="companion-colorway-btn is-picker">
                      <span
                        className="companion-swatch-circle"
                        style={{ background: previewAppearance.customEyeColor ?? palette.eye }}
                      />
                      <span>{t("companion.studio.eyeColor")}</span>
                      <input
                        type="color"
                        value={previewAppearance.customEyeColor ?? palette.eye}
                        onChange={(e) => void applyOptimisticAppearance({ customEyeColor: e.target.value })}
                      />
                    </label>
                    {previewAppearance.customAccentColor ||
                    previewAppearance.customEyeColor ||
                    (previewAppearance.eyeStyle && previewAppearance.eyeStyle !== "default") ? (
                      <button
                        type="button"
                        className="btn xs ghost"
                        onClick={() =>
                          void applyOptimisticAppearance({
                            customAccentColor: null,
                            customEyeColor: null,
                            eyeStyle: "default",
                          })
                        }
                      >
                        <Icon name="reset" cls="xs" />
                        <span>{t("companion.studio.resetColor")}</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              </Disclosure>
            </section>
          ) : null}

          <section className="companion-studio-section">
            {category !== "custom" ? (
              <div className="companion-section-head">
                <h2>{t("companion.studio.speciesTitle")}</h2>
                <fieldset className="seg" aria-label={t("companion.studio.speciesTitle")}>
                  {(
                    [
                      ["all", t("companion.studio.cat.all"), COMPANION_SPECIES.length],
                      [
                        "companion",
                        t("companion.studio.cat.companion"),
                        COMPANION_SPECIES.filter((s) => s.category === "companion").length,
                      ],
                      [
                        "woodland",
                        t("companion.studio.cat.woodland"),
                        COMPANION_SPECIES.filter((s) => s.category === "woodland").length,
                      ],
                      [
                        "water",
                        t("companion.studio.cat.water"),
                        COMPANION_SPECIES.filter((s) => s.category === "water").length,
                      ],
                    ] as const
                  ).map(([id, label, count]) => (
                    <button key={id} type="button" aria-pressed={category === id} onClick={() => setCategory(id)}>
                      {label}
                      {count !== null ? <span className="num">{count}</span> : null}
                    </button>
                  ))}
                </fieldset>
              </div>
            ) : null}

            {category === "custom" ? (
              <Workshop
                key={companionId}
                companionId={companionId}
                companionName={persona.name}
                locale={locale}
                appearance={savedAppearance}
                livePreview={liveCustomPreview}
                onPreviewChange={setLiveCustomPreview}
                onApplyCustomAvatar={handleApplyCustomAvatar}
                onApplyParametricPatch={handleApplyParametricPatch}
                onClearCustom={handleClearCustom}
                onCraftWithCompanion={handleCraftWithCompanion}
              />
            ) : (
              <fieldset className="companion-species-grid" aria-label={t("companion.studio.speciesTitle")}>
                {visibleSpecies.map(({ item, appearance: cardAppearance }) => {
                  const active = !isCustomActive && previewAppearance.speciesId === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="companion-species-card"
                      aria-pressed={active}
                      onClick={() => selectSpecies(item)}
                    >
                      <div className="companion-species-art">
                        {active ? (
                          <PosePreview appearance={previewAppearance} size={72} glow />
                        ) : (
                          <CompanionAvatar appearance={cardAppearance} size={72} />
                        )}
                      </div>
                      <div className="companion-species-meta">
                        <b>{item.name[locale]}</b>
                        <span>{item.tagline[locale]}</span>
                      </div>
                      <div className="companion-species-dots" aria-hidden="true">
                        {item.colorways.slice(0, 6).map((c) => (
                          <i key={c.id} style={{ background: c.swatch[0] }} />
                        ))}
                      </div>
                    </button>
                  );
                })}
              </fieldset>
            )}

            {showAccessoriesSection ? (
              <section className="companion-studio-section">
                <div className="companion-section-head">
                  <div>
                    <h2>{t("companion.studio.accessoryTitle")}</h2>
                    <span className="dim">{t("companion.studio.accessoryMultiHint")}</span>
                  </div>
                  <fieldset className="seg" aria-label={t("companion.studio.accessoryTitle")}>
                    <button
                      type="button"
                      aria-pressed={accSlotFilter === "all"}
                      onClick={() => setAccSlotFilter("all")}
                    >
                      {t("companion.studio.cat.all")}
                    </button>
                    {COMPANION_ACCESSORY_SLOTS.map((slot) => (
                      <button
                        key={slot.id}
                        type="button"
                        aria-pressed={accSlotFilter === slot.id}
                        onClick={() => setAccSlotFilter(slot.id)}
                      >
                        {slot.label[locale]}
                      </button>
                    ))}
                  </fieldset>
                </div>
                <fieldset className="companion-accessory-grid" aria-label={t("companion.studio.accessoryTitle")}>
                  {visibleAccessories.map(({ acc, appearance: accessoryAppearance }) => {
                    const selected =
                      acc.id === "none" ? activeAccessories.length === 0 : activeAccessories.includes(acc.id);
                    return (
                      <button
                        key={acc.id}
                        type="button"
                        className="companion-accessory-chip"
                        aria-pressed={selected}
                        onClick={() => {
                          triggerHaptic(api.platform, api.ui, "selection");
                          handleToggleAccessory(acc.id);
                        }}
                      >
                        <span className="companion-acc-preview">
                          <CompanionAvatar appearance={accessoryAppearance} state="idle" size={38} />
                        </span>
                        <span className="companion-acc-copy">
                          <b>{acc.name[locale]}</b>
                          <span>{acc.desc[locale]}</span>
                        </span>
                      </button>
                    );
                  })}
                </fieldset>
              </section>
            ) : null}

            <section className="companion-studio-section">
              <div className="companion-section-head">
                <h2>{t("companion.backdrop.sectionTitle")}</h2>
                <button type="button" className="btn xs ghost" onClick={() => setView("settings", { companionId })}>
                  <Icon name="sliders" cls="xs" />
                  <span>{t("companion.backdrop.upload")}</span>
                </button>
              </div>
              <div className="companion-backdrop-grid">
                {COMPANION_BACKDROP_PRESETS.filter((p) => p.id !== "custom" || Boolean(backdrop.customUrl)).map(
                  (preset) => {
                    const selected = (previewAppearance.backdropPreset ?? "none") === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`companion-backdrop-card${selected ? " is-selected" : ""}`}
                        aria-pressed={selected}
                        onClick={() => {
                          triggerHaptic(api.platform, api.ui, "selection");
                          selectBackdrop(preset.id);
                        }}
                      >
                        <span
                          className="companion-backdrop-swatch"
                          data-preset={preset.id}
                          style={
                            preset.id === "custom" && backdrop.customUrl
                              ? { backgroundImage: `url("${backdrop.customUrl}")`, backgroundSize: "cover" }
                              : undefined
                          }
                        />
                        <span className="companion-backdrop-label ell">
                          {t(preset.labelKey as Parameters<typeof t>[0])}
                        </span>
                      </button>
                    );
                  },
                )}
              </div>
            </section>

            {category !== "custom" ? (
              <div className="companion-upload-card">
                <div className="companion-upload-preview">
                  {isCustomActive ? (
                    <PosePreview companionId={companionId} appearance={previewAppearance} size={64} />
                  ) : (
                    <Icon name="sparkles" />
                  )}
                </div>
                <div className="companion-upload-copy">
                  <b>{t("companion.studio.uploadTitle")}</b>
                  <span>{t("companion.studio.uploadDesc")}</span>
                </div>
                <div className="companion-upload-acts">
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      setCategory("custom");
                    }}
                  >
                    <Icon name="sparkles" cls="xs" />
                    <span>{t("companion.custom.openWorkshop")}</span>
                  </button>
                </div>
              </div>
            ) : null}
          </section>
        </div>
      </div>
    </StudioPose>
  );
}
