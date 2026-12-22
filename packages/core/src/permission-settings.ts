// Host-owned Agent permission defaults, memory, and Full access confirmations.
import { z } from "zod";
import { AgentProjectScope } from "./agent-access.ts";
import type { ExecutorInfo } from "./agent-protocol.ts";
import type { HostCompanionDefaults } from "./companion.ts";
import { unscopeIdentifier } from "./identifiers.ts";
import { PERMISSION_MODE_RANK, PermissionMode } from "./model.ts";
import { effectivePermissionMode } from "./rules.ts";

const PermissionMemoryMode = z.enum(["workspace", "global", "off"]);
export type PermissionMemoryMode = z.infer<typeof PermissionMemoryMode>;

const FullAccessConfirmMode = z.enum(["always", "once", "never"]);
export type FullAccessConfirmMode = z.infer<typeof FullAccessConfirmMode>;

export const PermissionPresetId = z.enum(["safe", "smooth", "unrestricted"]);
export type PermissionPresetId = z.infer<typeof PermissionPresetId>;

const PermissionScopeKey = z
  .string()
  .min(1)
  .max(256)
  .refine((key) => !(key in Object.prototype));
const WorkspacePermissionMemoryEntry = z.object({ mode: PermissionMode, updatedAt: z.number() });
type WorkspacePermissionMemoryEntry = z.infer<typeof WorkspacePermissionMemoryEntry>;

const MAX_REMEMBERED_WORKSPACES = 200;
const MAX_CONFIRMED_WORKSPACES = 200;
const MAX_EXECUTOR_OVERRIDES = 64;
const GLOBAL_CONFIRM_KEY = "__global__";

export const PermissionPrefs = z.strictObject({
  defaultMode: PermissionMode,
  fullConfirm: FullAccessConfirmMode,
  memoryMode: PermissionMemoryMode,
  rememberFull: z.boolean(),
  rememberFromConversations: z.boolean(),
  autoDispatchPeers: z.boolean(),
  agentProjectScope: AgentProjectScope.default("all_projects"),
  surfaceDefaults: z.strictObject({ plans: PermissionMode }),
  executorDefaults: z
    .record(PermissionScopeKey, PermissionMode)
    .refine((entries) => Object.keys(entries).length <= MAX_EXECUTOR_OVERRIDES),
  lastUsed: PermissionMode.nullable(),
  byWorkspace: z
    .record(PermissionScopeKey, WorkspacePermissionMemoryEntry)
    .refine((entries) => Object.keys(entries).length <= MAX_REMEMBERED_WORKSPACES),
  confirmedFullWorkspaces: z
    .record(PermissionScopeKey, z.literal(true))
    .refine((entries) => Object.keys(entries).length <= MAX_CONFIRMED_WORKSPACES),
});
export type PermissionPrefs = z.infer<typeof PermissionPrefs>;

export const HostPermissionSettings = z.object({
  revision: z.number().int().nonnegative(),
  prefs: PermissionPrefs,
  writeScope: z.enum(["host", "workspace", "none"]).optional(),
});
export type HostPermissionSettings = z.infer<typeof HostPermissionSettings>;

export const HostPermissionUpdate = HostPermissionSettings.omit({ writeScope: true }).extend({
  preset: PermissionPresetId.optional(),
});
export type HostPermissionUpdate = z.infer<typeof HostPermissionUpdate>;

export function isPermissionMode(v: unknown): v is PermissionMode {
  return PermissionMode.safeParse(v).success;
}

/** Strips any HostDirectory `<hostKey>~<rawId>` prefix so executor overrides apply consistently across Hosts. */
export function rawExecutorKey(executorId: string | null | undefined): string | null {
  return executorId ? unscopeIdentifier(executorId) : null;
}

export function defaultPermissionPrefs(): PermissionPrefs {
  return {
    defaultMode: "ask",
    fullConfirm: "once",
    memoryMode: "workspace",
    rememberFull: true,
    rememberFromConversations: true,
    autoDispatchPeers: true,
    agentProjectScope: "all_projects",
    surfaceDefaults: {
      plans: "ask",
    },
    executorDefaults: {},
    lastUsed: null,
    byWorkspace: {},
    confirmedFullWorkspaces: {},
  };
}

