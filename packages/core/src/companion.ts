// Companion v2.0 domain contracts shared across Core, Host, Client SDK, @ramulus/companion, CLI and Workbench UI.
import { z } from "zod";
import {
  CompanionDefaultWorkspacePolicy,
  type CompanionTurnRole,
  CompanionWorkspaceAccess,
  defaultCompanionComputerScope,
} from "./agent-access.ts";
import type { ExecutorInfo } from "./agent-protocol.ts";
import { ApprovalRiskView } from "./approval.ts";
import { ComputerScope } from "./computer.ts";
import { degradeRamulusMarkup } from "./identifiers.ts";
import { ExecutorId, Id, NativeRef, PermissionMode, RuntimeModel } from "./model.ts";
import { type ModelPreferences, preferredModelSelection } from "./model-selection.ts";
import { rawExecutorKey } from "./permission-settings.ts";
import { ScheduleCadence } from "./scheduling.ts";
import { boundedNonEmptyString, boundedString, boundedTrimmedNullableString } from "./text-bounds.ts";

// ── Appearance, Persona & Library Binding ──────────────────────────────────────

export const CompanionAlertPace = z.enum(["urgent", "normal", "all"]);
export type CompanionAlertPace = z.infer<typeof CompanionAlertPace>;

export const CompanionCustomImageKind = z.enum(["still", "atlas"]);
export type CompanionCustomImageKind = z.infer<typeof CompanionCustomImageKind>;

export const CompanionPoseState = z.enum([
  "idle",
  "listening",
  "thinking",
  "running",
  "waiting",
  "celebrate",
  "wave",
  "failed",
  "sleeping",
]);
export type CompanionPoseState = z.infer<typeof CompanionPoseState>;

export const CompanionEyeStyle = z.enum(["default", "gentle", "starry", "calm"]);
export type CompanionEyeStyle = z.infer<typeof CompanionEyeStyle>;

export const CompanionAvatarMotionStyle = z.enum(["poised", "floaty", "bouncy", "still"]);
export type CompanionAvatarMotionStyle = z.infer<typeof CompanionAvatarMotionStyle>;

export const CompanionAvatarFrameMode = z.enum(["cutout", "medallion", "squircle"]);
export type CompanionAvatarFrameMode = z.infer<typeof CompanionAvatarFrameMode>;

export const CompanionCustomAvatarKind = z.enum(["still", "stickers", "spritesheet", "layered_svg"]);
export type CompanionCustomAvatarKind = z.infer<typeof CompanionCustomAvatarKind>;

/** The original v1 frameMode remains readable by clients predating masks. */
export const CompanionAvatarStyle = z.enum(["circle", "square", "blend", "subject", "original"]);
export type CompanionAvatarStyle = z.infer<typeof CompanionAvatarStyle>;

export const DEFAULT_COMPANION_AVATAR_STYLE = "subject" as const;

const PortraitPoint = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]);
export const CompanionAvatarCrop = z.object({
  mask: z.enum(["blend", "subject"]).optional(),
  /** Normalized, uncropped image coordinates. A manual contour wins over the seed. */
  focus: PortraitPoint.optional(),
  outline: z
    .array(PortraitPoint)
    .min(3)
    .max(128)
    .refine((points) => {
      const area = points.reduce((sum, [x, y], i) => {
        const next = points[(i + 1) % points.length];
        return next ? sum + x * next[1] - y * next[0] : sum;
      }, 0);
      return Math.abs(area) > 0.001;
    }, "Select a non-empty subject")
    .optional(),
  /** New thumbnails retain the source aspect ratio and can be reframed. */
  sourceThumb: z.literal(true).optional(),
  /** Optional transparent, centered rendition in the v1 thumb slot. The original
   * remains in idle. Rect maps the original into the unit preview square. */
  subjectThumb: z
    .object({
      version: z.literal(1),
      selection: z.string().regex(/^[0-9a-f]{8}$/),
      rect: z.tuple([
        z.number().min(-4).max(1),
        z.number().min(-4).max(1),
        z.number().positive().max(4),
        z.number().positive().max(4),
      ]),
    })
    .optional(),
  scale: z.number().min(0.5).max(2.2).default(1),
  offsetX: z.number().min(-50).max(50).default(0),
  offsetY: z.number().min(-50).max(50).default(0),
});
export type CompanionAvatarCrop = z.infer<typeof CompanionAvatarCrop>;

export const CompanionSpriteRowSpec = z.object({
  row: z.number().int().min(0).max(31),
  frames: z.number().int().min(1).max(32),
  stillFrame: z.number().int().min(0).max(31).default(0),
  fps: z.number().min(1).max(30).default(8),
  loop: z.boolean().default(true),
});
export type CompanionSpriteRowSpec = z.infer<typeof CompanionSpriteRowSpec>;

export const CompanionSpriteSheetSpec = z.object({
  cols: z.number().int().min(1).max(32),
  rows: z.number().int().min(1).max(32),
  states: z.record(z.string().min(1).max(32), CompanionSpriteRowSpec),
});
export type CompanionSpriteSheetSpec = z.infer<typeof CompanionSpriteSheetSpec>;

const PivotPair = z.tuple([z.number().min(0).max(192), z.number().min(0).max(208)]);

export const CompanionLayeredSvgPivots = z.object({
  /** Pupil centers in the uncropped still image, normalized independently by width and height. */
  portraitEyes: z.tuple([PortraitPoint, PortraitPoint]).optional(),
  head: PivotPair.optional(),
  ears: PivotPair.optional(),
  tail: PivotPair.optional(),
  eyes: PivotPair.optional(),
});
export type CompanionLayeredSvgPivots = z.infer<typeof CompanionLayeredSvgPivots>;

const HEX_COLOR = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const CompanionCustomAvatar = z.object({
  assetId: Id,
  rev: z.string().min(1).max(64),
  kind: CompanionCustomAvatarKind,
  label: z.string().trim().max(64).optional(),
  /** Available asset slot keys stored under assetId (pose keys, "sheet", or layered SVG layer keys). */
  slots: z.array(z.string().regex(/^[a-z0-9_-]{1,32}$/)).max(24),
  /** Whether a compact static thumbnail (`thumb`) exists for small chrome surfaces. */
  hasThumb: z.boolean().default(true),
  /** Dominant hex color (#rrggbb) used for stage aura, work dots, and status tinting. */
  dominantGlow: HEX_COLOR.nullable().default(null),
  frameMode: CompanionAvatarFrameMode.default("cutout"),
  crop: CompanionAvatarCrop.default({ scale: 1, offsetX: 0, offsetY: 0 }),
  motionStyle: CompanionAvatarMotionStyle.default("poised"),
  showEffects: z.boolean().default(true),
  allowAccessories: z.boolean().default(false),
  spriteSheet: CompanionSpriteSheetSpec.optional(),
  pivots: CompanionLayeredSvgPivots.optional(),
  patLines: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
});
export type CompanionCustomAvatar = z.infer<typeof CompanionCustomAvatar>;

