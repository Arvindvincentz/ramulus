// Shared multi-Host STT status cache and smart transcription target router.
// Keeps voice status pre-warmed so tapping the Mic button never blocks Safari/iOS/mobile user gestures
// behind a remote HTTP round-trip, and automatically routes dictation to the best available Host
// (Local Host -> Owning Workspace/Companion Host -> Any connected live Host with an installed STT engine).
import type { HostClient, HostSourceSummary, HostStore } from "@ramulus/client";
import type { LocalSttModelStatus, LocalVoiceStatus, VoiceSttProvider } from "@ramulus/core";

const VOICE_STATUS_TTL_MS = 20_000;
const STATUS_PROBE_TIMEOUT_MS = 5_000;

interface CachedVoiceStatus {
  status: LocalVoiceStatus;
  fetchedAt: number;
}

const statusCache = new WeakMap<object, CachedVoiceStatus>();
const inFlightReads = new WeakMap<object, Promise<LocalVoiceStatus | null>>();

export function peekCachedVoiceStatus(client: HostClient | null | undefined): LocalVoiceStatus | null {
  if (!client) return null;
  const hit = statusCache.get(client);
  if (!hit) return null;
  if (Date.now() - hit.fetchedAt > VOICE_STATUS_TTL_MS) return null;
  return hit.status;
}

export function notifyVoiceStatusUpdated(client: HostClient | null | undefined, status: LocalVoiceStatus): void {
  if (!client) return;
  statusCache.set(client, { status, fetchedAt: Date.now() });
}

export function invalidateCachedVoiceStatus(client: HostClient | null | undefined): void {
  if (!client) return;
  statusCache.delete(client);
}

export async function primeHostVoiceStatus(
  client: HostClient | null | undefined,
  options?: { force?: boolean; timeoutMs?: number },
): Promise<LocalVoiceStatus | null> {
  if (!client || typeof client.getVoiceStatus !== "function") return null;
  if (!options?.force) {
    const cached = peekCachedVoiceStatus(client);
    if (cached) return cached;
  }
  const existing = inFlightReads.get(client);
  if (existing) return existing;

  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), options?.timeoutMs ?? STATUS_PROBE_TIMEOUT_MS);
  const promise = client
    .getVoiceStatus(ctrl.signal)
    .then((status) => {
      if (status) statusCache.set(client, { status, fetchedAt: Date.now() });
      return status ?? null;
    })
    .catch(() => statusCache.get(client)?.status ?? null)
    .finally(() => {
      clearTimeout(timeout);
      if (inFlightReads.get(client) === promise) inFlightReads.delete(client);
    });
  inFlightReads.set(client, promise);
  return promise;
}

export interface HostSttReadiness {
  ready: boolean;
  hasInstalledModel: boolean;
  engineReady: boolean;
  engineInstalling: boolean;
  activeModel: LocalSttModelStatus | null;
  provider: VoiceSttProvider;
  language: string;
}

export function inspectHostSttReadiness(status: LocalVoiceStatus | null | undefined): HostSttReadiness {
  if (!status) {
    return {
      ready: false,
      hasInstalledModel: false,
      engineReady: false,
      engineInstalling: false,
      activeModel: null,
      provider: "auto",
      language: "auto",
    };
  }
  const installed = status.models.filter((m) => m.installed);
  const activeModel = installed.find((m) => m.id === status.config.activeModelId) ?? installed[0] ?? null;
  const engineReady = Boolean(
    activeModel &&
      (activeModel.engine === "sherpa_onnx"
        ? status.sherpaAvailable || status.sherpaRuntime.installed
        : status.whisperCliAvailable),
  );
  return {
    ready: Boolean(activeModel && engineReady),
    hasInstalledModel: Boolean(activeModel),
    engineReady,
    engineInstalling: Boolean(status.sherpaRuntime.installing),
    activeModel,
    provider: status.config.sttProvider,
    language: status.config.language,
  };
}

export interface VoiceHostCandidate {
  key: string;
  label: string;
  local: boolean;
  online: boolean;
  client: HostClient;
}

function sourceDisplayLabel(source: HostSourceSummary | undefined, fallback = ""): string {
  return source?.alias || source?.name || fallback;
}

/**
 * Returns candidate Hosts in priority order for STT transcription:
 * 1. Explicit `hostKey` (when pinned, e.g. Settings › Voice live test)
 * 2. Local live Host (zero WAN upload latency)
 * 3. Owning Workspace/Companion live Host
 * 4. Any other enabled live Host
 */
