// Unified execution-defaults & 6-level Capability Routing engine for interactive Agents,
// delegated tasks, DAG batches, handoffs, and live Suite previews.
// Precedence: explicit > suite-override > profile > capability-slot > heterogeneous-review > inherited.
// User-Preference-First: never leaks parent model/effort across incompatible providers; consults
// synced ComposerMemory on cross-executor switches when no higher-level model/effort override exists.
import {
  type Agent,
  type CapabilityRoutingRecommendResponse,
  type CapabilityRoutingSettings,
  type CapabilitySlotBinding,
  type ExecutorId,
  type ExecutorInfo,
  executorDisplayRank,
  type HostCapacitySnapshot,
  inferRoleArchetype,
  type ProfilePackage,
  RoleArchetype,
  type RoutingSource,
  type SuitePackage,
  type SuitePreview,
  type SuitePreviewRole,
  splitFastEffortToken,
} from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import type { Executors } from "./executors.ts";

interface ProfileExecutionDefaults {
  name?: string | null | undefined;
  archetype?: RoleArchetype | null | undefined;
  executor?: ExecutorId | null | undefined;
  model?: string | null | undefined;
  effort?: string | null | undefined;
  serviceTier?: string | null | undefined;
  preferHeterogeneousFrom?: readonly string[] | null | undefined;
}

interface ComposerMemoryExecutorEntry {
  model?: string | null | undefined;
  effort?: string | null | undefined;
  serviceTier?: string | null | undefined;
  fast?: boolean | undefined;
}

export interface ComposerMemorySnapshot {
  memoryMode?: "workspace" | "global" | "off" | undefined;
  executorDefaults?: Record<string, ComposerMemoryExecutorEntry | undefined> | undefined;
  byExecutor?: Record<string, ComposerMemoryExecutorEntry | undefined> | undefined;
  byWorkspace?:
    | Record<
        string,
        | {
            byExecutor?: Record<string, ComposerMemoryExecutorEntry | undefined> | undefined;
          }
        | undefined
      >
    | undefined;
}

export interface ResolveInheritedExecutionInput {
  parent?:
    | Pick<Agent, "executor" | "model" | "effort" | "serviceTier" | "fast" | "authBindingOverride" | "profile">
    | null
    | undefined;
  requestedExecutor?: ExecutorId | null | undefined;
  fallbackExecutor?: ExecutorId | null | undefined;
  requestedModel?: string | null | undefined;
  requestedEffort?: string | null | undefined;
  requestedServiceTier?: string | null | undefined;
  requestedFast?: boolean | undefined;
  requestedAuthBindingOverride?: Agent["authBindingOverride"] | undefined;
  profile?: ProfileExecutionDefaults | null | undefined;
  isRemote?: boolean | undefined;
  executors: Executors;
}

export interface ResolveExecutionWithRoutingInput extends ResolveInheritedExecutionInput {
  suiteName?: string | null | undefined;
  capabilityRouting?: CapabilityRoutingSettings | null | undefined;
  upstreamExecutorsByProfile?: ReadonlyMap<string, ReadonlySet<ExecutorId>> | undefined;
  upstreamArchetypesByProfile?: ReadonlyMap<string, RoleArchetype | null | undefined> | undefined;
  composerMemory?: ComposerMemorySnapshot | null | undefined;
  workspaceId?: string | null | undefined;
  peerCapacity?: HostCapacitySnapshot | null | undefined;
  allowUnresolved?: boolean | undefined;
}

export interface ResolvedExecutionSettings {
  executor: ExecutorId;
  model: string | null;
  effort: string | null;
  serviceTier: string | null | undefined;
  fast: boolean | undefined;
  authBindingOverride: Agent["authBindingOverride"] | undefined;
}

export interface ResolvedExecutionWithRouting<TExecutor extends ExecutorId | null = ExecutorId> {
  executor: TExecutor;
  model: string | null;
  effort: string | null;
  serviceTier: string | null | undefined;
  fast: boolean | undefined;
  authBindingOverride: Agent["authBindingOverride"] | undefined;
  routingSource: RoutingSource;
  routingReason: string;
  heterogeneousWith: string | null;
  degradedReason: string | null;
}

function cleanOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function rawExecutorId(id: string): string {
  const sep = id.indexOf("~");
  if (sep < 0) return id;
  try {
    return decodeURIComponent(id.slice(sep + 1));
  } catch {
    return id.slice(sep + 1);
  }
}

export function readComposerMemory(repo: unknown): ComposerMemorySnapshot | null {
  if (!repo || typeof repo !== "object") return null;
  const fn = (repo as { userPreferences?: () => { data?: Record<string, unknown> } | null }).userPreferences;
  if (typeof fn !== "function") return null;
  const doc = fn.call(repo);
  const raw = doc?.data?.composer;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as ComposerMemorySnapshot;
}

function formatUnusableReason(name: string, status: string): string {
  if (status === "needs-login") return `${name} needs sign-in`;
  if (status === "not-installed") return `${name} is not installed`;
  return `${name} is unavailable (${status})`;
}