function boundWorkspaceMemory(
  entries: Record<string, WorkspacePermissionMemoryEntry>,
): Record<string, WorkspacePermissionMemoryEntry> {
  const list = Object.entries(entries);
  if (list.length <= MAX_REMEMBERED_WORKSPACES) return entries;
  list.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  return Object.fromEntries(list.slice(0, MAX_REMEMBERED_WORKSPACES));
}

function boundConfirmedMap(map: Record<string, true>): Record<string, true> {
  const keys = Object.keys(map);
  if (keys.length <= MAX_CONFIRMED_WORKSPACES) return map;
  const keep = keys.slice(keys.length - MAX_CONFIRMED_WORKSPACES);
  return Object.fromEntries(keep.map((key) => [key, true]));
}

/** Updates preference memory when the user explicitly selects a permission mode. */
export function recordPermissionChoice(
  prefs: PermissionPrefs,
  input: {
    mode: PermissionMode;
    workspaceId?: string | null;
    origin: "draft" | "conversation" | "explicit_save";
    now?: number;
  },
): PermissionPrefs {
  const { mode, workspaceId, origin } = input;
  const now = input.now ?? Date.now();

  if (origin === "explicit_save") {
    const nextByWorkspace =
      workspaceId && workspaceId.length > 0
        ? boundWorkspaceMemory({
            ...prefs.byWorkspace,
            [workspaceId]: { mode, updatedAt: now },
          })
        : prefs.byWorkspace;
    return {
      ...prefs,
      lastUsed: mode,
      byWorkspace: nextByWorkspace,
    };
  }

  if (prefs.memoryMode === "off") return prefs;
  if (origin === "conversation" && !prefs.rememberFromConversations) return prefs;
  if (mode === "full" && !prefs.rememberFull) return prefs;

  const nextByWorkspace =
    prefs.memoryMode === "workspace" && workspaceId && workspaceId.length > 0
      ? boundWorkspaceMemory({
          ...prefs.byWorkspace,
          [workspaceId]: { mode, updatedAt: now },
        })
      : prefs.byWorkspace;

  return {
    ...prefs,
    lastUsed: mode,
    byWorkspace: nextByWorkspace,
  };
}

/** Removes a single remembered workspace entry. */
export function forgetWorkspacePermission(prefs: PermissionPrefs, workspaceId: string): PermissionPrefs {
  if (!prefs.byWorkspace[workspaceId]) return prefs;
  const next = { ...prefs.byWorkspace };
  delete next[workspaceId];
  return { ...prefs, byWorkspace: next };
}

/** Clears all remembered permission preferences (both workspace and global last-used). */
export function clearPermissionMemory(prefs: PermissionPrefs): PermissionPrefs {
  return {
    ...prefs,
    lastUsed: null,
    byWorkspace: {},
  };
}

/** Sets or clears a per-executor default permission override. */
export function setExecutorPermissionDefault(
  prefs: PermissionPrefs,
  executorId: string,
  mode: PermissionMode | null,
): PermissionPrefs {
  const key = rawExecutorKey(executorId);
  if (!key) return prefs;
  const next = { ...prefs.executorDefaults };
  if (mode === null) {
    if (!(key in next)) return prefs;
    delete next[key];
  } else {
    if (!Object.hasOwn(next, key) && Object.keys(next).length >= MAX_EXECUTOR_OVERRIDES) {
      const oldest = Object.keys(next)[0];
      if (oldest) delete next[oldest];
    }
    next[key] = mode;
  }
  return { ...prefs, executorDefaults: next };
}

/** Whether switching to "full" requires an explicit confirmation modal right now. */
export function shouldConfirmFullAccess(
  prefs: PermissionPrefs,
  workspaceId?: string | null,
  opts?: { alwaysConfirm?: boolean },
): boolean {
  if (opts?.alwaysConfirm) return true;
  if (prefs.fullConfirm === "never") return false;
  if (prefs.fullConfirm === "once") {
    const key = workspaceId && workspaceId.length > 0 ? workspaceId : GLOBAL_CONFIRM_KEY;
    return !prefs.confirmedFullWorkspaces[key];
  }
  return true;
}

