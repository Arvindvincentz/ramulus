// Live Layer 2 Zero-Knowledge E2EE Cloud Sync hook & orchestrator for the Workbench.
// Syncs Preferences & Themes, Host Aliases, Portable Library assets, and Companion Personas
// through PBKDF2-SHA256 + AES-256-GCM when signed in and unlocked; zero traffic otherwise.
import {
  CloudApiError,
  type CloudClient,
  createCloudClient,
  extractPortableCompanionPersona,
  extractPortableLibraryRecord,
  extractPortableWorkspaceBlueprint,
  type HostStore,
  importCachedSyncKey,
  type LocalSyncRecordInput,
  type LocalSyncState,
  loadLocalSyncState,
  loadStoredCloudSession,
  loadStoredSyncKey,
  normalizeCloudSyncId,
  parseCloudSyncEntityId,
  type RunE2eeSyncResult,
  runE2eeSyncCycle,
  saveLocalSyncState,
} from "@ramulus/client";
import {
  CLOUD_SYNC_ID_RE,
  type CloudSyncNamespace,
  type CloudSyncVaultMeta,
  type ScheduleCadence,
  unscopeIdentifier,
} from "@ramulus/core";
import { useEffect, useRef } from "react";
import { exportPreferencesBundle, parsePreferencesBundle, type UiStore } from "../state/ui-store.ts";
import { ensureFreshCloudSession, getRecentCloudDirectoryHosts, setCloudSyncSnapshot } from "./use-cloud-account.ts";

/** Namespaces backed by real producers and restore/apply flows in the Workbench UI (omits unimplemented dead toggles). */
export const VISIBLE_CLOUD_SYNC_NAMESPACES: readonly CloudSyncNamespace[] = [
  "preferences",
  "host_aliases",
  "library",
  "companion_personas",
  "workspace_blueprints",
];

const PORTABLE_SNAPSHOT_KEY = "ramulus.cloud.sync.portable.v1";
const PREFS_PUSH_DEBOUNCE_MS = 3_500;
const PERIODIC_SYNC_MS = 15 * 60_000;
const VISIBILITY_SYNC_MIN_GAP_MS = 60_000;

export function isNightlyDistribution(platform: unknown): boolean {
  if (!platform || typeof platform !== "object") return false;
  return (platform as { distribution?: unknown }).distribution === "nightly";
}

export interface PortableSyncSnapshot {
  library: Record<string, Record<string, unknown>>;
  companion_personas: Record<string, Record<string, unknown>>;
  prompt_templates: Record<string, Record<string, unknown>>;
  workspace_blueprints: Record<string, Record<string, unknown>>;
  host_aliases?: Record<string, string>;
  libraryHostId?: string | null;
  libraryHostIds?: string[];
}

function emptyPortableSnapshot(): PortableSyncSnapshot {
  return {
    library: {},
    companion_personas: {},
    prompt_templates: {},
    workspace_blueprints: {},
    host_aliases: {},
    libraryHostId: null,
    libraryHostIds: [],
  };
}

function normalizePortableRecordMap(raw: unknown): Record<string, Record<string, unknown>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const normKey = CLOUD_SYNC_ID_RE.test(k) ? k : normalizeCloudSyncId(k);
    if (!normKey) continue;
    out[normKey] = v as Record<string, unknown>;
  }
  return out;
}

function formatCadenceSummary(cadence: ScheduleCadence): string {
  const mm = String(cadence.minute).padStart(2, "0");
  if (cadence.kind === "hourly") return `hourly :${mm}`;
  const hh = String(cadence.hour).padStart(2, "0");
  if (cadence.kind === "weekly") return `weekly d${cadence.weekday} ${hh}:${mm}`;
  return `${cadence.kind} ${hh}:${mm}`;
}

function portableKey(platform: unknown, accountId?: string): string {
  return isNightlyDistribution(platform)
    ? `ramulus.cloud.sync.portable.v2:nightly:${encodeURIComponent(accountId ?? "")}`
    : PORTABLE_SNAPSHOT_KEY;
}