function isExecutorReadyStatus(status: string | null | undefined): boolean {
  return status === "ready" || status === "partial";
}

function checkExecutorUsable(
  id: ExecutorId,
  executors: Executors,
  isRemote = false,
  peerCapacity?: HostCapacitySnapshot | null | undefined,
): { usable: boolean; reason: string | null } {
  const localInfo = executors.info(id);
  const displayName = localInfo?.name ?? id;
  if (isRemote) {
    if (!peerCapacity) return { usable: true, reason: null };
    const remote = peerCapacity.executors.find((e) => e.id === id);
    if (!remote) return { usable: false, reason: `${displayName} is not installed` };
    if (isExecutorReadyStatus(remote.status)) return { usable: true, reason: null };
    return { usable: false, reason: formatUnusableReason(displayName, remote.status) };
  }
  if (!localInfo) return { usable: false, reason: `${id} is unavailable` };
  if (isExecutorReadyStatus(localInfo.readiness.status)) return { usable: true, reason: null };
  return { usable: false, reason: formatUnusableReason(displayName, localInfo.readiness.status) };
}

function isBuiltinExecutor(id: ExecutorId, info?: ExecutorInfo | null): boolean {
  return id === "ramulus" || info?.kind === "builtin";
}

function listUsableExecutorIds(
  executors: Executors,
  options: {
    isRemote?: boolean | undefined;
    peerCapacity?: HostCapacitySnapshot | null | undefined;
    externalOnly?: boolean | undefined;
  } = {},
): ExecutorId[] {
  const { isRemote = false, peerCapacity, externalOnly = false } = options;
  if (isRemote && peerCapacity) {
    return peerCapacity.executors
      .filter((e) => isExecutorReadyStatus(e.status))
      .filter((e) => !externalOnly || !isBuiltinExecutor(e.id, executors.info(e.id)))
      .sort((a, b) => {
        const aBuiltin = isBuiltinExecutor(a.id, executors.info(a.id)) ? 1 : 0;
        const bBuiltin = isBuiltinExecutor(b.id, executors.info(b.id)) ? 1 : 0;
        return aBuiltin - bBuiltin || executorDisplayRank(a.id) - executorDisplayRank(b.id);
      })
      .map((e) => e.id);
  }
  const infos = typeof executors.list === "function" ? executors.list() : [];
  return infos
    .filter((info) => isExecutorReadyStatus(info.readiness.status))
    .filter((info) => !externalOnly || !isBuiltinExecutor(info.id, info))
    .sort((a, b) => {
      const aBuiltin = isBuiltinExecutor(a.id, a) ? 1 : 0;
      const bBuiltin = isBuiltinExecutor(b.id, b) ? 1 : 0;
      return aBuiltin - bBuiltin || executorDisplayRank(a.id) - executorDisplayRank(b.id);
    })
    .map((info) => info.id);
}

/**
 * Matches a requested model ID against an executor's advertised model catalog:
 * exact ID first, then case-insensitive, then unique suffix/prefix-stripped match
 * (e.g. `codex/gpt-6.1-terra` <-> `gpt-6.1-terra`, `magpie/codex/gpt-6.1-terra` <-> `codex/gpt-6.1-terra`).
 */
export function findCatalogModel<T extends { id: string }>(models: readonly T[], requested: string): T | null {
  const trimmed = requested.trim();
  if (!trimmed || models.length === 0) return null;
  const exact = models.find((m) => m.id === trimmed);
  if (exact) return exact;
  const lower = trimmed.toLowerCase();
  const ci = models.find((m) => m.id.toLowerCase() === lower);
  if (ci) return ci;
  const suffixMatches = models.filter((m) => {
    const mid = m.id.toLowerCase();
    return (
      mid.endsWith(`/${lower}`) || mid.endsWith(`:${lower}`) || lower.endsWith(`/${mid}`) || lower.endsWith(`:${mid}`)
    );
  });
  return suffixMatches.length === 1 ? (suffixMatches[0] ?? null) : null;
}

/**
 * Canonicalizes a requested model alias against a local executor's advertised model catalog
 * (e.g. `codex/gpt-6.1-terra` -> `magpie/codex/gpt-6.1-terra` for Pi or `gpt-6.1-terra` for Codex)
 * so adapters receive their exact native catalog ID on first attempt without fallback catalog RPCs.
 */
export function canonicalizeModelForExecutor(
  executors: Executors,
  executor: ExecutorId,
  model: string | null | undefined,
  isRemote = false,
): string | null {
  const cleaned = cleanOptionalText(model);
  if (!cleaned || isRemote) return cleaned;
  const models = executors.info(executor)?.readiness.models ?? [];
  if (models.length === 0) return cleaned;
  return findCatalogModel(models, cleaned)?.id ?? cleaned;
}

/**
 * Checks whether `effort` is safe to carry onto `targetModel` for `executor`.
 * When the target model matches the parent's model, effort always carries through.
 * When the target model differs, effort only carries if the executor catalog
 * confirms that the target model explicitly supports that effort level.
 */
