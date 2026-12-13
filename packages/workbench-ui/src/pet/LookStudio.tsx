// Interactive Pet Look & Color Studio: live head-only multi-layer GPU porcelain stage with 9 pose tests,
// poised pat combo & hold squish, 2.5D pointer gaze parallax, motion temperament, 17 animal heads,
// dual-tone colorways, custom multi-zone palette + eye styles, head-native multi-slot accessories,
// chat backdrops, and full Custom Avatar Workshop (still/animated, expression packs, sprite sheet
// grid slicer, `.rmpet` import/export, share codes, and Agent co-creation).
import "./pet-dest-styles.ts";
import type {
  PetAppearance,
  PetAvatarMotionStyle,
  PetBackdropPreset,
  PetCustomAvatar,
  PetEyeStyle,
} from "@ramulus/core";
import {
  defaultPersonaForSpecies,
  encodePetShareCode,
  getPetColorway,
  getPetSpecies,
  PET_ACCESSORIES,
  PET_ACCESSORY_SLOTS,
  PET_SPECIES,
  type PetAccessoryId,
  type PetAccessorySlot,
  type PetSpeciesCategory,
  type PetSpeciesDef,
  resolvePetAccessories,
  resolvePetPalette,
  togglePetAccessory,
} from "@ramulus/pet";
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { copyClientText, saveClientFile } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { type CustomAvatarLivePreview, CustomAvatarWorkshop } from "./CustomAvatarWorkshop.tsx";
import { PetAvatar, type PetPoseState } from "./PetAvatar.tsx";
import { PetOfflineBanner } from "./PetCreateWizard.tsx";
import { PET_BACKDROP_PRESETS, usePetBackdrop } from "./pet-backdrop.ts";
import { usePetGaze } from "./pet-motion.ts";
import {
  toPetRef,
  usePatReaction,
  usePetActions,
  usePetSummary,
  usePetsDirectory,
  useSelectedPetConfig,
} from "./use-pet.ts";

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

type StudioCategory = "all" | PetSpeciesCategory | "custom";

const POSES: readonly { id: PetPoseState; labelKey: `pet.studio.pose.${PetPoseState}` }[] = [
  { id: "idle", labelKey: "pet.studio.pose.idle" },
  { id: "listening", labelKey: "pet.studio.pose.listening" },
  { id: "thinking", labelKey: "pet.studio.pose.thinking" },
  { id: "running", labelKey: "pet.studio.pose.running" },
  { id: "waiting", labelKey: "pet.studio.pose.waiting" },
  { id: "celebrate", labelKey: "pet.studio.pose.celebrate" },
  { id: "wave", labelKey: "pet.studio.pose.wave" },
  { id: "failed", labelKey: "pet.studio.pose.failed" },
  { id: "sleeping", labelKey: "pet.studio.pose.sleeping" },
];

const MOTION_STYLES: readonly { id: PetAvatarMotionStyle; labelKey: string }[] = [
  { id: "poised", labelKey: "pet.studio.motion.poised" },
  { id: "floaty", labelKey: "pet.studio.motion.floaty" },
  { id: "bouncy", labelKey: "pet.studio.motion.bouncy" },
  { id: "still", labelKey: "pet.studio.motion.still" },
];

const EYE_STYLES: readonly { id: PetEyeStyle; labelKey: string }[] = [
  { id: "default", labelKey: "pet.studio.eye.default" },
  { id: "gentle", labelKey: "pet.studio.eye.gentle" },
  { id: "starry", labelKey: "pet.studio.eye.starry" },
  { id: "calm", labelKey: "pet.studio.eye.calm" },
];