/** Declarative `.rmcompanion` avatar pack manifest shared across Host, CLI, and Workbench UI. */
export const CompanionAvatarPackManifest = z.object({
  version: z.literal(1).default(1),
  kind: z.union([CompanionCustomAvatarKind, z.literal("parametric")]),
  label: z.string().trim().max(64).optional(),
  frameMode: CompanionAvatarFrameMode.default("cutout"),
  crop: CompanionAvatarCrop.default({ scale: 1, offsetX: 0, offsetY: 0 }),
  motionStyle: CompanionAvatarMotionStyle.default("poised"),
  dominantGlow: HEX_COLOR.nullable().default(null),
  showEffects: z.boolean().default(true),
  allowAccessories: z.boolean().default(false),
  spriteSheet: CompanionSpriteSheetSpec.optional(),
  pivots: CompanionLayeredSvgPivots.optional(),
  patLines: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
  /** Map of slot key (e.g. `idle`, `wave`, `sheet`, `body`, `thumb`) to relative filename inside the pack. */
  files: z.record(z.string().regex(/^[a-z0-9_-]{1,32}$/), z.string().min(1).max(120)).default({}),
  /** Present when exporting/sharing a built-in parametric look as `.rmcompanion`. */
  parametric: z
    .object({
      speciesId: z.string().min(1).max(64),
      colorwayId: z.string().min(1).max(64),
      accessoryId: z.string().min(1).max(64).default("none"),
      accessoryIds: z.array(z.string().min(1).max(64)).max(4).optional(),
      customCoatColor: HEX_COLOR.nullable().default(null),
      customAccentColor: HEX_COLOR.nullable().optional(),
      customEyeColor: HEX_COLOR.nullable().optional(),
      frameStyle: CompanionAvatarStyle.optional(),
      eyeStyle: CompanionEyeStyle.optional(),
      motionStyle: CompanionAvatarMotionStyle.optional(),
    })
    .optional(),
});
export type CompanionAvatarPackManifest = z.infer<typeof CompanionAvatarPackManifest>;

export const CompanionBackdropPreset = z.enum([
  "none",
  "paper_dots",
  "warm_linen",
  "mist_aurora",
  "dusk_silk",
  "botanical_wash",
  "custom",
]);
export type CompanionBackdropPreset = z.infer<typeof CompanionBackdropPreset>;

export const CompanionAppearance = z.object({
  speciesId: z.string().min(1).max(64),
  colorwayId: z.string().min(1).max(64),
  accessoryId: z.string().min(1).max(64),
  /** Optional multi-slot stackable accessories (up to 4: head, eyes, neck, charm). */
  accessoryIds: z.array(z.string().min(1).max(64)).max(4).optional(),
  /** Optional hex color tint override (#rrggbb) applied to the layered SVG coat. */
  customCoatColor: HEX_COLOR.nullable(),
  /** Optional hex color override (#rrggbb) applied to accent markings (tail tip, brows, scarf accents). */
  customAccentColor: HEX_COLOR.nullable().optional(),
  /** Optional hex color override (#rrggbb) applied to eye ink. */
  customEyeColor: HEX_COLOR.nullable().optional(),
  /** Presentation for presets and legacy inline portraits. */
  frameStyle: CompanionAvatarStyle.optional(),
  /** Optional facial eye expression style for built-in layered puppets. */
  eyeStyle: CompanionEyeStyle.optional(),
  /** Motion temperament for living figurine physics (defaults to poised ceramic rhythm). */
  motionStyle: CompanionAvatarMotionStyle.optional(),
  /** Lightweight reference to Host-stored custom avatar asset pack (preferred over inline customImage). */
  customAvatar: CompanionCustomAvatar.nullable().optional(),
  /** Legacy inline data URL for user-uploaded custom portrait or 8x11 sprite atlas. */
  customImage: z.string().max(800_000).nullable(),
  customImageKind: CompanionCustomImageKind.nullable(),
  /** Optional per-Companion chat backdrop preset (`"custom"` uses device-local IndexedDB wallpaper). */
  backdropPreset: CompanionBackdropPreset.optional(),
});
export type CompanionAppearance = z.infer<typeof CompanionAppearance>;

export const DEFAULT_COMPANION_APPEARANCE: CompanionAppearance = {
  speciesId: "ramulus",
  colorwayId: "alabaster",
  accessoryId: "none",
  customCoatColor: null,
  customImage: null,
  customImageKind: null,
};

export const CompanionPersona = z.object({
  name: z.string().trim().min(1).max(40),
  tone: z.string().trim().max(120),
  greeting: z.string().trim().max(400),
  rules: z.array(z.string().trim().min(1).max(300)).max(32),
});
export type CompanionPersona = z.infer<typeof CompanionPersona>;

export const DEFAULT_COMPANION_PERSONA: CompanionPersona = {
  name: "Ramulus",
  tone: "简短、温和",
  greeting: "嗨，我是 Ramulus。有什么想做的，直接告诉我就行。",
  rules: [
    "你是日常伙伴——说话简短、温和，不确定时先问。",
    "涉及花钱、发消息、删文件，先问我。",
    "多步的事开成事项，汇报回到主对话。",
    "想长期记住的事，按主题记成笔记。",
  ],
};

/** Library binding override (references LibraryCatalogService entryId; zero circular dep with agent-access.ts). */
export const CompanionLibraryBinding = z.object({
  entryId: Id,
  mode: z.enum(["enable", "disable"]),
  pinnedRevision: z.number().int().positive().nullable().default(null),
});
export type CompanionLibraryBinding = z.infer<typeof CompanionLibraryBinding>;

/**
 * Companion Library entries are mounted continuously by default.
 *
 * Bindings remain as a compact compatibility layer for explicit exceptions.
 * A `disable` binding is the only value that removes an entry from the
 * default mount. An `enable` binding is still accepted for older clients and
 * for preserving pinned revisions.
 */
export function resolveCompanionLibraryBindingMode(
  hostBindings: readonly CompanionLibraryBinding[],
  companionBindings: readonly CompanionLibraryBinding[],
  entryId: string,
): CompanionLibraryBinding["mode"] | null {
  const own = companionBindings.findLast((binding) => binding.entryId === entryId);
  if (own) return own.mode;
  const shared = hostBindings.findLast((binding) => binding.entryId === entryId);
  return shared?.mode ?? null;
}

export function isCompanionLibraryEntryEnabled(
  hostBindings: readonly CompanionLibraryBinding[],
  companionBindings: readonly CompanionLibraryBinding[],
  entryId: string,
): boolean {
  return resolveCompanionLibraryBindingMode(hostBindings, companionBindings, entryId) !== "disable";
}

// ── Addressing, Defaults & Per-Companion Configuration ───────────────────────────────

export const CompanionRef = z.object({
  hostId: Id,
  dataEpoch: Id,
  companionId: Id,
});
export type CompanionRef = z.infer<typeof CompanionRef>;

/**
 * Virtual workspace ID prefix for addressing a Companion's `<companionDir>` through the shared
 * Workbench file system endpoints & UI (`FilesPanel`, `FileView`, `file-sessions`).
 * Uses an underscore (no colon) so `file:<ws>:<path>` tab keys split unambiguously and
 * multi-Host `<source>~<encoded>` scoping routes transparently.
 */
export const COMPANION_FS_WORKSPACE_PREFIX = "companionfs_";

export function companionFsWorkspaceId(companionId: string): string {
  const tilde = companionId.indexOf("~");
  if (tilde > 0) {
    const scope = companionId.slice(0, tilde + 1);
    const tail = companionId.slice(tilde + 1);
    return tail.startsWith(COMPANION_FS_WORKSPACE_PREFIX)
      ? companionId
      : `${scope}${COMPANION_FS_WORKSPACE_PREFIX}${tail}`;
  }
  return companionId.startsWith(COMPANION_FS_WORKSPACE_PREFIX)
    ? companionId
    : `${COMPANION_FS_WORKSPACE_PREFIX}${companionId}`;
}

export function parseCompanionFsWorkspaceId(workspaceId: string): string | null {
  if (!workspaceId) return null;
  const tilde = workspaceId.indexOf("~");
  if (tilde > 0) {
    const scope = workspaceId.slice(0, tilde + 1);
    const tail = workspaceId.slice(tilde + 1);
    if (!tail.startsWith(COMPANION_FS_WORKSPACE_PREFIX)) return null;
    const rest = tail.slice(COMPANION_FS_WORKSPACE_PREFIX.length);
    return rest ? `${scope}${rest}` : null;
  }
  if (!workspaceId.startsWith(COMPANION_FS_WORKSPACE_PREFIX)) return null;
  const rest = workspaceId.slice(COMPANION_FS_WORKSPACE_PREFIX.length);
  return rest || null;
}

export function isCompanionFsWorkspaceId(workspaceId: string | null | undefined): boolean {
  return Boolean(workspaceId && parseCompanionFsWorkspaceId(workspaceId) !== null);
}