/** Records that the user confirmed "full" access for this workspace (used when fullConfirm === "once"). */
export function markFullAccessConfirmed(prefs: PermissionPrefs, workspaceId?: string | null): PermissionPrefs {
  const key = workspaceId && workspaceId.length > 0 ? workspaceId : GLOBAL_CONFIRM_KEY;
  if (prefs.confirmedFullWorkspaces[key]) return prefs;
  return {
    ...prefs,
    confirmedFullWorkspaces: boundConfirmedMap({
      ...prefs.confirmedFullWorkspaces,
      [key]: true,
    }),
  };
}

/** True when `mode` is higher-privilege than `baseline`. */
export function isPermissionElevated(mode: PermissionMode, baseline: PermissionMode): boolean {
  return PERMISSION_MODE_RANK[mode] > PERMISSION_MODE_RANK[baseline];
}

/** One-click permission preset applied to Host permission preferences. */
export function applyPermissionPreset(prefs: PermissionPrefs, preset: PermissionPresetId): PermissionPrefs {
  if (preset === "unrestricted") {
    return {
      ...prefs,
      defaultMode: "full",
      fullConfirm: "never",
      autoDispatchPeers: true,
      agentProjectScope: "all_projects",
      rememberFull: true,
      surfaceDefaults: {
        plans: "full",
      },
      executorDefaults: {},
      lastUsed: null,
      byWorkspace: {},
    };
  }
  if (preset === "smooth") {
    return {
      ...prefs,
      defaultMode: "auto",
      fullConfirm: "once",
      autoDispatchPeers: true,
      agentProjectScope: "all_projects",
      surfaceDefaults: {
        plans: "auto",
      },
      executorDefaults: {},
      lastUsed: null,
      byWorkspace: {},
    };
  }
  return {
    ...prefs,
    defaultMode: "ask",
    fullConfirm: "once",
    autoDispatchPeers: false,
    agentProjectScope: "current_project",
    surfaceDefaults: {
      plans: "ask",
    },
    executorDefaults: {},
    lastUsed: null,
    byWorkspace: {},
  };
}

/** Matching Host Companion defaults patch paired with each one-click permission preset. */
export function presetCompanionDefaultsPatch(
  preset: PermissionPresetId,
): Pick<HostCompanionDefaults, "permissionMode" | "defaultWorkspacePolicy"> {
  if (preset === "unrestricted") {
    return { permissionMode: "full", defaultWorkspacePolicy: "all_workspaces" };
  }
  if (preset === "smooth") {
    return { permissionMode: "auto", defaultWorkspacePolicy: "all_workspaces" };
  }
  return { permissionMode: "ask", defaultWorkspacePolicy: "readonly_all" };
}

/** Detects which one-click permission preset currently matches Host and Companion defaults, or null if customized. */
export function detectPermissionPreset(
  prefs: PermissionPrefs,
  companionDefaults?: Pick<HostCompanionDefaults, "permissionMode" | "defaultWorkspacePolicy"> | null,
): PermissionPresetId | null {
  if (
    prefs.defaultMode === "full" &&
    prefs.fullConfirm === "never" &&
    prefs.autoDispatchPeers &&
    prefs.agentProjectScope === "all_projects" &&
    prefs.surfaceDefaults.plans === "full" &&
    (!companionDefaults ||
      (companionDefaults.permissionMode === "full" && companionDefaults.defaultWorkspacePolicy === "all_workspaces"))
  ) {
    return "unrestricted";
  }
  if (
    prefs.defaultMode === "auto" &&
    prefs.autoDispatchPeers &&
    prefs.agentProjectScope === "all_projects" &&
    prefs.surfaceDefaults.plans === "auto" &&
    (!companionDefaults ||
      (companionDefaults.permissionMode === "auto" && companionDefaults.defaultWorkspacePolicy === "all_workspaces"))
  ) {
    return "smooth";
  }
  if (
    prefs.defaultMode === "ask" &&
    !prefs.autoDispatchPeers &&
    prefs.agentProjectScope === "current_project" &&
    prefs.surfaceDefaults.plans === "ask" &&
    (!companionDefaults ||
      (companionDefaults.permissionMode === "ask" && companionDefaults.defaultWorkspacePolicy !== "all_workspaces"))
  ) {
    return "safe";
  }
  return null;
}