function resolveInheritedEffort(
  executors: Executors,
  executor: ExecutorId,
  targetModel: string | null,
  parentModel: string | null,
  parentEffort: string | null,
): string | null {
  if (!parentEffort) return null;
  if (targetModel === parentModel) return parentEffort;
  if (!targetModel) return null;
  const info = executors.info(executor);
  const catalogModel = findCatalogModel(info?.readiness.models ?? [], targetModel);
  if (!catalogModel) return null;
  if (catalogModel.efforts.includes(parentEffort)) return parentEffort;
  const canonical = splitFastEffortToken(parentEffort).effort;
  if (canonical && catalogModel.efforts.includes(canonical)) return canonical;
  return null;
}

function isModelSupportedByExecutor(executors: Executors, executor: ExecutorId, model: string): boolean {
  const models = executors.info(executor)?.readiness.models ?? [];
  if (models.length === 0) return true;
  return findCatalogModel(models, model) !== null;
}

function isEffortSupportedByModel(
  executors: Executors,
  executor: ExecutorId,
  targetModel: string | null,
  effort: string,
): boolean {
  const info = executors.info(executor);
  const models = info?.readiness.models ?? [];
  if (models.length === 0) return true;
  if (!targetModel) return false;
  const catalogModel = findCatalogModel(models, targetModel);
  if (!catalogModel) return false;
  const canonical = splitFastEffortToken(effort).effort;
  return (
    catalogModel.efforts.length === 0 ||
    catalogModel.efforts.includes(effort) ||
    Boolean(canonical && catalogModel.efforts.includes(canonical)) ||
    Boolean(info?.capabilities?.modelEffortOptions)
  );
}

function resolveComposerMemoryForExecutor(
  composerMemory: ComposerMemorySnapshot | null | undefined,
  workspaceId: string | null | undefined,
  executor: ExecutorId,
  executors: Executors,
): {
  model: string | null;
  effort: string | null;
  serviceTier: string | null | undefined;
  fast: boolean | undefined;
} | null {
  if (!composerMemory) return null;
  const rawExec = rawExecutorId(executor);
  if (!rawExec) return null;

  const mode = composerMemory.memoryMode ?? "workspace";
  const wsEntry = workspaceId ? composerMemory.byWorkspace?.[workspaceId]?.byExecutor?.[rawExec] : undefined;
  const pinnedEntry = composerMemory.executorDefaults?.[rawExec];
  const globalEntry = composerMemory.byExecutor?.[rawExec];

  const candidates: Array<ComposerMemoryExecutorEntry | undefined> =
    mode === "off"
      ? [pinnedEntry]
      : mode === "global"
        ? [globalEntry, pinnedEntry]
        : [wsEntry, pinnedEntry, globalEntry];

  const info = executors.info(executor);
  const models = info?.readiness.models ?? [];
  const executorAllowsFast = info?.capabilities?.fastTier !== false;

  for (const cand of candidates) {
    if (!cand) continue;
    const model = cleanOptionalText(cand.model);
    const effort = cleanOptionalText(cand.effort);
    const serviceTier = cleanOptionalText(cand.serviceTier);
    const fast = typeof cand.fast === "boolean" ? cand.fast : undefined;
    if (!model && !effort && !serviceTier && fast === undefined) continue;

    if (models.length > 0 && model) {
      const matched = findCatalogModel(models, model);
      if (!matched) continue;
      const validEffort =
        effort &&
        (matched.efforts.length === 0 || matched.efforts.includes(effort) || info?.capabilities?.modelEffortOptions)
          ? effort
          : null;
      const validServiceTier =
        serviceTier && matched.serviceTiers?.length
          ? (matched.serviceTiers.find((tier) => tier.toLowerCase() === serviceTier.toLowerCase()) ?? null)
          : serviceTier;
      const validFast = fast !== undefined && executorAllowsFast && matched.supportsFast !== false ? fast : undefined;
      return { model: matched.id, effort: validEffort, serviceTier: validServiceTier, fast: validFast };
    }
    const validFast = fast !== undefined && executorAllowsFast ? fast : undefined;
    return { model, effort, serviceTier, fast: validFast };
  }
  return null;
}

function resolveRememberedEffort(
  executors: Executors,
  executor: ExecutorId,
  targetModel: string | null,
  remembered: { model: string | null; effort: string | null; fast: boolean | undefined } | null,
): string | null {
  if (!remembered?.effort) return null;
  const info = executors.info(executor);
  const models = info?.readiness.models ?? [];
  if (models.length === 0) {
    return !targetModel || !remembered.model || targetModel === remembered.model ? remembered.effort : null;
  }
  if (!targetModel) return null;
  const catalogModel = findCatalogModel(models, targetModel);
  if (!catalogModel) return null;
  if (
    catalogModel.efforts.length === 0 ||
    catalogModel.efforts.includes(remembered.effort) ||
    info?.capabilities?.modelEffortOptions
  ) {
    return remembered.effort;
  }
  return null;
}