export const CompanionExecutorSpec = z.object({
  mode: z.enum(["inherit", "override"]),
  executor: ExecutorId.nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  fast: z.boolean().optional(),
});
export type CompanionExecutorSpec = z.infer<typeof CompanionExecutorSpec>;

export const DEFAULT_COMPANION_EXECUTOR_SPEC: CompanionExecutorSpec = {
  mode: "inherit",
  executor: null,
  model: null,
  effort: null,
};

export const HostCompanionQuietHours = z.object({
  enabled: z.boolean().default(true),
  start: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .default("23:00"),
  end: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .default("08:00"),
  timeZone: z.string().min(1).default("UTC"),
});
export type HostCompanionQuietHours = z.infer<typeof HostCompanionQuietHours>;

export const HostCompanionVoiceDefaults = z.object({
  sttEnabled: z.boolean().default(true),
  ttsEnabled: z.boolean().default(false),
  autoReadReplies: z.boolean().default(false),
  defaultVoiceId: z.string().nullable().default(null),
});
export type HostCompanionVoiceDefaults = z.infer<typeof HostCompanionVoiceDefaults>;

/** Applied at first setup. Older defaults without a permission field still decode as Ask. */
export const DEFAULT_COMPANION_PERMISSION_MODE = "full" as const;

export const HostCompanionDefaults = z.object({
  hostId: Id,
  mainExecutor: ExecutorId.nullable().default(null),
  mainModel: z.string().nullable().default(null),
  mainEffort: z.string().nullable().default(null),
  mainFast: z.boolean().nullable().optional(),
  workerExecutor: ExecutorId.nullable().default(null),
  workerModel: z.string().nullable().default(null),
  workerEffort: z.string().nullable().default(null),
  workerFast: z.boolean().nullable().optional(),
  permissionMode: PermissionMode.default("full"),
  defaultWorkspacePolicy: CompanionDefaultWorkspacePolicy.default("all_workspaces"),
  quietHours: HostCompanionQuietHours.prefault({}),
  defaultPace: CompanionAlertPace.default("normal"),
  maxConcurrentWorkersPerCompanion: z.number().int().min(1).max(8).default(3),
  maxHostCompanionSlots: z.number().int().min(2).max(16).default(6),
  reservedForegroundSlots: z.number().int().min(1).max(4).default(1),
  idleCloseMs: z.number().int().min(10_000).max(3_600_000).default(300_000),
  allowCrossHostDelegation: z.boolean().default(true),
  allowRelayWebhooks: z.boolean().default(true),
  autoMemoryExtract: z.boolean().default(true),
  autoMemoryEveryNTurns: z.number().int().min(2).max(50).default(6),
  voice: HostCompanionVoiceDefaults.prefault({}),
  libraryBindings: z.array(CompanionLibraryBinding).max(200).default([]),
  updatedAt: z.number().int().nonnegative(),
});
export type HostCompanionDefaults = z.infer<typeof HostCompanionDefaults>;

/** Changing the target must not carry a tier or speed from a different model. */
export function patchCompanionExecutor(
  current: CompanionExecutorSpec,
  patch?: CompanionConfigurePatch["mainExec"],
): CompanionExecutorSpec {
  if (!patch) return current;
  const executor = patch.executor === undefined ? current.executor : patch.executor;
  const model = patch.model === undefined ? (executor === current.executor ? current.model : null) : patch.model;
  const same = executor === current.executor && model === current.model && current.mode === "override";
  const fast = patch.fast ?? (same ? current.fast : undefined);
  return {
    mode: patch.mode ?? current.mode,
    executor,
    model,
    effort: patch.effort === undefined ? (same ? current.effort : null) : patch.effort,
    ...(fast !== undefined ? { fast } : {}),
  };
}

type Selection = Omit<CompanionExecutorSpec, "mode">;

function applyExecutorSpec(base: Selection, spec?: CompanionExecutorSpec): Selection {
  if (spec?.mode !== "override") return base;
  const executorChanged = spec.executor !== null && spec.executor !== base.executor;
  const modelChanged = executorChanged || (spec.model !== null && spec.model !== base.model);
  return {
    executor: spec.executor ?? base.executor,
    model: spec.model ?? (executorChanged ? null : base.model),
    effort: spec.effort ?? (modelChanged ? null : base.effort),
    fast: spec.fast ?? (modelChanged ? undefined : base.fast),
  };
}

/** Host dispatch and UI previews share the same role, override and pinned-model resolution. */
export function companionExecutorSettings(
  defaults: HostCompanionDefaults | null,
  companion: Pick<CompanionInstanceConfig, "mainExec" | "workerExec"> | null,
  role: CompanionTurnRole,
  context?: {
    executors: readonly ExecutorInfo[];
    preferences?: ModelPreferences | null;
    override?: Partial<Selection>;
  },
) {
  const main: Selection = {
    executor: defaults?.mainExecutor ?? null,
    model: defaults?.mainModel ?? null,
    effort: defaults?.mainEffort ?? null,
    fast: defaults?.mainFast ?? undefined,
  };
  const worker = role === "worker";
  const base = worker
    ? {
        executor: defaults?.workerExecutor ?? main.executor,
        model: defaults?.workerModel ?? (defaults?.workerExecutor ? null : main.model),
        fast: defaults?.workerFast ?? (defaults?.workerExecutor || defaults?.workerModel ? undefined : main.fast),
        effort: defaults?.workerEffort ?? (defaults?.workerExecutor || defaults?.workerModel ? null : main.effort),
      }
    : main;
  let resolved = applyExecutorSpec(base, companion?.mainExec);
  if (worker) resolved = applyExecutorSpec(resolved, companion?.workerExec);
  if (context?.override) {
    resolved = applyExecutorSpec(resolved, {
      ...DEFAULT_COMPANION_EXECUTOR_SPEC,
      ...context.override,
      mode: "override",
    });
  }
  if (!context) return { ...resolved, fast: resolved.fast ?? false };

  const find = (id: string) => context.executors.find((e) => rawExecutorKey(e.id) === id);
  if (resolved.executor === "ramulus" && !find("ramulus")) {
    resolved = { executor: null, model: null, effort: null };
  }
  const exec = resolved.executor ? find(resolved.executor) : defaultCompanionExecutor(context.executors);
  const executor = resolved.executor ?? rawExecutorKey(exec?.id);
  // Only explicit pins are shared with long-running Companions. Recent drafts on
  // unrelated workspaces must not reroute a chat, scheduled task, or worker.
  const pin =
    !resolved.model && context.preferences
      ? preferredModelSelection({ ...context.preferences, memoryMode: "off" }, exec)
      : null;
  return {
    executor,
    model: resolved.model ?? pin?.model ?? null,
    effort: resolved.effort ?? pin?.effort ?? null,
    fast: resolved.fast ?? pin?.fast ?? false,
  };
}

export function defaultCompanionExecutor(executors: readonly ExecutorInfo[]) {
  const ready = (e: ExecutorInfo) => e.readiness.status === "ready" || e.readiness.status === "partial";
  return (
    executors.find((e) => e.kind === "external" && ready(e)) ??
    executors.find(ready) ??
    executors.find((e) => e.kind === "external") ??
    executors[0]
  );
}