/** True when any setting or memory entry differs from factory defaults. */
export function isPermissionPrefsCustomized(prefs: PermissionPrefs): boolean {
  const d = defaultPermissionPrefs();
  return (
    prefs.defaultMode !== d.defaultMode ||
    prefs.fullConfirm !== d.fullConfirm ||
    prefs.memoryMode !== d.memoryMode ||
    prefs.rememberFull !== d.rememberFull ||
    prefs.rememberFromConversations !== d.rememberFromConversations ||
    prefs.autoDispatchPeers !== d.autoDispatchPeers ||
    prefs.agentProjectScope !== d.agentProjectScope ||
    prefs.surfaceDefaults.plans !== d.surfaceDefaults.plans ||
    Object.keys(prefs.executorDefaults).length > 0 ||
    prefs.lastUsed !== null ||
    Object.keys(prefs.byWorkspace).length > 0 ||
    Object.keys(prefs.confirmedFullWorkspaces).length > 0
  );
}

export type PermissionSurface = "workbench" | "plans" | "import" | "companion";

type PermissionSource =
  "explicit" | "workspace_memory" | "global_memory" | "executor_override" | "surface_default" | "global_default";

export interface ResolvePermissionInput {
  prefs: PermissionPrefs;
  surface: PermissionSurface;
  workspaceId?: string | null;
  executor?: ExecutorInfo | undefined;
  executorId?: string | null;
  explicit?: PermissionMode | null;
}

export interface ResolvedPermission {
  /** Desired mode before executor native-capability clamping. */
  desired: PermissionMode;
  /** Effective mode actually expressible by the executor. */
  effective: PermissionMode;
  /** Origin of `desired` in the precedence chain. */
  source: PermissionSource;
  /** True when `effective !== desired` because the executor lacks native support for `desired`. */
  clampedByExecutor: boolean;
}

/**
 * Resolves the desired and effective permission mode for a target draft / surface / executor.
 *
 * Precedence:
 * 1. Explicit pick in the current draft
 * 2. Plans independent surface default (never auto-inherits interactive memory)
 * 3. Preference memory (workspace memory or global last-used, honoring `rememberFull`)
 * 4. Per-executor default override
 * 5. Global default mode
 * 6. Native capability preview (the Host rejects unsupported restrictions)
 */
export function resolvePermission(input: ResolvePermissionInput): ResolvedPermission {
  const { prefs, surface, workspaceId, executor } = input;
  const execKey = rawExecutorKey(executor?.id ?? input.executorId);

  let desired: PermissionMode | null = null;
  let source: PermissionSource = "global_default";

  if (input.explicit) {
    desired = input.explicit;
    source = "explicit";
  } else if (surface === "plans") {
    desired = prefs.surfaceDefaults.plans;
    source = "surface_default";
  }

  if (!desired && surface !== "companion") {
    if (prefs.memoryMode === "workspace" && workspaceId) {
      const remembered = prefs.byWorkspace[workspaceId]?.mode;
      if (remembered && (remembered !== "full" || prefs.rememberFull)) {
        desired = remembered;
        source = "workspace_memory";
      }
    } else if (prefs.memoryMode === "global" && prefs.lastUsed) {
      if (prefs.lastUsed !== "full" || prefs.rememberFull) {
        desired = prefs.lastUsed;
        source = "global_memory";
      }
    }
  }

  if (!desired && execKey && Object.hasOwn(prefs.executorDefaults, execKey)) {
    desired = prefs.executorDefaults[execKey] as PermissionMode;
    source = "executor_override";
  }

  if (!desired) {
    desired = prefs.defaultMode;
    source = "global_default";
  }

  const effective = executor ? effectivePermissionMode(executor.capabilities, desired) : desired;
  const clampedByExecutor = Boolean(executor && effective !== desired);

  return {
    desired,
    effective,
    source,
    clampedByExecutor,
  };
}
