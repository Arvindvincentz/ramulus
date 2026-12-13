// Pet v2.0 state projections, multi-Host switcher, virtualized stream/outbox/draft hooks,
// Inspector data hooks (Run, Radar, Files, Capabilities), Memory/Compaction, Triggers, Market, Media & Voice.
import {
  type ConnectionStatus,
  cacheScopeKey,
  type HostSourceSummary,
  type HostState,
  type HostStore,
  type MediaPriority,
  type PetConversationState,
  type PetDelegationTarget,
  type PetFilesResult,
  type PetLocalDraft,
  type PetMarketPreflightResult,
  type PetOutboxItem,
  type PetTriggerPreviewResult,
  type PetTurnTracePage,
} from "@ramulus/client";
import {
  type CommandInput,
  type CommandType,
  DEFAULT_PET_APPEARANCE,
  type ExecutorInfo,
  type HostCapacitySnapshot,
  type HostPetDefaults,
  type HostPetDefaultsPatch,
  type PetAppearance,
  type PetArtifact,
  type PetCapabilityStatus,
  type PetCompactionProposal,
  type PetConfigurePatch,
  type PetDelegation,
  type PetInstanceConfig,
  type PetMarketPack,
  type PetMarketPackCategory,
  type PetMatter,
  type PetMemoryConfidence,
  type PetMemoryEntry,
  type PetMemoryImportance,
  type PetMemoryTier,
  type PetNotificationDelivery,
  type PetNotificationRule,
  type PetPendingPermission,
  type PetPublicMessage,
  type PetRef,
  type PetStreamPhase,
  type PetSummary,
  type PetTraceEntry,
  type PetTriggerRule,
  type PetTriggerRuleInput,
  type PetTriggerRun,
  type PetTurn,
  type PetWorkerSession,
  petFsWorkspaceId,
  type RouteKind,
  type VoiceTranscribeResult,
} from "@ramulus/core";
import { type MessageKey, resolveLocalePreference, translateLoaded } from "@ramulus/i18n/runtime";
import { getPetColorway, getPetSpecies, type PetLocale, pickPatLine } from "@ramulus/pet";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { formatUserError } from "../errors.ts";
import { type CommandOutcome, runCommand, useHostStore, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";

function petLocalMsg(key: MessageKey): string {
  const loc = resolveLocalePreference(typeof document !== "undefined" ? document.documentElement.lang : undefined);
  return translateLoaded(loc, key);
}

import type { OpenBesideOption } from "../shell/api.ts";
import { useShell, useTabHidden } from "../shell/context.ts";
import { type PetViewId, useUi } from "../state/ui-store.ts";
import { openWorkspaceFile } from "../workbench/model/file-navigation.ts";
import { mediaUrlPool } from "../workbench/rich/media-pool.ts";
import {
  primeVoiceConfig,
  speakEntryMarkdown,
  stopSpeechIfActive,
  useActiveSpeechState,
} from "../workbench/voice-player.ts";
import { openPetViewTab, petTurnKey } from "./keys.ts";
import type { PetPoseState } from "./PetAvatar.tsx";

/** Tabs of the Pet right sidebar (stored in the shell's `rtab.pet`). */
export type PetPanelTab = "activity" | "workspaces" | "files" | "computer";

const EMPTY_PETS: readonly PetSummary[] = [];
const EMPTY_MESSAGES: readonly PetPublicMessage[] = [];
const EMPTY_OUTBOX: readonly PetOutboxItem[] = [];
const EMPTY_MATTERS: readonly PetMatter[] = [];
const EMPTY_WORKERS: readonly PetWorkerSession[] = [];
const EMPTY_DELEGATIONS: readonly PetDelegation[] = [];
const EMPTY_TURNS: readonly PetTurn[] = [];
const EMPTY_PERMISSIONS: readonly PetPendingPermission[] = [];
const EMPTY_ARTIFACTS: readonly PetArtifact[] = [];
const EMPTY_LIVE_TRACE: readonly PetTraceEntry[] = [];
const EMPTY_TRIGGERS: readonly PetTriggerRule[] = [];
const EMPTY_TRIGGER_RUNS: readonly PetTriggerRun[] = [];
const EMPTY_COMPACTIONS: readonly PetCompactionProposal[] = [];
const EMPTY_DELIVERIES: readonly PetNotificationDelivery[] = [];
const EMPTY_HOSTS: readonly HostSourceSummary[] = [];

const PET_CONFIG_TTL_MS = 15_000;
const PET_MATTERS_TTL_MS = 15_000;
const PET_MESSAGES_TTL_MS = 5_000;

const dedupCache = new WeakMap<HostStore, { pending: Map<string, Promise<unknown>>; fetchedAt: Map<string, number> }>();
const MAX_PET_READ_TIMESTAMPS = 256;

function runDedupedLoad<T>(
  hostStore: HostStore,
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
  force = false,
): Promise<T | undefined> {
  let cache = dedupCache.get(hostStore);
  if (!cache) {
    cache = { pending: new Map(), fetchedAt: new Map() };
    dedupCache.set(hostStore, cache);
  }
  const { pending, fetchedAt } = cache;
  if (!force) {
    const running = pending.get(key);
    if (running) return running as Promise<T>;
    const lastRead = fetchedAt.get(key);
    if (lastRead !== undefined && Date.now() - lastRead < ttlMs) return Promise.resolve(undefined);
  }
  const p = Promise.resolve()
    .then(fn)
    .then((res) => {
      if (pending.get(key) === p) {
        fetchedAt.delete(key);
        fetchedAt.set(key, Date.now());
        if (fetchedAt.size > MAX_PET_READ_TIMESTAMPS) {
          const oldest = fetchedAt.keys().next();
          if (!oldest.done) fetchedAt.delete(oldest.value);
        }
      }
      return res;
    })
    .finally(() => {
      if (pending.get(key) === p) pending.delete(key);
    });
  pending.set(key, p);
  return p;
}

function isUsableExecutor(info: ExecutorInfo): boolean {
  return info.readiness.status === "ready" || info.readiness.status === "partial";
}

import { computePetPose, rawPetId, resolvePetFromList, samePetRef, toPetRef, usePetSlice } from "./pet-ref.ts";

export { computePetPose, rawPetId, resolvePetFromList, samePetRef, toPetRef, usePetSlice };

function isHostWithinQuietHours(defaults: HostPetDefaults | null, now = new Date()): boolean {
  if (!defaults?.quietHours?.enabled) return false;
  const { start, end, timeZone } = defaults.quietHours;
  try {
    const fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: timeZone || "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = fmt.format(now).split(":");
    const hh = Number.parseInt(parts[0] ?? "0", 10);
    const mm = Number.parseInt(parts[1] ?? "0", 10);
    const curMin = hh * 60 + mm;
    const [sh, sm] = start.split(":").map((n) => Number.parseInt(n, 10));
    const [eh, em] = end.split(":").map((n) => Number.parseInt(n, 10));
    const startMin = (sh ?? 0) * 60 + (sm ?? 0);
    const endMin = (eh ?? 0) * 60 + (em ?? 0);
    if (startMin === endMin) return false;
    return startMin < endMin ? curMin >= startMin && curMin < endMin : curMin >= startMin || curMin < endMin;
  } catch {
    return false;
  }
}

async function runPetCommand<T extends CommandType>(
  hostStore: HostStore,
  type: T,
  input: CommandInput<T>,
  targetHostId?: string | null,
): Promise<CommandOutcome> {
  if (targetHostId && hostStore.directory?.commandOn) {
    const sources = hostStore.getState().hostSources ?? [];
    const matched = sources.find((s) => s.host?.id === targetHostId || s.key === targetHostId);
    if (matched) {
      try {
        const receipt = await hostStore.directory.commandOn(matched.key, type, input);
        return {
          receipt,
          error: receipt.status === "rejected" ? formatUserError(receipt.error ?? receipt.status) : null,
          transportUnknown: false,
        };
      } catch (err) {
        return {
          receipt: null,
          error: formatUserError(err),
          transportUnknown: err instanceof Error && err.name === "CommandOutcomeUnknownError",
        };
      }
    }
  }
  return runCommand(hostStore, type, input);
}

/** Light summary hook used by MobileShell, EmptyArt, NewAgent, and Onboarding. */
export interface PetSummaryView {
  pet: PetSummary | null;
  primaryPet: PetSummary | null;
  allPets: readonly PetSummary[];
  config: PetInstanceConfig | null;
  defaults: HostPetDefaults | null;
  configured: boolean;
  enabled: boolean;
  quiet: boolean;
  name: string;
  appearance: PetAppearance;
  hostName: string;
  localConnection: ConnectionStatus;
  localLive: boolean;
  locale: PetLocale;
  species: ReturnType<typeof getPetSpecies>;
  colorway: ReturnType<typeof getPetColorway>;
  pose: PetPoseState;
  activeWorkerCount: number;
  activeDelegationCount: number;
  unreadCount: number;
  blockingCount: number;
  executors: ExecutorInfo[];
  readyExecutors: ExecutorInfo[];
  defaultExecutor: ExecutorInfo | null;
}

export function usePetSummary(targetRef?: PetRef | null): PetSummaryView {
  const hostStore = useHostStore();
  const host = useHostTree((s) => s.host);
  const allPets = useHostTree((s) => s.allPets ?? s.pets ?? EMPTY_PETS);
  const primaryPetId = useHostTree((s) => s.primaryPetId);
  const defaults = useHostTree((s) => s.petDefaults);
  const hostSources = useHostTree((s) => s.hostSources);
  const localConnection = useHostTree((s) => s.hostSources?.find((source) => source.local)?.connection ?? s.connection);
  const rawExecutors = useHostTree((s) => s.executors);
  const directoryExecutorsTick = useHostTree((s) => s.hostSources?.length ?? 0);
  const executors = useMemo(() => {
    void directoryExecutorsTick;
    return hostStore.directory ? hostStore.directory.executors("local") : rawExecutors;
  }, [hostStore, rawExecutors, directoryExecutorsTick]);
  const selectedRef = useUi((s) => s.selectedPetRef);
  const locale: PetLocale = useLocale();

  const primaryPet = useMemo(() => resolvePetFromList(allPets, null, primaryPetId), [allPets, primaryPetId]);
  const effectivePet = useMemo(() => {
    const activePet = targetRef !== undefined ? resolvePetFromList(allPets, targetRef, primaryPetId) : primaryPet;
    return activePet ?? resolvePetFromList(allPets, selectedRef, primaryPetId) ?? primaryPet;
  }, [allPets, primaryPet, primaryPetId, selectedRef, targetRef]);

  const effectivePetId = effectivePet?.petId ?? null;
  const config = usePetSlice(effectivePetId, (s) => (effectivePetId ? (s.petConfigs?.[effectivePetId] ?? null) : null));
  const phase = usePetSlice(effectivePetId, (s) => (effectivePetId ? (s.petPhases?.[effectivePetId] ?? null) : null));
  const turns = usePetSlice(effectivePetId, (s) =>
    effectivePetId ? (s.petTurns?.[effectivePetId] ?? EMPTY_TURNS) : EMPTY_TURNS,
  );
  const activeTurn = useMemo(
    () => turns.find((item) => item.status === "running" || item.status === "queued") ?? null,
    [turns],
  );
  const livePhase: PetStreamPhase | null = useMemo(() => {
    if (phase) return phase;
    if (!effectivePetId || !activeTurn) return null;
    return {
      type: "pet.phase",
      petId: effectivePetId,
      turnId: activeTurn.turnId,
      phase: activeTurn.status === "queued" ? "queued" : "thinking",
      startedAt: activeTurn.startedAt ?? activeTurn.queuedAt,
    };
  }, [activeTurn, effectivePetId, phase]);

  return useMemo(() => {
    const appearance = effectivePet?.appearance ?? DEFAULT_PET_APPEARANCE;
    const enabled = effectivePet ? effectivePet.status !== "paused" && effectivePet.status !== "archived" : false;
    const quiet = Boolean(config?.quiet);
    const configured = Boolean(
      effectivePet && (effectivePet.configured !== false || effectivePet.name !== "Ramulus" || config?.configured),
    );
    const species = getPetSpecies(appearance.speciesId);
    const colorway = getPetColorway(appearance.speciesId, appearance.colorwayId);
    const pose = computePetPose(effectivePet, livePhase, quiet);

    const owningSource = effectivePet
      ? hostSources?.find((s) => s.host?.id === effectivePet.hostId)
      : hostSources?.find((s) => s.local);
    const hostName = owningSource?.alias ?? owningSource?.name ?? host?.name ?? "";

    const readyExecutors = executors.filter(isUsableExecutor);
    const preferredExecId =
      config?.mainExec.mode === "override" ? config.mainExec.executor : (defaults?.mainExecutor ?? null);
    const preferredExec = preferredExecId
      ? executors.find((e) => (e.id === preferredExecId || rawPetId(e.id) === preferredExecId) && isUsableExecutor(e))
      : null;
    const defaultExecutor = preferredExec ?? readyExecutors[0] ?? executors[0] ?? null;

    return {
      pet: effectivePet,
      primaryPet,
      allPets,
      config,
      defaults,
      configured,
      enabled,
      quiet,
      name: effectivePet?.name || "Ramulus",
      appearance,
      hostName,
      localConnection,
      localLive: localConnection === "live",
      locale,
      species,
      colorway,
      pose,
      activeWorkerCount: effectivePet?.activeWorkerCount ?? 0,
      activeDelegationCount: effectivePet?.activeDelegationCount ?? 0,
      unreadCount: effectivePet?.unreadCount ?? 0,
      blockingCount: effectivePet?.blockingCount ?? 0,
      executors,
      readyExecutors,
      defaultExecutor,
    };
  }, [
    allPets,
    config,
    defaults,
    effectivePet,
    executors,
    host?.name,
    hostSources,
    livePhase,
    localConnection,
    locale,
    primaryPet,
  ]);
}

export interface HostPetGroup {
  hostId: string;
  hostKey: string;
  hostName: string;
  local: boolean;
  connection: ConnectionStatus;
  route: RouteKind | null;
  rttMs: number | null;
  capacity: HostCapacitySnapshot | null;
  pets: readonly PetSummary[];
}

export interface PetsDirectoryView {
  allPets: readonly PetSummary[];
  petsByHost: Readonly<Record<string, readonly PetSummary[]>>;
  hostGroups: readonly HostPetGroup[];
  primaryPet: PetSummary | null;
  selectedPet: PetSummary | null;
  selectedPetRef: PetRef | null;
  selectPet: (ref: PetRef | null) => void;
  hostSources: readonly HostSourceSummary[];
  capacityByHost: Readonly<Record<string, HostCapacitySnapshot | null>>;
  hostDefaults: HostPetDefaults | null;
  routeForHost: (hostId: string) => RouteKind | null;
  connectionForHost: (hostId: string) => ConnectionStatus;
  refreshCapacity: () => Promise<void>;
}

/** Multi-Host Pet directory, switcher state, Host capacity & transport routes (`LAN / Tailscale / Relay`). */
export function usePetsDirectory(): PetsDirectoryView {
  const api = useShell();
  const hostStore = useHostStore();
  const allPets = useHostTree((s) => s.allPets ?? s.pets ?? EMPTY_PETS);
  const petsByHostState = useHostTree((s) => s.petsByHost);
  const primaryPetId = useHostTree((s) => s.primaryPetId);
  const hostSources = useHostTree((s) => s.hostSources ?? EMPTY_HOSTS);
  const capacity = useHostTree((s) => s.capacity ?? null);
  const capacityByHostState = useHostTree((s) => s.capacityByHost);
  const host = useHostTree((s) => s.host);
  const connection = useHostTree((s) => s.connection);
  const hostDefaults = useHostTree((s) => s.petDefaults);
  const selectedPetRef = useUi((s) => s.selectedPetRef);

  const selectPet = useCallback(
    (ref: PetRef | null) => {
      api.ui.getState().set((s) => ({
        selectedPetRef: ref,
        petPeekRunId: samePetRef(s.selectedPetRef, ref) ? s.petPeekRunId : null,
      }));
    },
    [api.ui],
  );

  const refreshCapacity = useCallback(async () => {
    await hostStore.directory?.refreshCapacity?.();
  }, [hostStore.directory]);

  return useMemo(() => {
    const petsByHost: Record<string, readonly PetSummary[]> = petsByHostState
      ? { ...petsByHostState }
      : host?.id
        ? { [host.id]: allPets }
        : {};

    const capacityByHost: Record<string, HostCapacitySnapshot | null> = capacityByHostState
      ? { ...capacityByHostState }
      : host?.id
        ? { [host.id]: capacity }
        : {};

    const hostGroups: HostPetGroup[] = [];
    const seenHosts = new Set<string>();
    for (const src of hostSources) {
      const hid = src.host?.id ?? src.key;
      seenHosts.add(hid);
      hostGroups.push({
        hostId: hid,
        hostKey: src.key,
        hostName: src.alias ?? src.name ?? src.host?.name ?? src.key,
        local: src.local,
        connection: src.connection,
        route: src.path,
        rttMs: src.rttMs ?? null,
        capacity: capacityByHost[hid] ?? null,
        pets: petsByHost[hid] ?? EMPTY_PETS,
      });
    }
    if (host?.id && !seenHosts.has(host.id)) {
      hostGroups.push({
        hostId: host.id,
        hostKey: "local",
        hostName: host.name,
        local: host.kind === "local",
        connection,
        route: null,
        rttMs: null,
        capacity: capacityByHost[host.id] ?? capacity,
        pets: petsByHost[host.id] ?? allPets,
      });
    }

    const primaryPet = resolvePetFromList(allPets, null, primaryPetId);
    const selectedPet = resolvePetFromList(allPets, selectedPetRef, primaryPetId);

    const routeForHost = (hostId: string): RouteKind | null =>
      hostSources.find((s) => s.host?.id === hostId || s.key === hostId)?.path ?? null;

    const connectionForHost = (hostId: string): ConnectionStatus =>
      hostSources.find((s) => s.host?.id === hostId || s.key === hostId)?.connection ??
      (host?.id === hostId ? connection : "reconnecting");

    return {
      allPets,
      petsByHost,
      hostGroups,
      primaryPet,
      selectedPet,
      selectedPetRef,
      selectPet,
      hostSources,
      capacityByHost,
      hostDefaults,
      routeForHost,
      connectionForHost,
      refreshCapacity,
    };
  }, [
    allPets,
    capacity,
    capacityByHostState,
    connection,
    host?.id,
    host?.kind,
    host?.name,
    hostDefaults,
    hostSources,
    petsByHostState,
    primaryPetId,
    refreshCapacity,
    selectPet,
    selectedPetRef,
  ]);
}

/** Loads and returns the full `PetInstanceConfig` and `HostPetDefaults` for the given Pet. */
export function useSelectedPetConfig(petId: string | null | undefined) {
  const hostStore = useHostStore();
  const t = useT();
  const hostDefaults = useHostTree((s) => s.petDefaults);
  const config = useSyncExternalStore(
    useCallback(
      (l) => {
        if (!petId) return () => {};
        return hostStore.subscribePet ? hostStore.subscribePet(petId, l, false) : hostStore.subscribe(l);
      },
      [hostStore, petId],
    ),
    useCallback(() => (petId ? (hostStore.getState().petConfigs?.[petId] ?? null) : null), [hostStore, petId]),
    useCallback(() => (petId ? (hostStore.getState().petConfigs?.[petId] ?? null) : null), [hostStore, petId]),
  );

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(
    async (force = false) => {
      if (!petId) return null;
      const hasCached = Boolean(hostStore.getState().petConfigs?.[petId]);
      if (!hasCached) setLoading(true);
      setError(null);
      try {
        const res = await runDedupedLoad(
          hostStore,
          `config:${petId}`,
          hasCached ? PET_CONFIG_TTL_MS : 0,
          async () => (await hostStore.loadPetConfig?.(petId)) ?? null,
          force,
        );
        const loaded = res ?? hostStore.getState().petConfigs?.[petId] ?? null;
        if (!loaded) setError(t("err.hostResourceMissing"));
        return loaded;
      } catch (err) {
        setError(formatUserError(err));
        return null;
      } finally {
        setLoading(false);
      }
    },
    [hostStore, petId, t],
  );

  useEffect(() => {
    if (!petId) return;
    void refresh(false);
  }, [petId, refresh]);

  return { config, hostDefaults, loading, error, refresh: () => refresh(true) };
}

/** Granular Pet stream hook: virtualized public messages, phase bar, Outbox, local draft, and 1.2s reconnect state. */
export function usePetStream(
  petId: string | null | undefined,
  matterId?: string | null,
  options?: { includeDraft?: boolean },
) {
  const includeDraft = options?.includeDraft ?? true;
  const hostStore = useHostStore();
  const hidden = useTabHidden();
  const disconnectNoticeVisible = useHostTree((s) => Boolean(s.disconnectNoticeVisible));
  const silentReconnectGrace = useHostTree((s) => Boolean(s.silentReconnectGrace));

  const subscribe = useCallback(
    (l: () => void) => {
      if (!petId || hidden) return () => {};
      if (hostStore.subscribePet) return hostStore.subscribePet(petId, l);
      return hostStore.subscribe(l);
    },
    [hidden, hostStore, petId],
  );

  const conv: PetConversationState | undefined = useSyncExternalStore(
    subscribe,
    useCallback(
      () =>
        petId ? (hostStore.getPetConversation?.(petId) ?? hostStore.getState().petConversations?.[petId]) : undefined,
      [hostStore, petId],
    ),
    useCallback(
      () =>
        petId ? (hostStore.getPetConversation?.(petId) ?? hostStore.getState().petConversations?.[petId]) : undefined,
      [hostStore, petId],
    ),
  );

  const phase: PetStreamPhase | null = useSyncExternalStore(
    subscribe,
    useCallback(() => (petId ? (hostStore.getState().petPhases?.[petId] ?? null) : null), [hostStore, petId]),
    useCallback(() => (petId ? (hostStore.getState().petPhases?.[petId] ?? null) : null), [hostStore, petId]),
  );

  const outbox: readonly PetOutboxItem[] = useSyncExternalStore(
    subscribe,
    useCallback(
      () => (petId ? (hostStore.getState().petOutbox?.[petId] ?? EMPTY_OUTBOX) : EMPTY_OUTBOX),
      [hostStore, petId],
    ),
    useCallback(
      () => (petId ? (hostStore.getState().petOutbox?.[petId] ?? EMPTY_OUTBOX) : EMPTY_OUTBOX),
      [hostStore, petId],
    ),
  );

  const draft: PetLocalDraft | null = useSyncExternalStore(
    subscribe,
    useCallback(
      () => (includeDraft && petId ? (hostStore.getState().petDrafts?.[petId] ?? null) : null),
      [hostStore, includeDraft, petId],
    ),
    useCallback(
      () => (includeDraft && petId ? (hostStore.getState().petDrafts?.[petId] ?? null) : null),
      [hostStore, includeDraft, petId],
    ),
  );

  useEffect(() => {
    if (!petId || hidden) return;
    const convNow = hostStore.getPetConversation?.(petId) ?? hostStore.getState().petConversations?.[petId];
    const hasFreshMessages = Boolean(
      convNow?.status === "ready" && !convNow.cached && (convNow.matterId ?? null) === (matterId ?? null),
    );
    void runDedupedLoad(
      hostStore,
      `messages:${petId}:${matterId ?? ""}`,
      hasFreshMessages ? PET_MESSAGES_TTL_MS : 0,
      async () =>
        hostStore.loadPetMessages?.(petId, {
          ...(matterId !== undefined ? { matterId } : {}),
        }),
      false,
    );
  }, [hidden, hostStore, matterId, petId]);

  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    },
    [],
  );

  const loadOlder = useCallback(
    async (limit?: number) => {
      if (!petId) return;
      await hostStore.loadOlderPetMessages?.(petId, limit);
    },
    [hostStore, petId],
  );

  const loadNewer = useCallback(
    async (limit?: number) => {
      if (!petId) return;
      await hostStore.loadNewerPetMessages?.(petId, limit);
    },
    [hostStore, petId],
  );

  const reload = useCallback(
    async (forceTail = true) => {
      if (!petId) return;
      await runDedupedLoad(
        hostStore,
        `messages:${petId}:${matterId ?? ""}`,
        0,
        async () =>
          hostStore.loadPetMessages?.(petId, {
            forceTail,
            ...(matterId !== undefined ? { matterId } : {}),
          }),
        true,
      );
    },
    [hostStore, matterId, petId],
  );

  const setScrollAnchorSeq = useCallback(
    (seq: number | null) => {
      if (!petId) return;
      hostStore.setPetScrollAnchor?.(petId, seq);
    },
    [hostStore, petId],
  );

  const scrollAnchorSeq = petId ? (hostStore.getPetScrollAnchor?.(petId) ?? null) : null;

  const setDraft = useCallback(
    (text: string, opts?: { matterId?: string | null; mode?: "queue" | "steer"; immediate?: boolean }) => {
      if (!petId) return;
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      const flush = () => {
        void hostStore.savePetDraft?.(petId, {
          text,
          matterId: opts?.matterId !== undefined ? opts.matterId : (matterId ?? null),
          mode: opts?.mode ?? "queue",
        });
      };
      if (opts?.immediate) flush();
      else draftTimerRef.current = setTimeout(flush, 250);
    },
    [hostStore, matterId, petId],
  );

  const clearDraft = useCallback(async () => {
    if (!petId) return;
    if (draftTimerRef.current) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    await hostStore.clearPetDraft?.(petId);
  }, [hostStore, petId]);

  const sendMessage = useCallback(
    async (input: Omit<CommandInput<"pet.send">, "petId">, commandId?: string): Promise<PetOutboxItem | null> => {
      if (!petId) return null;
      return hostStore.sendPetOutbox
        ? hostStore.sendPetOutbox(petId, input, commandId)
        : runCommand(hostStore, "pet.send", { petId, ...input }, commandId).then(() => null);
    },
    [hostStore, petId],
  );

  const answerChoice = useCallback(
    async (messageId: string, choiceId: string, note?: string): Promise<CommandOutcome> => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.choice.answer", {
        petId,
        messageId,
        choiceId,
        ...(note ? { note } : {}),
      });
    },
    [hostStore, petId],
  );

  const cancelTurn = useCallback(
    async (turnId?: string, opts?: { withdrawMessage?: boolean }): Promise<CommandOutcome> => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const resolvedTurnId =
        turnId ??
        hostStore.getState().petTurns?.[petId]?.find((t) => t.status === "running" || t.status === "queued")?.turnId;
      if (!resolvedTurnId)
        return { receipt: null, error: petLocalMsg("pet.err.noActiveTurn"), transportUnknown: false };
      return runCommand(hostStore, "pet.turn.cancel", {
        petId,
        turnId: resolvedTurnId,
        ...(opts?.withdrawMessage ? { withdrawMessage: true } : {}),
      });
    },
    [hostStore, petId],
  );

  const retryTurn = useCallback(
    async (turnId: string): Promise<CommandOutcome> => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.turn.retry", { petId, turnId });
    },
    [hostStore, petId],
  );

  const checkTurn = useCallback(
    async (turnId: string): Promise<CommandOutcome> => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.turn.check", { petId, turnId });
    },
    [hostStore, petId],
  );

  const answerPermission = useCallback(
    async (turnId: string, requestId: string, decision: "allow" | "allow_always" | "deny"): Promise<CommandOutcome> => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.permission.answer", { petId, turnId, requestId, decision });
    },
    [hostStore, petId],
  );

  const markRead = useCallback(
    async (lastReadSeq: number): Promise<CommandOutcome> => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.markRead", { petId, lastReadSeq });
    },
    [hostStore, petId],
  );

  const reconcileOutbox = useCallback(
    async (commandId?: string) => {
      if (!petId) return [];
      return (await hostStore.reconcilePetOutbox?.(petId, commandId)) ?? [];
    },
    [hostStore, petId],
  );

  const retryOutbox = useCallback(
    async (commandId: string) => {
      if (!petId) return null;
      return (await hostStore.retryPetOutboxItem?.(petId, commandId)) ?? null;
    },
    [hostStore, petId],
  );

  const dismissOutbox = useCallback(
    async (commandId: string) => {
      if (!petId) return;
      await hostStore.dismissPetOutboxItem?.(petId, commandId);
    },
    [hostStore, petId],
  );

  const messages = useMemo(() => {
    const raw = conv?.messages ?? EMPTY_MESSAGES;
    if (!matterId) return raw;
    return raw.filter((m) => m.matterId === matterId);
  }, [conv?.messages, matterId]);

  return {
    messages,
    status: conv?.status ?? "loading",
    error: conv?.error ?? null,
    cached: conv?.cached ?? false,
    hasOlder: conv?.hasMore ?? false,
    hasMore: conv?.hasMore ?? false,
    hasNewer: conv?.hasNewer ?? false,
    loadingOlder: conv?.loadingOlder ?? false,
    loadingNewer: conv?.loadingNewer ?? false,
    loadOlder,
    loadNewer,
    reload,
    scrollAnchorSeq,
    setScrollAnchorSeq,
    phase,
    outbox,
    draft,
    setDraft,
    clearDraft,
    sendMessage,
    answerChoice,
    cancelTurn,
    retryTurn,
    checkTurn,
    answerPermission,
    markRead,
    reconcileOutbox,
    retryOutbox,
    dismissOutbox,
    disconnectNoticeVisible,
    silentReconnectGrace,
  };
}