export const HostCompanionDefaultsPatch = z.object({
  mainExecutor: ExecutorId.nullable().optional(),
  mainModel: z.string().nullable().optional(),
  mainEffort: z.string().nullable().optional(),
  mainFast: z.boolean().nullable().optional(),
  workerExecutor: ExecutorId.nullable().optional(),
  workerModel: z.string().nullable().optional(),
  workerEffort: z.string().nullable().optional(),
  workerFast: z.boolean().nullable().optional(),
  permissionMode: PermissionMode.optional(),
  defaultWorkspacePolicy: CompanionDefaultWorkspacePolicy.optional(),
  quietHours: HostCompanionQuietHours.partial().optional(),
  defaultPace: CompanionAlertPace.optional(),
  maxConcurrentWorkersPerCompanion: z.number().int().min(1).max(8).optional(),
  maxHostCompanionSlots: z.number().int().min(2).max(16).optional(),
  reservedForegroundSlots: z.number().int().min(1).max(4).optional(),
  idleCloseMs: z.number().int().min(10_000).max(3_600_000).optional(),
  allowCrossHostDelegation: z.boolean().optional(),
  allowRelayWebhooks: z.boolean().optional(),
  autoMemoryExtract: z.boolean().optional(),
  autoMemoryEveryNTurns: z.number().int().min(2).max(50).optional(),
  voice: HostCompanionVoiceDefaults.partial().optional(),
  libraryBindings: z.array(CompanionLibraryBinding).max(200).optional(),
});
export type HostCompanionDefaultsPatch = z.infer<typeof HostCompanionDefaultsPatch>;

/** A null Fast setting follows the pin. An explicit false disables it for that role. */
export function patchCompanionRoleDefaults(current: HostCompanionDefaults, patch: HostCompanionDefaultsPatch) {
  const role = (prefix: "main" | "worker") => {
    const executor = patch[`${prefix}Executor`];
    const model = patch[`${prefix}Model`];
    const effort = patch[`${prefix}Effort`];
    const fast = patch[`${prefix}Fast`];
    const oldExecutor = current[`${prefix}Executor`];
    const oldModel = current[`${prefix}Model`];
    const changedExecutor = executor !== undefined && executor !== oldExecutor;
    const changedModel = changedExecutor || (model !== undefined && model !== oldModel);
    return {
      executor: executor === undefined ? oldExecutor : executor,
      model: model === undefined ? (changedExecutor ? null : oldModel) : model,
      effort: effort === undefined ? (changedModel ? null : current[`${prefix}Effort`]) : effort,
      fast: fast === undefined ? (changedModel ? null : current[`${prefix}Fast`]) : fast,
    };
  };
  const main = role("main");
  const worker = role("worker");
  return {
    mainExecutor: main.executor,
    mainModel: main.model,
    mainEffort: main.effort,
    mainFast: main.fast,
    workerExecutor: worker.executor,
    workerModel: worker.model,
    workerEffort: worker.effort,
    workerFast: worker.fast,
  };
}

export function createDefaultHostCompanionDefaults(hostId: string, now = Date.now()): HostCompanionDefaults {
  return HostCompanionDefaults.parse({
    hostId,
    updatedAt: now,
  });
}

/** Explicit per-Project/Workspace access override for a Companion. */
export const CompanionWorkspaceGrant = z.object({
  scopeKind: z.enum(["project", "workspace"]),
  scopeId: Id,
  access: CompanionWorkspaceAccess,
  grantedAt: z.number().int(),
  grantedBy: z.string().min(1),
});
export type CompanionWorkspaceGrant = z.infer<typeof CompanionWorkspaceGrant>;

export const CompanionStatus = z.enum(["creating", "active", "paused", "workspace_unavailable", "archived"]);
export type CompanionStatus = z.infer<typeof CompanionStatus>;

export const CompanionNativeSessionState = z.enum(["dormant", "starting", "live", "idle_closing", "unknown"]);
export type CompanionNativeSessionState = z.infer<typeof CompanionNativeSessionState>;

export const CompanionVoiceOverride = z.object({
  voiceId: z.string().nullable().default(null),
  autoRead: z.enum(["inherit", "on", "off"]).default("inherit"),
});
export type CompanionVoiceOverride = z.infer<typeof CompanionVoiceOverride>;