export function resolveVoiceHostCandidates(input: {
  hostStore: HostStore;
  workspaceId?: string | undefined;
  hostId?: string | undefined;
  hostKey?: string | undefined;
}): { candidates: VoiceHostCandidate[]; primary: VoiceHostCandidate | null } {
  const { hostStore, workspaceId, hostId, hostKey } = input;
  const state = hostStore.getState();
  const sources = state.hostSources ?? [];
  const dir = hostStore.directory;

  const toCandidate = (source: HostSourceSummary): VoiceHostCandidate | null => {
    const client = dir?.clientForHost?.(source.key) ?? (source.local ? hostStore.client : undefined);
    if (!client) return null;
    return {
      key: source.key,
      label: sourceDisplayLabel(source, source.local ? "Local" : "Host"),
      local: Boolean(source.local),
      online: Boolean(source.enabled && source.connection === "live"),
      client,
    };
  };

  if (hostKey && dir) {
    const src = sources.find((s) => s.key === hostKey);
    const client = dir.clientForHost?.(hostKey) ?? hostStore.client;
    const pinned: VoiceHostCandidate = {
      key: hostKey,
      label: sourceDisplayLabel(src, src?.local ? "Local" : "Host"),
      local: Boolean(src?.local),
      online: src ? Boolean(src.enabled && src.connection === "live") : state.connection === "live",
      client,
    };
    return { candidates: [pinned], primary: pinned };
  }

  if (dir && sources.length > 0) {
    const ordered: VoiceHostCandidate[] = [];
    const seen = new Set<string>();
    const pushSource = (src: HostSourceSummary | undefined) => {
      if (!src || seen.has(src.key)) return;
      const cand = toCandidate(src);
      if (!cand) return;
      seen.add(src.key);
      ordered.push(cand);
    };

    const owningSource = workspaceId
      ? dir.sourceForWorkspace(workspaceId)
      : hostId
        ? sources.find((s) => s.host?.id === hostId)
        : undefined;
    const localSource = sources.find((s) => s.local);

    // Prefer live local Host first (instant zero-upload loopback), then live owning Host, then any other live Host.
    if (localSource?.enabled && localSource.connection === "live") pushSource(localSource);
    if (owningSource?.enabled && owningSource.connection === "live") pushSource(owningSource);
    for (const src of sources) {
      if (src.enabled && src.connection === "live") pushSource(src);
    }
    // Keep owning/local/first source for honest diagnostics even when offline.
    const primarySource = owningSource ?? localSource ?? sources[0];
    const primary = (primarySource ? toCandidate(primarySource) : null) ?? ordered[0] ?? null;
    return { candidates: ordered, primary };
  }

  // Single-Host store (same-origin Web/H5 or unit test store without HostDirectory).
  const isLoopback =
    typeof window === "undefined" ||
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1" ||
    window.location.hostname === "[::1]";
  const single: VoiceHostCandidate = {
    key: "local",
    label: state.host?.name ?? "",
    local: isLoopback,
    online: state.connection === "live" || typeof hostStore.client.transcribeVoiceAudio === "function",
    client: hostStore.client,
  };
  return { candidates: [single], primary: single };
}

export type ResolvedVoicePlan =
  | {
      kind: "host_model";
      candidate: VoiceHostCandidate;
      status: LocalVoiceStatus;
      readiness: HostSttReadiness;
    }
  | {
      kind: "os_dictation";
      language: string;
      primary: VoiceHostCandidate | null;
      status: LocalVoiceStatus | null;
    }
  | {
      kind: "unavailable";
      reason: "no_model" | "no_engine" | "host_offline";
      primary: VoiceHostCandidate | null;
      status: LocalVoiceStatus | null;
      readiness: HostSttReadiness;
    };