const NOOP_PET_UNSUB = () => {};

function subscribePetOrNoop(
  hostStore: ReturnType<typeof useHostStore>,
  petId: string | null | undefined,
  l: () => void,
) {
  if (!petId) return NOOP_PET_UNSUB;
  return hostStore.subscribePet ? hostStore.subscribePet(petId, l, false) : hostStore.subscribe(l);
}

/** Narrow local draft subscription for PetComposer so typing never re-renders PetTalkView or PetStream. */
export function usePetDraft(petId: string | null | undefined, enabled = true): PetLocalDraft | null {
  const hostStore = useHostStore();
  const subscribe = useCallback(
    (l: () => void) => (enabled ? subscribePetOrNoop(hostStore, petId, l) : NOOP_PET_UNSUB),
    [enabled, hostStore, petId],
  );
  const read = useCallback(
    () => (enabled && petId ? (hostStore.getState().petDrafts?.[petId] ?? null) : null),
    [enabled, hostStore, petId],
  );
  return useSyncExternalStore(subscribe, read, read);
}

const EMPTY_PENDING_QUESTIONS: readonly PetPublicMessage[] = [];

function isUnansweredQuestion(m: PetPublicMessage): boolean {
  return m.role === "pet" && m.intent === "question" && m.choices.length > 0 && !m.choices.some((c) => c.chosen);
}