export const CompanionInstanceConfig = z.object({
  companionId: Id,
  hostId: Id,
  dataEpoch: Id,
  slug: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(64),
  isPrimary: z.boolean(),
  /** User-pinned (starred) Companion shown in the pinned quick-access section alongside Primary. */
  pinned: z.boolean().default(false),
  configured: z.boolean().optional(),
  status: CompanionStatus,
  workspacePath: z.string().min(1).max(4096),
  isCustomDirectory: z.boolean(),
  workspaceUnavailableReason: z.string().nullable().default(null),
  /** Hard structural revision (AGENTS.md, SOUL.md, triggers, skills, executor/permissions) — resets warm sessions. */
  runtimeRevision: z.string().nullable().default(null),
  /** Soft memory revision (MEMORY.md + memory/*.md) — NEVER resets warm sessions or nativeRef. */
  memoryRevision: z.string().nullable().default(null),
  appearance: CompanionAppearance,
  persona: CompanionPersona,
  mainExec: CompanionExecutorSpec,
  workerExec: CompanionExecutorSpec,
  permissionMode: PermissionMode.nullable().default(null),
  quiet: z.boolean().default(false),
  paceOverride: CompanionAlertPace.nullable().default(null),
  quietHoursOverride: z.enum(["inherit", "on", "off"]).default("inherit"),
  workspaceGrants: z.array(CompanionWorkspaceGrant).max(128).default([]),
  libraryBindings: z.array(CompanionLibraryBinding).max(200).default([]),
  computerScope: ComputerScope.nullable().default(null),
  voiceOverride: CompanionVoiceOverride.optional(),
  nativeSessionState: CompanionNativeSessionState.default("dormant"),
  /** Persisted native executor session handle for cross-idle and cross-restart resume. */
  nativeRef: NativeRef.nullable().default(null),
  /** Fingerprint of executor/model/permission/MCP config used to start `nativeRef`. */
  nativeSessionConfigHash: z.string().nullable().default(null),
  /** Highest public Companion message sequence marked read by the user. */
  lastReadSeq: z.number().int().nonnegative().default(0),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type CompanionInstanceConfig = z.infer<typeof CompanionInstanceConfig>;

export const CompanionConfigurePatch = z.object({
  configured: z.boolean().optional(),
  pinned: z.boolean().optional(),
  appearance: CompanionAppearance.partial().optional(),
  persona: CompanionPersona.partial().optional(),
  mainExec: CompanionExecutorSpec.partial().optional(),
  workerExec: CompanionExecutorSpec.partial().optional(),
  permissionMode: PermissionMode.nullable().optional(),
  quiet: z.boolean().optional(),
  paceOverride: CompanionAlertPace.nullable().optional(),
  quietHoursOverride: z.enum(["inherit", "on", "off"]).optional(),
  libraryBindings: z.array(CompanionLibraryBinding).max(200).optional(),
  computerScope: ComputerScope.nullable().optional(),
  voiceOverride: CompanionVoiceOverride.partial().optional(),
});
export type CompanionConfigurePatch = z.infer<typeof CompanionConfigurePatch>;

/** One-line preview of the latest public conversation message, shown in Companion lists. */
export const CompanionMessagePreview = z.object({
  role: z.enum(["user", "companion"]),
  text: boundedString(160),
  /** Name of the first artifact when the message carries no text of its own. */
  attachment: boundedTrimmedNullableString(160),
  createdAt: z.number().int(),
});
export type CompanionMessagePreview = z.infer<typeof CompanionMessagePreview>;

/** Lightweight Snapshot summary (slim payload). */
export const CompanionSummary = z.object({
  companionId: Id,
  hostId: Id,
  dataEpoch: Id,
  slug: z.string(),
  name: z.string(),
  isPrimary: z.boolean(),
  pinned: z.boolean().default(false),
  configured: z.boolean().optional(),
  status: CompanionStatus,
  nativeSessionState: CompanionNativeSessionState,
  hasNativeSession: z.boolean().default(false),
  lastReadSeq: z.number().int().nonnegative().default(0),
  appearance: CompanionAppearance,
  workspacePath: z.string(),
  isCustomDirectory: z.boolean(),
  workspaceUnavailableReason: z.string().nullable(),
  runtimeRevision: z.string().nullable(),
  memoryRevision: z.string().nullable().default(null),
  activeWorkerCount: z.number().int().nonnegative(),
  activeDelegationCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  blockingCount: z.number().int().nonnegative(),
  latestActivityAt: z.number().int().nullable(),
  latestMessage: CompanionMessagePreview.nullable().default(null),
  updatedAt: z.number().int(),
});
export type CompanionSummary = z.infer<typeof CompanionSummary>;

export function toCompanionSummary(
  config: CompanionInstanceConfig,
  counts: {
    activeWorkerCount?: number;
    activeDelegationCount?: number;
    unreadCount?: number;
    blockingCount?: number;
    latestActivityAt?: number | null;
    latestMessage?: CompanionMessagePreview | null;
  } = {},
): CompanionSummary {
  return {
    companionId: config.companionId,
    hostId: config.hostId,
    dataEpoch: config.dataEpoch,
    slug: config.slug,
    name: config.persona.name,
    isPrimary: config.isPrimary,
    pinned: config.pinned ?? false,
    ...(typeof config.configured === "boolean" ? { configured: config.configured } : {}),
    status: config.status,
    nativeSessionState: config.nativeSessionState,
    hasNativeSession: Boolean(config.nativeRef),
    lastReadSeq: config.lastReadSeq ?? 0,
    appearance: config.appearance,
    workspacePath: config.workspacePath,
    isCustomDirectory: config.isCustomDirectory,
    workspaceUnavailableReason: config.workspaceUnavailableReason,
    runtimeRevision: config.runtimeRevision,
    memoryRevision: config.memoryRevision,
    activeWorkerCount: counts.activeWorkerCount ?? 0,
    activeDelegationCount: counts.activeDelegationCount ?? 0,
    unreadCount: counts.unreadCount ?? 0,
    blockingCount: counts.blockingCount ?? 0,
    latestActivityAt: counts.latestActivityAt ?? null,
    latestMessage: counts.latestMessage ?? null,
    updatedAt: config.updatedAt,
  };
}

export function createDefaultCompanionInstanceConfig(input: {
  companionId: string;
  hostId: string;
  dataEpoch: string;
  workspacePath: string;
  slug?: string;
  isPrimary?: boolean;
  pinned?: boolean;
  configured?: boolean;
  isCustomDirectory?: boolean;
  now?: number;
}): CompanionInstanceConfig {
  const now = input.now ?? Date.now();
  return {
    companionId: input.companionId,
    hostId: input.hostId,
    dataEpoch: input.dataEpoch,
    slug: input.slug ?? "ramulus",
    isPrimary: input.isPrimary ?? true,
    pinned: input.pinned ?? false,
    ...(typeof input.configured === "boolean" ? { configured: input.configured } : {}),
    status: "active",
    workspacePath: input.workspacePath,
    isCustomDirectory: input.isCustomDirectory ?? false,
    workspaceUnavailableReason: null,
    runtimeRevision: null,
    memoryRevision: null,
    appearance: { ...DEFAULT_COMPANION_APPEARANCE },
    persona: { ...DEFAULT_COMPANION_PERSONA, rules: [...DEFAULT_COMPANION_PERSONA.rules] },
    mainExec: { ...DEFAULT_COMPANION_EXECUTOR_SPEC },
    workerExec: { ...DEFAULT_COMPANION_EXECUTOR_SPEC },
    permissionMode: null,
    quiet: false,
    paceOverride: null,
    quietHoursOverride: "inherit",
    workspaceGrants: [],
    libraryBindings: [],
    computerScope: defaultCompanionComputerScope(),
    nativeSessionState: "dormant",
    nativeRef: null,
    nativeSessionConfigHash: null,
    lastReadSeq: 0,
    createdAt: now,
    updatedAt: now,
  };
}

// ── Dual-Plane Messaging, Artifacts, Turns, Workers, Delegations & Matters ────

export const CompanionMessageIntent = z.enum(["progress", "answer", "question", "alert", "digest"]);
export type CompanionMessageIntent = z.infer<typeof CompanionMessageIntent>;

export const CompanionPublicDelivery = z.enum(["published", "fallback_published", "silenced", "missing"]);
export type CompanionPublicDelivery = z.infer<typeof CompanionPublicDelivery>;

export const CompanionPriority = z.enum(["P0", "P1", "P2", "P3", "P4"]);
export type CompanionPriority = z.infer<typeof CompanionPriority>;

export const CompanionTurnSourceKind = z.enum([
  "chat",
  "cli",
  "schedule",
  "ramulus_event",
  "filesystem",
  "webhook",
  "mcp",
  "internal_wake",
]);
export type CompanionTurnSourceKind = z.infer<typeof CompanionTurnSourceKind>;

export const CompanionMessageRef = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("matter"), matterId: Id, slug: z.string(), title: z.string() }),
  z.object({ kind: z.literal("agent"), hostId: Id, agentId: Id, workspaceId: Id, title: z.string() }),
  z.object({
    kind: z.literal("file"),
    workspaceId: Id.nullable(),
    path: z.string(),
    line: z.number().int().positive().optional(),
  }),
  z.object({ kind: z.literal("diff"), workspaceId: Id, path: z.string().optional() }),
  z.object({ kind: z.literal("coordination"), coordinationId: Id }),
  z.object({
    kind: z.literal("spec"),
    specId: Id.optional(),
    sourceId: Id.optional(),
    changeId: Id.optional(),
    relPath: z.string(),
  }),
  z.object({ kind: z.literal("delegation"), delegationId: Id, targetCompanionName: z.string(), targetHostId: Id }),
]);
export type CompanionMessageRef = z.infer<typeof CompanionMessageRef>;

export const CompanionArtifact = z.object({
  artifactId: Id,
  companionId: Id,
  turnId: Id,
  messageId: Id,
  name: z.string().min(1).max(260),
  mime: z.string().min(1).max(160),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sourceRelPath: z.string().nullable(),
  /** Immutable relative path inside <dataDir>/state/companions/<companionId>/artifacts/<artifactId>/ */
  immutableRelPath: z.string(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
  lqip: z.string().max(8192).nullable().optional(),
  createdAt: z.number().int(),
});
export type CompanionArtifact = z.infer<typeof CompanionArtifact>;

export const CompanionMessageChoice = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(120),
  chosen: z.boolean().default(false),
});
export type CompanionMessageChoice = z.infer<typeof CompanionMessageChoice>;

export const CompanionPublicMessage = z.object({
  messageId: Id,
  seq: z.number().int().positive(),
  companionId: Id,
  hostId: Id,
  turnId: Id.nullable(),
  role: z.enum(["user", "companion", "system"]),
  intent: CompanionMessageIntent.nullable(),
  mood: z.string().max(32).nullable().optional(),
  text: z.string(),
  sourceKind: z.enum(["chat", "cli", "trigger", "schedule", "delegation", "worker_wake", "system"]),
  sourceLabel: z.string().nullable(),
  matterId: Id.nullable(),
  urgency: z.enum(["normal", "urgent"]).default("normal"),
  choices: z.array(CompanionMessageChoice).max(8).default([]),
  refs: z.array(CompanionMessageRef).max(32).default([]),
  artifacts: z.array(CompanionArtifact).max(16).default([]),
  /** Execution footnote metadata (L1 observability). */
  execSummary: z
    .object({
      durationMs: z.number().int().nonnegative().nullable(),
      toolCount: z.number().int().nonnegative(),
      workerCount: z.number().int().nonnegative(),
      delegationCount: z.number().int().nonnegative(),
      publicDelivery: CompanionPublicDelivery,
    })
    .nullable()
    .default(null),
  clientCommandId: z.string().nullable().default(null),
  createdAt: z.number().int(),
});
export type CompanionPublicMessage = z.infer<typeof CompanionPublicMessage>;

const PREVIEW_MAX = 160;

