// Resolves the Workbench permission selection against the target Host's defaults.
import { type ExecutorInfo, type PermissionMode, type PermissionPrefs, rawExecutorKey } from "@ramulus/core";

export { rawExecutorKey } from "@ramulus/core";

import { effectivePermission } from "../workbench/model/composer.ts";

export type PermissionSurface = "workbench" | "plans" | "import" | "companion";

type PermissionSource =
  | "explicit"
  | "workspace_memory"
  | "global_memory"
  | "executor_override"
  | "surface_default"
  | "global_default";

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
 * 6. Monotonic native-capability clamping (`effectivePermission`)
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

  if (!desired && execKey && prefs.executorDefaults[execKey]) {
    desired = prefs.executorDefaults[execKey] as PermissionMode;
    source = "executor_override";
  }

  if (!desired) {
    desired = prefs.defaultMode;
    source = "global_default";
  }

  const effective = effectivePermission(executor, desired);
  const clampedByExecutor = Boolean(executor && effective !== desired);

  return {
    desired,
    effective,
    source,
    clampedByExecutor,
  };
}