/**
 * Lightweight selector for unanswered Pet questions (used by PetPanel without subscribing to
 * streaming message deltas, phase ticks, outbox, or draft edits).
 */
export function usePetPendingQuestions(petId: string | null | undefined) {
  const hostStore = useHostStore();
  const prevRef = useRef<readonly PetPublicMessage[]>(EMPTY_PENDING_QUESTIONS);

  const subscribe = useCallback((l: () => void) => subscribePetOrNoop(hostStore, petId, l), [hostStore, petId]);
  const read = useCallback((): readonly PetPublicMessage[] => {
    if (!petId) return EMPTY_PENDING_QUESTIONS;
    const conv = hostStore.getPetConversation?.(petId) ?? hostStore.getState().petConversations?.[petId];
    const msgs = conv?.messages;
    if (!msgs || msgs.length === 0) {
      prevRef.current = EMPTY_PENDING_QUESTIONS;
      return EMPTY_PENDING_QUESTIONS;
    }
    const next = msgs.filter(isUnansweredQuestion);
    const prev = prevRef.current;
    if (next.length === 0) {
      prevRef.current = EMPTY_PENDING_QUESTIONS;
      return EMPTY_PENDING_QUESTIONS;
    }
    if (next.length === prev.length && next.every((m, idx) => m === prev[idx])) {
      return prev;
    }
    prevRef.current = next;
    return next;
  }, [hostStore, petId]);

  const questions = useSyncExternalStore(subscribe, read, read);

  const answerChoice = useCallback(
    async (messageId: string, choiceId: string, note?: string): Promise<CommandOutcome> => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.choice.answer", {
        petId,
        messageId,
        choiceId,
        ...(note ? { note } : {}),
      });
    },
    [hostStore, petId],
  );

  return { questions, answerChoice };
}