export function LookStudio({ onBack }: { onBack?: () => void }) {
  const api = useShell();
  const hostStore = useHostStore();
  const t = useT();
  const { selectedPet } = usePetsDirectory();
  const summary = usePetSummary(selectedPet ? toPetRef(selectedPet) : undefined);
  const { config } = useSelectedPetConfig(summary.pet?.petId);
  const { configure, setView } = usePetActions();
  const { appearance, localLive, locale, name: petName } = summary;
  const petId = summary.pet?.petId ?? "";
  const backdrop = usePetBackdrop(petId, appearance.backdropPreset);
  const persona = config?.persona ?? {
    name: petName,
    tone: "",
    greeting: "",
    rules: [],
  };

  const hasCustomLook = Boolean(appearance.customAvatar || appearance.customImage);
  const [category, setCategory] = useState<StudioCategory>(hasCustomLook ? "custom" : "all");
  const [accSlotFilter, setAccSlotFilter] = useState<"all" | PetAccessorySlot>("all");
  const [previewPose, setPreviewPose] = useState<PetPoseState>("idle");
  const [nameInput, setNameInput] = useState(persona.name);
  const [customColorDraft, setCustomColorDraft] = useState<string | null | undefined>(undefined);
  const [liveCustomPreview, setLiveCustomPreview] = useState<CustomAvatarLivePreview | null>(null);
  const [optimisticAppearance, setOptimisticAppearance] = useState<{
    seq: number;
    patch: Partial<PetAppearance>;
  } | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const appearanceSeqRef = useRef(0);
  const lastCommittedName = useRef(persona.name);
  const colorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingColorRef = useRef<string | null>(null);
  const configureRef = useRef(configure);
  configureRef.current = configure;

  usePetGaze(stageRef, true);

  const prevAppearanceRef = useRef(appearance);
  useEffect(() => {
    if (prevAppearanceRef.current === appearance) return;
    prevAppearanceRef.current = appearance;
    setOptimisticAppearance(null);
  }, [appearance]);

  const previewAppearance = useMemo<PetAppearance>(() => {
    const base: PetAppearance = {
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
    if (liveCustomPreview) {
      return {
        ...base,
        customAvatar: liveCustomPreview.customAvatar,
        customImage: null,
        customImageKind: null,
      };
    }
    return base;
  }, [appearance, customColorDraft, liveCustomPreview, optimisticAppearance]);

  const species = useMemo(() => getPetSpecies(previewAppearance.speciesId), [previewAppearance.speciesId]);
  const colorway = useMemo(
    () => getPetColorway(previewAppearance.speciesId, previewAppearance.colorwayId),
    [previewAppearance.colorwayId, previewAppearance.speciesId],
  );
  const activeAccessories = useMemo(() => resolvePetAccessories(previewAppearance), [previewAppearance]);
  const isCustomActive = Boolean(previewAppearance.customAvatar || previewAppearance.customImage);

  const { patted, patTier, squished, bubble, pat, pressHandlers } = usePatReaction(
    species.id,
    locale,
    previewAppearance.customAvatar?.patLines,
  );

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
        if (pending && petId) {
          void configureRef.current(
            petId,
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
    [petId],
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
    if (!petId) return;
    setCustomColorDraft(nextColor);
    pendingColorRef.current = nextColor;
    if (colorTimerRef.current !== null) clearTimeout(colorTimerRef.current);
    colorTimerRef.current = setTimeout(() => {
      colorTimerRef.current = null;
      const toCommit = pendingColorRef.current;
      if (!toCommit) return;
      void configureRef.current(petId, {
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
    (patch: Partial<PetAppearance>, extra?: { persona?: Partial<typeof persona> }) => {
      if (!petId) return Promise.resolve();
      const seq = ++appearanceSeqRef.current;
      setOptimisticAppearance((prev) => ({ seq, patch: { ...prev?.patch, ...patch } }));
      return configure(petId, {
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
    [configure, petId],
  );

  const palette = resolvePetPalette(previewAppearance);
  const visibleSpecies =
    category === "all"
      ? PET_SPECIES
      : category === "custom"
        ? []
        : PET_SPECIES.filter((item) => item.category === category);

  const visibleAccessories = useMemo(() => {
    if (accSlotFilter === "all") return PET_ACCESSORIES;
    return PET_ACCESSORIES.filter((a) => a.id === "none" || a.slot === accSlotFilter);
  }, [accSlotFilter]);

  const selectSpecies = (next: PetSpeciesDef) => {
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

  const handleToggleAccessory = (accessoryId: PetAccessoryId) => {
    const nextIds = togglePetAccessory(activeAccessories, accessoryId);
    const preserveCustom = Boolean(previewAppearance.customAvatar?.allowAccessories);
    void applyOptimisticAppearance({
      accessoryId: nextIds[0] ?? "none",
      accessoryIds: nextIds,
      ...(preserveCustom ? {} : { customAvatar: null, customImage: null, customImageKind: null }),
    });
  };

  const selectMotionStyle = (motionStyle: PetAvatarMotionStyle) => {
    const patch: Partial<PetAppearance> = { motionStyle };
    if (previewAppearance.customAvatar) {
      patch.customAvatar = { ...previewAppearance.customAvatar, motionStyle };
    }
    void applyOptimisticAppearance(patch);
  };

  const selectBackdrop = (backdropPreset: PetBackdropPreset) => {
    void applyOptimisticAppearance({ backdropPreset });
  };

  const applySpeciesPersona = () => {
    if (!petId) return;
    const next = defaultPersonaForSpecies(species.id, locale);
    void configure(petId, { configured: true, persona: next }).then((outcome) => {
      if (!outcome.error) {
        api.overlays.toast(t("pet.studio.personaApplied", { species: species.name[locale] }), { kind: "ok" });
      }
    });
  };

  const commitName = (raw: string) => {
    if (!petId) return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === persona.name) return;
    lastCommittedName.current = trimmed;
    void configure(petId, { configured: true, persona: { name: trimmed } });
  };

  const handleApplyCustomAvatar = useCallback(
    async (customAvatar: PetCustomAvatar) => {
      setLiveCustomPreview(null);
      await applyOptimisticAppearance({
        customAvatar,
        motionStyle: customAvatar.motionStyle,
        customImage: null,
        customImageKind: null,
      });
    },
    [applyOptimisticAppearance],
  );

  const handleApplyParametricPatch = useCallback(
    async (patch: Partial<PetAppearance>) => {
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
      speciesId: getPetSpecies(appearance.speciesId).id,
    });
  }, [appearance.speciesId, applyOptimisticAppearance]);

  const handleCraftWithPet = useCallback(
    (prompt: string) => {
      if (!petId) return;
      void hostStore.savePetDraft?.(petId, {
        text: prompt,
        matterId: null,
        mode: "queue",
      });
      setView("talk", { petId });
      api.overlays.toast(t("pet.custom.agentDraftReady"), { kind: "ok" });
    },
    [api.overlays, hostStore, petId, setView, t],
  );

  const handleQuickShareCopy = async () => {
    const code = encodePetShareCode(previewAppearance);
    const ok = await copyClientText(code, api.platform);
    api.overlays.toast(ok ? t("pet.custom.shareCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
  };

  const handleQuickExport = async () => {
    if (!petId || !hostStore.client.pet?.exportAvatar) return;
    try {
      const { blob, filename } = await hostStore.client.pet.exportAvatar(petId);
      const ok = await saveClientFile({ blob, filename, mimeType: "application/zip" }, api.platform);
      if (ok) api.overlays.toast(t("pet.custom.exported", { file: filename }), { kind: "ok" });
    } catch {
      api.overlays.toast(t("pet.custom.exportFailed"), { kind: "err" });
    }
  };

  const stageStyle = { "--studio-glow": palette.glow, "--studio-coat": palette.coat } as CSSProperties;
  const activeMotionStyle: PetAvatarMotionStyle =
    previewAppearance.customAvatar?.motionStyle ?? previewAppearance.motionStyle ?? "poised";
  const showAccessoriesSection =
    category !== "custom" && (!isCustomActive || Boolean(previewAppearance.customAvatar?.allowAccessories));

  return (
    <div className="pet-studio-page">
      <header className="pet-page-head">
        <div>
          <div className="eyebrow">
            <Icon name="palette" cls="xs" />
            {t("pet.studio.eyebrow")}
          </div>
          <h2>{t("pet.studio.title")}</h2>
          <p className="lead">{t("pet.studio.lead")}</p>
        </div>
        {onBack ? (
          <div className="pet-page-head-acts">
            <button type="button" className="btn sm ghost" onClick={onBack}>
              <Icon name="back" cls="xs" />
              {t("pet.backToTalk")}
            </button>
          </div>
        ) : null}
      </header>

      {!localLive ? <PetOfflineBanner message={t("pet.hostOfflineBanner")} /> : null}

      <section className="pet-studio-hero" style={stageStyle}>
        <div
          ref={stageRef}
          className="pet-studio-stage"
          data-backdrop={
            previewAppearance.backdropPreset && previewAppearance.backdropPreset !== "none"
              ? previewAppearance.backdropPreset
              : undefined
          }
        >
          {previewAppearance.backdropPreset === "custom" && backdrop.customUrl ? (
            <div
              className="pet-studio-custom-bg"
              aria-hidden="true"
              style={{
                backgroundImage: `url("${backdrop.customUrl}")`,
                opacity: backdrop.style.opacity,
                filter: backdrop.style.blur > 0 ? `blur(${backdrop.style.blur}px)` : undefined,
              }}
            />
          ) : null}
          <div className="pet-studio-spotlight" aria-hidden="true" />
          <button
            type="button"
            className="pet-stage-pet-btn"
            {...pressHandlers}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              pat();
            }}
            aria-label={`${persona.name} · ${t("pet.pat")}`}
            data-tip={t("pet.studio.patHoldHint")}
          >
            <PetAvatar
              petId={petId}
              appearance={previewAppearance}
              previewUrls={liveCustomPreview?.previewUrls}
              state={previewPose}
              size={148}
              glow
              patted={patted}
              patTier={patTier}
              squished={squished}
              motion="hero"
            />
          </button>
          {bubble ? (
            <div className="pet-pat-bubble" role="status" aria-live="polite">
              {bubble}
            </div>
          ) : null}

          <fieldset className="pet-pose-bar" aria-label={t("pet.studio.title")}>
            {POSES.map((pose) => (
              <button
                key={pose.id}
                type="button"
                className="pet-pose-pill"
                aria-pressed={previewPose === pose.id}
                onClick={() => setPreviewPose(pose.id)}
              >
                {t(pose.labelKey)}
              </button>
            ))}
            <button type="button" className="pet-pose-pill is-pat" onClick={pat}>
              <Icon name="spark" cls="xs" />
              {t("pet.pat")}
            </button>
          </fieldset>
        </div>

        <div className="pet-studio-summary">
          <div className="pet-studio-identity">
            <div className="pet-studio-badges">
              {isCustomActive ? (
                <span className="pill">
                  <Icon name="sparkles" cls="xs" />
                  {previewAppearance.customAvatar?.label || t("pet.studio.cat.custom")}
                </span>
              ) : (
                <>
                  <span className="pill">{species.name[locale]}</span>
                  <span className="pill">
                    <span
                      className="pet-swatch-dot-xs"
                      style={{ background: previewAppearance.customCoatColor ?? colorway.swatch[0] }}
                    />
                    {previewAppearance.customCoatColor ? t("pet.studio.customColor") : colorway.name[locale]}
                  </span>
                </>
              )}
              {activeAccessories.length > 0 && (!isCustomActive || previewAppearance.customAvatar?.allowAccessories) ? (
                <span className="pill num">+{activeAccessories.length}</span>
              ) : null}
            </div>
            <p className="pet-studio-desc">{isCustomActive ? t("pet.custom.activeSummary") : species.desc[locale]}</p>
          </div>

          <label className="pet-inline-name">
            <span>{t("pet.studio.nameLabel")}</span>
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

          <div className="pet-motion-row">
            <span className="pet-motion-label">{t("pet.studio.motionTitle")}</span>
            <fieldset className="seg" aria-label={t("pet.studio.motionTitle")}>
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

          <div className="pet-studio-footer-bar">
            <div className="pet-rail-preview-chip">
              <span className="pet-rail-preview-box">
                <PetAvatar
                  petId={petId}
                  appearance={previewAppearance}
                  previewUrls={liveCustomPreview?.previewUrls}
                  state={previewPose}
                  size={28}
                />
              </span>
              <span>{t("pet.studio.railPreview")}</span>
            </div>
            <div className="pet-studio-footer-acts">
              {!isCustomActive ? (
                <button type="button" className="btn xs ghost" onClick={() => void handleQuickShareCopy()}>
                  <Icon name="copy" cls="xs" />
                  <span>{t("pet.custom.copyShareCode")}</span>
                </button>
              ) : null}
              <button type="button" className="btn xs ghost" onClick={() => void handleQuickExport()}>
                <Icon name="download" cls="xs" />
                <span>.rmpet</span>
              </button>
              {!isCustomActive ? (
                <button type="button" className="btn sm" onClick={applySpeciesPersona}>
                  <Icon name="spark" cls="xs" />
                  {t("pet.studio.applyPersona", { species: species.name[locale] })}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </section>

      {!isCustomActive && category !== "custom" ? (
        <section className="pet-studio-section">
          <div className="pet-section-head">
            <h2>{t("pet.studio.colorwayTitle")}</h2>
            <span className="dim">
              {species.name[locale]} · {species.colorways.length}
            </span>
          </div>
          <fieldset className="pet-colorway-dock" aria-label={t("pet.studio.colorwayTitle")}>
            {species.colorways.map((item) => {
              const selected = !previewAppearance.customCoatColor && previewAppearance.colorwayId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className="pet-colorway-btn"
                  aria-pressed={selected}
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    selectColorway(item.id);
                  }}
                >
                  <span
                    className="pet-swatch-circle"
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
              className={`pet-colorway-btn is-picker${previewAppearance.customCoatColor ? " is-selected" : ""}`}
              aria-label={t("pet.studio.customColor")}
            >
              <span
                className="pet-swatch-circle is-rainbow"
                style={
                  previewAppearance.customCoatColor ? { background: previewAppearance.customCoatColor } : undefined
                }
              >
                <Icon name="palette" cls="xs" />
              </span>
              <span>{t("pet.studio.customColor")}</span>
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
                  if (petId) void configure(petId, { appearance: { customCoatColor: null } });
                }}
              >
                {t("pet.studio.resetColor")}
              </button>
            ) : null}
          </fieldset>
          <fieldset className="pet-tint-rail" aria-label={t("pet.studio.customColor")}>
            {QUICK_CUSTOM_TINTS.map((hex) => {
              const activeTint = previewAppearance.customCoatColor?.toLowerCase() === hex.toLowerCase();
              return (
                <button
                  key={hex}
                  type="button"
                  className="pet-tint-swatch"
                  aria-label={`${t("pet.studio.customColor")} ${hex}`}
                  aria-pressed={activeTint}
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    scheduleCustomColor(hex);
                  }}
                >
                  <span className="pet-tint-dot" style={{ background: hex }}>
                    {activeTint ? <Icon name="check" cls="xs" /> : null}
                  </span>
                </button>
              );
            })}
          </fieldset>

          <Disclosure variant="card" summary={t("pet.studio.fineTuneTitle")}>
            <div className="pet-finetune-grid">
              <div className="pet-finetune-group">
                <span className="pet-motion-label">{t("pet.studio.eyeStyleTitle")}</span>
                <fieldset className="seg" aria-label={t("pet.studio.eyeStyleTitle")}>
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
              <div className="pet-finetune-colors">
                <label className="pet-colorway-btn is-picker">
                  <span
                    className="pet-swatch-circle"
                    style={{ background: previewAppearance.customAccentColor ?? palette.accent }}
                  />
                  <span>{t("pet.studio.accentColor")}</span>
                  <input
                    type="color"
                    value={previewAppearance.customAccentColor ?? palette.accent}
                    onChange={(e) => void applyOptimisticAppearance({ customAccentColor: e.target.value })}
                  />
                </label>
                <label className="pet-colorway-btn is-picker">
                  <span
                    className="pet-swatch-circle"
                    style={{ background: previewAppearance.customEyeColor ?? palette.eye }}
                  />
                  <span>{t("pet.studio.eyeColor")}</span>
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
                    <span>{t("pet.studio.resetColor")}</span>
                  </button>
                ) : null}
              </div>
            </div>
          </Disclosure>
        </section>
      ) : null}

      <section className="pet-studio-section">
        <div className="pet-section-head">
          <h2>{category === "custom" ? t("pet.custom.workshopTitle") : t("pet.studio.speciesTitle")}</h2>
          <fieldset className="seg" aria-label={t("pet.studio.speciesTitle")}>
            {(
              [
                ["all", t("pet.studio.cat.all"), PET_SPECIES.length],
                [
                  "companion",
                  t("pet.studio.cat.companion"),
                  PET_SPECIES.filter((s) => s.category === "companion").length,
                ],
                ["woodland", t("pet.studio.cat.woodland"), PET_SPECIES.filter((s) => s.category === "woodland").length],
                ["water", t("pet.studio.cat.water"), PET_SPECIES.filter((s) => s.category === "water").length],
                ["custom", t("pet.studio.cat.custom"), null],
              ] as const
            ).map(([id, label, count]) => (
              <button key={id} type="button" aria-pressed={category === id} onClick={() => setCategory(id)}>
                {label}
                {count !== null ? <span className="num">{count}</span> : null}
              </button>
            ))}
          </fieldset>
        </div>

        {category === "custom" ? (
          <CustomAvatarWorkshop
            petId={petId}
            petName={persona.name}
            locale={locale}
            appearance={previewAppearance}
            previewPose={previewPose}
            onSelectPose={setPreviewPose}
            onPreviewChange={setLiveCustomPreview}
            onApplyCustomAvatar={handleApplyCustomAvatar}
            onApplyParametricPatch={handleApplyParametricPatch}
            onClearCustom={handleClearCustom}
            onCraftWithPet={handleCraftWithPet}
          />
        ) : (
          <fieldset className="pet-species-grid" aria-label={t("pet.studio.speciesTitle")}>
            {visibleSpecies.map((item) => {
              const active = !isCustomActive && previewAppearance.speciesId === item.id;
              const cardAppearance: PetAppearance = active
                ? previewAppearance
                : {
                    speciesId: item.id,
                    colorwayId: item.defaultColorwayId,
                    accessoryId: item.defaultAccessoryId,
                    customCoatColor: null,
                    customAvatar: null,
                    customImage: null,
                    customImageKind: null,
                  };
              return (
                <button
                  key={item.id}
                  type="button"
                  className="pet-species-card"
                  aria-pressed={active}
                  onClick={() => selectSpecies(item)}
                >
                  <div className="pet-species-art">
                    <PetAvatar
                      appearance={cardAppearance}
                      state={active ? previewPose : "idle"}
                      size={72}
                      glow={active}
                    />
                  </div>
                  <div className="pet-species-meta">
                    <b>{item.name[locale]}</b>
                    <span>{item.tagline[locale]}</span>
                  </div>
                  <div className="pet-species-dots" aria-hidden="true">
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
          <section className="pet-studio-section">
            <div className="pet-section-head">
              <div>
                <h2>{t("pet.studio.accessoryTitle")}</h2>
                <span className="dim">{t("pet.studio.accessoryMultiHint")}</span>
              </div>
              <fieldset className="seg" aria-label={t("pet.studio.accessoryTitle")}>
                <button type="button" aria-pressed={accSlotFilter === "all"} onClick={() => setAccSlotFilter("all")}>
                  {t("pet.studio.cat.all")}
                </button>
                {PET_ACCESSORY_SLOTS.map((slot) => (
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
            <fieldset className="pet-accessory-grid" aria-label={t("pet.studio.accessoryTitle")}>
              {visibleAccessories.map((acc) => {
                const selected =
                  acc.id === "none" ? activeAccessories.length === 0 : activeAccessories.includes(acc.id);
                return (
                  <button
                    key={acc.id}
                    type="button"
                    className="pet-accessory-chip"
                    aria-pressed={selected}
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      handleToggleAccessory(acc.id);
                    }}
                  >
                    <span className="pet-acc-preview">
                      <PetAvatar
                        appearance={{
                          ...previewAppearance,
                          accessoryId: acc.id,
                          accessoryIds: acc.id === "none" ? [] : [acc.id],
                          customAvatar: null,
                          customImage: null,
                          customImageKind: null,
                        }}
                        state="idle"
                        size={38}
                      />
                    </span>
                    <span className="pet-acc-copy">
                      <b>{acc.name[locale]}</b>
                      <span>{acc.desc[locale]}</span>
                    </span>
                  </button>
                );
              })}
            </fieldset>
          </section>
        ) : null}

        <section className="pet-studio-section">
          <div className="pet-section-head">
            <h2>{t("pet.backdrop.sectionTitle")}</h2>
            <button type="button" className="btn xs ghost" onClick={() => setView("settings", { petId })}>
              <Icon name="sliders" cls="xs" />
              <span>{t("pet.backdrop.upload")}</span>
            </button>
          </div>
          <div className="pet-backdrop-grid">
            {PET_BACKDROP_PRESETS.filter((p) => p.id !== "custom" || Boolean(backdrop.customUrl)).map((preset) => {
              const selected = (previewAppearance.backdropPreset ?? "none") === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`pet-backdrop-card${selected ? " is-selected" : ""}`}
                  aria-pressed={selected}
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    selectBackdrop(preset.id);
                  }}
                >
                  <span
                    className="pet-backdrop-swatch"
                    data-preset={preset.id}
                    style={
                      preset.id === "custom" && backdrop.customUrl
                        ? { backgroundImage: `url("${backdrop.customUrl}")`, backgroundSize: "cover" }
                        : undefined
                    }
                  />
                  <span className="pet-backdrop-label ell">{t(preset.labelKey as Parameters<typeof t>[0])}</span>
                </button>
              );
            })}
          </div>
        </section>

        {category !== "custom" ? (
          <div className="pet-upload-card">
            <div className="pet-upload-preview">
              {isCustomActive ? (
                <PetAvatar petId={petId} appearance={previewAppearance} state={previewPose} size={64} />
              ) : (
                <Icon name="sparkles" />
              )}
            </div>
            <div className="pet-upload-copy">
              <b>{t("pet.studio.uploadTitle")}</b>
              <span>{t("pet.studio.uploadDesc")}</span>
            </div>
            <div className="pet-upload-acts">
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  triggerHaptic(api.platform, api.ui, "selection");
                  setCategory("custom");
                }}
              >
                <Icon name="sparkles" cls="xs" />
                <span>{t("pet.custom.openWorkshop")}</span>
              </button>
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