export function readPortableSyncSnapshot(platform?: unknown): PortableSyncSnapshot {
  return loadPortableCache(portableKey(platform, loadStoredCloudSession()?.user.id));
}

export function clearPortableSyncSnapshot(platform?: unknown): void {
  try {
    globalThis.localStorage?.removeItem(portableKey(platform, loadStoredCloudSession()?.user.id));
  } catch {
    // Ignore storage limits
  }
}

function loadPortableCache(storageKey: string): PortableSyncSnapshot {
  try {
    const raw = globalThis.localStorage?.getItem(storageKey);
    if (!raw) return emptyPortableSnapshot();
    const parsed = JSON.parse(raw) as Partial<PortableSyncSnapshot>;
    const legacyHostId =
      typeof parsed.libraryHostId === "string" && parsed.libraryHostId.trim() ? parsed.libraryHostId.trim() : null;
    const hostIds = new Set<string>();
    if (legacyHostId) hostIds.add(legacyHostId);
    if (Array.isArray(parsed.libraryHostIds)) {
      for (const h of parsed.libraryHostIds) {
        if (typeof h === "string" && h.trim()) hostIds.add(h.trim());
      }
    }
    return {
      library: normalizePortableRecordMap(parsed.library),
      companion_personas: normalizePortableRecordMap(parsed.companion_personas),
      prompt_templates: normalizePortableRecordMap(parsed.prompt_templates),
      workspace_blueprints: normalizePortableRecordMap(parsed.workspace_blueprints),
      host_aliases: parsed.host_aliases && typeof parsed.host_aliases === "object" ? { ...parsed.host_aliases } : {},
      libraryHostId: legacyHostId,
      libraryHostIds: [...hostIds],
    };
  } catch {
    return emptyPortableSnapshot();
  }
}

function savePortableCache(cache: PortableSyncSnapshot, storageKey: string): void {
  try {
    globalThis.localStorage?.setItem(storageKey, JSON.stringify(cache));
  } catch {
    // Ignore storage limits
  }
}

export interface RunWorkbenchCloudSyncOptions {
  cloudClient?: CloudClient | undefined;
  vaultMetaOverride?: CloudSyncVaultMeta | undefined;
  /** All entry points must pass their platform so Nightly cannot inherit official consent. */
  platform: unknown;
  /** Exact conflicts shown to and approved by the user before making a local/remote choice. */
  conflictResolutions?:
    | readonly {
        namespace: CloudSyncNamespace;
        syncId: string;
        remoteVersion: number;
        localDigest: string;
        resolution: "local" | "remote" | "defer";
      }[]
    | undefined;
  /** Exact conflicts shown to and approved by the user before retrying the legacy merge. */
  confirmedConflicts?: readonly { namespace: CloudSyncNamespace; syncId: string; remoteVersion: number }[] | undefined;
  /** Force a preflight `GET /v1/sync/vault` call; omitted on periodic ticks since `GET /v1/sync/pull` carries vault metadata. */
  verifyVault?: boolean;
  reconcileRoutes?: boolean;
  signal?: AbortSignal;
}

/**
 * Runs a single end-to-end encrypted bidirectional sync cycle for the currently signed-in & unlocked Ramulus Account.
 * Returns `null` cleanly if signed out or locked on this device.
 */
export async function runWorkbenchCloudE2eeSync(
  hostStore: HostStore,
  uiStore: UiStore,
  options: RunWorkbenchCloudSyncOptions,
): Promise<RunE2eeSyncResult | null> {
  const account = loadStoredCloudSession()?.user.id;
  try {
    return await runCloudCycle(hostStore, uiStore, options);
  } catch (error) {
    // A pre-Nightly API has no isolated vault. Stop the background loop, keeping local edits and keys.
    if (
      isNightlyDistribution(options.platform) &&
      error instanceof CloudApiError &&
      [404, 405, 501].includes(error.status) &&
      account &&
      account === loadStoredCloudSession()?.user.id
    ) {
      const scope = { distribution: "nightly" } as const;
      const state = loadLocalSyncState(account, scope);
      saveLocalSyncState(account, { ...state, syncEnabled: false, pushEnabled: false, lastError: error.code }, scope);
      setCloudSyncSnapshot({ syncError: error.message });
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("ramulus:cloud-sync-updated"));
    }
    throw error;
  }
}