/** Pet Matters hook (`active`, `blocked`, `resolved`, `archived`) + CRUD commands. */
export function usePetMatters(petId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const dest = useUi((s) => s.dest);
  const petView = useUi((s) => s.petView);
  const petActiveMatterSlug = useUi((s) => s.petActiveMatterSlug);
  const petPanelTab = useUi((s) => s.rtab.pet ?? "activity");
  const rightOpen = useUi((s) => s.right);
  const matters = useSyncExternalStore(
    useCallback((l) => subscribePetOrNoop(hostStore, petId, l), [hostStore, petId]),
    useCallback(
      () => (petId ? (hostStore.getState().petMatters?.[petId] ?? EMPTY_MATTERS) : EMPTY_MATTERS),
      [hostStore, petId],
    ),
    useCallback(
      () => (petId ? (hostStore.getState().petMatters?.[petId] ?? EMPTY_MATTERS) : EMPTY_MATTERS),
      [hostStore, petId],
    ),
  );

  const loadMatters = useCallback(
    async (force = false) => {
      if (!petId) return [];
      const hasCached = hostStore.getState().petMatters?.[petId] !== undefined;
      const res = await runDedupedLoad(
        hostStore,
        `matters:${petId}`,
        hasCached ? PET_MATTERS_TTL_MS : 0,
        async () => (await hostStore.loadPetMatters?.(petId)) ?? [],
        force,
      );
      return res ?? hostStore.getState().petMatters?.[petId] ?? [];
    },
    [hostStore, petId],
  );

  const refresh = useCallback(() => loadMatters(true), [loadMatters]);

  // Defer eager `/matters` fetch when switching Pets in Talk view unless Matters/Activity/active matter is visible.
  const shouldAutoFetch =
    !tabHidden &&
    dest === "pet" &&
    (petView !== "talk" || petActiveMatterSlug !== null || (rightOpen && petPanelTab === "activity"));

  useEffect(() => {
    if (!petId || !shouldAutoFetch) return;
    void loadMatters(false);
  }, [loadMatters, petId, shouldAutoFetch]);

  const activeMatters = useMemo(() => matters.filter((m) => m.status !== "archived"), [matters]);
  const archivedMatters = useMemo(() => matters.filter((m) => m.status === "archived"), [matters]);

  const createMatter = useCallback(
    async (input: Omit<CommandInput<"pet.matter.create">, "petId">) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.matter.create", { petId, ...input });
    },
    [hostStore, petId],
  );

  const updateMatter = useCallback(
    async (matterId: string, patch: Omit<CommandInput<"pet.matter.update">, "petId" | "matterId">) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.matter.update", { petId, matterId, ...patch });
    },
    [hostStore, petId],
  );

  const resolveMatter = useCallback(
    async (matterId: string, summary?: string) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.matter.resolve", { petId, matterId, ...(summary ? { summary } : {}) });
    },
    [hostStore, petId],
  );

  const archiveMatter = useCallback(
    async (matterId: string) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.matter.archive", { petId, matterId });
    },
    [hostStore, petId],
  );

  return {
    matters,
    activeMatters,
    archivedMatters,
    refresh,
    createMatter,
    updateMatter,
    resolveMatter,
    archiveMatter,
  };
}

/** Pet Workers hook + start/send/stop/archive commands. */
export function usePetWorkers(petId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const workers = useSyncExternalStore(
    useCallback((l) => subscribePetOrNoop(hostStore, petId, l), [hostStore, petId]),
    useCallback(
      () => (petId ? (hostStore.getState().petWorkers?.[petId] ?? EMPTY_WORKERS) : EMPTY_WORKERS),
      [hostStore, petId],
    ),
    useCallback(
      () => (petId ? (hostStore.getState().petWorkers?.[petId] ?? EMPTY_WORKERS) : EMPTY_WORKERS),
      [hostStore, petId],
    ),
  );

  const refresh = useCallback(async () => {
    if (!petId) return [];
    return (await hostStore.loadPetWorkers?.(petId)) ?? [];
  }, [hostStore, petId]);

  useEffect(() => {
    if (!petId || tabHidden) return;
    void refresh();
  }, [petId, refresh, tabHidden]);

  const activeWorkers = useMemo(
    () => workers.filter((w) => w.status === "queued" || w.status === "running"),
    [workers],
  );

  const startWorker = useCallback(
    async (input: Omit<CommandInput<"pet.worker.start">, "petId">) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.worker.start", { petId, ...input });
    },
    [hostStore, petId],
  );

  const sendWorker = useCallback(
    async (workerId: string, text: string) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.worker.send", { petId, workerId, text });
    },
    [hostStore, petId],
  );

  const stopWorker = useCallback(
    async (workerId: string) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.worker.stop", { petId, workerId });
    },
    [hostStore, petId],
  );

  const archiveWorker = useCallback(
    async (workerId: string) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.worker.archive", { petId, workerId });
    },
    [hostStore, petId],
  );

  return { workers, activeWorkers, refresh, startWorker, sendWorker, stopWorker, archiveWorker };
}

/** Pet Delegations hook (`local`, `peer_direct`, `client_relay`, `reply`, `cancel`, `targets`). */
export function usePetDelegations(petId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const delegations = useSyncExternalStore(
    useCallback((l) => subscribePetOrNoop(hostStore, petId, l), [hostStore, petId]),
    useCallback(
      () => (petId ? (hostStore.getState().petDelegations?.[petId] ?? EMPTY_DELEGATIONS) : EMPTY_DELEGATIONS),
      [hostStore, petId],
    ),
    useCallback(
      () => (petId ? (hostStore.getState().petDelegations?.[petId] ?? EMPTY_DELEGATIONS) : EMPTY_DELEGATIONS),
      [hostStore, petId],
    ),
  );

  const [targets, setTargets] = useState<PetDelegationTarget[]>([]);
  const [loadingTargets, setLoadingTargets] = useState(false);

  const refresh = useCallback(async () => {
    if (!petId) return [];
    return (await hostStore.loadPetDelegations?.(petId)) ?? [];
  }, [hostStore, petId]);

  const refreshTargets = useCallback(async () => {
    if (!hostStore.client.pet) return [];
    setLoadingTargets(true);
    try {
      const list = await hostStore.client.pet.delegationTargets();
      setTargets(list);
      return list;
    } catch {
      return [];
    } finally {
      setLoadingTargets(false);
    }
  }, [hostStore]);

  useEffect(() => {
    if (!petId || tabHidden) return;
    void refresh();
  }, [petId, refresh, tabHidden]);

  const startDelegation = useCallback(
    async (input: Omit<CommandInput<"pet.delegate.start">, "fromPetId">) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.delegate.start", { fromPetId: petId, ...input });
    },
    [hostStore, petId],
  );

  const replyDelegation = useCallback(
    async (delegationId: string, text: string) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.delegate.reply", { petId, delegationId, text });
    },
    [hostStore, petId],
  );

  const cancelDelegation = useCallback(
    async (delegationId: string) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.delegate.cancel", { petId, delegationId });
    },
    [hostStore, petId],
  );

  return {
    delegations,
    targets,
    loadingTargets,
    refresh,
    refreshTargets,
    startDelegation,
    replyDelegation,
    cancelDelegation,
  };
}