// A missing key means the probe is pending. A null value is a completed, unsuccessful probe.
function selectVoicePlanFromStatuses(input: {
  candidates: readonly VoiceHostCandidate[];
  primary: VoiceHostCandidate | null;
  statuses: ReadonlyMap<string, LocalVoiceStatus | null>;
  hasBrowserSpeech: boolean;
}): ResolvedVoicePlan | { kind: "pending"; key: string } {
  const { candidates, primary, statuses, hasBrowserSpeech } = input;
  // The owning Host controls the provider even when another Host ranks higher for transcription.
  if (primary && !statuses.has(primary.key) && candidates.some((c) => c.key === primary.key)) {
    return { kind: "pending", key: primary.key };
  }
  const primaryStatus = primary ? (statuses.get(primary.key) ?? null) : null;
  const primaryReadiness = inspectHostSttReadiness(primaryStatus);

  // Honor explicit "os_dictation" preference when browser dictation is available on this platform.
  if (primaryReadiness.provider === "os_dictation" && hasBrowserSpeech) {
    return {
      kind: "os_dictation",
      language: primaryReadiness.language,
      primary,
      status: primaryStatus,
    };
  }

  // 1. Pick the highest-priority live Host with a fully ready STT model + engine.
  if (primaryReadiness.provider !== "os_dictation") {
    for (const candidate of candidates) {
      if (typeof candidate.client.transcribeVoiceAudio !== "function") continue;
      if (!statuses.has(candidate.key)) return { kind: "pending", key: candidate.key };
      const st = statuses.get(candidate.key) ?? null;
      if (!st) continue;
      const readiness = inspectHostSttReadiness(st);
      if (readiness.ready) {
        return { kind: "host_model", candidate, status: st, readiness };
      }
    }
  }

  // 2. If `auto` mode and browser dictation exists on this platform, allow browser dictation fallback.
  if (primaryReadiness.provider !== "local_model" && hasBrowserSpeech) {
    return {
      kind: "os_dictation",
      language: primaryReadiness.language,
      primary,
      status: primaryStatus,
    };
  }

  // 3. Otherwise diagnose the exact blocker so the user gets a truthful, actionable recovery step.
  let modelMissingEngine: {
    candidate: VoiceHostCandidate;
    status: LocalVoiceStatus;
    readiness: HostSttReadiness;
  } | null = null;
  let anyStatus = false;
  for (const candidate of candidates) {
    if (!statuses.has(candidate.key)) return { kind: "pending", key: candidate.key };
    const st = statuses.get(candidate.key) ?? null;
    if (!st) continue;
    anyStatus = true;
    const readiness = inspectHostSttReadiness(st);
    if (readiness.hasInstalledModel && !readiness.engineReady) {
      modelMissingEngine ??= { candidate, status: st, readiness };
    }
  }

  if (modelMissingEngine) {
    return {
      kind: "unavailable",
      reason: "no_engine",
      primary: modelMissingEngine.candidate,
      status: modelMissingEngine.status,
      readiness: modelMissingEngine.readiness,
    };
  }

  if (!anyStatus && candidates.length === 0) {
    return {
      kind: "unavailable",
      reason: "host_offline",
      primary,
      status: primaryStatus,
      readiness: primaryReadiness,
    };
  }

  return {
    kind: "unavailable",
    reason: anyStatus ? "no_model" : "host_offline",
    primary,
    status: primaryStatus,
    readiness: primaryReadiness,
  };
}

/** Stay inside the mic gesture when no missing status could change the selected plan. */
export function peekVoiceDictationPlan(input: {
  hostStore: HostStore;
  workspaceId?: string | undefined;
  hostId?: string | undefined;
  hostKey?: string | undefined;
  hasBrowserSpeech: boolean;
}): ResolvedVoicePlan | null {
  const { candidates, primary } = resolveVoiceHostCandidates(input);
  const statuses = new Map<string, LocalVoiceStatus | null>();
  for (const cand of candidates) {
    const cached = peekCachedVoiceStatus(cand.client);
    if (cached) statuses.set(cand.key, cached);
  }
  const plan = selectVoicePlanFromStatuses({ candidates, primary, statuses, hasBrowserSpeech: input.hasBrowserSpeech });
  return plan.kind === "pending" ? null : plan;
}

/** Probe in parallel, awaiting only the preferences and higher-priority candidates needed for selection. */
export async function resolveVoiceDictationPlan(input: {
  hostStore: HostStore;
  workspaceId?: string | undefined;
  hostId?: string | undefined;
  hostKey?: string | undefined;
  hasBrowserSpeech: boolean;
  force?: boolean;
}): Promise<ResolvedVoicePlan> {
  const { candidates, primary } = resolveVoiceHostCandidates(input);
  const options = input.force !== undefined ? { force: input.force } : undefined;
  const probes = new Map<string, Promise<LocalVoiceStatus | null>>();
  for (const candidate of candidates) {
    // A backup may still be running after we return, including when a client throws synchronously.
    probes.set(
      candidate.key,
      primeHostVoiceStatus(candidate.client, options).catch(() => null),
    );
  }
  const statuses = new Map<string, LocalVoiceStatus | null>();
  for (;;) {
    const plan = selectVoicePlanFromStatuses({
      candidates,
      primary,
      statuses,
      hasBrowserSpeech: input.hasBrowserSpeech,
    });
    if (plan.kind !== "pending") return plan;
    statuses.set(plan.key, (await probes.get(plan.key)) ?? null);
  }
}

/** Pre-warms voice status caches for active candidate Hosts in the background without blocking UI. */
export function prewarmVoiceHosts(input: {
  hostStore: HostStore;
  workspaceId?: string | undefined;
  hostId?: string | undefined;
  hostKey?: string | undefined;
}): void {
  const { candidates } = resolveVoiceHostCandidates(input);
  for (const cand of candidates) {
    void primeHostVoiceStatus(cand.client);
  }
}