async function runCloudCycle(
  hostStore: HostStore,
  uiStore: UiStore,
  options: RunWorkbenchCloudSyncOptions,
): Promise<RunE2eeSyncResult | null> {
  let session = loadStoredCloudSession();
  if (!session) return null;
  const accountId = session.user.id;
  const nightly = isNightlyDistribution(options.platform);
  const syncStateOptions = nightly ? { distribution: "nightly" as const } : undefined;
  const keyRec = loadStoredSyncKey(accountId, syncStateOptions);
  if (!keyRec) return null;
  const localState: LocalSyncState = loadLocalSyncState(accountId, syncStateOptions);
  if (nightly && (!localState.syncEnabled || !Object.values(localState.enabledNamespaces).some(Boolean))) {
    return null;
  }

  const cloud = options.cloudClient ?? createCloudClient(nightly ? { distribution: "nightly" } : undefined);
  if (session.expiresAt <= Date.now() + 60_000) {
    session = await ensureFreshCloudSession(cloud, options.signal);
    if (!session || session.user.id !== accountId) return null;
  }

  let vaultMeta = options.vaultMetaOverride;
  if (!vaultMeta) {
    if (options.verifyVault) {
      const status = await cloud.getSyncVault(session.accessToken, options.signal);
      if (!status.configured || !status.vault) return null;
      if (status.vault.keyCheck !== keyRec.keyCheck || status.vault.vaultVersion !== keyRec.vaultVersion) {
        throw new Error("Cloud E2EE sync key was rotated on another device; please unlock again");
      }
      vaultMeta = status.vault;
    } else {
      // Single-request periodic sync: rely on locally cached vault metadata; `GET /v1/sync/pull`
      // returns authoritative `vault` metadata and aborts cleanly if rotated or cleared remotely.
      vaultMeta = {
        kdfSalt: keyRec.kdfSalt,
        kdfIterations: keyRec.kdfIterations,
        keyCheck: keyRec.keyCheck,
        vaultVersion: keyRec.vaultVersion,
        createdAt: keyRec.unlockedAt,
        updatedAt: keyRec.unlockedAt,
      };
    }
  }

  // Opportunistically auto-heal stale Host routes from Layer 1 Account Host Directory,
  // reusing a freshly fetched directory snapshot (< 30s) when available to avoid duplicate RTTs.
  if (options.reconcileRoutes !== false && hostStore.directory?.reconcileCloudHostRoutes) {
    const recentHosts = getRecentCloudDirectoryHosts(30_000);
    if (recentHosts) {
      void Promise.resolve(hostStore.directory.reconcileCloudHostRoutes(recentHosts)).catch(() => {});
    } else {
      void cloud
        .listHosts(session.accessToken, options.signal)
        .then((hosts) => {
          if (loadStoredCloudSession()?.user.id === accountId)
            return hostStore.directory?.reconcileCloudHostRoutes?.(hosts);
        })
        .catch(() => {});
    }
  }

  const key = await importCachedSyncKey(keyRec.rawKeyB64);
  const storageKey = portableKey(options.platform, accountId);
  const portable = loadPortableCache(storageKey);
  // A pull can finish after the user pauses sync, switches accounts, locks the
  // vault or changes categories in another window. Never restore old consent.
  const assertActive = () => {
    if (!nightly) return;
    const current = loadLocalSyncState(accountId, syncStateOptions);
    const currentKey = loadStoredSyncKey(accountId, syncStateOptions);
    if (
      !current.syncEnabled ||
      current.pushEnabled !== localState.pushEnabled ||
      loadStoredCloudSession()?.user.id !== accountId ||
      currentKey?.keyCheck !== keyRec.keyCheck ||
      currentKey.vaultVersion !== keyRec.vaultVersion ||
      VISIBLE_CLOUD_SYNC_NAMESPACES.some((ns) => current.enabledNamespaces[ns] !== localState.enabledNamespaces[ns])
    )
      throw new DOMException("Sync preferences changed", "AbortError");
  };
  let portableDirty = false;

  const result = await runE2eeSyncCycle({
    cloud,
    accessToken: session.accessToken,
    accountId,
    key,
    vaultMeta,
    state: localState,
    ...(nightly
      ? {
          assertActive,
          namespaceScopedPull: true,
          pull: localState.syncEnabled,
          push: localState.syncEnabled && localState.pushEnabled,
          requireConflictConfirmation: true,
        }
      : {}),
    ...(options.conflictResolutions ? { conflictResolutions: options.conflictResolutions } : {}),
    ...(options.confirmedConflicts ? { confirmedConflicts: options.confirmedConflicts } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    collectLocalRecords: async (enabled: readonly CloudSyncNamespace[]) => {
      const out: LocalSyncRecordInput[] = [];
      const enabledSet = new Set(enabled);

      if (enabledSet.has("preferences")) {
        const uiState = uiStore.getState();
        const bundle = exportPreferencesBundle(uiState.prefs, uiState.browserData.settings);
        const prefsTs = uiState.prefs.prefsUpdatedAt || 0;
        out.push({
          namespace: "preferences",
          syncId: "global",
          payload: { ...bundle, updatedAt: prefsTs } as unknown as Record<string, unknown>,
          deletedAt: null,
          updatedAt: prefsTs,
        });
      }

      if (enabledSet.has("host_aliases")) {
        const sources = hostStore.getState().hostSources ?? [];
        const aliases: Record<string, string> = { ...(portable.host_aliases ?? {}) };
        for (const s of sources) {
          const id = s.host?.id ?? s.key;
          if (!s.local && id) {
            if (s.alias?.trim()) {
              aliases[id] = s.alias.trim();
            } else {
              delete aliases[id];
            }
          }
        }
        const hadPriorVersion = Boolean(localState.versions["host_aliases:aliases"]);
        if (Object.keys(aliases).length > 0 || hadPriorVersion) {
          const now = Date.now();
          portable.host_aliases = aliases;
          portableDirty = true;
          out.push({
            namespace: "host_aliases",
            syncId: "aliases",
            payload: { aliases, updatedAt: now },
            deletedAt: null,
            updatedAt: now,
          });
        }
      }

      if (enabledSet.has("library")) {
        const hostState = hostStore.getState();
        if (hostState.connection === "live" && hostState.deferredSlicesHydrated === true) {
          const currentHostId = hostState.host?.id ?? null;
          const liveHostIds = new Set<string>();
          if (Array.isArray(hostState.hostSources) && hostState.hostSources.length > 0) {
            for (const src of hostState.hostSources) {
              if (src.enabled && src.connection === "live" && src.host?.id) {
                liveHostIds.add(src.host.id);
              }
            }
          } else if (currentHostId) {
            liveHostIds.add(currentHostId);
          }

          const previouslySyncedHosts = new Set<string>(portable.libraryHostIds ?? []);
          if (portable.libraryHostId) previouslySyncedHosts.add(portable.libraryHostId);
          const nextSyncedHosts = new Set<string>(previouslySyncedHosts);

          const list = Array.isArray(hostState.library) ? hostState.library : [];
          const activeIds = new Set<string>();
          for (const raw of list) {
            const sanitized = extractPortableLibraryRecord(raw as unknown as Record<string, unknown>);
            if (!sanitized || typeof sanitized.id !== "string") continue;
            const { hostId, rawId } = parseCloudSyncEntityId(raw.id, currentHostId);
            const syncId = normalizeCloudSyncId(rawId, { hostId });
            if (!syncId) continue;
            activeIds.add(syncId);
            if (hostId) nextSyncedHosts.add(hostId);
            portable.library[syncId] = sanitized;
            portableDirty = true;
            out.push({
              namespace: "library",
              syncId,
              payload: sanitized,
              deletedAt: null,
              updatedAt: typeof sanitized.updatedAt === "number" ? sanitized.updatedAt : Date.now(),
            });
          }

          // Only emit tombstones for library items owned by a live Host we have previously synced from;
          // never delete records belonging to an offline peer Host or when connecting to a brand-new empty Host.
          for (const keyName of Object.keys(localState.versions)) {
            if (!keyName.startsWith("library:")) continue;
            const syncId = keyName.slice("library:".length);
            if (!CLOUD_SYNC_ID_RE.test(syncId) || activeIds.has(syncId) || localState.tombstones[keyName]) {
              continue;
            }
            let ownerHostId: string | null = null;
            for (const knownHost of previouslySyncedHosts) {
              if (syncId.startsWith(`${knownHost}:`)) {
                ownerHostId = knownHost;
                break;
              }
            }
            if (!ownerHostId && !syncId.includes(":") && currentHostId && previouslySyncedHosts.has(currentHostId)) {
              ownerHostId = currentHostId;
            }
            if (ownerHostId && liveHostIds.has(ownerHostId)) {
              const now = Date.now();
              delete portable.library[syncId];
              portableDirty = true;
              out.push({
                namespace: "library",
                syncId,
                payload: null,
                deletedAt: now,
                updatedAt: now,
              });
            }
          }

          if (nextSyncedHosts.size !== previouslySyncedHosts.size) {
            portable.libraryHostIds = [...nextSyncedHosts];
            if (currentHostId && nextSyncedHosts.has(currentHostId)) {
              portable.libraryHostId = currentHostId;
            }
            portableDirty = true;
          }
        }
      }

      if (enabledSet.has("companion_personas")) {
        const hostState = hostStore.getState();
        const currentHostId = hostState.host?.id ?? null;
        const companions = hostState.allCompanions ?? hostState.companions ?? [];
        for (const companion of companions) {
          const { hostId, rawId } = parseCloudSyncEntityId(companion.companionId, currentHostId);
          const syncId = normalizeCloudSyncId(rawId, { hostId });
          if (!syncId) continue;
          const sanitized = extractPortableCompanionPersona({
            id: rawId,
            name: companion.name,
            look: companion.appearance,
            persona: { slug: companion.slug, isPrimary: companion.isPrimary },
            updatedAt: companion.updatedAt,
          });
          if (!sanitized) continue;
          portable.companion_personas[syncId] = sanitized;
          portableDirty = true;
          out.push({
            namespace: "companion_personas",
            syncId,
            payload: sanitized,
            deletedAt: null,
            updatedAt: companion.updatedAt || Date.now(),
          });
        }
      }

      if (enabledSet.has("prompt_templates")) {
        for (const [tplId, tpl] of Object.entries(portable.prompt_templates)) {
          const syncId = normalizeCloudSyncId(tplId);
          if (!syncId) continue;
          out.push({
            namespace: "prompt_templates",
            syncId,
            payload: tpl,
            deletedAt: null,
            updatedAt: typeof tpl.updatedAt === "number" ? tpl.updatedAt : Date.now(),
          });
        }
      }

      if (enabledSet.has("workspace_blueprints")) {
        const hostState = hostStore.getState();
        const currentHostId = hostState.host?.id ?? null;
        if (hostState.connection === "live" && hostState.workspaces.length > 0) {
          const schedules = hostState.schedules ?? [];
          const prioritizedWorkspaces = [...hostState.workspaces]
            .sort((a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)))
            .slice(0, 25);
          for (const ws of prioritizedWorkspaces) {
            const { hostId, rawId } = parseCloudSyncEntityId(ws.id, currentHostId);
            const syncId = normalizeCloudSyncId(rawId, { hostId });
            if (!syncId) continue;
            const wsSchedules = schedules
              .filter((s) => s.workspaceId === ws.id)
              .map((s) => ({
                id: unscopeIdentifier(s.id),
                name: s.title,
                cron: formatCadenceSummary(s.cadence),
                prompt: s.target.kind === "companion_trigger" ? "" : s.target.text,
                enabled: s.enabled,
              }));
            const gh = ws.git?.github;
            const bp = extractPortableWorkspaceBlueprint({
              id: rawId,
              name: ws.name,
              remoteUrl: gh ? `https://${gh.host}/${gh.owner}/${gh.repo}.git` : null,
              defaultBranch: ws.branch ?? null,
              schedules: wsSchedules,
              updatedAt: 0,
            });
            if (!bp) continue;
            portable.workspace_blueprints[syncId] = bp;
            portableDirty = true;
            out.push({
              namespace: "workspace_blueprints",
              syncId,
              payload: bp,
              deletedAt: null,
              updatedAt: typeof bp.updatedAt === "number" ? bp.updatedAt : 0,
            });
          }
        }
      }

      return out;
    },
    applyRemoteRecord: async (namespace, syncId, payload, meta) => {
      assertActive();
      if (namespace === "preferences" && syncId === "global") {
        const current = uiStore.getState();
        const parsed = parsePreferencesBundle(JSON.stringify(payload), current.prefs);
        if (parsed) {
          const remoteTs = typeof payload.updatedAt === "number" ? payload.updatedAt : meta.updatedAt;
          // The SDK has already checked the observed local digest and the latest cloud version.
          const explicitlyAccepted = options.conflictResolutions?.some(
            (choice) =>
              choice.resolution === "remote" &&
              choice.namespace === namespace &&
              choice.syncId === syncId &&
              choice.remoteVersion === meta.version,
          );
          if (explicitlyAccepted || remoteTs >= (current.prefs.prefsUpdatedAt ?? 0)) {
            uiStore.getState().set((s) => ({
              prefs: { ...parsed.prefs, prefsUpdatedAt: remoteTs },
              ...(parsed.browserSettings
                ? { browserData: { ...s.browserData, settings: parsed.browserSettings } }
                : {}),
            }));
          }
        }
        return;
      }

      if (namespace === "host_aliases" && syncId === "aliases") {
        const aliases = payload.aliases;
        if (aliases && typeof aliases === "object" && !Array.isArray(aliases)) {
          const cleanMap: Record<string, string> = {};
          for (const [k, v] of Object.entries(aliases as Record<string, unknown>)) {
            if (typeof v === "string" && v.trim()) cleanMap[k] = v.trim();
          }
          portable.host_aliases = cleanMap;
          portableDirty = true;
          if (hostStore.directory?.setAlias) {
            const sources = hostStore.getState().hostSources ?? [];
            for (const s of sources) {
              if (s.local) continue;
              const id = s.host?.id ?? s.key;
              const desired = cleanMap[id];
              if (desired && desired !== s.alias) {
                assertActive();
                await hostStore.directory.setAlias(s.key, desired).catch(() => {});
              }
            }
          }
        }
        return;
      }

      if (namespace === "library") {
        portable.library[syncId] = payload;
        portableDirty = true;
        return;
      }

      if (namespace === "companion_personas") {
        portable.companion_personas[syncId] = payload;
        portableDirty = true;
        return;
      }

      if (namespace === "prompt_templates") {
        portable.prompt_templates[syncId] = payload;
        portableDirty = true;
        return;
      }

      if (namespace === "workspace_blueprints") {
        portable.workspace_blueprints[syncId] = payload;
        portableDirty = true;
      }
    },
    applyRemoteTombstone: (namespace, syncId) => {
      assertActive();
      if (namespace === "library") {
        delete portable.library[syncId];
        portableDirty = true;
      } else if (namespace === "companion_personas") {
        delete portable.companion_personas[syncId];
        portableDirty = true;
      } else if (namespace === "prompt_templates") {
        delete portable.prompt_templates[syncId];
        portableDirty = true;
      } else if (namespace === "workspace_blueprints") {
        delete portable.workspace_blueprints[syncId];
        portableDirty = true;
      }
    },
  });

  assertActive();
  if (result.vaultConfigured === false) {
    setCloudSyncSnapshot({ vaultConfigured: false, syncError: null });
    return null;
  }
  if (portableDirty) savePortableCache(portable, storageKey);
  if (nightly && result.state.vaultVersion !== keyRec.vaultVersion) return null;
  saveLocalSyncState(accountId, result.state, syncStateOptions);
  setCloudSyncSnapshot({
    vaultConfigured: true,
    syncError: result.decryptFailures ? "Cloud sync could not decrypt a record. Please unlock again." : null,
  });
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("ramulus:cloud-sync-updated", { detail: result }));
  }
  return result;
}