/** Pet Turns hook for L2 Run Inspector & cancellation. */
export function usePetTurns(petId: string | null | undefined, limit = 40) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const turns = useSyncExternalStore(
    useCallback((l) => subscribePetOrNoop(hostStore, petId, l), [hostStore, petId]),
    useCallback(
      () => (petId ? (hostStore.getState().petTurns?.[petId] ?? EMPTY_TURNS) : EMPTY_TURNS),
      [hostStore, petId],
    ),
    useCallback(
      () => (petId ? (hostStore.getState().petTurns?.[petId] ?? EMPTY_TURNS) : EMPTY_TURNS),
      [hostStore, petId],
    ),
  );

  const refresh = useCallback(async () => {
    if (!petId) return [];
    return (await hostStore.loadPetTurns?.(petId, limit)) ?? [];
  }, [hostStore, limit, petId]);

  useEffect(() => {
    if (!petId || tabHidden) return;
    void refresh();
  }, [petId, refresh, tabHidden]);

  const activeTurn = useMemo(() => turns.find((t) => t.status === "running" || t.status === "queued") ?? null, [turns]);

  const cancelTurn = useCallback(
    async (turnId?: string) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const resolvedTurnId = turnId ?? turns.find((t) => t.status === "running" || t.status === "queued")?.turnId;
      if (!resolvedTurnId)
        return { receipt: null, error: petLocalMsg("pet.err.noActiveTurn"), transportUnknown: false };
      return runCommand(hostStore, "pet.turn.cancel", { petId, turnId: resolvedTurnId });
    },
    [hostStore, petId, turns],
  );

  return { turns, activeTurn, refresh, cancelTurn };
}

/** Pending native permission requests for a Pet (live SSE + initial snapshot/read). */
export function usePetPermissions(petId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const permissions = useSyncExternalStore(
    useCallback((l) => subscribePetOrNoop(hostStore, petId, l), [hostStore, petId]),
    useCallback(
      () => (petId ? (hostStore.getState().petPermissions?.[petId] ?? EMPTY_PERMISSIONS) : EMPTY_PERMISSIONS),
      [hostStore, petId],
    ),
    useCallback(
      () => (petId ? (hostStore.getState().petPermissions?.[petId] ?? EMPTY_PERMISSIONS) : EMPTY_PERMISSIONS),
      [hostStore, petId],
    ),
  );

  const refresh = useCallback(async () => {
    if (!petId) return EMPTY_PERMISSIONS;
    return (await hostStore.loadPetPermissions?.(petId)) ?? EMPTY_PERMISSIONS;
  }, [hostStore, petId]);

  useEffect(() => {
    if (!petId || tabHidden) return;
    void refresh();
  }, [petId, refresh, tabHidden]);

  const answerPermission = useCallback(
    async (turnId: string, requestId: string, decision: "allow" | "allow_always" | "deny") => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.permission.answer", { petId, turnId, requestId, decision });
    },
    [hostStore, petId],
  );

  return { permissions, refresh, answerPermission };
}

/** Published & shared Pet artifacts index (powers the Files -> Published Artifacts sub-tab). */
export function usePetArtifacts(petId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const [loading, setLoading] = useState(false);

  const artifacts = useSyncExternalStore(
    useCallback((l) => subscribePetOrNoop(hostStore, petId, l), [hostStore, petId]),
    useCallback(
      () => (petId ? (hostStore.getState().petArtifacts?.[petId] ?? EMPTY_ARTIFACTS) : EMPTY_ARTIFACTS),
      [hostStore, petId],
    ),
    useCallback(
      () => (petId ? (hostStore.getState().petArtifacts?.[petId] ?? EMPTY_ARTIFACTS) : EMPTY_ARTIFACTS),
      [hostStore, petId],
    ),
  );

  const refresh = useCallback(async () => {
    if (!petId) return EMPTY_ARTIFACTS;
    setLoading(true);
    try {
      return (await hostStore.loadPetArtifacts?.(petId)) ?? EMPTY_ARTIFACTS;
    } finally {
      setLoading(false);
    }
  }, [hostStore, petId]);

  useEffect(() => {
    if (!petId || tabHidden) return;
    void refresh();
  }, [petId, refresh, tabHidden]);

  return { artifacts, loading, refresh };
}

/** Live SSE trace entries streamed for a running Pet turn. */
export function usePetLiveTrace(petId: string | null | undefined, turnId: string | null | undefined) {
  const hostStore = useHostStore();
  return useSyncExternalStore(
    useCallback((l) => subscribePetOrNoop(hostStore, petId, l), [hostStore, petId]),
    useCallback(
      () => (turnId ? (hostStore.getState().petLiveTraces?.[turnId] ?? EMPTY_LIVE_TRACE) : EMPTY_LIVE_TRACE),
      [hostStore, turnId],
    ),
    useCallback(
      () => (turnId ? (hostStore.getState().petLiveTraces?.[turnId] ?? EMPTY_LIVE_TRACE) : EMPTY_LIVE_TRACE),
      [hostStore, turnId],
    ),
  );
}

/** L3 `TurnDetailView` paginated private trace reader with server-side `filter`. */
export function usePetTurnTrace(
  petId: string | null | undefined,
  turnId: string | null | undefined,
  options?: { filter?: string; pageSize?: number },
) {
  const hostStore = useHostStore();
  const pageSize = options?.pageSize ?? 50;
  const filter = options?.filter ?? "";
  const [entries, setEntries] = useState<Record<string, unknown>[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const offsetRef = useRef(0);

  const fetchPage = useCallback(
    async (reset: boolean) => {
      if (!petId || !turnId || !hostStore.client.pet) return null;
      const offset = reset ? 0 : offsetRef.current;
      setLoading(true);
      setError(null);
      try {
        const page: PetTurnTracePage = await hostStore.client.pet.turnTrace(petId, turnId, {
          offset,
          limit: pageSize,
          ...(filter.trim() ? { filter: filter.trim() } : {}),
        });
        setEntries((prev) => (reset ? page.entries : [...prev, ...page.entries]));
        offsetRef.current = offset + page.entries.length;
        setTotal(page.total);
        setHasMore(page.hasMore);
        return page;
      } catch (err) {
        setError(formatUserError(err));
        return null;
      } finally {
        setLoading(false);
      }
    },
    [filter, hostStore, pageSize, petId, turnId],
  );

  useEffect(() => {
    offsetRef.current = 0;
    setEntries([]);
    setTotal(0);
    setHasMore(false);
    if (petId && turnId) {
      void fetchPage(true);
    }
  }, [fetchPage, petId, turnId]);

  const loadMore = useCallback(() => fetchPage(false), [fetchPage]);
  const refresh = useCallback(() => fetchPage(true), [fetchPage]);

  return { entries, total, hasMore, loading, error, loadMore, refresh };
}

/** Three-tier Memory (`hot`, `warm`, `archive`) + Worker semantic Compaction diff/apply/rollback hook. */
export function usePetMemory(petId: string | null | undefined, options?: { tier?: PetMemoryTier; q?: string }) {
  const hostStore = useHostStore();
  const tier = options?.tier;
  const q = options?.q;

  const compactions = useSyncExternalStore(
    useCallback((l) => subscribePetOrNoop(hostStore, petId, l), [hostStore, petId]),
    useCallback(
      () => (petId ? (hostStore.getState().petCompactions?.[petId] ?? EMPTY_COMPACTIONS) : EMPTY_COMPACTIONS),
      [hostStore, petId],
    ),
    useCallback(
      () => (petId ? (hostStore.getState().petCompactions?.[petId] ?? EMPTY_COMPACTIONS) : EMPTY_COMPACTIONS),
      [hostStore, petId],
    ),
  );

  const cachedHot = useSyncExternalStore(
    useCallback((l) => subscribePetOrNoop(hostStore, petId, l), [hostStore, petId]),
    useCallback(() => (petId ? (hostStore.getState().petHotMemory?.[petId] ?? null) : null), [hostStore, petId]),
    useCallback(() => (petId ? (hostStore.getState().petHotMemory?.[petId] ?? null) : null), [hostStore, petId]),
  );

  const tabHidden = useTabHidden();
  const [entries, setEntries] = useState<PetMemoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!petId || !hostStore.client.pet) return [];
    setLoading(true);
    setError(null);
    try {
      const [list] = await Promise.all([
        hostStore.client.pet.memory(petId, {
          ...(tier ? { tier } : {}),
          ...(q?.trim() ? { q: q.trim() } : {}),
        }),
        hostStore.loadPetCompactions?.(petId),
        ...(tier === "hot" || !tier ? [hostStore.loadPetHotMemory?.(petId)] : []),
      ]);
      setEntries(list);
      return list;
    } catch (err) {
      setError(formatUserError(err));
      const hotFallback = hostStore.getState().petHotMemory?.[petId] ?? null;
      if (hotFallback && (!tier || tier === "hot")) {
        setEntries(hotFallback.entries);
      }
      return [];
    } finally {
      setLoading(false);
    }
  }, [hostStore, petId, q, tier]);

  useEffect(() => {
    if (!petId || tabHidden) return;
    void refresh();
  }, [petId, refresh, tabHidden]);

  const upsertMemory = useCallback(
    async (input: {
      topic: string;
      text: string;
      tier?: PetMemoryTier;
      importance?: PetMemoryImportance;
      confidence?: PetMemoryConfidence;
      expiresDate?: string | null;
      supersedes?: string | null;
      pinned?: boolean;
    }) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const res = await runCommand(hostStore, "pet.memory.upsert", {
        petId,
        topic: input.topic,
        text: input.text,
        tier: input.tier ?? "warm",
        importance: input.importance ?? "normal",
        confidence: input.confidence ?? "user_confirmed",
        ...(input.expiresDate !== undefined ? { expiresDate: input.expiresDate } : {}),
        ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, petId, refresh],
  );

  const pinMemory = useCallback(
    async (memoryId: string, pinned: boolean) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const res = await runCommand(hostStore, "pet.memory.pin", { petId, memoryId, pinned });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, petId, refresh],
  );

  const forgetMemory = useCallback(
    async (memoryId: string) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const res = await runCommand(hostStore, "pet.memory.forget", { petId, memoryId });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, petId, refresh],
  );

  const compactRun = useCallback(
    async (dryRun = true) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const res = await runCommand(hostStore, "pet.memory.compact.run", { petId, dryRun });
      if (!res.error) void hostStore.loadPetCompactions?.(petId);
      return res;
    },
    [hostStore, petId],
  );

  const compactApply = useCallback(
    async (
      proposalId: string,
      conflictResolutions?: Record<string, "keep_existing" | "accept_incoming" | "keep_both">,
    ) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const res = await runCommand(hostStore, "pet.memory.compact.apply", {
        petId,
        proposalId,
        ...(conflictResolutions ? { conflictResolutions } : {}),
      });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, petId, refresh],
  );

  const compactRollback = useCallback(
    async (proposalId: string) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const res = await runCommand(hostStore, "pet.memory.compact.rollback", { petId, proposalId });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, petId, refresh],
  );

  return {
    entries,
    hotMemory: cachedHot,
    compactions,
    loading,
    error,
    refresh,
    upsertMemory,
    pinMemory,
    forgetMemory,
    compactRun,
    compactApply,
    compactRollback,
  };
}