function resolveRememberedFast(
  executors: Executors,
  executor: ExecutorId,
  targetModel: string | null,
  remembered: { model: string | null; effort: string | null; fast: boolean | undefined } | null,
): boolean | undefined {
  if (remembered?.fast === undefined) return undefined;
  const info = executors.info(executor);
  if (info?.capabilities?.fastTier === false) return undefined;
  const models = info?.readiness.models ?? [];
  if (models.length === 0) {
    return !targetModel || !remembered.model || targetModel === remembered.model ? remembered.fast : undefined;
  }
  if (!targetModel) return !remembered.model ? remembered.fast : undefined;
  const catalogModel = findCatalogModel(models, targetModel);
  if (!catalogModel || catalogModel.supportsFast === false) return undefined;
  return remembered.fast;
}

export function resolveExecutionWithRouting(
  input: ResolveExecutionWithRoutingInput & { allowUnresolved?: false | undefined },
): ResolvedExecutionWithRouting<ExecutorId>;
export function resolveExecutionWithRouting(
  input: ResolveExecutionWithRoutingInput & { allowUnresolved: true },
): ResolvedExecutionWithRouting<ExecutorId | null>;
export function resolveExecutionWithRouting(
  input: ResolveExecutionWithRoutingInput,
): ResolvedExecutionWithRouting<ExecutorId | null>;
export function resolveExecutionWithRouting(
  input: ResolveExecutionWithRoutingInput,
): ResolvedExecutionWithRouting<ExecutorId | null> {
  const {
    parent,
    requestedExecutor,
    fallbackExecutor,
    requestedModel,
    requestedEffort,
    requestedServiceTier,
    requestedFast,
    requestedAuthBindingOverride,
    suiteName,
    profile,
    capabilityRouting,
    upstreamExecutorsByProfile,
    upstreamArchetypesByProfile,
    composerMemory,
    workspaceId,
    isRemote = false,
    peerCapacity,
    allowUnresolved = false,
    executors,
  } = input;

  const routingEnabled = capabilityRouting?.enabled !== false;
  let executor: ExecutorId | null = null;
  let routingSource: RoutingSource = "inherited";
  let routingReason = "";
  let heterogeneousWith: string | null = null;
  let degradedReason: string | null = null;

  let overrideModel: string | null = null;
  let overrideEffort: string | null = null;
  let overrideServiceTier: string | null = null;
  let slotModel: string | null = null;
  let slotEffort: string | null = null;
  let slotServiceTier: string | null = null;

  // Level 1: explicit
  const explicitExec = cleanOptionalText(requestedExecutor);
  if (explicitExec) {
    executor = explicitExec;
    routingSource = "explicit";
    routingReason = "Explicitly requested executor";
  }

  // Level 2: suite-override (also extracts model/effort-only overrides when override.executor == null)
  const override: CapabilitySlotBinding | undefined =
    routingEnabled && suiteName && profile?.name
      ? capabilityRouting?.suiteOverrides?.[suiteName]?.[profile.name]
      : undefined;

  if (override) {
    const canKeepOverrideTier = !explicitExec || override.executor == null || override.executor === explicitExec;
    if (canKeepOverrideTier) {
      overrideModel = cleanOptionalText(override.model);
      overrideEffort = cleanOptionalText(override.effort);
      overrideServiceTier = cleanOptionalText(override.serviceTier);
    }
    if (!executor && override.executor != null) {
      const check = checkExecutorUsable(override.executor, executors, isRemote, peerCapacity);
      if (check.usable) {
        executor = override.executor;
        routingSource = "suite-override";
        routingReason = `Suite override (${suiteName}/${profile?.name})`;
      } else {
        degradedReason = check.reason;
        overrideModel = null;
        overrideEffort = null;
        overrideServiceTier = null;
        if (override.fallback === "any-ready") {
          const alt = listUsableExecutorIds(executors, { isRemote, peerCapacity })[0] ?? null;
          if (alt) {
            executor = alt;
            routingSource = "degraded-fallback";
            routingReason = `Fallback to ${alt} (${degradedReason})`;
          }
        }
      }
    }
  }

  // Level 3: profile
  if (!executor && profile?.executor != null) {
    const check = checkExecutorUsable(profile.executor, executors, isRemote, peerCapacity);
    if (check.usable) {
      executor = profile.executor;
      routingSource = "profile";
      routingReason = `Pinned by Profile (${profile.name ?? "profile"})`;
    } else if (!degradedReason) {
      degradedReason = check.reason;
    }
  }

  const effectiveArchetype: RoleArchetype | null = profile
    ? inferRoleArchetype(profile.name ?? "", profile.archetype)
    : null;

  // Level 4: capability-slot
  if (!executor && routingEnabled && effectiveArchetype) {
    const slot = capabilityRouting?.slots?.[effectiveArchetype];
    if (slot?.executor != null) {
      const check = checkExecutorUsable(slot.executor, executors, isRemote, peerCapacity);
      if (check.usable) {
        executor = slot.executor;
        slotModel = cleanOptionalText(slot.model);
        slotEffort = cleanOptionalText(slot.effort);
        slotServiceTier = cleanOptionalText(slot.serviceTier);
        routingSource = "capability-slot";
        routingReason = `Capability slot (${effectiveArchetype})`;
      } else {
        if (!degradedReason) degradedReason = check.reason;
        if (slot.fallback === "any-ready") {
          const alt = listUsableExecutorIds(executors, { isRemote, peerCapacity })[0] ?? null;
          if (alt) {
            executor = alt;
            slotModel = null;
            slotEffort = null;
            slotServiceTier = null;
            routingSource = "degraded-fallback";
            routingReason = `Fallback to ${alt} (${degradedReason})`;
          }
        }
      }
    }
  }

  // Level 5: heterogeneous-review
  if (!executor && routingEnabled && capabilityRouting?.preferHeterogeneousReview !== false) {
    const explicitTargets = profile?.preferHeterogeneousFrom?.filter(Boolean) ?? [];
    const avoidTargets: string[] = [...new Set(explicitTargets)];
    if (avoidTargets.length === 0 && effectiveArchetype === "critic") {
      const isBuilderSlug = (slug: string): boolean => {
        if (upstreamArchetypesByProfile?.has(slug)) {
          return upstreamArchetypesByProfile.get(slug) === "builder";
        }
        return inferRoleArchetype(slug) === "builder";
      };
      if (upstreamExecutorsByProfile) {
        for (const slug of upstreamExecutorsByProfile.keys()) {
          if (isBuilderSlug(slug) && !avoidTargets.includes(slug)) {
            avoidTargets.push(slug);
          }
        }
      }
      if (parent?.profile && isBuilderSlug(parent.profile) && !avoidTargets.includes(parent.profile)) {
        avoidTargets.push(parent.profile);
      }
    }

    const avoidExecutors = new Set<ExecutorId>();
    for (const target of avoidTargets) {
      const set = upstreamExecutorsByProfile?.get(target);
      if (set) {
        for (const ex of set) avoidExecutors.add(ex);
      }
      if (parent?.profile === target && parent.executor) {
        avoidExecutors.add(parent.executor);
      }
    }

    const defaultInherited = parent?.executor ?? fallbackExecutor ?? null;
    if (avoidExecutors.size > 0 && defaultInherited && avoidExecutors.has(defaultInherited)) {
      const matchedSourceProfile =
        avoidTargets.find(
          (target) =>
            upstreamExecutorsByProfile?.get(target)?.has(defaultInherited) ||
            (parent?.profile === target && parent.executor === defaultInherited),
        ) ??
        avoidTargets[0] ??
        null;
      const alt =
        listUsableExecutorIds(executors, { isRemote, peerCapacity, externalOnly: true }).find(
          (candidate) => !avoidExecutors.has(candidate),
        ) ?? null;
      if (alt) {
        executor = alt;
        routingSource = degradedReason ? "degraded-fallback" : "heterogeneous-review";
        heterogeneousWith = matchedSourceProfile;
        routingReason = `Heterogeneous review avoiding ${matchedSourceProfile} (${defaultInherited})`;
      }
    }
  }

  // Level 6: inherited
  if (!executor) {
    executor = parent?.executor ?? fallbackExecutor ?? null;
    if (!executor) {
      if (allowUnresolved) {
        return {
          executor: null,
          model: null,
          effort: null,
          serviceTier: null,
          fast: undefined,
          authBindingOverride: undefined,
          routingSource: "degraded-fallback",
          routingReason: "No ready executor available",
          heterogeneousWith: null,
          degradedReason: degradedReason ?? "No ready executor available",
        };
      }
      throw new CommandError("invalid", "Provide executor when spawning an Agent without a parent Agent");
    }
    routingSource = degradedReason ? "degraded-fallback" : "inherited";
    routingReason = degradedReason
      ? `Fallback to ${executor} (${degradedReason})`
      : `Inherited from parent (${executor})`;
  }

  // Model / Effort / Fast / AuthBinding resolution (User-Preference-First)
  const sameExecutor = Boolean(parent && executor === parent.executor);
  const parentModel = cleanOptionalText(parent?.model);
  const parentEffort = cleanOptionalText(parent?.effort);
  const parentServiceTier = cleanOptionalText(parent?.serviceTier);

  // Never leak model/effort-only suiteOverrides (override.executor == null) across incompatible providers.
  if (
    override?.executor == null &&
    overrideModel !== null &&
    !isModelSupportedByExecutor(executors, executor, overrideModel)
  ) {
    overrideModel = null;
    overrideEffort = null;
    overrideServiceTier = null;
  }

  const profileModelAllowed = profile?.executor == null || profile.executor === executor;
  const profileModel = profileModelAllowed ? cleanOptionalText(profile?.model) : null;
  const profileEffort = profileModelAllowed ? cleanOptionalText(profile?.effort) : null;

  const remembered = !sameExecutor
    ? resolveComposerMemoryForExecutor(composerMemory, workspaceId, executor, executors)
    : null;

  const explicitModel = cleanOptionalText(requestedModel);
  const rawModel =
    explicitModel ??
    overrideModel ??
    slotModel ??
    profileModel ??
    (sameExecutor ? parentModel : (remembered?.model ?? null));
  const model = canonicalizeModelForExecutor(executors, executor, rawModel, isRemote);
  const canonicalParentModel =
    sameExecutor && parentModel
      ? canonicalizeModelForExecutor(executors, executor, parentModel, isRemote)
      : parentModel;
  const matchesParentModel = model === canonicalParentModel || rawModel === parentModel;

  if (
    override?.executor == null &&
    overrideEffort !== null &&
    !isEffortSupportedByModel(executors, executor, model, overrideEffort)
  ) {
    overrideEffort = null;
  }

  if (
    routingSource === "inherited" &&
    override?.executor == null &&
    (overrideModel !== null || overrideEffort !== null || overrideServiceTier !== null)
  ) {
    routingSource = "suite-override";
    routingReason = `${routingReason}; Suite override model/effort/service tier`;
  }

  const explicitEffort = cleanOptionalText(requestedEffort);
  const effort =
    explicitEffort ??
    overrideEffort ??
    slotEffort ??
    profileEffort ??
    (sameExecutor
      ? resolveInheritedEffort(executors, executor, model, matchesParentModel ? model : parentModel, parentEffort)
      : resolveRememberedEffort(executors, executor, model, remembered));

  const serviceTier =
    cleanOptionalText(requestedServiceTier) ??
    overrideServiceTier ??
    slotServiceTier ??
    cleanOptionalText(profile?.serviceTier) ??
    (sameExecutor && matchesParentModel ? parentServiceTier : (remembered?.serviceTier ?? null));

  const fast =
    requestedFast !== undefined
      ? requestedFast
      : sameExecutor && parent?.fast !== undefined && matchesParentModel
        ? parent.fast
        : !sameExecutor
          ? resolveRememberedFast(executors, executor, model, remembered)
          : undefined;

  const authBindingOverride =
    requestedAuthBindingOverride !== undefined
      ? requestedAuthBindingOverride
      : !isRemote && sameExecutor && parent?.authBindingOverride !== undefined
        ? parent.authBindingOverride
        : undefined;

  return {
    executor,
    model,
    effort,
    serviceTier,
    fast,
    authBindingOverride,
    routingSource,
    routingReason,
    heterogeneousWith,
    degradedReason,
  };
}

