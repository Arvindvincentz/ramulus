// Composer capability gating: which controls an executor supports natively. Nothing is assumed:
// a control the Agent cannot express is disabled with the reason (docs/en/architecture/native-capabilities.md).
import {
  type ExecutorInfo,
  type ModelOption,
  type PermissionMode,
  permissionModeAvailable,
  sortByExecutorOrder,
  splitFastEffortToken,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";

export const PERMISSION_MODES: readonly PermissionMode[] = ["read-only", "ask", "auto", "full"];

export function permissionDescription(
  mode: PermissionMode,
  enforcement?: ExecutorInfo["capabilities"]["readOnlyEnforcement"],
): MessageKey {
  if (mode !== "read-only") return `perm.${mode}.desc`;
  switch (enforcement) {
    case "native":
      return "perm.readOnlyNative";
    case "tools":
      return "perm.readOnlyTools";
    case "plan":
      return "perm.readOnlyPlan";
    case "approval":
      return "perm.readOnlyApproval";
    default:
      return "perm.readOnlyUnknown";
  }
}

export interface Gate {
  enabled: boolean;
  /** i18n key of the reason when disabled. */
  reason: MessageKey | null;
  /** Host-provided user-language reason, preferred over `reason` when present. */
  detail?: string | null;
}

export interface ComposerGates {
  /** Executor can start or continue turns. */
  send: Gate;
  /** null hides the model chip (the executor exposes no catalog). */
  models: ModelOption[] | null;
  permission: Record<PermissionMode, Gate>;
  readOnlyEnforcement?: ExecutorInfo["capabilities"]["readOnlyEnforcement"];
  steer: Gate;
  stop: Gate;
  imageInput: Gate;
  fileAttachment: Gate;
}

function readinessReason(exec: ExecutorInfo): MessageKey {
  switch (exec.readiness.status) {
    case "probing":
      return "agents.store.probing";
    case "ready":
    case "partial":
      return "composer.exec.ready";
    case "needs-login":
      return "composer.exec.needsLogin";
    case "not-installed":
      return "composer.exec.notInstalled";
    case "unsupported":
      return "composer.exec.unsupported";
    case "error":
      return "composer.exec.error";
  }
}

export function executorGate(exec: ExecutorInfo | undefined): Gate {
  if (!exec) return { enabled: false, reason: "composer.exec.missing" };
  if (exec.readiness.status === "ready" || exec.readiness.status === "partial") return { enabled: true, reason: null };
  return { enabled: false, reason: readinessReason(exec), detail: exec.readiness.message };
}

export function composerGates(exec: ExecutorInfo | undefined, ctx: { running: boolean }): ComposerGates {
  const send = executorGate(exec);
  const caps = exec?.capabilities;
  const permission = Object.fromEntries(
    PERMISSION_MODES.map((m): [PermissionMode, Gate] => [
      m,
      caps && permissionModeAvailable(caps, m)
        ? { enabled: true, reason: null }
        : { enabled: false, reason: "composer.perm.unsupported" },
    ]),
  ) as Record<PermissionMode, Gate>;
  const models = exec?.capabilities.modelCatalog ? exec.readiness.models : null;
  const steer: Gate = caps?.steer
    ? { enabled: true, reason: null }
    : { enabled: false, reason: "composer.steer.unsupported" };
  const stop: Gate = !ctx.running
    ? { enabled: false, reason: "composer.stop.notRunning" }
    : caps?.cancel
      ? { enabled: true, reason: null }
      : { enabled: false, reason: "composer.stop.unsupported" };
  const imageInput: Gate =
    caps?.imageInput === false
      ? { enabled: false, reason: "composer.attach.imageUnsupported" }
      : { enabled: true, reason: null };
  const fileAttachment: Gate =
    caps?.fileAttachment === false
      ? { enabled: false, reason: "composer.attach.fileUnsupported" }
      : { enabled: true, reason: null };
  return {
    send,
    models,
    permission,
    ...(caps?.readOnlyEnforcement ? { readOnlyEnforcement: caps.readOnlyEnforcement } : {}),
    steer,
    stop,
    imageInput,
    fileAttachment,
  };
}

/** The send key's action while running: the preference, falling back to queue where steering is not native. */
export function busySendMode(pref: "queue" | "steer", exec: ExecutorInfo | undefined): "queue" | "steer" {
  return pref === "steer" && exec?.capabilities.steer ? "steer" : "queue";
}

const PERMISSION_FALLBACK_ORDER: Record<PermissionMode, readonly PermissionMode[]> = {
  "read-only": ["read-only", "ask", "auto", "full"],
  full: ["full", "auto", "ask", "read-only"],
  auto: ["auto", "ask", "read-only", "full"],
  ask: ["ask", "read-only", "auto", "full"],
};

/**
 * Resolves the closest permission mode the executor supports natively.
 * Steps down monotonically (`full -> auto -> ask`, `auto -> ask`) so fallback never silently
 * escalates when a safer native mode exists.
 */
export function effectivePermission(exec: ExecutorInfo | undefined, wanted: PermissionMode): PermissionMode {
  if (!exec) return wanted;
  if (permissionModeAvailable(exec.capabilities, wanted)) return wanted;
  return PERMISSION_FALLBACK_ORDER[wanted].find((m) => permissionModeAvailable(exec.capabilities, m)) ?? wanted;
}

/** Whether this model's effort catalog is already known (pre-warmed, static, or explicitly verified empty). */
export function modelHasKnownEfforts(model: ModelOption | null | undefined): boolean {
  return Boolean(model && (model.efforts.length > 0 || model.effortsKnown === true));
}

export function defaultModel(exec: ExecutorInfo | undefined): { model: string | null; effort: string | null } {
  const models = exec?.readiness.models ?? [];
  const m = models.find((x) => x.isDefault) ?? models[0];
  const needsDynamic = Boolean(exec?.capabilities.modelEffortOptions && !modelHasKnownEfforts(m));
  return { model: m?.id ?? null, effort: needsDynamic ? null : (m?.defaultEffort ?? null) };
}

/** Whether the executor and model can use Fast service tier (e.g. Codex `serviceTier: "fast"`). */
export function modelSupportsFast(exec: ExecutorInfo | undefined, model: ModelOption | null | undefined): boolean {
  if (!exec?.capabilities.fastTier) return false;
  if (model?.supportsFast === false) return false;
  return true;
}

/** Matches a native or legacy effort value (e.g. "none", "default", "high-fast") against canonical `efforts`. */
export function matchCatalogEffort(efforts: readonly string[], effort: string | null | undefined): string | null {
  if (!effort || efforts.length === 0) return null;
  if (efforts.includes(effort)) return effort;
  const canonical = splitFastEffortToken(effort).effort;
  if (canonical && efforts.includes(canonical)) return canonical;
  return null;
}

/** Resolves the model and effort to show, keeping an explicit choice only when the catalog still offers it. */
export function resolveModel(
  exec: ExecutorInfo | undefined,
  model: string | null,
  effort: string | null,
  serviceTier?: string | null,
): { model: ModelOption | null; modelId: string | null; effort: string | null; serviceTier: string | null } {
  const models = exec?.readiness.models ?? [];
  const m =
    models.find((x) => x.id === model) ?? (model ? null : (models.find((x) => x.isDefault) ?? models[0] ?? null));
  if (!m && model && exec?.readiness.modelsOmitted) {
    return { model: null, modelId: model, effort, serviceTier: serviceTier ?? null };
  }
  if (exec?.capabilities.modelEffortOptions && !modelHasKnownEfforts(m)) {
    return { model: m, modelId: m?.id ?? model, effort, serviceTier: serviceTier ?? null };
  }
  const efforts = m?.efforts ?? [];
  const matched = matchCatalogEffort(efforts, effort);
  const e = matched ?? m?.defaultEffort ?? efforts[Math.floor((efforts.length - 1) / 2)] ?? null;
  return {
    model: m ?? null,
    modelId: m?.id ?? model,
    effort: efforts.length ? e : null,
    serviceTier: m?.serviceTiers?.find((tier) => tier.toLowerCase() === serviceTier?.toLowerCase()) ?? null,
  };
}

function isDisconnectedBuiltInExecutor(exec: ExecutorInfo): boolean {
  const sep = exec.id.indexOf("~");
  const raw = sep >= 0 ? exec.id.slice(sep + 1) : exec.id;
  return exec.kind === "builtin" || raw === "ramulus";
}

/** Executors offered by the executor chip in canonical display order; others disabled with their reason. */
export function executorChoices(executors: readonly ExecutorInfo[]): { exec: ExecutorInfo; gate: Gate }[] {
  return sortByExecutorOrder(executors.filter((exec) => !isDisconnectedBuiltInExecutor(exec))).map((exec) => ({
    exec,
    gate: executorGate(exec),
  }));
}

export function defaultExecutor(
  executors: readonly ExecutorInfo[],
  preferred: string | null,
): ExecutorInfo | undefined {
  const ordered = sortByExecutorOrder(executors.filter((exec) => !isDisconnectedBuiltInExecutor(exec)));
  const pick = ordered.find((e) => e.id === preferred);
  if (pick) return pick;
  return (
    ordered.find((e) => e.readiness.status === "ready" && e.kind === "external") ??
    ordered.find((e) => e.readiness.status === "partial" && e.kind === "external") ??
    ordered[0]
  );
}