/** Triggers, TriggerRun anti-storm audit log, dry-run preview, test & public hook rotation. */
export function usePetTriggers(petId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const subscribe = useCallback((l: () => void) => subscribePetOrNoop(hostStore, petId, l), [hostStore, petId]);

  const triggers = useSyncExternalStore(
    subscribe,
    useCallback(
      () => (petId ? (hostStore.getState().petTriggers?.[petId] ?? EMPTY_TRIGGERS) : EMPTY_TRIGGERS),
      [hostStore, petId],
    ),
    useCallback(
      () => (petId ? (hostStore.getState().petTriggers?.[petId] ?? EMPTY_TRIGGERS) : EMPTY_TRIGGERS),
      [hostStore, petId],
    ),
  );

  const runs = useSyncExternalStore(
    subscribe,
    useCallback(
      () => (petId ? (hostStore.getState().petTriggerRuns?.[petId] ?? EMPTY_TRIGGER_RUNS) : EMPTY_TRIGGER_RUNS),
      [hostStore, petId],
    ),
    useCallback(
      () => (petId ? (hostStore.getState().petTriggerRuns?.[petId] ?? EMPTY_TRIGGER_RUNS) : EMPTY_TRIGGER_RUNS),
      [hostStore, petId],
    ),
  );

  const refresh = useCallback(async () => {
    if (!petId) return;
    await Promise.all([hostStore.loadPetTriggers?.(petId), hostStore.loadPetTriggerRuns?.(petId, { limit: 100 })]);
  }, [hostStore, petId]);

  const refreshRuns = useCallback(
    async (triggerId?: string, limit = 100) => {
      if (!petId) return [];
      return (await hostStore.loadPetTriggerRuns?.(petId, { ...(triggerId ? { triggerId } : {}), limit })) ?? [];
    },
    [hostStore, petId],
  );

  useEffect(() => {
    if (!petId || tabHidden) return;
    void refresh();
  }, [petId, refresh, tabHidden]);

  const upsertTrigger = useCallback(
    async (trigger: PetTriggerRuleInput) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const res = await runCommand(hostStore, "pet.trigger.upsert", { petId, trigger });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, petId, refresh],
  );

  const enableTrigger = useCallback(
    async (triggerId: string, enabled: boolean) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      return runCommand(hostStore, "pet.trigger.enable", { petId, triggerId, enabled });
    },
    [hostStore, petId],
  );

  const removeTrigger = useCallback(
    async (triggerId: string) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const res = await runCommand(hostStore, "pet.trigger.remove", { petId, triggerId });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, petId, refresh],
  );

  const testTrigger = useCallback(
    async (triggerId: string, payload?: Record<string, unknown>) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const res = await runCommand(hostStore, "pet.trigger.test", {
        petId,
        triggerId,
        ...(payload ? { payload } : {}),
      });
      if (!res.error) void refreshRuns(triggerId);
      return res;
    },
    [hostStore, petId, refreshRuns],
  );

  const previewTrigger = useCallback(
    async (
      triggerId: string,
      payload?: Record<string, unknown>,
      eventId?: string,
    ): Promise<PetTriggerPreviewResult | null> => {
      if (!petId || !hostStore.client.pet) return null;
      return hostStore.client.pet.triggerPreview(petId, triggerId, payload, eventId ? { eventId } : undefined);
    },
    [hostStore, petId],
  );

  const rotatePublicHook = useCallback(
    async (triggerId: string, enable?: boolean) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const res = await runCommand(hostStore, "pet.webhook.rotatePublicHook", {
        petId,
        triggerId,
        ...(enable !== undefined ? { enable } : {}),
      });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, petId, refresh],
  );

  return {
    triggers,
    runs,
    refresh,
    refreshRuns,
    upsertTrigger,
    enableTrigger,
    removeTrigger,
    testTrigger,
    previewTrigger,
    rotatePublicHook,
  };
}

/** Notification rules (`PetNotificationRule`) and delivery receipts (`PetNotificationDelivery`). */
export function usePetNotifications(petId: string | null | undefined) {
  const hostStore = useHostStore();
  const deliveries = useSyncExternalStore(
    useCallback((l) => subscribePetOrNoop(hostStore, petId, l), [hostStore, petId]),
    useCallback(
      () => (petId ? (hostStore.getState().petNotifications?.[petId] ?? EMPTY_DELIVERIES) : EMPTY_DELIVERIES),
      [hostStore, petId],
    ),
    useCallback(
      () => (petId ? (hostStore.getState().petNotifications?.[petId] ?? EMPTY_DELIVERIES) : EMPTY_DELIVERIES),
      [hostStore, petId],
    ),
  );

  const [rules, setRules] = useState<PetNotificationRule[]>([]);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!petId || !hostStore.client.pet) return;
    setLoading(true);
    try {
      const [nextRules] = await Promise.all([
        hostStore.client.pet.notificationRules(petId),
        hostStore.loadPetNotificationDeliveries?.(petId, 100),
      ]);
      setRules(nextRules);
    } finally {
      setLoading(false);
    }
  }, [hostStore, petId]);

  useEffect(() => {
    if (!petId) return;
    void refresh();
  }, [petId, refresh]);

  const updateRule = useCallback(
    async (input: CommandInput<"pet.notify.rule.update">) => {
      const res = await runCommand(hostStore, "pet.notify.rule.update", input);
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, refresh],
  );

  const testWebhook = useCallback(
    async (input: CommandInput<"pet.notify.webhook.test">) => {
      const res = await runCommand(hostStore, "pet.notify.webhook.test", input);
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, refresh],
  );

  return { rules, deliveries, loading, refresh, updateRule, testWebhook };
}

/** Capabilities hook: 32 KiB instruction budget, 5-level `discoveredSkills`, and `effectiveGrants`. */
export function usePetCapabilities(petId: string | null | undefined) {
  const hostStore = useHostStore();
  const [capabilities, setCapabilities] = useState<PetCapabilityStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!petId || !hostStore.client.pet) return null;
    setLoading(true);
    setError(null);
    try {
      const res = await hostStore.client.pet.capabilities(petId);
      setCapabilities(res);
      return res;
    } catch (err) {
      setError(formatUserError(err));
      return null;
    } finally {
      setLoading(false);
    }
  }, [hostStore, petId]);

  useEffect(() => {
    if (!petId) {
      setCapabilities(null);
      return;
    }
    void refresh();
  }, [petId, refresh]);

  return { capabilities, loading, error, refresh };
}

/** Pet directory file & content inspection hook (`GET /api/pets/:petId/files`). */
export function usePetFiles(petId: string | null | undefined, path = "") {
  const hostStore = useHostStore();
  const [result, setResult] = useState<PetFilesResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(
    async (targetPath?: string) => {
      const nextPath = targetPath ?? path;
      if (!petId || !hostStore.client.pet) return null;
      setLoading(true);
      setError(null);
      try {
        const res = await hostStore.client.pet.files(petId, nextPath);
        setResult(res);
        return res;
      } catch (err) {
        setError(formatUserError(err));
        return null;
      } finally {
        setLoading(false);
      }
    },
    [hostStore, path, petId],
  );

  useEffect(() => {
    if (!petId) {
      setResult(null);
      return;
    }
    void refresh(path);
  }, [path, petId, refresh]);

  return { result, loading, error, refresh };
}