export function resolveInheritedExecution(input: ResolveInheritedExecutionInput): ResolvedExecutionSettings {
  const res = resolveExecutionWithRouting(input);
  return {
    executor: res.executor,
    model: res.model,
    effort: res.effort,
    serviceTier: res.serviceTier,
    fast: res.fast,
    authBindingOverride: res.authBindingOverride,
  };
}

const ARCHETYPE_PHASE_RANK: Record<RoleArchetype, number> = {
  planner: 0,
  scout: 1,
  builder: 2,
  chronicler: 3,
  critic: 4,
};

export interface ResolveSuitePreviewInput {
  suite: SuitePackage;
  getProfile: (name: string, suiteName?: string | null) => ProfilePackage | null;
  executors: Executors;
  capabilityRouting?: CapabilityRoutingSettings | null | undefined;
  composerMemory?: ComposerMemorySnapshot | null | undefined;
  workspaceId?: string | null | undefined;
  parentExecutor?: ExecutorId | null | undefined;
}

/**
 * Resolves a progressive live preview of every role in a Suite (entry profile first,
 * then delegation rule targets ordered by phase so critics observe upstream builders).
 * Never throws when zero executors are ready (`allowUnresolved: true`).
 */
export function resolveSuitePreview(input: ResolveSuitePreviewInput): SuitePreview {
  const {
    suite,
    getProfile,
    executors,
    capabilityRouting,
    composerMemory,
    workspaceId = null,
    parentExecutor = null,
  } = input;

  const readyExecutors = listUsableExecutorIds(executors);
  const readyFallback = readyExecutors[0] ?? null;

  // Collect all roles: entryProfile first, BFS over delegationRules, then any remaining suite.profiles.
  const collected = new Map<string, ProfilePackage>();
  const orderedNames: string[] = [];
  const collect = (slug: string): boolean => {
    if (collected.has(slug)) return false;
    const prof = suite.profiles.find((p) => p.name === slug) ?? getProfile(slug, suite.name);
    if (!prof) return false;
    collected.set(slug, prof);
    orderedNames.push(slug);
    return true;
  };

  const queue: string[] = [];
  if (collect(suite.orchestration.entryProfile)) {
    queue.push(suite.orchestration.entryProfile);
  }
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) continue;
    for (const rule of suite.orchestration.delegationRules) {
      if (rule.fromProfile !== current) continue;
      for (const target of rule.toProfiles) {
        if (collect(target)) queue.push(target);
      }
    }
  }
  for (const p of suite.profiles) collect(p.name);
  for (const req of suite.requiresProfiles ?? []) collect(req);
  for (const rule of suite.orchestration.delegationRules) {
    collect(rule.fromProfile);
    for (const target of rule.toProfiles) collect(target);
  }

  const entrySlug = suite.orchestration.entryProfile;
  const nonEntry = orderedNames
    .filter((slug) => slug !== entrySlug)
    .map((slug, index) => {
      const arch = inferRoleArchetype(slug, collected.get(slug)?.archetype);
      return {
        slug,
        index,
        rank: ARCHETYPE_PHASE_RANK[arch],
      };
    })
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.slug);

  const resolutionOrder = collected.has(entrySlug) ? [entrySlug, ...nonEntry] : nonEntry;

  const upstreamExecutorsByProfile = new Map<string, Set<ExecutorId>>();
  const upstreamArchetypesByProfile = new Map<string, RoleArchetype | null | undefined>();
  const resolvedRolesByName = new Map<string, SuitePreviewRole>();

  let entryResolved: ResolvedExecutionWithRouting<ExecutorId | null> | null = null;
  let entryProfileObj: ProfilePackage | null = null;

  for (const slug of resolutionOrder) {
    const profile = collected.get(slug);
    if (!profile) continue;
    const isEntry = slug === entrySlug;

    const syntheticParent: ResolveInheritedExecutionInput["parent"] = isEntry
      ? parentExecutor
        ? {
            executor: parentExecutor,
            model: null,
            effort: null,
            serviceTier: null,
            fast: undefined,
            authBindingOverride: undefined,
            profile: null,
          }
        : null
      : entryResolved?.executor
        ? {
            executor: entryResolved.executor,
            model: entryResolved.model,
            effort: entryResolved.effort,
            serviceTier: entryResolved.serviceTier,
            fast: entryResolved.fast,
            authBindingOverride: undefined,
            profile: entryProfileObj?.name ?? entrySlug,
          }
        : parentExecutor
          ? {
              executor: parentExecutor,
              model: null,
              effort: null,
              serviceTier: null,
              fast: undefined,
              authBindingOverride: undefined,
              profile: entryProfileObj?.name ?? entrySlug,
            }
          : null;

    const resolved: ResolvedExecutionWithRouting<ExecutorId | null> = resolveExecutionWithRouting({
      parent: syntheticParent,
      fallbackExecutor: parentExecutor ?? readyFallback,
      suiteName: suite.name,
      profile,
      capabilityRouting,
      upstreamExecutorsByProfile,
      upstreamArchetypesByProfile,
      composerMemory,
      workspaceId,
      isRemote: false,
      allowUnresolved: true,
      executors,
    });

    if (isEntry) {
      entryResolved = resolved;
      entryProfileObj = profile;
    }

    if (resolved.executor) {
      let set = upstreamExecutorsByProfile.get(profile.name);
      if (!set) {
        set = new Set();
        upstreamExecutorsByProfile.set(profile.name, set);
      }
      set.add(resolved.executor);
      upstreamArchetypesByProfile.set(profile.name, inferRoleArchetype(profile.name, profile.archetype));
    }

    const usability = resolved.executor
      ? checkExecutorUsable(resolved.executor, executors, false, null)
      : { usable: false, reason: resolved.degradedReason ?? "No ready executor available" };

    resolvedRolesByName.set(slug, {
      role: profile.name,
      description: profile.description,
      access: profile.access,
      archetype: profile.archetype ?? null,
      isEntry,
      resolvedExecutor: resolved.executor,
      resolvedModel: resolved.model,
      resolvedEffort: resolved.effort,
      routingSource: resolved.routingSource,
      routingReason: resolved.routingReason,
      heterogeneousWith: resolved.heterogeneousWith,
      degradedReason: resolved.degradedReason ?? (!usability.usable ? usability.reason : null),
      ready: usability.usable,
      requiredHostTags: profile.requiredHostTags ?? [],
    });
  }

  // Return roles in deterministic display order: entryProfile first, then suite.profiles / BFS order.
  const roles: SuitePreviewRole[] = [];
  const entryRole = resolvedRolesByName.get(entrySlug);
  if (entryRole) {
    roles.push(entryRole);
  }
  for (const slug of orderedNames) {
    if (slug === entrySlug) continue;
    const role = resolvedRolesByName.get(slug);
    if (role) roles.push(role);
  }

  return {
    suite: suite.name,
    category: suite.category ?? "delivery",
    mode: suite.orchestration.mode,
    entryProfile: entrySlug,
    workspaceId,
    parentExecutor,
    readyExecutorCount: readyExecutors.length,
    roles,
  };
}