/**
 * Background E2EE Cloud Sync hook mounted once in `<Workbench>`.
 * Strictly silent & zero-traffic when signed out or when E2EE Sync has not been unlocked on this device.
 */
export function useCloudE2eeSync(hostStore: HostStore, uiStore: UiStore, platform?: unknown): void {
  const runningRef = useRef(false);

  useEffect(() => {
    const nightly = isNightlyDistribution(platform);
    // Retire device metadata and decrypted copies even for signed-out clients.
    try {
      globalThis.sessionStorage?.removeItem("ramulus.continuity.tabId.v1");
    } catch {
      // Storage may be restricted.
    }
    try {
      const storage = globalThis.localStorage;
      storage?.removeItem("ramulus.continuity.deviceId.v1");
      storage?.removeItem("ramulus.continuity.ledger.v1");
      const storageKey = portableKey(platform, loadStoredCloudSession()?.user.id);
      const raw = storage?.getItem(storageKey);
      if (raw?.includes('"drafts"')) {
        const cache = JSON.parse(raw);
        if (Object.hasOwn(cache, "drafts")) {
          delete cache.drafts;
          storage.setItem(storageKey, JSON.stringify(cache));
        }
      }
    } catch {
      // Reads and exports also whitelist active namespaces.
    }
    let disposed = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let lastPrefsTs = uiStore.getState().prefs.prefsUpdatedAt ?? 0;
    let lastSyncTriggerAt = 0;

    const triggerSync = (reconcileRoutes = false) => {
      if (disposed || runningRef.current) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      const session = loadStoredCloudSession();
      if (!session || !loadStoredSyncKey(session.user.id, nightly ? { distribution: "nightly" as const } : undefined))
        return;
      if (nightly) {
        const state = loadLocalSyncState(session.user.id, { distribution: "nightly" });
        if (!state.syncEnabled || !Object.values(state.enabledNamespaces).some((enabled) => enabled === true)) {
          return;
        }
      }
      runningRef.current = true;
      lastSyncTriggerAt = Date.now();
      void runWorkbenchCloudE2eeSync(hostStore, uiStore, {
        reconcileRoutes,
        platform,
      })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (/rotated|unlock|401|expired/i.test(msg)) {
            setCloudSyncSnapshot({ syncError: msg });
          }
        })
        .finally(() => {
          runningRef.current = false;
        });
    };

    // Initial startup sync (deferred slightly past first paint) + route self-heal.
    const bootTimer = setTimeout(() => triggerSync(true), 2_500);
    const periodicTimer = setInterval(() => {
      // Pause periodic background polling while tab/window is hidden to conserve Cloudflare Free Tier quota.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      triggerSync(false);
    }, PERIODIC_SYNC_MS);

    const unsubUi = uiStore.subscribe((state) => {
      const nextTs = state.prefs.prefsUpdatedAt ?? 0;
      if (nextTs === lastPrefsTs) return;
      lastPrefsTs = nextTs;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        triggerSync(false);
      }, PREFS_PUSH_DEBOUNCE_MS);
    });

    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        if (Date.now() - lastSyncTriggerAt >= VISIBILITY_SYNC_MIN_GAP_MS) {
          triggerSync(false);
        }
      }
    };
    const onOnline = () => triggerSync(true);
    const onAuthUpdated = () => triggerSync(true);
    window.addEventListener("online", onOnline);
    window.addEventListener("ramulus:cloud-auth-updated", onAuthUpdated);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      disposed = true;
      clearTimeout(bootTimer);
      clearInterval(periodicTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubUi();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("ramulus:cloud-auth-updated", onAuthUpdated);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [hostStore, platform, uiStore]);
}