/** Pet Marketplace catalog, preflight, installation & sanitized template export hook. */
export function usePetMarket(
  petId: string | null | undefined,
  options?: { q?: string; category?: PetMarketPackCategory; live?: boolean },
) {
  const hostStore = useHostStore();
  const mcpOAuthSeq = useHostTree((s) => s.mcpOAuthSeq ?? 0);
  const q = options?.q;
  const category = options?.category;
  const live = options?.live;
  const [packs, setPacks] = useState<PetMarketPack[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      if (!hostStore.client.pet) return [];
      setLoading(true);
      setError(null);
      try {
        const list = await hostStore.client.pet.market({
          ...(q?.trim() ? { q: q.trim() } : {}),
          ...(category ? { category } : {}),
          ...(petId ? { petId } : {}),
          ...(live ? { live: true } : {}),
          ...(signal ? { signal } : {}),
        });
        if (!signal?.aborted) setPacks(list);
        return list;
      } catch (err) {
        if (!signal?.aborted) setError(formatUserError(err));
        return [];
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [category, hostStore, live, petId, q],
  );

  useEffect(() => {
    void mcpOAuthSeq;
    const ac = new AbortController();
    void refresh(ac.signal);
    return () => ac.abort();
  }, [mcpOAuthSeq, refresh]);

  const preflight = useCallback(
    async (packId: string, target: "host_shared" | "pet_scoped"): Promise<PetMarketPreflightResult | null> => {
      if (!hostStore.client.pet) return null;
      return hostStore.client.pet.marketPreflight({
        packId,
        target,
        ...(petId ? { petId } : {}),
      });
    },
    [hostStore, petId],
  );

  const installPack = useCallback(
    async (packId: string, target: "host_shared" | "pet_scoped", installOptions?: Record<string, unknown>) => {
      const res = await runCommand(hostStore, "pet.market.install", {
        packId,
        target,
        ...(petId ? { petId } : {}),
        ...(installOptions ? { options: installOptions } : {}),
      });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, petId, refresh],
  );

  const exportTemplate = useCallback(
    async (input?: { title?: string; description?: string }) => {
      if (!petId) return { receipt: null, error: petLocalMsg("pet.err.noPetSelected"), transportUnknown: false };
      const res = await runCommand(hostStore, "pet.market.exportTemplate", {
        petId,
        ...(input?.title ? { title: input.title } : {}),
        ...(input?.description ? { description: input.description } : {}),
      });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, petId, refresh],
  );

  return { packs, loading, error, refresh, preflight, installPack, exportTemplate };
}

/** Fetches and pools a Pet artifact thumbnail or full image via `MediaFetchScheduler`. */
export function usePetArtifactUrl(
  petId: string | null | undefined,
  artifactId: string | null | undefined,
  options?: { variant?: "thumb" | "full"; priority?: MediaPriority; enabled?: boolean },
) {
  const hostStore = useHostStore();
  const variant = options?.variant ?? "thumb";
  const priority: MediaPriority = options?.priority ?? (variant === "thumb" ? 2 : 0);
  const enabled = options?.enabled ?? true;
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const retry = useCallback(() => setRetrySeq((n) => n + 1), []);

  useEffect(() => {
    if (!enabled || !petId || !artifactId || !hostStore.client.pet) {
      setUrl(null);
      setLoading(false);
      setError(null);
      return;
    }
    const scope = hostStore.scopeForResource?.(petId) ?? null;
    const scopeKey = scope ? cacheScopeKey(scope) : "anon";
    const poolKey = `pet-art:${petId}:${artifactId}:${variant}`;
    if (retrySeq === 0) {
      const retained = mediaUrlPool.retain(scopeKey, poolKey);
      if (retained) {
        setUrl(retained);
        setLoading(false);
        setError(null);
        return () => {
          mediaUrlPool.release(retained);
        };
      }
    }

    const controller = new AbortController();
    let acquired: string | null = null;
    setLoading(true);
    setError(null);
    const scheduler = hostStore.mediaSchedulerForResource?.(petId) ?? hostStore.mediaScheduler;
    void hostStore.client.pet
      .artifact(petId, artifactId, {
        variant,
        signal: controller.signal,
        ...(scheduler ? { scheduler } : {}),
        scope,
        priority,
      })
      .then((blob) => {
        if (controller.signal.aborted) return;
        const nextUrl = mediaUrlPool.acquire(scopeKey, poolKey, blob);
        acquired = nextUrl;
        setUrl(nextUrl);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(formatUserError(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      controller.abort();
      if (acquired) mediaUrlPool.release(acquired);
    };
  }, [artifactId, enabled, hostStore, petId, priority, retrySeq, variant]);

  return { url, loading, error, retry };
}

/** Voice STT/TTS helpers honoring `HostPetDefaults.voice`, `PetInstanceConfig.voiceOverride`, and quiet hours. */
export function usePetVoice(config?: PetInstanceConfig | null, defaults?: HostPetDefaults | null) {
  const hostStore = useHostStore();
  const api = useShell();
  const t = useT();
  const [transcribing, setTranscribing] = useState(false);
  const activeSpeech = useActiveSpeechState();
  const entry = useRef<string | null>(null);
  const speakingMessageId = activeSpeech.id === entry.current ? (entry.current?.slice(4) ?? null) : null;
  const stopSpeaking = useCallback(() => {
    if (entry.current) stopSpeechIfActive(entry.current);
  }, []);
  useEffect(() => {
    void primeVoiceConfig(hostStore.client);
    return stopSpeaking;
  }, [hostStore, stopSpeaking]);

  const inQuietHours = useMemo(() => {
    if (config?.quietHoursOverride === "off") return false;
    if (config?.quietHoursOverride === "on") return true;
    return isHostWithinQuietHours(defaults ?? null);
  }, [config?.quietHoursOverride, defaults]);

  const sttEnabled = defaults?.voice?.sttEnabled ?? true;
  const ttsEnabled = defaults?.voice?.ttsEnabled ?? false;
  const voiceId = config?.voiceOverride?.voiceId ?? defaults?.voice?.defaultVoiceId ?? null;
  const autoReadSetting =
    config?.voiceOverride?.autoRead === "on"
      ? true
      : config?.voiceOverride?.autoRead === "off"
        ? false
        : (defaults?.voice?.autoReadReplies ?? false);
  const autoReadReplies = autoReadSetting && ttsEnabled && !inQuietHours;

  const transcribe = useCallback(
    async (input: {
      audioBase64: string;
      mime: string;
      fileName?: string;
      language?: string;
    }): Promise<VoiceTranscribeResult | null> => {
      if (!hostStore.client.transcribeVoiceAudio) return null;
      setTranscribing(true);
      try {
        return await hostStore.client.transcribeVoiceAudio(input);
      } finally {
        setTranscribing(false);
      }
    },
    [hostStore],
  );

  const speak = useCallback(
    (messageId: string, text: string) => {
      entry.current = `pet:${messageId}`;
      void speakEntryMarkdown({
        entryId: entry.current,
        markdown: text,
        client: hostStore.client,
        voiceOverride: voiceId,
        onUnsupported: () => api.overlays.toast(t("chat.ttsUnsupported"), { kind: "info" }),
        onError: (error) => api.overlays.toast(formatUserError(error, t), { kind: "err" }),
      });
    },
    [api.overlays, hostStore, t, voiceId],
  );

  return {
    sttEnabled,
    ttsEnabled,
    autoReadReplies,
    voiceId,
    inQuietHours,
    transcribing,
    speakingMessageId,
    transcribe,
    speak,
    stopSpeaking,
  };
}

/** Comprehensive v2.0 Pet command actions for Views, Onboarding, Switcher, Settings & Wizards. */
export function usePetActions() {
  const api = useShell();
  const t = useT();

  const isAnyHostLive = useCallback(() => {
    const s = api.host.getState();
    return s.connection === "live" || Boolean(s.hostSources?.some((src) => src.connection === "live"));
  }, [api.host]);

  const toastOffline = useCallback(() => {
    api.overlays.toast(t("pet.actionRequiresHost"), {
      kind: "err",
      action: { label: t("host.openSettings"), run: () => api.openSettings("host") },
    });
  }, [api, t]);

  const exec = useCallback(
    async <T extends CommandType>(
      type: T,
      input: CommandInput<T>,
      options?: { silent?: boolean; hostId?: string | null; successToast?: string },
    ): Promise<CommandOutcome> => {
      if (!isAnyHostLive()) {
        const message = t("pet.actionRequiresHost");
        if (!options?.silent) toastOffline();
        return { receipt: null, error: message, transportUnknown: false };
      }
      const outcome = await runPetCommand(api.host, type, input, options?.hostId);
      if (outcome.error && !options?.silent) {
        api.overlays.toast(formatUserError(outcome.error, t), { kind: "err" });
      } else if (!outcome.error && options?.successToast) {
        api.overlays.toast(options.successToast, { kind: "ok" });
      }
      return outcome;
    },
    [api.host, api.overlays, isAnyHostLive, t, toastOffline],
  );

  const resolveActivePetId = useCallback(
    (explicitPetId?: string | null): string | null => {
      if (explicitPetId) return explicitPetId;
      const uiPetId = api.ui.getState().selectedPetRef?.petId;
      if (uiPetId) return uiPetId;
      const hs = api.host.getState();
      const list = hs.allPets ?? hs.pets ?? [];
      return list.find((p) => p.petId === hs.primaryPetId)?.petId ?? list[0]?.petId ?? null;
    },
    [api.host, api.ui],
  );

  const setView = useCallback(
    (petView: PetViewId, opts?: { petId?: string | null; beside?: OpenBesideOption; matterSlug?: string | null }) => {
      openPetViewTab(api, petView, opts);
    },
    [api],
  );

  const openStudio = useCallback(
    (petId?: string | null, opts?: { beside?: OpenBesideOption }) => {
      openPetViewTab(api, "studio", {
        ...(petId !== undefined ? { petId } : {}),
        ...(opts?.beside !== undefined ? { beside: opts.beside } : {}),
      });
    },
    [api],
  );

  const openFile = useCallback(
    (
      path: string,
      opts?: {
        petId?: string | null;
        workspaceId?: string;
        line?: number;
        endLine?: number;
        beside?: OpenBesideOption;
      },
    ) => {
      const targetWs =
        opts?.workspaceId ??
        (() => {
          const targetPetId = resolveActivePetId(opts?.petId);
          return targetPetId ? petFsWorkspaceId(targetPetId) : null;
        })();
      if (!targetWs) return;
      openWorkspaceFile(api, {
        workspaceId: targetWs,
        path,
        ...(opts?.line !== undefined ? { line: opts.line } : {}),
        ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
        beside: opts?.beside ?? true,
      });
    },
    [api, resolveActivePetId],
  );

  const selectPet = useCallback(
    (ref: PetRef | null) => {
      api.ui.getState().set((s) => ({
        selectedPetRef: ref,
        petPeekRunId: samePetRef(s.selectedPetRef, ref) ? s.petPeekRunId : null,
      }));
    },
    [api.ui],
  );

  /** Opens the Pet right sidebar on a tab (docked or as a sheet, per layout tier). */
  const openPanel = useCallback((tab: PetPanelTab) => api.setRtab(tab), [api]);

  /** Opens a turn's full trace inspector in a split Pet Stage tab; `null` clears peek state. */
  const peekRun = useCallback(
    (petPeekRunId: string | null, petId?: string | null) => {
      api.ui.getState().set(() => ({ petPeekRunId }));
      if (petPeekRunId) {
        const targetPetId = resolveActivePetId(petId);
        if (targetPetId) {
          api.openTab(petTurnKey(targetPetId, petPeekRunId), { dest: "pet", beside: true });
        }
      }
    },
    [api, resolveActivePetId],
  );

  const openMatter = useCallback(
    (slug: string | null) => {
      api.ui.getState().set(() => ({ petActiveMatterSlug: slug }));
    },
    [api.ui],
  );

  const configure = useCallback(
    async (
      petIdOrPatch: string | PetConfigurePatch,
      patchOrOpts?: PetConfigurePatch | { silent?: boolean; hostId?: string | null },
      maybeOpts?: { silent?: boolean; hostId?: string | null },
    ): Promise<CommandOutcome> => {
      const s = api.host.getState();
      const targetPetId =
        typeof petIdOrPatch === "string"
          ? petIdOrPatch
          : (api.ui.getState().selectedPetRef?.petId ?? s.primaryPetId ?? s.pets[0]?.petId ?? "");
      const patch = typeof petIdOrPatch === "string" ? (patchOrOpts as PetConfigurePatch) : petIdOrPatch;
      const options =
        typeof petIdOrPatch === "string"
          ? maybeOpts
          : (patchOrOpts as { silent?: boolean; hostId?: string | null } | undefined);
      if (!targetPetId) {
        return { receipt: null, error: t("pet.switcher.empty"), transportUnknown: false };
      }
      return exec("pet.configure", { petId: targetPetId, patch }, options);
    },
    [api.host, api.ui, exec, t],
  );

  const createPet = useCallback(
    (input: CommandInput<"pet.create">, options?: { hostId?: string | null; silent?: boolean }) =>
      exec("pet.create", input, options),
    [exec],
  );

  const setPrimary = useCallback(
    (petId: string, options?: { silent?: boolean; successToast?: string }) =>
      exec("pet.setPrimary", { petId }, options),
    [exec],
  );

  const togglePin = useCallback(
    (petId: string, pinned: boolean) => exec("pet.configure", { petId, patch: { pinned } }, { silent: true }),
    [exec],
  );

  const resetSession = useCallback(
    (petId: string, reason?: string) =>
      exec("pet.session.reset", { petId, ...(reason ? { reason } : {}) }, { successToast: t("pet.session.resetDone") }),
    [exec, t],
  );

  const markRead = useCallback(
    (petId: string, lastReadSeq: number) => exec("pet.markRead", { petId, lastReadSeq }, { silent: true }),
    [exec],
  );

  const retryTurn = useCallback((petId: string, turnId: string) => exec("pet.turn.retry", { petId, turnId }), [exec]);
  const checkTurn = useCallback((petId: string, turnId: string) => exec("pet.turn.check", { petId, turnId }), [exec]);
  const answerPermission = useCallback(
    (petId: string, turnId: string, requestId: string, decision: "allow" | "allow_always" | "deny") =>
      exec("pet.permission.answer", { petId, turnId, requestId, decision }),
    [exec],
  );

  const pausePet = useCallback((petId: string) => exec("pet.pause", { petId }), [exec]);
  const resumePet = useCallback((petId: string) => exec("pet.resume", { petId }), [exec]);
  const archivePet = useCallback((petId: string, archived = true) => exec("pet.archive", { petId, archived }), [exec]);
  const deletePet = useCallback(
    async (petId: string, deleteFiles = false, options?: { successToast?: string }) => {
      const outcome = await exec("pet.delete", { petId, deleteFiles }, options);
      if (!outcome.error) {
        const hs = api.host.getState();
        const remaining = (hs.allPets ?? hs.pets ?? []).filter((p) => p.petId !== petId);
        const nextPrimaryId =
          (outcome.receipt?.result as { nextPrimaryPetId?: string } | undefined)?.nextPrimaryPetId ?? null;
        const fallback =
          (nextPrimaryId
            ? remaining.find((p) => p.petId === nextPrimaryId || rawPetId(p.petId) === rawPetId(nextPrimaryId))
            : null) ??
          remaining.find((p) => p.petId === hs.primaryPetId && p.status !== "archived") ??
          remaining.find((p) => p.isPrimary && p.status !== "archived") ??
          remaining.find((p) => p.status !== "archived") ??
          remaining[0] ??
          null;
        api.ui.getState().set((s) => {
          const scopeKey = `pet@${petId}`;
          const hasGroup = scopeKey in s.groups;
          const isSelected = s.selectedPetRef?.petId === petId || (fallback === null && s.selectedPetRef !== null);
          if (!hasGroup && !isSelected) return {};
          const nextGroups = hasGroup
            ? Object.fromEntries(Object.entries(s.groups).filter(([k]) => k !== scopeKey))
            : s.groups;
          return {
            ...(hasGroup ? { groups: nextGroups } : {}),
            ...(isSelected ? { selectedPetRef: fallback ? toPetRef(fallback) : null, petPeekRunId: null } : {}),
          };
        });
      }
      return outcome;
    },
    [api.host, api.ui, exec],
  );

  const bindDirectory = useCallback(
    (petId: string, path: string, initializeIfMissing = true) =>
      exec("pet.bindDirectory", { petId, path, initializeIfMissing }, { successToast: t("pet.dir.bound") }),
    [exec, t],
  );

  const unbindDirectory = useCallback(
    (petId: string) => exec("pet.unbindDirectory", { petId }, { successToast: t("pet.dir.unbound") }),
    [exec, t],
  );

  const grantWorkspace = useCallback(
    (petId: string, input: Omit<CommandInput<"pet.grant.workspace">, "petId">, opts?: { hostId?: string | null }) =>
      exec("pet.grant.workspace", { petId, ...input }, opts),
    [exec],
  );

  const updateHostDefaults = useCallback(
    (patch: HostPetDefaultsPatch, hostId?: string | null) =>
      exec("pet.defaults.update", { patch }, hostId !== undefined ? { hostId } : undefined),
    [exec],
  );

  return {
    setView,
    openStudio,
    openFile,
    selectPet,
    openPanel,
    peekRun,
    openMatter,
    configure,
    createPet,
    setPrimary,
    togglePin,
    resetSession,
    markRead,
    retryTurn,
    checkTurn,
    answerPermission,
    pausePet,
    resumePet,
    archivePet,
    deletePet,
    bindDirectory,
    unbindDirectory,
    grantWorkspace,
    updateHostDefaults,
    exec,
  };
}

export function usePatReaction(speciesId: string, locale: PetLocale, customLines?: readonly string[] | undefined) {
  const [patted, setPatted] = useState(false);
  const [patTier, setPatTier] = useState<"gentle" | "delighted" | "cozy">("gentle");
  const [squished, setSquished] = useState(false);
  const [bubble, setBubble] = useState<string | null>(null);
  const countRef = useRef(0);
  const comboRef = useRef(0);
  const lastPatAtRef = useRef(0);
  const holdTriggeredRef = useRef(false);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bubbleRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (bubbleRef.current) clearTimeout(bubbleRef.current);
      if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    },
    [],
  );

  const triggerReaction = useCallback(
    (kind: "tap" | "hold") => {
      const now = Date.now();
      countRef.current += 1;
      if (kind === "tap") {
        comboRef.current = now - lastPatAtRef.current < 2400 ? comboRef.current + 1 : 1;
        lastPatAtRef.current = now;
      } else {
        comboRef.current = 1;
        lastPatAtRef.current = now;
      }
      const nextTier: "gentle" | "delighted" | "cozy" =
        kind === "hold" ? "cozy" : comboRef.current >= 3 ? "delighted" : "gentle";
      setPatTier(nextTier);
      setPatted(false);
      requestAnimationFrame(() => setPatted(true));
      setBubble(
        pickPatLine(speciesId, locale, countRef.current, {
          combo: comboRef.current,
          kind,
          customLines,
        }),
      );
      if (timerRef.current) clearTimeout(timerRef.current);
      if (bubbleRef.current) clearTimeout(bubbleRef.current);
      timerRef.current = setTimeout(() => setPatted(false), nextTier === "delighted" ? 900 : 760);
      bubbleRef.current = setTimeout(() => setBubble(null), 2600);
    },
    [customLines, locale, speciesId],
  );

  const pat = useCallback(() => {
    if (holdTriggeredRef.current) {
      holdTriggeredRef.current = false;
      return;
    }
    triggerReaction("tap");
  }, [triggerReaction]);

  const onPointerDown = useCallback(() => {
    holdTriggeredRef.current = false;
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      holdTriggeredRef.current = true;
      setSquished(true);
    }, 240);
  }, []);

  const releaseHold = useCallback(
    (triggerCozy: boolean) => {
      if (holdTimerRef.current) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      if (holdTriggeredRef.current) {
        setSquished(false);
        if (triggerCozy) triggerReaction("hold");
        else holdTriggeredRef.current = false;
      }
    },
    [triggerReaction],
  );

  const pressHandlers = useMemo(
    () => ({
      onPointerDown,
      onPointerUp: () => releaseHold(true),
      onPointerLeave: () => releaseHold(false),
      onPointerCancel: () => releaseHold(false),
    }),
    [onPointerDown, releaseHold],
  );

  return { patted, patTier, squished, bubble, pat, pressHandlers };
}

export type { HostState, PetDelegationTarget, PetOutboxItem };