/**
 * Pure read-only slot recommendation across the 5 RoleArchetypes.
 * - Keeps `model: null, effort: null, fallback: "inherit"` on recommended slots.
 * - Ensures `critic !== builder` whenever `>= 2` executors are ready.
 * - Preserves existing ready manual slots verbatim unless `overwriteExisting` is true.
 */
export function recommendCapabilityRouting(input: {
  executors: Executors;
  current: CapabilityRoutingSettings;
  overwriteExisting?: boolean | undefined;
}): CapabilityRoutingRecommendResponse {
  const { executors, current, overwriteExisting = false } = input;
  const readyExecutors = listUsableExecutorIds(executors);
  const readySet = new Set(readyExecutors);
  const externalReady = listUsableExecutorIds(executors, { externalOnly: true });
  const pool = externalReady.length > 0 ? externalReady : readyExecutors;

  const slots: Partial<Record<RoleArchetype, CapabilitySlotBinding>> = {};
  const rationale: Partial<Record<RoleArchetype, string>> = {};

  const firstPoolExecutor = pool[0];
  if (!firstPoolExecutor) {
    return {
      readyExecutors,
      recommended: {
        enabled: current.enabled,
        preferHeterogeneousReview: current.preferHeterogeneousReview,
        slots: {},
        suiteOverrides: current.suiteOverrides,
      },
      rationale: {},
    };
  }

  const pickFirst = (preferred: readonly ExecutorId[]): ExecutorId => {
    for (const id of preferred) {
      if (readySet.has(id)) return id;
    }
    return firstPoolExecutor;
  };

  const keepOrEmpty = (arch: RoleArchetype): (CapabilitySlotBinding & { executor: ExecutorId }) | null => {
    if (overwriteExisting) return null;
    const existing = current.slots[arch];
    if (existing?.executor && readySet.has(existing.executor)) {
      return { ...existing, executor: existing.executor };
    }
    return null;
  };

  const existingBuilder = keepOrEmpty("builder");
  const existingCritic = keepOrEmpty("critic");

  // 1. Builder: flagship coding executor, avoiding existingCritic when >= 2 ready executors exist.
  let builderExec: ExecutorId;
  if (existingBuilder) {
    slots.builder = existingBuilder;
    builderExec = existingBuilder.executor;
    rationale.builder = `Kept existing slot (${builderExec})`;
  } else {
    const candidates =
      readyExecutors.length >= 2 && existingCritic?.executor
        ? pool.filter((id) => id !== existingCritic.executor)
        : pool;
    builderExec = candidates[0] ?? firstPoolExecutor;
    slots.builder = { executor: builderExec, model: null, effort: null, fallback: "inherit" };
    rationale.builder = `Selected ${builderExec} for implementation tasks`;
  }

  // 2. Critic: enforce critic !== builder whenever >= 2 executors are ready.
  if (existingCritic) {
    slots.critic = existingCritic;
    rationale.critic = `Kept existing slot (${existingCritic.executor})`;
  } else if (readyExecutors.length >= 2) {
    const criticPool = readyExecutors.filter((id) => id !== builderExec);
    const externalCriticPool = externalReady.filter((id) => id !== builderExec);
    const preferredOrder: ExecutorId[] = ["claude", "codex", "gemini", "agy", "pi", "opencode"];
    const chosenPool = externalCriticPool.length > 0 ? externalCriticPool : criticPool;
    const criticExec = preferredOrder.find((id) => chosenPool.includes(id)) ?? chosenPool[0] ?? builderExec;
    slots.critic = { executor: criticExec, model: null, effort: null, fallback: "inherit" };
    rationale.critic = `Selected ${criticExec} for heterogeneous review independent from ${builderExec}`;
  } else {
    slots.critic = { executor: builderExec, model: null, effort: null, fallback: "inherit" };
    rationale.critic = `Only ${builderExec} is ready; using single available executor`;
  }

  // 3. Planner, Scout, Chronicler
  const affinityByArchetype: Record<Exclude<RoleArchetype, "builder" | "critic">, readonly ExecutorId[]> = {
    planner: ["claude", "codex", "agy", "gemini"],
    scout: ["gemini", "agy", "claude", "opencode", "codex"],
    chronicler: ["claude", "gemini", "codex", "agy"],
  };

  for (const arch of ["planner", "scout", "chronicler"] as const) {
    const preserved = keepOrEmpty(arch);
    if (preserved) {
      slots[arch] = preserved;
      rationale[arch] = `Kept existing slot (${preserved.executor})`;
      continue;
    }
    const chosen = pickFirst(affinityByArchetype[arch]);
    slots[arch] = { executor: chosen, model: null, effort: null, fallback: "inherit" };
    rationale[arch] =
      readyExecutors.length === 1
        ? `Only ${chosen} is ready; assigned to ${arch}`
        : `Recommended ${chosen} for ${arch} tasks`;
  }

  // Order slots keys canonically by RoleArchetype.options
  const orderedSlots: Partial<Record<RoleArchetype, CapabilitySlotBinding>> = {};
  const orderedRationale: Partial<Record<RoleArchetype, string>> = {};
  for (const arch of RoleArchetype.options) {
    if (slots[arch]) orderedSlots[arch] = slots[arch];
    if (rationale[arch]) orderedRationale[arch] = rationale[arch];
  }

  return {
    readyExecutors,
    recommended: {
      enabled: current.enabled,
      preferHeterogeneousReview: current.preferHeterogeneousReview,
      slots: orderedSlots,
      suiteOverrides: current.suiteOverrides,
    },
    rationale: orderedRationale,
  };
}