function clipPreview(text: string): string {
  return text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX - 1)}…` : text;
}

/** Plain one-line excerpt of a Markdown message body for list previews, notifications, and tray rows. */
export function companionPreviewText(text: string): string {
  return clipPreview(
    degradeRamulusMarkup(text, "preview")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "")
      .replace(/(`+)([^`]+?)\1/g, "$2")
      .replace(/\*\*\*([^*\n]+?)\*\*\*/g, "$1")
      .replace(/\*\*([^*\n]+?)\*\*/g, "$1")
      .replace(/(^|[^\w])__([^_\n]+?)__(?=[^\w]|$)/g, "$1$2")
      .replace(/~~([^~\n]+?)~~/g, "$1")
      .replace(/(^|[^\w])_([^\s_\n](?:[^_\n]*?[^\s_\n])?)_(?=[^\w]|$)/g, "$1$2")
      .replace(/[`*~]/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

/**
 * System notices and public progress remain in the conversation but do not
 * replace the inbox preview.
 */
export function companionMessagePreview(
  msg: Pick<CompanionPublicMessage, "role" | "intent" | "text" | "artifacts" | "createdAt">,
): CompanionMessagePreview | null {
  if (msg.role === "system" || msg.intent === "progress") return null;
  const text = companionPreviewText(msg.text);
  const attachment = text ? null : (msg.artifacts[0]?.name ?? null);
  if (!text && !attachment) return null;
  return { role: msg.role, text, attachment: attachment ? clipPreview(attachment) : null, createdAt: msg.createdAt };
}

export const CompanionPlanStep = z.object({
  label: z.string().min(1).max(240),
  status: z.enum(["pending", "in_progress", "completed"]),
});
export type CompanionPlanStep = z.infer<typeof CompanionPlanStep>;

export const CompanionFailureCode = z.enum([
  "provider_quota",
  "provider_auth",
  "provider_rate_limit",
  "provider_network",
  "provider_unavailable",
  "executor_not_ready",
  "workspace_unavailable",
  "silent_no_reply",
  "permission_denied",
  "cancelled",
  "unknown",
]);
export type CompanionFailureCode = z.infer<typeof CompanionFailureCode>;

export const CompanionSessionContinuity = z.enum(["warm_reused", "resumed", "fresh", "reset_fallback"]);
export type CompanionSessionContinuity = z.infer<typeof CompanionSessionContinuity>;

export const CompanionPendingPermission = z.object({
  requestId: Id,
  companionId: Id,
  turnId: Id,
  action: boundedNonEmptyString(240, "Permission required"),
  detail: boundedTrimmedNullableString(16_000).default(null),
  toolName: boundedTrimmedNullableString(240).default(null),
  command: boundedTrimmedNullableString(16_000).default(null),
  risk: ApprovalRiskView.nullable().optional(),
  allowAlways: z.boolean().default(true),
  createdAt: z.number().int(),
});
export type CompanionPendingPermission = z.infer<typeof CompanionPendingPermission>;

export const CompanionTraceEntry = z.object({
  seq: z.number().int().nonnegative(),
  at: z.number().int(),
  kind: z.string(),
  summary: boundedString(400).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type CompanionTraceEntry = z.infer<typeof CompanionTraceEntry>;

export const CompanionTurn = z.object({
  turnId: Id,
  companionId: Id,
  priority: CompanionPriority,
  sourceKind: CompanionTurnSourceKind,
  triggerId: Id.nullable(),
  triggerRunId: Id.nullable(),
  untrustedSource: z.boolean().default(false),
  grantCap: z.enum(["readonly_triage", "standard"]).nullable().default(null),
  status: z.enum(["queued", "running", "completed", "failed", "cancelled", "unknown"]),
  publicDelivery: CompanionPublicDelivery.nullable(),
  silenceReason: z.string().nullable(),
  executor: ExecutorId.nullable(),
  model: z.string().nullable(),
  runtimeModel: RuntimeModel.optional(),
  nativeSessionId: z.string().nullable(),
  sessionResetReason: z.string().nullable(),
  /** How the underlying native executor session was obtained for this turn. */
  sessionContinuity: CompanionSessionContinuity.nullable().optional(),
  runtimeRevision: z.string().nullable(),
  memoryRevision: z.string().nullable().optional(),
  inputPreview: boundedString(400),
  /** Originating user message ID when started from chat (enables recall, retry, and jump-to-message). */
  originMessageId: Id.nullable().optional(),
  /** Raw trace stored in <dataDir>/state/companions/<companionId>/traces/<turnId>.jsonl */
  traceRelPath: z.string().nullable(),
  toolCount: z.number().int().nonnegative().default(0),
  /** Currently running or most recent tool headline during live execution. */
  activeTool: boundedTrimmedNullableString(160).optional(),
  /** Native plan checklist reported by the executor during this turn. */
  plan: z
    .array(CompanionPlanStep)
    .transform((steps) => steps.slice(0, 64))
    .optional(),
  /** Cumulative reasoning duration observed before publishing. */
  thoughtDurationMs: z.number().int().nonnegative().nullable().optional(),
  /** Timestamp of the latest native event received on this turn (for silent-heartbeat detection). */
  lastEventAt: z.number().int().nullable().optional(),
  error: z.string().nullable().default(null),
  /** Structured failure classification for localized recovery guidance. */
  failureCode: CompanionFailureCode.nullable().optional(),
  /** Optional earliest recommended retry timestamp for rate-limited failures. */
  retryAt: z.number().int().nullable().optional(),
  queuedAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  endedAt: z.number().int().nullable(),
});
export type CompanionTurn = z.infer<typeof CompanionTurn>;

export const CompanionWorkerWorkspaceRef = z.object({
  workspaceId: Id,
  branch: z.string().max(240).nullable().optional(),
  path: z.string().max(1024).nullable().optional(),
});
export type CompanionWorkerWorkspaceRef = z.infer<typeof CompanionWorkerWorkspaceRef>;

export const CompanionWorkerSession = z.object({
  workerId: Id,
  companionId: Id,
  /** Public message on the dispatching Main turn. Absent for standalone and legacy Workers. */
  originMessageId: Id.optional(),
  taskId: Id,
  matterId: Id.nullable(),
  coordinationId: Id.nullable(),
  /** Optional read-only reference to a Workbench workspace/worktree (never breaks scratch/ isolation). */
  workspaceRef: CompanionWorkerWorkspaceRef.nullable().optional(),
  title: z.string().min(1).max(160),
  brief: z.string().max(8000),
  scratchRelDir: z.string(), // scratch/<taskId>/<workerId>/
  status: z.enum(["queued", "running", "idle", "stopped", "failed", "archived"]),
  executor: ExecutorId,
  model: z.string().nullable(),
  latestProgress: z.string().nullable(),
  reportSummary: z.string().nullable(),
  reportArtifacts: z.array(z.string()).default([]),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  endedAt: z.number().int().nullable(),
});
export type CompanionWorkerSession = z.infer<typeof CompanionWorkerSession>;

export const CompanionDelegationAttachment = z.object({
  name: z.string(),
  mime: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type CompanionDelegationAttachment = z.infer<typeof CompanionDelegationAttachment>;

export const CompanionDelegationArtifact = z.object({
  name: z.string(),
  mime: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string(),
  immutableRelPath: z.string(),
});
export type CompanionDelegationArtifact = z.infer<typeof CompanionDelegationArtifact>;

export const CompanionDelegation = z.object({
  delegationId: Id,
  coordinationId: Id.nullable(),
  fromCompanion: CompanionRef,
  toCompanion: CompanionRef,
  transportMode: z.enum(["local", "peer_direct", "client_relay"]),
  title: z.string().min(1).max(160),
  brief: z.string().max(8000),
  matterId: Id.nullable(),
  attachments: z.array(CompanionDelegationAttachment).max(16).default([]),
  status: z.enum([
    "pending_delivery",
    "accepted",
    "running",
    "needs_input",
    "completed",
    "failed",
    "cancelled",
    "unknown",
  ]),
  version: z.number().int().nonnegative().default(1),
  cancelRequested: z.boolean().default(false),
  resultSummary: z.string().nullable().default(null),
  needsInputPrompt: z.string().nullable().default(null),
  resultArtifacts: z.array(CompanionDelegationArtifact).default([]),
  wakeDispatchedVersion: z.number().int().nonnegative().default(0),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  endedAt: z.number().int().nullable(),
});
export type CompanionDelegation = z.infer<typeof CompanionDelegation>;

export const CompanionMatter = z.object({
  matterId: Id,
  companionId: Id,
  slug: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(80),
  title: z.string().min(1).max(160),
  status: z.enum(["active", "blocked", "resolved", "archived"]),
  coordinationId: Id.nullable(),
  linkedWorkerIds: z.array(Id).default([]),
  linkedAgentRefs: z.array(z.object({ hostId: Id, agentId: Id })).default([]),
  linkedDelegationIds: z.array(Id).default([]),
  fileRelPath: z.string(), // matters/<slug>/MATTER.md
  updatedAt: z.number().int(),
  createdAt: z.number().int(),
});
export type CompanionMatter = z.infer<typeof CompanionMatter>;

// ── Strictly Private Three-Tier Companion Memory ────────────────────────────────
// Architecture invariant: every memory file (`MEMORY.md`, `memory/<topic>.md`,
// `memory/.archive/YYYY-MM.md`) belongs strictly to ONE Companion instance and is
// never shared across Companions or Workbench agents.

export const CompanionMemoryTier = z.enum(["hot", "warm", "archive"]);
export type CompanionMemoryTier = z.infer<typeof CompanionMemoryTier>;

export const CompanionMemoryFrontmatter = z.object({
  title: z.string().max(160).optional(),
  updated: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  pinned: z.boolean().optional(),
  expires: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});
export type CompanionMemoryFrontmatter = z.infer<typeof CompanionMemoryFrontmatter>;

export const CompanionMemoryStat = z.object({
  companionId: Id,
  relPath: z.string().min(1).max(260),
  lastAccessedAt: z.number().int(),
  accessCount: z.number().int().nonnegative(),
});
export type CompanionMemoryStat = z.infer<typeof CompanionMemoryStat>;

export const CompanionMemoryTopicFile = z.object({
  relPath: z.string(), // MEMORY.md | memory/<topic>.md | memory/.archive/YYYY-MM.md
  tier: CompanionMemoryTier,
  topic: z.string(),
  title: z.string(),
  summary: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  updated: z.string().nullable(),
  pinned: z.boolean().default(false),
  expires: z.string().nullable().default(null),
  accessCount: z.number().int().nonnegative().default(0),
  lastAccessedAt: z.number().int().nullable().default(null),
  secretWarning: z.string().nullable().default(null),
});
export type CompanionMemoryTopicFile = z.infer<typeof CompanionMemoryTopicFile>;

export const CompanionMemoryConflict = z.object({
  conflictId: Id,
  kind: z.enum(["contradiction", "mass_delete", "pinned_edit", "secret_rejected"]),
  relPath: z.string(),
  title: z.string(),
  summary: z.string(),
  existingSnippet: z.string(),
  proposedSnippet: z.string(),
  proposedContent: z.string().nullable().optional(),
  status: z.enum(["pending", "kept_existing", "accepted_proposed", "dismissed"]).default("pending"),
});
export type CompanionMemoryConflict = z.infer<typeof CompanionMemoryConflict>;

export const CompanionMemoryRun = z.object({
  runId: Id,
  companionId: Id,
  kind: z.enum(["silent_extract", "expiry_sweep", "manual_organize", "write", "archive", "rollback"]),
  status: z.enum(["applied", "needs_confirmation", "rolled_back", "blocked_secret", "noop"]),
  summary: z.string(),
  changedFiles: z.array(z.string()).default([]),
  archivedFiles: z.array(z.string()).default([]),
  snapshotId: Id.nullable().default(null),
  conflicts: z.array(CompanionMemoryConflict).default([]),
  createdAt: z.number().int(),
  resolvedAt: z.number().int().nullable().optional(),
});
export type CompanionMemoryRun = z.infer<typeof CompanionMemoryRun>;

export const CompanionMemoryOverview = z.object({
  companionId: Id,
  hotPath: z.literal("MEMORY.md"),
  hotBytes: z.number().int().nonnegative(),
  hotLimitBytes: z.number().int().positive(),
  hotContent: z.string(),
  hotSecretWarning: z.string().nullable().default(null),
  memoryRevision: z.string().nullable(),
  files: z.array(CompanionMemoryTopicFile),
  recentRuns: z.array(CompanionMemoryRun),
  pendingConflicts: z.array(CompanionMemoryConflict),
});
export type CompanionMemoryOverview = z.infer<typeof CompanionMemoryOverview>;

export const CompanionMemoryFileContent = z.object({
  companionId: Id,
  relPath: z.string(),
  tier: CompanionMemoryTier,
  frontmatter: CompanionMemoryFrontmatter,
  content: z.string(),
  body: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  accessCount: z.number().int().nonnegative(),
  lastAccessedAt: z.number().int().nullable(),
  secretWarning: z.string().nullable().default(null),
});
export type CompanionMemoryFileContent = z.infer<typeof CompanionMemoryFileContent>;

// ── Triggers, Relay Webhooks, Notifications, Capabilities & Marketplace ───────

export const CompanionTriggerSource = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("schedule"),
    scheduleId: Id.nullable(),
    cadence: ScheduleCadence,
    timeZone: z.string(),
    missedPolicy: z.enum(["skip", "catchup"]),
  }),
  z.object({
    type: z.literal("ramulus_event"),
    eventTypes: z.array(z.string()).min(1),
    projectIds: z.array(Id).optional(),
    workspaceIds: z.array(Id).optional(),
    tags: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("filesystem"),
    workspaceId: Id.nullable(),
    basePath: z.string(),
    globs: z.array(z.string()).min(1),
  }),
  z.object({
    type: z.literal("webhook"),
    authKind: z.enum(["hmac_sha256", "bearer"]),
    secretCredentialId: Id,
    relayPublicHookId: z.string().nullable().default(null),
    offlinePolicy: z.enum(["reject_503", "relay_buffer"]).default("reject_503"),
  }),
  z.object({
    type: z.literal("mcp"),
    serverName: z.string(),
    eventKind: z.string(),
    libraryEntryId: Id.nullable(),
  }),
]);
export type CompanionTriggerSource = z.infer<typeof CompanionTriggerSource>;

export const CompanionTriggerRule = z.object({
  triggerId: Id,
  companionId: Id,
  slug: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  enabled: z.boolean(),
  health: z.enum(["ready", "needs_setup", "connection_error", "disabled"]),
  healthReason: z.string().nullable().default(null),
  source: CompanionTriggerSource,
  filter: z.record(z.string(), z.unknown()).optional(),
  fields: z.array(z.string().min(1).max(128)).max(64).default([]),
  debounceMs: z.number().int().min(0).max(300_000).default(1000),
  coalesceWindowSec: z.number().int().min(0).max(3600).default(0),
  cooldownSec: z.number().int().min(0).max(86_400).default(0),
  overlap: z.enum(["queue", "merge", "skip"]).default("merge"),
  quietHoursPolicy: z.enum(["defer_digest", "silence", "urgent_breakthrough"]).default("defer_digest"),
  untrustedSource: z.boolean().default(true),
  grantCap: z.enum(["readonly_triage", "standard"]).default("readonly_triage"),
  notificationMode: z.enum(["inherit", "always", "silent_inbox", "custom"]).default("inherit"),
  instructionBrief: z.string().max(4000).default(""),
  yamlRelPath: z.string(), // triggers/<slug>.yaml
  nextRunAt: z.number().int().nullable().default(null),
  updatedAt: z.number().int(),
});
export type CompanionTriggerRule = z.infer<typeof CompanionTriggerRule>;

export const CompanionTriggerRuleInput = z.object({
  triggerId: Id.optional(),
  slug: z.string().min(1).max(64).optional(),
  title: z.string().min(1).max(120),
  enabled: z.boolean().default(true),
  source: CompanionTriggerSource,
  filter: z.record(z.string(), z.unknown()).optional(),
  fields: z.array(z.string().min(1).max(128)).max(64).default([]),
  debounceMs: z.number().int().min(0).max(300_000).default(1000),
  coalesceWindowSec: z.number().int().min(0).max(3600).default(0),
  cooldownSec: z.number().int().min(0).max(86_400).default(0),
  overlap: z.enum(["queue", "merge", "skip"]).default("merge"),
  quietHoursPolicy: z.enum(["defer_digest", "silence", "urgent_breakthrough"]).default("defer_digest"),
  untrustedSource: z.boolean().default(true),
  grantCap: z.enum(["readonly_triage", "standard"]).default("readonly_triage"),
  notificationMode: z.enum(["inherit", "always", "silent_inbox", "custom"]).default("inherit"),
  instructionBrief: z.string().max(4000).default(""),
});
export type CompanionTriggerRuleInput = z.infer<typeof CompanionTriggerRuleInput>;

export const CompanionTriggerRunOutcome = z.enum([
  "accepted",
  "coalesced",
  "filtered",
  "quiet_deferred",
  "overlap_skipped",
  "rate_limited",
  "auth_failed",
]);
export type CompanionTriggerRunOutcome = z.infer<typeof CompanionTriggerRunOutcome>;

export const CompanionTriggerRun = z.object({
  runId: Id,
  triggerId: Id,
  companionId: Id,
  eventId: z.string().nullable(),
  outcome: CompanionTriggerRunOutcome,
  turnId: Id.nullable(),
  extractedPayload: z.record(z.string(), z.unknown()).nullable(),
  reason: z.string().nullable(),
  delayedDelivery: z.boolean().default(false),
  createdAt: z.number().int(),
});
export type CompanionTriggerRun = z.infer<typeof CompanionTriggerRun>;

export const CompanionNotificationRule = z.object({
  ruleId: Id,
  companionId: Id.nullable(), // null = Host default
  mode: z.enum(["inherit", "always", "silent_inbox", "custom"]),
  desktopLocal: z.boolean().default(true),
  mobileRedactedPush: z.boolean().default(true),
  outboundWebhookUrl: z.string().url().nullable().default(null),
  outboundWebhookCredentialId: Id.nullable().default(null),
  outboundWebhookVerified: z.boolean().default(false),
});
export type CompanionNotificationRule = z.infer<typeof CompanionNotificationRule>;

export const CompanionNotificationDelivery = z.object({
  deliveryId: Id,
  companionId: Id,
  messageId: Id,
  channel: z.enum(["desktop", "mobile_push", "outbound_webhook"]),
  status: z.enum(["delivered", "suppressed_active_sse", "suppressed_quiet", "failed"]),
  detail: z.string().nullable(),
  createdAt: z.number().int(),
});
export type CompanionNotificationDelivery = z.infer<typeof CompanionNotificationDelivery>;

export const CompanionSkillDiscoveryLevel = z.enum([
  "configured",
  "prepared",
  "native_discovered",
  "recently_used",
  "pending_or_conflict",
]);
export type CompanionSkillDiscoveryLevel = z.infer<typeof CompanionSkillDiscoveryLevel>;

export const CompanionCapabilityStatus = z.object({
  companionId: Id,
  runtimeRevision: z.string().nullable(),
  memoryRevision: z.string().nullable().default(null),
  instructionBudget: z.object({
    usedBytes: z.number().int().nonnegative(),
    limitBytes: z.number().int().positive(), // 32768 for Codex
    ratio: z.number().nonnegative(),
    status: z.enum(["ok", "warn_80", "over_100"]),
    breakdown: z.array(z.object({ label: z.string(), bytes: z.number().int().nonnegative() })),
  }),
  discoveredSkills: z.array(
    z.object({
      name: z.string(),
      source: z.enum(["builtin", "library", "user"]),
      level: CompanionSkillDiscoveryLevel,
      nativePath: z.string().nullable(),
      conflictReason: z.string().nullable().optional(),
      lastUsedTurnId: Id.nullable().optional(),
    }),
  ),
  effectiveGrants: z.object({
    permissionMode: PermissionMode,
    defaultWorkspacePolicy: CompanionDefaultWorkspacePolicy,
    workspaceGrants: z.array(CompanionWorkspaceGrant),
    readOnly: z.boolean(),
  }),
});
export type CompanionCapabilityStatus = z.infer<typeof CompanionCapabilityStatus>;

// ── HTTP Routes ────────────────────────────────────────────────────────────────

export const CompanionRoutes = {
  companions: "/api/companions",
  companionDefaults: "/api/companions/defaults",
  companion: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}`,
  companionMessages: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/messages`,
  companionAttachments: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/attachments`,
  companionArtifacts: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/artifacts`,
  companionArtifact: (companionId: string, artifactId: string) =>
    `/api/companions/${encodeURIComponent(companionId)}/artifacts/${encodeURIComponent(artifactId)}`,
  companionAvatarUpload: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/avatar`,
  companionAvatarAsset: (companionId: string, assetId: string, slot: string) =>
    `/api/companions/${encodeURIComponent(companionId)}/avatars/${encodeURIComponent(assetId)}/${encodeURIComponent(slot)}`,
  companionAvatarExport: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/avatar/export`,
  companionPermissions: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/permissions`,
  companionTurns: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/turns`,
  companionTurnTrace: (companionId: string, turnId: string) =>
    `/api/companions/${encodeURIComponent(companionId)}/turns/${encodeURIComponent(turnId)}/trace`,
  companionTurnContext: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/turn/context`,
  companionPublishReceipt: (companionId: string, opId: string) =>
    `/api/companions/${encodeURIComponent(companionId)}/publish-receipt/${encodeURIComponent(opId)}`,
  companionWorkers: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/workers`,
  companionMatters: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/matters`,
  companionDelegations: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/delegations`,
  companionDelegationTargets: "/api/companions/delegation-targets",
  companionDelegationAttachment: (companionId: string, delegationId: string, name: string) =>
    `/api/companions/${encodeURIComponent(companionId)}/delegations/${encodeURIComponent(delegationId)}/attachments/${encodeURIComponent(name)}`,
  companionMemory: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/memory`,
  companionMemoryFile: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/memory/file`,
  companionMemoryRuns: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/memory/runs`,
  companionFiles: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/files`,
  companionCapabilities: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/capabilities`,
  companionTriggers: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/triggers`,
  companionTriggerRuns: (companionId: string) => `/api/companions/${encodeURIComponent(companionId)}/trigger-runs`,
  companionNotificationRules: (companionId: string) =>
    `/api/companions/${encodeURIComponent(companionId)}/notification-rules`,
  companionNotificationDeliveries: (companionId: string) =>
    `/api/companions/${encodeURIComponent(companionId)}/notification-deliveries`,
  companionTriggerPreview: (companionId: string, triggerId: string) =>
    `/api/companions/${encodeURIComponent(companionId)}/triggers/${encodeURIComponent(triggerId)}/preview`,
  companionWebhookIngress: (triggerId: string) => `/api/hooks/companion/${encodeURIComponent(triggerId)}`,
  companionPublicWebhookIngress: (publicHookId: string) => `/api/hooks/public/${encodeURIComponent(publicHookId)}`,
  companionRelayDelegations: "/api/companions/relay/delegations",
  companionRelayDelegation: (delegationId: string) =>
    `/api/companions/relay/delegations/${encodeURIComponent(delegationId)}`,
  companionRelayDelegationCancel: (delegationId: string) =>
    `/api/companions/relay/delegations/${encodeURIComponent(delegationId)}/cancel`,
  companionRelayDelegationReply: (delegationId: string) =>
    `/api/companions/relay/delegations/${encodeURIComponent(delegationId)}/reply`,
  companionRelayDelegationAttachments: (delegationId: string) =>
    `/api/companions/relay/delegations/${encodeURIComponent(delegationId)}/attachments`,
  companionRelayDelegationArtifact: (delegationId: string, name: string) =>
    `/api/companions/relay/delegations/${encodeURIComponent(delegationId)}/artifacts/${encodeURIComponent(name)}`,
} as const;
