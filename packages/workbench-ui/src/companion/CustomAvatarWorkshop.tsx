// Custom Companion Avatar Workshop embedded in Look Studio:
// - L2: Single / Animated portrait framing studio (cutout / medallion / squircle, scale/offset, auto-glow, FX & accessory toggles)
// - L3: Multi-state expression sticker pack board (8 pose slots with graceful idle fallback)
// - L3+: Visual Sprite Sheet Grid Slicer (2x2 / 3x2 / 4x2 / 8x11 legacy / custom cols×rows + per-pose row & FPS mapping)
// - L4: `.rmcompanion` pack import/export, `ramulus-companion:v1:...` share codes, and Agent Co-Creation brief launcher

import { HostRequestError } from "@ramulus/client";
import {
  type AgentAvatarCraftStyle,
  avatarFrame,
  avatarStyle,
  buildAgentAvatarPrompt,
  type CompanionLocale,
  decodeCompanionShareCode,
  encodeCompanionShareCode,
  LEGACY_8X11_SPRITESHEET_SPEC,
} from "@ramulus/companion";
import type {
  CompanionAppearance,
  CompanionAvatarCrop,
  CompanionAvatarFrameMode,
  CompanionAvatarMotionStyle,
  CompanionCustomAvatar,
  CompanionPoseState,
  CompanionSpriteRowSpec,
  CompanionSpriteSheetSpec,
} from "@ramulus/core";
import { DEFAULT_COMPANION_AVATAR_STYLE } from "@ramulus/core";
import {
  type ChangeEvent,
  type CSSProperties,
  type DragEvent,
  useCallback,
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
import { AvatarFrames, SubjectEditor } from "./AvatarFrames.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { useCompanionAvatarAssetUrls, warmUploadedPortrait } from "./companion-avatar-assets.ts";
import { generateStaticAvatarThumb, prepareAvatarSlotBlob } from "./companion-image-tools.ts";
import { PortraitGazeEditor } from "./PortraitGazeEditor.tsx";
import type { PortraitEyes } from "./portrait-depth.ts";
import { canModelPortrait, forgetPortrait } from "./portrait-model.ts";
import { bakeSubject, preparedSubject, useSubjectMask } from "./portrait-subject.ts";

export interface CustomAvatarLivePreview {
  customAvatar: CompanionCustomAvatar;
  previewUrls: Record<string, string>;
}

export interface CustomAvatarWorkshopProps {
  companionId: string;
  companionName: string;
  locale: CompanionLocale;
  appearance: CompanionAppearance;
  livePreview?: CustomAvatarLivePreview | null;
  previewPose: CompanionPoseState;
  onSelectPose: (pose: CompanionPoseState) => void;
  onPreviewChange: (preview: CustomAvatarLivePreview | null) => void;
  onApplyCustomAvatar: (customAvatar: CompanionCustomAvatar) => Promise<boolean>;
  onApplyParametricPatch: (patch: Partial<CompanionAppearance>) => Promise<void>;
  onClearCustom: () => Promise<void>;
  onCraftWithCompanion: (prompt: string) => void;
}

type WorkshopTab = "portrait" | "stickers" | "spritesheet" | "pack";

interface StagedSlotFile {
  blob: Blob;
  url: string;
  name: string;
  mime: string;
  animated: boolean;
  width: number;
  height: number;
  dominantGlow: string | null;
  image: HTMLImageElement;
}

const STICKER_SLOTS: readonly {
  pose: CompanionPoseState;
  labelKey: `companion.studio.pose.${CompanionPoseState}`;
  required?: boolean;
}[] = [
  { pose: "idle", labelKey: "companion.studio.pose.idle", required: true },
  { pose: "wave", labelKey: "companion.studio.pose.wave" },
  { pose: "thinking", labelKey: "companion.studio.pose.thinking" },
  { pose: "running", labelKey: "companion.studio.pose.running" },
  { pose: "waiting", labelKey: "companion.studio.pose.waiting" },
  { pose: "celebrate", labelKey: "companion.studio.pose.celebrate" },
  { pose: "failed", labelKey: "companion.studio.pose.failed" },
  { pose: "sleeping", labelKey: "companion.studio.pose.sleeping" },
];

const SHEET_STATE_KEYS: readonly {
  pose: CompanionPoseState;
  labelKey: `companion.studio.pose.${CompanionPoseState}`;
}[] = [
  { pose: "idle", labelKey: "companion.studio.pose.idle" },
  { pose: "wave", labelKey: "companion.studio.pose.wave" },
  { pose: "running", labelKey: "companion.studio.pose.running" },
  { pose: "waiting", labelKey: "companion.studio.pose.waiting" },
  { pose: "failed", labelKey: "companion.studio.pose.failed" },
  { pose: "sleeping", labelKey: "companion.studio.pose.sleeping" },
];

const CRAFT_STYLES: readonly {
  id: AgentAvatarCraftStyle | "refine";
  icon: "sparkles" | "camera" | "film";
  labelKey: string;
  descKey: string;
}[] = [
  {
    id: "refine",
    icon: "camera",
    labelKey: "companion.custom.shape.refine",
    descKey: "companion.custom.shape.refineHint",
  },
  {
    id: "layered_svg",
    icon: "sparkles",
    labelKey: "companion.custom.agent.layered",
    descKey: "companion.custom.agent.layeredDesc",
  },
  {
    id: "stickers",
    icon: "camera",
    labelKey: "companion.custom.agent.stickers",
    descKey: "companion.custom.agent.stickersDesc",
  },
  {
    id: "spritesheet",
    icon: "film",
    labelKey: "companion.custom.agent.sheet",
    descKey: "companion.custom.agent.sheetDesc",
  },
];

function buildDefaultSheetSpec(cols: number, rows: number): CompanionSpriteSheetSpec {
  if (cols === 8 && rows === 11) return LEGACY_8X11_SPRITESHEET_SPEC;
  const clampRow = (r: number) => Math.min(Math.max(0, r), Math.max(0, rows - 1));
  return {
    cols,
    rows,
    states: {
      idle: { row: clampRow(0), frames: Math.min(cols, rows === 1 ? 1 : cols), stillFrame: 0, fps: 4, loop: true },
      wave: { row: clampRow(1), frames: cols, stillFrame: 0, fps: 7, loop: false },
      running: { row: clampRow(2), frames: cols, stillFrame: 0, fps: 8, loop: true },
      waiting: { row: clampRow(3), frames: cols, stillFrame: 0, fps: 5, loop: true },
      failed: { row: clampRow(4), frames: cols, stillFrame: 0, fps: 6, loop: false },
      sleeping: { row: clampRow(5), frames: Math.min(cols, 2), stillFrame: 0, fps: 2, loop: true },
    },
  };
}

export function CustomAvatarWorkshop({
  companionId,
  companionName,
  locale,
  appearance,
  livePreview,
  previewPose,
  onSelectPose,
  onPreviewChange,
  onApplyCustomAvatar,
  onApplyParametricPatch,
  onClearCustom,
  onCraftWithCompanion,
}: CustomAvatarWorkshopProps) {
  const api = useShell();
  const hostStore = useHostStore();
  const t = useT();

  const activeCustom = appearance.customAvatar ?? null;
  const initialTab: WorkshopTab =
    activeCustom?.kind === "stickers"
      ? "stickers"
      : activeCustom?.kind === "spritesheet"
        ? "spritesheet"
        : activeCustom?.kind === "layered_svg"
          ? "pack"
          : "portrait";

  const [tab, setTab] = useState<WorkshopTab>(initialTab);
  const [frameMode, setFrameMode] = useState<CompanionAvatarFrameMode>(activeCustom?.frameMode ?? "cutout");
  const [crop, setCrop] = useState<CompanionAvatarCrop>(
    activeCustom?.crop ?? { scale: 1, offsetX: 0, offsetY: 0, mask: DEFAULT_COMPANION_AVATAR_STYLE },
  );
  const [dominantGlow, setDominantGlow] = useState<string | null>(activeCustom?.dominantGlow ?? null);
  const [showEffects, setShowEffects] = useState<boolean>(activeCustom?.showEffects ?? true);
  const [allowAccessories, setAllowAccessories] = useState<boolean>(activeCustom?.allowAccessories ?? false);
  const [saving, setSaving] = useState(false);
  const [draggingOver, setDraggingOver] = useState<string | null>(null);

  // Staged local files (with Object URLs cleaned up cleanly on unmount/replace)
  const [portraitFile, setPortraitFile] = useState<StagedSlotFile | null>(null);
  const [eyes, setEyes] = useState<PortraitEyes | undefined>(activeCustom?.pivots?.portraitEyes);
  const savedPortrait = useCompanionAvatarAssetUrls({
    companionId,
    customAvatar: tab === "portrait" && !portraitFile && activeCustom?.kind === "still" ? activeCustom : null,
    slots: ["idle"],
  });
  const portraitUrl = portraitFile?.url ?? savedPortrait.idle;
  const framing = avatarStyle({ frameMode, crop });
  const subject = useSubjectMask(tab === "portrait" ? portraitUrl : undefined, crop, eyes);
  const [tracing, setTracing] = useState(false);
  const [modelableUrl, setModelableUrl] = useState("");
  useEffect(() => {
    if (!portraitUrl || portraitFile || tab !== "portrait") return;
    let cancelled = false;
    void canModelPortrait(portraitUrl).then((ok) => {
      if (ok && !cancelled) setModelableUrl(portraitUrl);
    });
    return () => {
      cancelled = true;
    };
  }, [portraitFile, portraitUrl, tab]);
  const canPrepare =
    tab === "portrait" &&
    !portraitFile &&
    activeCustom?.kind === "still" &&
    activeCustom.slots.length === 1 &&
    activeCustom.slots[0] === "idle" &&
    subject &&
    portraitUrl === modelableUrl &&
    !preparedSubject(crop, eyes);
  const focusPending = tab === "portrait" && framing === "subject" && (!subject || tracing);
  const [sceneCrop, setSceneCrop] = useState<Pick<CompanionAvatarCrop, "scale" | "offsetX" | "offsetY"> | null>(null);
  const selectFrame = (style: Parameters<typeof avatarFrame>[0]) => {
    if (style === framing) return;
    if (style === "subject") setSceneCrop({ scale: crop.scale, offsetX: crop.offsetX, offsetY: crop.offsetY });
    const next = avatarFrame(style, crop);
    if (framing === "subject" && sceneCrop) Object.assign(next.crop, sceneCrop);
    setFrameMode(next.frameMode);
    setCrop(next.crop);
    setTracing(false);
  };
  const [stickerFiles, setStickerFiles] = useState<Partial<Record<CompanionPoseState, StagedSlotFile>>>({});
  const [sheetFile, setSheetFile] = useState<StagedSlotFile | null>(null);
  const [sheetSpec, setSheetSpec] = useState<CompanionSpriteSheetSpec>(
    activeCustom?.spriteSheet ?? buildDefaultSheetSpec(4, 2),
  );

  // Share code & Agent co-creation state
  const [shareCodeInput, setShareCodeInput] = useState("");
  const [craftStyle, setCraftStyle] = useState<AgentAvatarCraftStyle | "refine">(
    activeCustom ? "refine" : "layered_svg",
  );
  const [craftConcept, setCraftConcept] = useState("");

  const portraitInputRef = useRef<HTMLInputElement>(null);
  const sheetInputRef = useRef<HTMLInputElement>(null);
  const packInputRef = useRef<HTMLInputElement>(null);
  const stickerInputRefs = useRef<Partial<Record<CompanionPoseState, HTMLInputElement | null>>>({});
  const trackedUrlsRef = useRef<Set<string>>(new Set());

  const revokeUrl = useCallback((url: string | null | undefined) => {
    if (!url) return;
    trackedUrlsRef.current.delete(url);
    try {
      forgetPortrait(url);
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    return () => {
      for (const url of trackedUrlsRef.current) {
        try {
          forgetPortrait(url);
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
      trackedUrlsRef.current.clear();
      onPreviewChange(null);
    };
  }, [onPreviewChange]);

  const effectiveMotionStyle: CompanionAvatarMotionStyle =
    appearance.motionStyle ?? activeCustom?.motionStyle ?? "poised";

  const portraitAvatar = useMemo<CompanionCustomAvatar | null>(() => {
    if (!portraitFile && activeCustom?.kind !== "still") return null;
    const saved = portraitFile ? null : activeCustom;
    return {
      ...(saved ?? { assetId: "preview_portrait", rev: "preview", slots: ["idle"], hasThumb: false }),
      kind: "still",
      ...(portraitFile ? { label: portraitFile.name.replace(/\.[^.]+$/, "").slice(0, 64) } : {}),
      dominantGlow: dominantGlow ?? portraitFile?.dominantGlow ?? null,
      frameMode,
      crop,
      motionStyle: effectiveMotionStyle,
      showEffects,
      allowAccessories,
      pivots: { ...saved?.pivots, portraitEyes: eyes },
    };
  }, [
    activeCustom,
    allowAccessories,
    crop,
    dominantGlow,
    effectiveMotionStyle,
    eyes,
    frameMode,
    portraitFile,
    showEffects,
  ]);

  // An Agent or another device can edit an active pack while the studio
  // stays mounted. Adopt the update if the user hasn't edited this view.
  const [previousAvatar, setPreviousAvatar] = useState(activeCustom);
  const matchesSaved = (saved: CompanionCustomAvatar) =>
    saved.frameMode === frameMode &&
    saved.dominantGlow === dominantGlow &&
    saved.showEffects === showEffects &&
    saved.allowAccessories === allowAccessories &&
    saved.crop.mask === crop.mask &&
    saved.crop.scale === crop.scale &&
    saved.crop.offsetX === crop.offsetX &&
    saved.crop.offsetY === crop.offsetY &&
    (saved.crop.focus === crop.focus || JSON.stringify(saved.crop.focus) === JSON.stringify(crop.focus)) &&
    (saved.crop.outline === crop.outline || JSON.stringify(saved.crop.outline) === JSON.stringify(crop.outline)) &&
    (saved.kind !== "still" || JSON.stringify(saved.pivots?.portraitEyes) === JSON.stringify(eyes)) &&
    (saved.kind !== "spritesheet" || JSON.stringify(saved.spriteSheet) === JSON.stringify(sheetSpec));
  const changed = activeCustom ? !matchesSaved(activeCustom) : false;
  if (previousAvatar !== activeCustom) {
    const previous = previousAvatar;
    setPreviousAvatar(activeCustom);
    if (
      !portraitFile &&
      !sheetFile &&
      !Object.values(stickerFiles).some(Boolean) &&
      (!previous || previous.assetId !== activeCustom?.assetId || (!tracing && matchesSaved(previous)))
    ) {
      if (previous?.assetId !== activeCustom?.assetId) setSceneCrop(null);
      setTracing(false);
      setEyes(activeCustom?.pivots?.portraitEyes);
      setFrameMode(activeCustom?.frameMode ?? "cutout");
      setCrop(activeCustom?.crop ?? { scale: 1, offsetX: 0, offsetY: 0, mask: DEFAULT_COMPANION_AVATAR_STYLE });
      setDominantGlow(activeCustom?.dominantGlow ?? null);
      setShowEffects(activeCustom?.showEffects ?? true);
      setAllowAccessories(activeCustom?.allowAccessories ?? false);
      if (activeCustom?.spriteSheet) setSheetSpec(activeCustom.spriteSheet);
    }
  }

  // Emit live zero-latency preview to Look Studio's Hero stage whenever staged assets or framing change
  useEffect(() => {
    if (tab === "portrait" && portraitFile && portraitAvatar) {
      onPreviewChange({
        customAvatar: portraitAvatar,
        previewUrls: { idle: portraitFile.url },
      });
      return;
    }

    if (tab === "stickers") {
      const entries = Object.entries(stickerFiles).filter((e): e is [CompanionPoseState, StagedSlotFile] =>
        Boolean(e[1]),
      );
      if (entries.length > 0) {
        const previewUrls: Record<string, string> = {};
        const slots: string[] = [];
        for (const [pose, staged] of entries) {
          slots.push(pose);
          previewUrls[pose] = staged.url;
        }
        onPreviewChange({
          customAvatar: {
            assetId: "preview_stickers",
            rev: "preview",
            kind: "stickers",
            slots,
            hasThumb: false,
            dominantGlow: dominantGlow ?? stickerFiles.idle?.dominantGlow ?? entries[0]?.[1].dominantGlow ?? null,
            frameMode,
            crop,
            motionStyle: effectiveMotionStyle,
            showEffects,
            allowAccessories,
          },
          previewUrls,
        });
        return;
      }
    }

    if (tab === "spritesheet" && sheetFile) {
      onPreviewChange({
        customAvatar: {
          assetId: "preview_sheet",
          rev: "preview",
          kind: "spritesheet",
          slots: ["sheet"],
          hasThumb: false,
          dominantGlow: dominantGlow ?? sheetFile.dominantGlow,
          frameMode,
          crop,
          motionStyle: effectiveMotionStyle,
          showEffects,
          allowAccessories,
          spriteSheet: sheetSpec,
        },
        previewUrls: { sheet: sheetFile.url },
      });
      return;
    }

    // If user already has a saved Host customAvatar and adjusts framing/glow/toggles without re-uploading,
    // preview the live metadata updates immediately!
    if (activeCustom) {
      if (changed) {
        onPreviewChange({
          customAvatar: {
            ...activeCustom,
            ...(activeCustom.kind === "still" ? { pivots: { ...activeCustom.pivots, portraitEyes: eyes } } : {}),
            frameMode,
            crop,
            dominantGlow,
            motionStyle: effectiveMotionStyle,
            showEffects,
            allowAccessories,
            ...(activeCustom.kind === "spritesheet" ? { spriteSheet: sheetSpec } : {}),
          },
          previewUrls: {},
        });
        return;
      }
    }

    onPreviewChange(null);
  }, [
    activeCustom,
    allowAccessories,
    crop,
    changed,
    dominantGlow,
    effectiveMotionStyle,
    frameMode,
    onPreviewChange,
    eyes,
    portraitAvatar,
    portraitFile,
    sheetFile,
    sheetSpec,
    showEffects,
    stickerFiles,
    tab,
  ]);

  const stageImageFile = useCallback(
    async (file: File, opts?: { preserveSpriteSheet?: boolean }): Promise<StagedSlotFile | null> => {
      try {
        const { blob, probed } = await prepareAvatarSlotBlob(file, opts);
        const url = URL.createObjectURL(blob);
        trackedUrlsRef.current.add(url);
        return {
          blob,
          url,
          name: file.name,
          mime: blob.type || file.type || "image/png",
          animated: probed.animated,
          width: probed.width,
          height: probed.height,
          dominantGlow: probed.dominantGlow,
          image: probed.image,
        };
      } catch (error) {
        api.overlays.toast(t(error instanceof RangeError ? "companion.studio.uploadTooBig" : "preview.imageError"), {
          kind: "err",
        });
        return null;
      }
    },
    [api.overlays, t],
  );

  const handleImportPackFile = useCallback(
    async (file: File) => {
      if (!companionId || !hostStore.client.companion?.uploadAvatar) return;
      setSaving(true);
      try {
        const imported = await hostStore.client.companion.uploadAvatar(companionId, { pack: file, name: file.name });
        if (imported.kind === "parametric") {
          await onApplyParametricPatch({
            ...imported.parametric,
            customAvatar: null,
            customImage: null,
            customImageKind: null,
          });
          api.overlays.toast(t("companion.custom.packAppliedParam"), { kind: "ok" });
        } else {
          if (!(await onApplyCustomAvatar(imported.customAvatar))) return;
          revokeUrl(portraitFile?.url);
          setPortraitFile(null);
          setTracing(false);
          setTab(
            imported.customAvatar.kind === "still"
              ? "portrait"
              : imported.customAvatar.kind === "layered_svg"
                ? "pack"
                : imported.customAvatar.kind,
          );
          setSceneCrop(null);
          setCraftStyle("refine");
          setEyes(imported.customAvatar.pivots?.portraitEyes);
          setFrameMode(imported.customAvatar.frameMode);
          setCrop(imported.customAvatar.crop);
          setDominantGlow(imported.customAvatar.dominantGlow);
          setShowEffects(imported.customAvatar.showEffects);
          setAllowAccessories(imported.customAvatar.allowAccessories);
          api.overlays.toast(t("companion.custom.packApplied"), { kind: "ok" });
        }
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : t("companion.custom.packFailed"), { kind: "err" });
      } finally {
        setSaving(false);
      }
    },
    [
      api.overlays,
      hostStore.client.companion,
      onApplyCustomAvatar,
      onApplyParametricPatch,
      companionId,
      t,
      revokeUrl,
      portraitFile,
    ],
  );

  const handlePortraitSelect = useCallback(
    async (file: File) => {
      if (file.name.toLowerCase().endsWith(".rmcompanion") || file.name.toLowerCase().endsWith(".zip")) {
        await handleImportPackFile(file);
        return;
      }
      const staged = await stageImageFile(file);
      if (!staged) return;
      // Auto-detect legacy 8x11 sprite atlas and route smoothly to Sprite Sheet slicer!
      if (staged.width >= 768 && Math.abs(staged.width / staged.height - 1536 / 2288) < 0.02) {
        revokeUrl(sheetFile?.url);
        setSheetFile(staged);
        setSheetSpec(LEGACY_8X11_SPRITESHEET_SPEC);
        if (staged.dominantGlow) setDominantGlow(staged.dominantGlow);
        setTab("spritesheet");
        api.overlays.toast(t("companion.custom.detectedLegacyAtlas"), { kind: "ok" });
        return;
      }
      revokeUrl(portraitFile?.url);
      setSceneCrop(null);
      setPortraitFile(staged);
      setEyes(undefined);
      setTracing(false);
      setFrameMode("cutout");
      setCrop({ scale: 1, offsetX: 0, offsetY: 0, mask: DEFAULT_COMPANION_AVATAR_STYLE });
      if (staged.dominantGlow) setDominantGlow(staged.dominantGlow);
    },
    [api.overlays, handleImportPackFile, portraitFile?.url, revokeUrl, sheetFile?.url, stageImageFile, t],
  );

  const handleStickerSlotSelect = useCallback(
    async (pose: CompanionPoseState, file: File) => {
      const staged = await stageImageFile(file);
      if (!staged) return;
      setStickerFiles((prev) => {
        revokeUrl(prev[pose]?.url);
        return { ...prev, [pose]: staged };
      });
      if (pose === "idle" && staged.dominantGlow && !dominantGlow) {
        setDominantGlow(staged.dominantGlow);
      }
      onSelectPose(pose);
    },
    [dominantGlow, onSelectPose, revokeUrl, stageImageFile],
  );

  const handleSheetSelect = useCallback(
    async (file: File) => {
      const staged = await stageImageFile(file, { preserveSpriteSheet: true });
      if (!staged) return;
      revokeUrl(sheetFile?.url);
      setSheetFile(staged);
      if (staged.width >= 768 && Math.abs(staged.width / staged.height - 1536 / 2288) < 0.02) {
        setSheetSpec(LEGACY_8X11_SPRITESHEET_SPEC);
      }
      if (staged.dominantGlow) setDominantGlow(staged.dominantGlow);
    },
    [revokeUrl, sheetFile?.url, stageImageFile],
  );

  const handleSaveCustom = useCallback(async () => {
    if (!companionId || !hostStore.client.companion?.uploadAvatar || saving) return;

    const scope = hostStore.scopeForResource?.(companionId);
    // An ordinary metadata edit keeps the immutable asset ID.
    const hasStagedPortrait = tab === "portrait" && Boolean(portraitFile);
    const hasStagedStickers = tab === "stickers" && Object.values(stickerFiles).some(Boolean);
    const hasStagedSheet = tab === "spritesheet" && Boolean(sheetFile);

    if (!hasStagedPortrait && !hasStagedStickers && !hasStagedSheet) {
      if (!activeCustom) return;
      setSaving(true);
      try {
        let edited: CompanionCustomAvatar = {
          ...activeCustom,
          ...(activeCustom.kind === "still" ? { pivots: { ...activeCustom.pivots, portraitEyes: eyes } } : {}),
          frameMode,
          crop,
          dominantGlow,
          motionStyle: effectiveMotionStyle,
          showEffects,
          allowAccessories,
          ...(activeCustom.kind === "spritesheet" ? { spriteSheet: sheetSpec } : {}),
        };
        if (canPrepare && subject && portraitUrl) {
          // Reuse the current Host original. Send only the new cutout, even
          // when editing a full-size portrait through a constrained route.
          const image = new Image();
          image.src = portraitUrl;
          await image.decode();
          const prepared = await bakeSubject(image, subject, crop, eyes);
          if (prepared) {
            const { sourceThumb: _source, ...rest } = crop;
            const blob = prepared.blob;
            const { label, pivots, patLines } = edited;
            try {
              const uploaded = await hostStore.client.companion.uploadAvatar(companionId, {
                kind: "still",
                sourceAssetId: activeCustom.assetId,
                frameMode,
                ...(label ? { label } : {}),
                ...(pivots ? { pivots } : {}),
                ...(patLines ? { patLines } : {}),
                crop: { ...rest, subjectThumb: prepared.info },
                motionStyle: effectiveMotionStyle,
                dominantGlow,
                showEffects,
                allowAccessories,
                files: {
                  thumb: { data: blob, mime: blob.type, name: blob.type === "image/webp" ? "thumb.webp" : "thumb.png" },
                },
              });
              if (uploaded.kind !== "custom") return;
              edited = uploaded.customAvatar;
              const original = await fetch(portraitUrl)
                .then((r) => r.blob())
                .catch(() => null);
              if (original) warmUploadedPortrait(hostStore, companionId, edited, scope, original, blob);
            } catch (error) {
              // Older Hosts reject a thumb-only request. They can still store
              // the selection when this is an edit rather than a cache upgrade.
              if (
                !changed ||
                !(error instanceof HostRequestError && error.status === 400 && error.code === "invalid_input")
              )
                throw error;
            }
          } else if (!changed) {
            api.overlays.toast(t("preview.imageError"), { kind: "err" });
            return;
          }
        }
        const applied = await onApplyCustomAvatar(edited);
        if (applied) api.overlays.toast(t("companion.custom.saved"), { kind: "ok" });
      } catch (error) {
        api.overlays.toast(error instanceof Error ? error.message : t("preview.imageError"), { kind: "err" });
      } finally {
        setSaving(false);
      }
      return;
    }

    setSaving(true);
    try {
      const files: Record<string, { data: Blob; mime: string; name: string }> = {};
      let kind: CompanionCustomAvatar["kind"] = "still";
      let thumbSource: HTMLImageElement | null = null;
      let fallbackGlow: string | null = dominantGlow;

      if (tab === "portrait" && portraitFile) {
        kind = "still";
        files.idle = { data: portraitFile.blob, mime: portraitFile.mime, name: portraitFile.name };
        thumbSource = portraitFile.image;
        fallbackGlow = fallbackGlow ?? portraitFile.dominantGlow;
      } else if (tab === "stickers") {
        kind = "stickers";
        for (const [pose, staged] of Object.entries(stickerFiles)) {
          if (!staged) continue;
          files[pose] = { data: staged.blob, mime: staged.mime, name: staged.name };
          if (pose === "idle" || !thumbSource) {
            thumbSource = staged.image;
            fallbackGlow = fallbackGlow ?? staged.dominantGlow;
          }
        }
        if (!files.idle) {
          const first = Object.values(files)[0];
          if (first) files.idle = first;
        }
      } else if (tab === "spritesheet" && sheetFile) {
        kind = "spritesheet";
        files.sheet = { data: sheetFile.blob, mime: sheetFile.mime, name: sheetFile.name };
        fallbackGlow = fallbackGlow ?? sheetFile.dominantGlow;
      }

      const prepared =
        kind === "still" &&
        portraitFile &&
        !portraitFile.animated &&
        subject &&
        framing === "subject" &&
        /^image\/(jpeg|webp|png)$/i.test(portraitFile.mime)
          ? await bakeSubject(portraitFile.image, subject, crop, eyes)
          : null;
      const thumbBlob = prepared?.blob ?? (thumbSource ? await generateStaticAvatarThumb(thumbSource) : null);
      if (thumbBlob)
        files.thumb = {
          data: thumbBlob,
          mime: thumbBlob.type,
          name: thumbBlob.type === "image/webp" ? "thumb.webp" : "thumb.png",
        };
      // Never inherit a derivative belonging to a previously staged file.
      const { sourceThumb: _source, subjectThumb: _subject, ...framingCrop } = crop;

      const uploaded = await hostStore.client.companion.uploadAvatar(companionId, {
        kind,
        ...(kind === "still" && portraitFile ? { label: portraitFile.name.replace(/\.[^.]+$/, "").slice(0, 64) } : {}),
        frameMode,
        crop: {
          ...framingCrop,
          ...(prepared ? { subjectThumb: prepared.info } : thumbBlob ? { sourceThumb: true as const } : {}),
        },
        motionStyle: effectiveMotionStyle,
        dominantGlow: fallbackGlow,
        showEffects,
        allowAccessories,
        ...(kind === "still" && eyes ? { pivots: { portraitEyes: eyes } } : {}),
        ...(kind === "spritesheet" ? { spriteSheet: sheetSpec } : {}),
        files,
      });

      if (uploaded.kind === "custom") {
        if (prepared && portraitFile)
          warmUploadedPortrait(hostStore, companionId, uploaded.customAvatar, scope, portraitFile.blob, prepared.blob);
        if (!(await onApplyCustomAvatar(uploaded.customAvatar))) return;
        // Clear local staging now that Host holds the immutable asset
        setCrop(uploaded.customAvatar.crop);
        setCraftStyle("refine");
        if (tab === "portrait" && portraitFile) {
          setEyes(uploaded.customAvatar.pivots?.portraitEyes);
          revokeUrl(portraitFile.url);
          setPortraitFile(null);
        } else if (tab === "stickers") {
          for (const staged of Object.values(stickerFiles)) revokeUrl(staged?.url);
          setStickerFiles({});
        } else if (tab === "spritesheet" && sheetFile) {
          revokeUrl(sheetFile.url);
          setSheetFile(null);
        }
        api.overlays.toast(t("companion.custom.saved"), { kind: "ok" });
      }
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : t("companion.studio.uploadTooBig"), { kind: "err" });
    } finally {
      setSaving(false);
    }
  }, [
    activeCustom,
    allowAccessories,
    api.overlays,
    crop,
    dominantGlow,
    effectiveMotionStyle,
    frameMode,
    hostStore,
    canPrepare,
    changed,
    portraitUrl,
    onApplyCustomAvatar,
    eyes,
    companionId,
    portraitFile,
    revokeUrl,
    saving,
    sheetFile,
    sheetSpec,
    showEffects,
    subject,
    framing,
    stickerFiles,
    t,
    tab,
  ]);

  const handleExportPack = useCallback(async () => {
    if (!companionId || !hostStore.client.companion?.exportAvatar) return;
    try {
      const { blob, filename } = await hostStore.client.companion.exportAvatar(companionId);
      const ok = await saveClientFile({ blob, filename, mimeType: "application/zip" }, api.platform);
      if (ok) api.overlays.toast(t("companion.custom.exported", { file: filename }), { kind: "ok" });
    } catch {
      api.overlays.toast(t("companion.custom.exportFailed"), { kind: "err" });
    }
  }, [api.overlays, api.platform, hostStore.client.companion, companionId, t]);

  const handleCopyShareCode = useCallback(async () => {
    const code = encodeCompanionShareCode(appearance);
    const ok = await copyClientText(code, api.platform);
    api.overlays.toast(ok ? t("companion.custom.shareCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
  }, [api.overlays, api.platform, appearance, t]);

  const handleApplyShareCode = useCallback(async () => {
    const res = decodeCompanionShareCode(shareCodeInput);
    if (!res.ok) {
      api.overlays.toast(t("companion.custom.shareInvalid"), { kind: "err" });
      return;
    }
    await onApplyParametricPatch(res.patch);
    setShareCodeInput("");
    api.overlays.toast(t("companion.custom.shareApplied"), { kind: "ok" });
  }, [api.overlays, onApplyParametricPatch, shareCodeInput, t]);

  const unsavedArt = Boolean(portraitFile || sheetFile || Object.values(stickerFiles).some(Boolean));
  const refineBlocked = craftStyle === "refine" && (unsavedArt || tracing);
  const agentPrompt = useMemo(() => {
    if (craftStyle !== "refine")
      return buildAgentAvatarPrompt({
        locale,
        companionName,
        style: craftStyle,
        concept: craftConcept,
        appearance,
        frame: activeCustom ? framing : (appearance.frameStyle ?? DEFAULT_COMPANION_AVATAR_STYLE),
      });
    const flags = [
      `--frame ${activeCustom ? framing : (appearance.frameStyle ?? DEFAULT_COMPANION_AVATAR_STYLE)}`,
      `--motion ${effectiveMotionStyle}`,
    ];
    if (activeCustom) {
      flags.push(`--crop ${crop.scale},${crop.offsetX},${crop.offsetY}`, `--effects ${showEffects ? "on" : "off"}`);
      if (dominantGlow) flags.push(`--glow '${dominantGlow}'`);
      if (activeCustom.kind === "still") {
        // Saved coordinates are already available to the Agent via inspect.
        if (JSON.stringify(eyes) !== JSON.stringify(activeCustom.pivots?.portraitEyes))
          flags.push(eyes ? `--eyes ${eyes.flat().join(",")}` : "--eyes none");
        if (
          JSON.stringify(crop.outline) !== JSON.stringify(activeCustom.crop.outline) ||
          JSON.stringify(crop.focus) !== JSON.stringify(activeCustom.crop.focus)
        ) {
          if (crop.outline) flags.push(`--outline '${JSON.stringify(crop.outline)}'`);
          else flags.push(`--focus ${crop.focus?.join(",") ?? "auto"}`);
        }
      }
    }
    return [
      t("companion.custom.shape.brief", { name: companionName }),
      craftConcept.trim(),
      "ramulus companion avatar inspect --json",
      `ramulus companion avatar optimize ${flags.join(" ")} --no-apply --json`,
      "ramulus-companion-main/references/custom-avatar.md",
    ]
      .filter(Boolean)
      .join("\n");
  }, [
    locale,
    companionName,
    craftStyle,
    craftConcept,
    appearance,
    activeCustom,
    framing,
    effectiveMotionStyle,
    crop,
    eyes,
    t,
    dominantGlow,
    showEffects,
  ]);

  const canSaveCurrentTab =
    (tab === "portrait" && !focusPending && Boolean(portraitFile || activeCustom?.kind === "still")) ||
    (tab === "pack" && activeCustom?.kind === "layered_svg") ||
    (tab === "stickers" && (Object.values(stickerFiles).some(Boolean) || activeCustom?.kind === "stickers")) ||
    (tab === "spritesheet" && Boolean(sheetFile || activeCustom?.kind === "spritesheet"));

  const updateSheetState = (pose: CompanionPoseState, patch: Partial<CompanionSpriteRowSpec>) => {
    setSheetSpec((prev) => {
      const existing = prev.states[pose] ?? { row: 0, frames: 1, stillFrame: 0, fps: 6, loop: true };
      return {
        ...prev,
        states: {
          ...prev.states,
          [pose]: { ...existing, ...patch },
        },
      };
    });
    onSelectPose(pose);
  };

  const renderFramingControls = () => (
    <div className="companion-custom-controls">
      <AvatarFrames
        companionId={companionId}
        appearance={{
          ...appearance,
          customAvatar: tab === "portrait" ? portraitAvatar : (livePreview?.customAvatar ?? activeCustom),
        }}
        selected={framing}
        sceneCrop={framing === "subject" ? sceneCrop : null}
        onChange={selectFrame}
        urls={tab === "portrait" && portraitUrl ? { idle: portraitUrl } : livePreview?.previewUrls}
        disabled={saving}
      />
      {tab === "portrait" && portraitUrl && portraitAvatar ? (
        <PortraitGazeEditor
          key={portraitUrl}
          src={portraitUrl}
          eyes={eyes}
          onChange={setEyes}
          appearance={appearance}
          avatar={portraitAvatar}
          pose={previewPose}
          disabled={tracing}
        >
          {(toggle) =>
            framing === "subject" ? (
              <SubjectEditor
                key={portraitUrl}
                src={portraitUrl}
                crop={crop}
                onChange={setCrop}
                trace={tracing}
                setTrace={setTracing}
                gaze={toggle}
                fallback={() => selectFrame("blend")}
                ready={subject === undefined ? undefined : !!subject}
                preview={
                  <CompanionAvatar
                    appearance={{ ...appearance, customAvatar: portraitAvatar }}
                    previewUrls={{ idle: portraitUrl }}
                    size={138}
                    motion="hero"
                    state={previewPose}
                  />
                }
              />
            ) : (
              <div className="companion-custom-subhead">{toggle}</div>
            )
          }
        </PortraitGazeEditor>
      ) : null}
      <Disclosure
        variant="section"
        className="companion-adjustments"
        summary={
          <>
            <Icon name="sliders" cls="xs" />
            {t("companion.custom.shape.tune")}
          </>
        }
      >
        <div className="companion-crop-grid">
          <label className="companion-slider-field">
            <span>
              {t("companion.custom.scale")} <b className="num">{Math.round(crop.scale * 100)}%</b>
            </span>
            <input
              type="range"
              min={50}
              max={220}
              step={1}
              value={Math.round(crop.scale * 100)}
              onChange={(e) => setCrop((c) => ({ ...c, scale: Number(e.target.value) / 100 }))}
            />
          </label>
          <label className="companion-slider-field">
            <span>
              {t("companion.custom.offsetX")} <b className="num">{crop.offsetX}%</b>
            </span>
            <input
              type="range"
              min={-50}
              max={50}
              step={1}
              value={crop.offsetX}
              onChange={(e) => setCrop((c) => ({ ...c, offsetX: Number(e.target.value) }))}
            />
          </label>
          <label className="companion-slider-field">
            <span>
              {t("companion.custom.offsetY")} <b className="num">{crop.offsetY}%</b>
            </span>
            <input
              type="range"
              min={-50}
              max={50}
              step={1}
              value={crop.offsetY}
              onChange={(e) => setCrop((c) => ({ ...c, offsetY: Number(e.target.value) }))}
            />
          </label>
        </div>

        <div className="companion-custom-toggle-bar">
          <label className="companion-colorway-btn is-picker">
            <span
              className="companion-swatch-circle is-rainbow"
              style={dominantGlow ? { background: dominantGlow } : undefined}
            >
              <Icon name="palette" cls="xs" />
            </span>
            <span>{t("companion.custom.glowColor")}</span>
            <input type="color" value={dominantGlow ?? "#8ba79c"} onChange={(e) => setDominantGlow(e.target.value)} />
          </label>

          <button
            type="button"
            className="companion-pose-pill"
            aria-pressed={showEffects}
            onClick={() => setShowEffects((v) => !v)}
          >
            <Icon name="spark" cls="xs" />
            <span>{t("companion.custom.showEffects")}</span>
          </button>

          <button
            type="button"
            className="companion-pose-pill"
            aria-pressed={allowAccessories}
            onClick={() => setAllowAccessories((v) => !v)}
          >
            <Icon name="plus" cls="xs" />
            <span>{t("companion.custom.allowAccessories")}</span>
          </button>

          {crop.scale !== 1 || crop.offsetX !== 0 || crop.offsetY !== 0 ? (
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => setCrop({ ...crop, scale: 1, offsetX: 0, offsetY: 0 })}
            >
              <Icon name="reset" cls="xs" />
              <span>{t("companion.custom.resetCrop")}</span>
            </button>
          ) : null}
        </div>
      </Disclosure>
    </div>
  );

  const onDropFile = (zone: string, onFile: (file: File) => void) => ({
    onDragOver: (e: DragEvent) => {
      e.preventDefault();
      setDraggingOver(zone);
    },
    onDragLeave: () => setDraggingOver((cur) => (cur === zone ? null : cur)),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      setDraggingOver(null);
      const file = e.dataTransfer?.files?.[0];
      if (file) onFile(file);
    },
  });

  return (
    <div className="companion-custom-workshop">
      <div className="companion-custom-bar">
        <fieldset className="seg" aria-label={t("companion.studio.cat.custom")}>
          {(
            [
              ["portrait", t("companion.custom.tab.portrait")],
              ["stickers", t("companion.custom.tab.stickers")],
              ["spritesheet", t("companion.custom.tab.spritesheet")],
              ["pack", t("companion.custom.tab.pack")],
            ] as const
          ).map(([id, label]) => (
            <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </fieldset>

        {activeCustom || appearance.customImage ? (
          <button type="button" className="btn xs ghost" disabled={saving} onClick={() => void onClearCustom()}>
            <Icon name="reset" cls="xs" />
            <span>{t("companion.studio.clearUpload")}</span>
          </button>
        ) : null}
      </div>

      {tab === "portrait" ? (
        <div className="companion-custom-panel companion-portrait-panel">
          <div
            className={`companion-dropzone${portraitAvatar ? " has-image" : ""}${draggingOver === "portrait" ? " is-drag" : ""}`}
            {...onDropFile("portrait", (file) => void handlePortraitSelect(file))}
          >
            <input
              ref={portraitInputRef}
              type="file"
              accept="image/png,image/webp,image/gif,image/jpeg,image/svg+xml,.rmcompanion,.zip"
              hidden
              onChange={(e: ChangeEvent<HTMLInputElement>) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void handlePortraitSelect(file);
              }}
            />
            <div className="companion-dropzone-ic" aria-hidden="true">
              {portraitUrl ? <img src={portraitUrl} alt="" /> : <Icon name="camera" />}
            </div>
            <div className="companion-dropzone-copy">
              <b>
                {portraitFile?.name ||
                  portraitAvatar?.label ||
                  (portraitAvatar ? companionName : t("companion.custom.portraitTitle"))}
              </b>
              <span>
                {portraitFile
                  ? `${portraitFile.width}×${portraitFile.height}${portraitFile.animated ? ` · ${t("companion.custom.animatedBadge")}` : ""}`
                  : portraitAvatar
                    ? null
                    : t("companion.custom.portraitDesc")}
              </span>
            </div>
            <button type="button" className="btn sm" onClick={() => portraitInputRef.current?.click()}>
              <Icon name={portraitAvatar ? "camera" : "plus"} cls="xs" />
              <span>{portraitAvatar ? t("companion.custom.shape.replace") : t("companion.studio.uploadBtn")}</span>
            </button>
          </div>

          {portraitAvatar ? (
            <>
              {renderFramingControls()}

              <div className="companion-custom-actions">
                <button
                  type="button"
                  className="btn primary"
                  disabled={saving || !canSaveCurrentTab || (!portraitFile && !changed && !canPrepare)}
                  onClick={() => void handleSaveCustom()}
                >
                  {saving ? <span className="spin" /> : <Icon name="check" cls="xs" />}
                  <span>
                    {!saving && !portraitFile && !changed
                      ? canPrepare
                        ? t("companion.custom.shape.optimize")
                        : t("companion.custom.shape.applied")
                      : t("companion.custom.saveApply")}
                  </span>
                </button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      {tab === "stickers" ? (
        <div className="companion-custom-panel">
          <p className="companion-custom-hint">{t("companion.custom.stickersDesc")}</p>
          <div className="companion-sticker-grid">
            {STICKER_SLOTS.map((slot) => {
              const staged = stickerFiles[slot.pose];
              const hasSaved = activeCustom?.kind === "stickers" && activeCustom.slots.includes(slot.pose);
              const active = previewPose === slot.pose;
              return (
                <div
                  key={slot.pose}
                  className={`companion-sticker-slot${active ? " is-active" : ""}${draggingOver === `st-${slot.pose}` ? " is-drag" : ""}`}
                  {...onDropFile(`st-${slot.pose}`, (file) => void handleStickerSlotSelect(slot.pose, file))}
                >
                  <input
                    ref={(el) => {
                      stickerInputRefs.current[slot.pose] = el;
                    }}
                    type="file"
                    accept="image/png,image/webp,image/gif,image/jpeg,image/svg+xml"
                    hidden
                    onChange={(e: ChangeEvent<HTMLInputElement>) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (file) void handleStickerSlotSelect(slot.pose, file);
                    }}
                  />
                  <button
                    type="button"
                    className="companion-sticker-thumb"
                    onClick={() => {
                      onSelectPose(slot.pose);
                      stickerInputRefs.current[slot.pose]?.click();
                    }}
                  >
                    {staged ? (
                      <img src={staged.url} alt="" draggable={false} />
                    ) : (
                      <span className="companion-sticker-empty">
                        <Icon name={hasSaved ? "check" : "plus"} cls="xs" />
                      </span>
                    )}
                  </button>
                  <div className="companion-sticker-meta">
                    <b>
                      {t(slot.labelKey)}
                      {slot.required ? " *" : ""}
                    </b>
                    <span>
                      {staged
                        ? staged.animated
                          ? t("companion.custom.animatedBadge")
                          : `${staged.width}×${staged.height}`
                        : hasSaved
                          ? t("companion.custom.savedSlot")
                          : slot.required
                            ? t("companion.custom.requiredBase")
                            : t("companion.custom.fallbackIdle")}
                    </span>
                  </div>
                  {staged ? (
                    <button
                      type="button"
                      className="companion-sticker-clear"
                      aria-label={t("companion.custom.clearSlot")}
                      onClick={() => {
                        revokeUrl(staged.url);
                        setStickerFiles((prev) => {
                          const next = { ...prev };
                          delete next[slot.pose];
                          return next;
                        });
                      }}
                    >
                      <Icon name="x" cls="xs" />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>

          {renderFramingControls()}

          <div className="companion-custom-actions">
            <button
              type="button"
              className="btn primary"
              disabled={saving || !canSaveCurrentTab}
              onClick={() => void handleSaveCustom()}
            >
              {saving ? <span className="spin" /> : <Icon name="check" cls="xs" />}
              <span>{t("companion.custom.saveStickers")}</span>
            </button>
          </div>
        </div>
      ) : null}

      {tab === "spritesheet" ? (
        <div className="companion-custom-panel">
          <div
            className={`companion-dropzone${draggingOver === "sheet" ? " is-drag" : ""}`}
            {...onDropFile("sheet", (file) => void handleSheetSelect(file))}
          >
            <input
              ref={sheetInputRef}
              type="file"
              accept="image/png,image/webp,image/gif,image/svg+xml"
              hidden
              onChange={(e: ChangeEvent<HTMLInputElement>) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void handleSheetSelect(file);
              }}
            />
            <div className="companion-dropzone-ic" aria-hidden="true">
              <Icon name="film" />
            </div>
            <div className="companion-dropzone-copy">
              <b>{sheetFile ? sheetFile.name : t("companion.custom.sheetTitle")}</b>
              <span>{sheetFile ? `${sheetFile.width}×${sheetFile.height}` : t("companion.custom.sheetDesc")}</span>
            </div>
            <button type="button" className="btn sm" onClick={() => sheetInputRef.current?.click()}>
              <Icon name="plus" cls="xs" />
              <span>{t("companion.custom.uploadSheet")}</span>
            </button>
          </div>

          {renderFramingControls()}
          <div className="companion-sheet-presets">
            {(
              [
                [2, 2, "2×2"],
                [3, 2, "3×2"],
                [4, 2, "4×2"],
                [4, 4, "4×4"],
                [8, 11, "8×11"],
              ] as const
            ).map(([cols, rows, label]) => (
              <button
                key={label}
                type="button"
                className="companion-pose-pill"
                aria-pressed={sheetSpec.cols === cols && sheetSpec.rows === rows}
                onClick={() => setSheetSpec(buildDefaultSheetSpec(cols, rows))}
              >
                {label}
              </button>
            ))}
            <label className="companion-sheet-dim">
              <span>{t("companion.custom.cols")}</span>
              <input
                className="input num"
                type="number"
                min={1}
                max={32}
                value={sheetSpec.cols}
                onChange={(e) => {
                  const cols = Math.max(1, Math.min(32, Number(e.target.value) || 1));
                  setSheetSpec((prev) => buildDefaultSheetSpec(cols, prev.rows));
                }}
              />
            </label>
            <label className="companion-sheet-dim">
              <span>{t("companion.custom.rows")}</span>
              <input
                className="input num"
                type="number"
                min={1}
                max={32}
                value={sheetSpec.rows}
                onChange={(e) => {
                  const rows = Math.max(1, Math.min(32, Number(e.target.value) || 1));
                  setSheetSpec((prev) => buildDefaultSheetSpec(prev.cols, rows));
                }}
              />
            </label>
          </div>

          {sheetFile ? (
            <figure className="companion-sheet-visual" aria-label={t("companion.custom.sheetGridPreview")}>
              <img src={sheetFile.url} alt="" draggable={false} />
              <div
                className="companion-sheet-grid-overlay"
                style={
                  {
                    "--grid-cols": String(sheetSpec.cols),
                    "--grid-rows": String(sheetSpec.rows),
                  } as CSSProperties
                }
                aria-hidden="true"
              >
                {Array.from({ length: Math.min(sheetSpec.rows, 16) }, (_, rowIdx) => `row-${rowIdx}`).map(
                  (rowKey, rowIdx) => (
                    <span key={rowKey} className="companion-sheet-row-badge num">
                      R{rowIdx}
                    </span>
                  ),
                )}
              </div>
            </figure>
          ) : null}

          <div className="companion-sheet-map">
            {SHEET_STATE_KEYS.map((item) => {
              const spec = sheetSpec.states[item.pose] ?? { row: 0, frames: 1, stillFrame: 0, fps: 6, loop: true };
              return (
                <div
                  key={item.pose}
                  className={`companion-sheet-map-row${previewPose === item.pose ? " is-active" : ""}`}
                >
                  <button type="button" className="companion-sheet-pose-btn" onClick={() => onSelectPose(item.pose)}>
                    {t(item.labelKey)}
                  </button>
                  <label className="companion-sheet-mini">
                    <span>Row</span>
                    <input
                      className="input num"
                      type="number"
                      min={0}
                      max={Math.max(0, sheetSpec.rows - 1)}
                      value={spec.row}
                      onChange={(e) =>
                        updateSheetState(item.pose, {
                          row: Math.max(0, Math.min(sheetSpec.rows - 1, Number(e.target.value) || 0)),
                        })
                      }
                    />
                  </label>
                  <label className="companion-sheet-mini">
                    <span>Frames</span>
                    <input
                      className="input num"
                      type="number"
                      min={1}
                      max={sheetSpec.cols}
                      value={spec.frames}
                      onChange={(e) =>
                        updateSheetState(item.pose, {
                          frames: Math.max(1, Math.min(sheetSpec.cols, Number(e.target.value) || 1)),
                        })
                      }
                    />
                  </label>
                  <label className="companion-sheet-mini">
                    <span>FPS</span>
                    <input
                      className="input num"
                      type="number"
                      min={1}
                      max={30}
                      value={spec.fps}
                      onChange={(e) =>
                        updateSheetState(item.pose, {
                          fps: Math.max(1, Math.min(30, Number(e.target.value) || 6)),
                        })
                      }
                    />
                  </label>
                </div>
              );
            })}
          </div>

          <div className="companion-custom-actions">
            <button
              type="button"
              className="btn primary"
              disabled={saving || !canSaveCurrentTab}
              onClick={() => void handleSaveCustom()}
            >
              {saving ? <span className="spin" /> : <Icon name="check" cls="xs" />}
              <span>{t("companion.custom.saveSheet")}</span>
            </button>
          </div>
        </div>
      ) : null}

      {tab === "pack" ? (
        <div className="companion-custom-panel">
          {/* .rmcompanion Pack Import / Export */}
          <div className="companion-pack-card">
            <div className="companion-pack-head">
              <div className="companion-pack-ic" aria-hidden="true">
                <Icon name="importData" />
              </div>
              <div className="companion-pack-copy">
                <b>{t("companion.custom.packTitle")}</b>
                <span>{t("companion.custom.packDesc")}</span>
              </div>
            </div>
            <div className="companion-pack-acts">
              <input
                ref={packInputRef}
                type="file"
                accept=".rmcompanion,.zip,application/zip"
                hidden
                onChange={(e: ChangeEvent<HTMLInputElement>) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void handleImportPackFile(file);
                }}
              />
              <button type="button" className="btn sm" disabled={saving} onClick={() => packInputRef.current?.click()}>
                <Icon name="importData" cls="xs" />
                <span>{t("companion.custom.importPack")}</span>
              </button>
              <button type="button" className="btn sm ghost" disabled={saving} onClick={() => void handleExportPack()}>
                <Icon name="download" cls="xs" />
                <span>{t("companion.custom.exportPack")}</span>
              </button>
            </div>
          </div>

          {activeCustom?.kind === "layered_svg" ? (
            <>
              {renderFramingControls()}
              <div className="companion-custom-actions">
                <button type="button" className="btn primary" disabled={saving} onClick={() => void handleSaveCustom()}>
                  {t("companion.custom.saveApply")}
                </button>
              </div>
            </>
          ) : null}
          {/* Parametric Share Code */}
          <div className="companion-pack-card">
            <div className="companion-pack-head">
              <div className="companion-pack-ic" aria-hidden="true">
                <Icon name="code" />
              </div>
              <div className="companion-pack-copy">
                <b>{t("companion.custom.shareTitle")}</b>
                <span>{t("companion.custom.shareDesc")}</span>
              </div>
              <button type="button" className="btn xs" onClick={() => void handleCopyShareCode()}>
                <Icon name="copy" cls="xs" />
                <span>{t("companion.custom.copyShareCode")}</span>
              </button>
            </div>
            <div className="companion-share-row">
              <input
                className="input mono"
                value={shareCodeInput}
                placeholder="ramulus-companion:v1:..."
                onChange={(e) => setShareCodeInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && shareCodeInput.trim()) void handleApplyShareCode();
                }}
              />
              <button
                type="button"
                className="btn sm"
                disabled={!shareCodeInput.trim()}
                onClick={() => void handleApplyShareCode()}
              >
                {t("companion.custom.applyShareCode")}
              </button>
            </div>
          </div>

          {/* Agent / Companion Co-Creation Card */}
          <div className="companion-agent-craft-card">
            <div className="companion-pack-head">
              <div className="companion-pack-ic is-accent" aria-hidden="true">
                <Icon name="sparkles" />
              </div>
              <div className="companion-pack-copy">
                <b>{t("companion.custom.agentTitle")}</b>
                <span>{t("companion.custom.agentDesc")}</span>
              </div>
            </div>

            <fieldset className="companion-craft-styles" aria-label={t("companion.custom.agentTitle")}>
              {CRAFT_STYLES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="companion-frame-card"
                  aria-pressed={craftStyle === item.id}
                  onClick={() => setCraftStyle(item.id)}
                >
                  <span className="companion-craft-ic" aria-hidden="true">
                    <Icon name={item.icon} cls="sm" />
                  </span>
                  <span className="companion-frame-copy">
                    <b>{t(item.labelKey as Parameters<typeof t>[0])}</b>
                    <span>{t(item.descKey as Parameters<typeof t>[0])}</span>
                  </span>
                </button>
              ))}
            </fieldset>

            <input
              className="input"
              value={craftConcept}
              maxLength={240}
              placeholder={t("companion.custom.agentPlaceholder")}
              onChange={(e) => setCraftConcept(e.target.value)}
            />

            {refineBlocked ? (
              <p className="companion-custom-hint" role="status">
                {t("companion.custom.shape.saveFirst")}
              </p>
            ) : null}
            <div className="companion-pack-acts">
              <button
                type="button"
                disabled={refineBlocked}
                className="btn sm primary"
                onClick={() => {
                  triggerHaptic(api.platform, api.ui, "selection");
                  onCraftWithCompanion(agentPrompt);
                }}
              >
                <Icon name="comment" cls="xs" />
                <span>{t("companion.custom.agentLaunch")}</span>
              </button>
              <button
                type="button"
                className="btn sm ghost"
                disabled={refineBlocked}
                onClick={() => {
                  void copyClientText(agentPrompt, api.platform).then((ok) =>
                    api.overlays.toast(ok ? t("companion.custom.agentCopied") : t("common.copyFailed"), {
                      kind: ok ? "ok" : "err",
                    }),
                  );
                }}
              >
                <Icon name="copy" cls="xs" />
                <span>{t("companion.custom.agentCopyPrompt")}</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
