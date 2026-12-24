// Cross-device portable preferences sync backed by a single pinned Host
// (`GET/PATCH/PUT /api/preferences` + SSE `preferences.updated` + Host monotonic revisions).
import type { HostSourceSummary, HostState, HostStore } from "@ramulus/client";
import type { UserPreferencesDocument } from "@ramulus/core";
import { useEffect, useRef } from "react";
import { useHostTree } from "../host.tsx";
import { readNightlyHostBuildInfo } from "../nightly-build.ts";
import {
  applySyncedPrefs,
  diffSyncedPrefsData,
  extractSyncedPrefs,
  type Prefs,
  type SyncHostScope,
  type UiStore,
  useUi,
} from "../state/ui-store.ts";
import { isCloudE2eePreferencesActive, useCloudAccountState } from "./use-cloud-account.ts";
import { isNightlyDistribution } from "./use-cloud-e2ee-sync.ts";

const PUSH_DEBOUNCE_MS = 900;

// The executing Host already shares composer memory. The optional sync Host may be a
// different machine. Keep explicit legacy file imports separate from ongoing sync.
export function applyPortablePrefs(local: Prefs, doc: UserPreferencesDocument, scope: SyncHostScope) {
  const { composer: _composer, ...data } = doc.data;
  return applySyncedPrefs(local, { ...doc, data }, scope);
}

function portablePatch(prev: Record<string, unknown> | null | undefined, next: Record<string, unknown>) {
  const patch = diffSyncedPrefsData(prev, next);
  delete patch.composer;
  return patch;
}

function portableDocument(doc: UserPreferencesDocument, remote: UserPreferencesDocument | null) {
  const data = portablePatch(null, doc.data);
  if (remote?.data.composer !== undefined) data.composer = remote.data.composer;
  return { ...doc, data };
}

export interface ResolvedSyncTarget {
  /** Stable Host ID (or source key before first snapshot) identifying the sync anchor. */
  hostId: string | null;
  /** Human-readable name of the sync Host for Settings UI. */
  hostName: string | null;
  /** True when the pinned sync Host is currently live and reachable. */
  live: boolean;
  /** True when this Host is a multi-Host directory remote source (IDs scoped via `<reference>~<rawId>`). */
  scope: SyncHostScope;
  /** Latest projected `UserPreferencesDocument` from this exact Host (never from another failover Host). */
  remotePrefs: UserPreferencesDocument | null;
  /** True when `syncHostId` was auto-resolved in remote-only mode and should be pinned on enable. */
  shouldPinHostId: string | null;
  /** Whether this Host explicitly supports ongoing cross-install preferences sharing. */
  supportsContinuousSync: boolean;
}

function hostSupportsPreferenceSync(host: unknown, source?: HostSourceSummary): boolean {
  const info = readNightlyHostBuildInfo(host);
  return (
    info?.compatibility === "compatible" &&
    info.supportsPreferencesV1 === true &&
    (!source?.capabilities || source.capabilities.includes("operate"))
  );
}

function matchHostSource(sources: readonly HostSourceSummary[], targetId: string): HostSourceSummary | undefined {
  return sources.find((s) => s.host?.id === targetId || s.key === targetId || s.reference === targetId);
}

/**
 * Resolves the exact Host that owns preference sync for this client:
 * - Desktop / same-origin Web: anchored locally unless Nightly users explicitly select a paired Host (`hostPrefix: null`).
 * - Remote-only multi-Host (Mobile / Remote Web): anchored to explicit `syncHostId` so transient blips on
 *   Host A pause sync instead of silently cross-contaminating Host B.
 */
export function resolvePreferencesSyncTarget(
  state: {
    connection: HostState["connection"];
    host: HostState["host"];
    hostSources?: HostState["hostSources"] | undefined;
    userPreferences?: HostState["userPreferences"] | undefined;
    userPreferencesByHost?: HostState["userPreferencesByHost"] | undefined;
  },
  syncHostId: string | null,
  requirePreferencesCapability = false,
): ResolvedSyncTarget {
  const sources = state.hostSources;
  const pinned = requirePreferencesCapability && syncHostId;
  // Losing the paired directory must never redirect an explicit Nightly pin to this device.
  if (pinned && (!sources?.length ? state.host?.id !== pinned : !matchHostSource(sources, pinned))) {
    return {
      hostId: pinned,
      hostName: null,
      live: false,
      scope: { hostPrefix: null },
      remotePrefs: null,
      shouldPinHostId: null,
      supportsContinuousSync: false,
    };
  }
  if (!sources || sources.length === 0) {
    const hostId = state.host?.id ?? null;
    return {
      hostId,
      hostName: state.host?.name ?? null,
      live: state.connection === "live",
      scope: { hostPrefix: null },
      remotePrefs: state.userPreferences ?? null,
      shouldPinHostId: null,
      supportsContinuousSync: !requirePreferencesCapability || hostSupportsPreferenceSync(state.host),
    };
  }

  const localSource = sources.find((s) => s.local);
  if (localSource && (!pinned || matchHostSource(sources, pinned) === localSource)) {
    const hostId = localSource.host?.id ?? localSource.key;
    const byHost = state.userPreferencesByHost;
    const remotePrefs =
      byHost && Object.hasOwn(byHost, hostId) ? (byHost[hostId] ?? null) : (state.userPreferences ?? null);
    return {
      hostId,
      hostName: localSource.name ?? localSource.host?.name ?? null,
      live: localSource.enabled && localSource.connection === "live",
      scope: { hostPrefix: null },
      remotePrefs,
      shouldPinHostId: null,
      supportsContinuousSync:
        !requirePreferencesCapability || hostSupportsPreferenceSync(localSource.host, localSource),
    };
  }

  // Remote-only mode: honor explicit pinned syncHostId first (never silently fail over to another Host!).
  let selected: HostSourceSummary | undefined;
  let shouldPinHostId: string | null = null;
  if (syncHostId) {
    selected = matchHostSource(sources, syncHostId);
    if (!selected) {
      return {
        hostId: syncHostId,
        hostName: null,
        live: false,
        scope: { hostPrefix: null },
        remotePrefs: null,
        shouldPinHostId: null,
        supportsContinuousSync: false,
      };
    }
  } else {
    selected =
      sources.find((s) => s.enabled && s.connection === "live") ?? sources.find((s) => s.enabled) ?? sources[0];
    if (selected) {
      shouldPinHostId = selected.host?.id ?? selected.key;
    }
  }

  if (!selected) {
    return {
      hostId: null,
      hostName: null,
      live: false,
      scope: { hostPrefix: null },
      remotePrefs: null,
      shouldPinHostId: null,
      supportsContinuousSync: false,
    };
  }

  const hostId = selected.host?.id ?? selected.key;
  const hostPrefix = selected.reference ?? selected.key;
  const byHost = state.userPreferencesByHost;
  const remotePrefs =
    byHost && Object.hasOwn(byHost, hostId)
      ? (byHost[hostId] ?? null)
      : byHost && Object.hasOwn(byHost, selected.key)
        ? (byHost[selected.key] ?? null)
        : sources.length === 1
          ? (state.userPreferences ?? null)
          : null;

  const supportsContinuousSync = !requirePreferencesCapability || hostSupportsPreferenceSync(selected.host, selected);

  return {
    hostId,
    hostName: selected.alias ?? selected.name ?? selected.host?.name ?? null,
    live: selected.enabled && selected.connection === "live",
    scope: { hostPrefix },
    remotePrefs,
    shouldPinHostId,
    supportsContinuousSync,
  };
}

function isRemoteNewer(
  remote: UserPreferencesDocument,
  localRevision: number,
  localUpdatedAt: number,
  sameSyncHost: boolean,
): boolean {
  if (remote.revision !== undefined && remote.revision > 0) {
    if (!sameSyncHost) return true;
    return remote.revision > localRevision;
  }
  return remote.updatedAt > localUpdatedAt;
}

// Preserve both sides whenever an unseen Host revision meets unacknowledged local edits.
export function needsPreferenceReview(local: Prefs, remote: UserPreferencesDocument, scope: SyncHostScope): boolean {
  if (local.prefsUpdatedAt <= local.prefsSyncAcknowledgedAt) return false;
  const incoming = applyPortablePrefs(local, remote, scope);
  return (
    Object.keys(portablePatch(extractSyncedPrefs(local, 0, scope).data, extractSyncedPrefs(incoming, 0, scope).data))
      .length > 0
  );
}

function canStillShare(host: HostStore, ui: UiStore, id: string) {
  const prefs = ui.getState().prefs;
  const current = resolvePreferencesSyncTarget(host.getState(), prefs.syncHostId, true);
  return (
    prefs.syncEnabled &&
    prefs.syncHostId === id &&
    current.hostId === id &&
    current.supportsContinuousSync &&
    current.live &&
    !isCloudE2eePreferencesActive(true)
  );
}

export function pauseForReview(ui: UiStore) {
  ui.getState().set((s) => ({ prefs: { ...s.prefs, syncEnabled: false, prefsSyncNeedsReview: true } }));
}

/** Manually synchronizes portable preferences with the pinned sync Host. */
export async function syncPreferencesNow(
  host: HostStore,
  ui: UiStore,
  platform?: { distribution?: unknown },
): Promise<"pulled" | "pushed" | "up_to_date" | "review"> {
  const patchPrefs = host.client.patchPreferences;
  const updatePrefs = host.client.updatePreferences;
  if (!host.client.getPreferences || (!patchPrefs && !updatePrefs)) {
    throw new Error("Host does not support preferences sync");
  }
  const local = ui.getState().prefs;
  const nightly = isNightlyDistribution(platform);
  const target = resolvePreferencesSyncTarget(host.getState(), local.syncHostId, nightly);
  if (!target.live) {
    throw new Error("Pinned sync Host is currently offline");
  }
  if (!target.supportsContinuousSync) {
    throw new Error("This Host supports one-time preferences import only");
  }
  const reqOpts = target.hostId ? { hostId: target.hostId } : undefined;
  const remote = await host.client.getPreferences(undefined, reqOpts);
  if (
    nightly &&
    (!patchPrefs ||
      !local.syncEnabled ||
      !target.hostId ||
      !canStillShare(host, ui, target.hostId) ||
      ui.getState().prefs !== local)
  )
    return "up_to_date";
  const sameHost = Boolean(target.hostId && local.prefsSyncHostId === target.hostId);
  const localRev = sameHost ? local.prefsSyncRevision : 0;

  if (remote && isRemoteNewer(remote, localRev, local.prefsUpdatedAt, sameHost)) {
    if (nightly && needsPreferenceReview(local, remote, target.scope)) {
      pauseForReview(ui);
      return "review";
    }
    ui.getState().set((s) => ({
      prefs: {
        ...applyPortablePrefs(s.prefs, remote, target.scope),
        ...(nightly ? { prefsSyncAcknowledgedAt: Math.max(s.prefs.prefsUpdatedAt, remote.updatedAt) } : {}),
        ...(target.shouldPinHostId && !s.prefs.syncHostId ? { syncHostId: target.shouldPinHostId } : {}),
        prefsSyncRevision: remote.revision ?? localRev,
        prefsSyncHostId: target.hostId,
      },
    }));
    return "pulled";
  }

  const stamp = local.prefsUpdatedAt || Date.now();
  const doc = extractSyncedPrefs(local, stamp, target.scope);
  const changed = portablePatch(remote?.data, doc.data);
  if (!remote || Object.keys(changed).length > 0) {
    const saved = patchPrefs
      ? await patchPrefs(
          { version: 1, updatedAt: doc.updatedAt, data: changed, ...(nightly ? { baseRevision: localRev } : {}) },
          undefined,
          reqOpts,
        )
      : await updatePrefs?.(portableDocument(doc, remote), undefined, reqOpts);
    if (!saved || (nightly && (!target.hostId || !canStillShare(host, ui, target.hostId)))) return "up_to_date";
    ui.getState().set((s) => ({
      prefs: {
        ...s.prefs,
        ...(target.shouldPinHostId && !s.prefs.syncHostId ? { syncHostId: target.shouldPinHostId } : {}),
        prefsUpdatedAt: nightly ? s.prefs.prefsUpdatedAt : saved.updatedAt,
        ...(nightly ? { prefsSyncAcknowledgedAt: local.prefsUpdatedAt } : {}),
        prefsSyncRevision: saved.revision ?? localRev + 1,
        prefsSyncHostId: target.hostId,
      },
    }));
    return "pushed";
  }
  if (remote && target.hostId && (!sameHost || remote.revision !== localRev)) {
    ui.getState().set((s) => ({
      prefs: {
        ...s.prefs,
        ...(target.shouldPinHostId && !s.prefs.syncHostId ? { syncHostId: target.shouldPinHostId } : {}),
        prefsSyncRevision: remote.revision ?? localRev,
        prefsSyncHostId: target.hostId,
      },
    }));
  }
  return "up_to_date";
}

/**
 * Keeps strictly portable preferences synchronized with a single pinned Host via field-level PATCH
 * and Host monotonic revisions, while keeping device/OS/viewport/notification/locale settings local.
 */
export function usePreferencesSync(host: HostStore, ui: UiStore, platform?: { distribution?: unknown }): void {
  const nightly = isNightlyDistribution(platform);
  const syncEnabledRaw = useUi((s) => s.prefs.syncEnabled);
  const cloudSyncState = useCloudAccountState().syncState;
  const cloudOwnsPreferences = isCloudE2eePreferencesActive(isNightlyDistribution(platform));
  // When E2EE Cloud Sync is actively managing preferences, automatically yield Host preference sync
  // to prevent dual-system echo loops and timestamp/revision races (Host and cloud remain independent until then).
  const syncHostId = useUi((s) => s.prefs.syncHostId);
  const prefsUpdatedAt = useUi((s) => s.prefs.prefsUpdatedAt);

  const connection = useHostTree((s) => s.connection);
  const hostInfo = useHostTree((s) => s.host);
  const hostSources = useHostTree((s) => s.hostSources);
  const userPreferences = useHostTree((s) => s.userPreferences ?? null);
  const userPreferencesByHost = useHostTree((s) => s.userPreferencesByHost);

  const target = resolvePreferencesSyncTarget(
    {
      connection,
      host: hostInfo,
      hostSources,
      userPreferences,
      userPreferencesByHost,
    },
    syncHostId,
    isNightlyDistribution(platform),
  );
  const syncEnabled =
    syncEnabledRaw &&
    (!nightly || (syncHostId && syncHostId === target.hostId && !!host.client.patchPreferences)) &&
    target.supportsContinuousSync &&
    !((nightly || cloudSyncState === "unlocked") && cloudOwnsPreferences);

  const targetHostId = target.hostId;
  const targetLive = target.live;
  const targetRemotePrefs = target.remotePrefs;
  const targetHostPrefix = target.scope.hostPrefix;
  const targetShouldPinHostId = target.shouldPinHostId;

  const lastPushedRevRef = useRef<{ hostId: string | null; revision: number; updatedAt: number }>({
    hostId: null,
    revision: 0,
    updatedAt: 0,
  });
  const baselineDataRef = useRef<{ hostId: string | null; data: Record<string, unknown> } | null>(null);
  const previousRemote = useRef<UserPreferencesDocument | null>(null);
  const pushBlockedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Pin auto-selected syncHostId once when user opts into sync in remote-only mode.
  useEffect(() => {
    if (!syncEnabled || !targetShouldPinHostId) return;
    if (ui.getState().prefs.syncHostId) return;
    ui.getState().set((s) => ({ prefs: { ...s.prefs, syncHostId: targetShouldPinHostId } }));
  }, [syncEnabled, targetShouldPinHostId, ui]);

  // Reset push block and stale diff baseline whenever the pinned sync Host comes back live or changes.
  useEffect(() => {
    if (nightly && !syncEnabled) {
      baselineDataRef.current = null;
      lastPushedRevRef.current = { hostId: null, revision: 0, updatedAt: 0 };
    }
    if (baselineDataRef.current && baselineDataRef.current.hostId !== targetHostId) {
      baselineDataRef.current = null;
    }
    if (targetLive) {
      pushBlockedRef.current = false;
    }
  }, [targetHostId, targetLive, nightly, syncEnabled]);

  // 1. Pull newer remote portable preferences from the pinned sync Host.
  useEffect(() => {
    if (!syncEnabled || !targetLive || !targetRemotePrefs) return;
    const previous = previousRemote.current;
    const remote = targetRemotePrefs;
    previousRemote.current = remote;
    const scope: SyncHostScope = { hostPrefix: targetHostPrefix };
    const local = ui.getState().prefs;
    const sameHost = Boolean(targetHostId && local.prefsSyncHostId === targetHostId);
    const localRev = sameHost ? local.prefsSyncRevision : 0;

    // Ignore our own just-pushed echo.
    if (
      lastPushedRevRef.current.hostId === targetHostId &&
      ((remote.revision !== undefined && remote.revision === lastPushedRevRef.current.revision) ||
        (remote.revision === undefined && remote.updatedAt === lastPushedRevRef.current.updatedAt))
    ) {
      baselineDataRef.current = { hostId: targetHostId, data: remote.data };
      return;
    }

    if (!isRemoteNewer(remote, localRev, local.prefsUpdatedAt, sameHost)) {
      if (baselineDataRef.current?.hostId !== targetHostId) {
        baselineDataRef.current = { hostId: targetHostId, data: remote.data };
      }
      return;
    }

    // A model-only SSE revision must not overwrite or pause a pending portable edit.
    if (sameHost && previous?.revision === localRev && !Object.keys(portablePatch(previous.data, remote.data)).length) {
      ui.getState().set((s) => ({ prefs: { ...s.prefs, prefsSyncRevision: remote.revision ?? localRev } }));
      return;
    }
    if (nightly && needsPreferenceReview(local, remote, scope)) {
      pauseForReview(ui);
      return;
    }
    lastPushedRevRef.current = {
      hostId: targetHostId,
      revision: remote.revision ?? 0,
      updatedAt: remote.updatedAt,
    };
    const applied = applyPortablePrefs(local, remote, scope);
    baselineDataRef.current = {
      hostId: targetHostId,
      data: extractSyncedPrefs(applied, remote.updatedAt, scope).data,
    };
    ui.getState().set((s) => ({
      prefs: {
        ...applyPortablePrefs(s.prefs, remote, scope),
        ...(nightly ? { prefsSyncAcknowledgedAt: Math.max(s.prefs.prefsUpdatedAt, remote.updatedAt) } : {}),
        prefsSyncRevision: remote.revision ?? localRev,
        prefsSyncHostId: targetHostId,
      },
    }));
  }, [syncEnabled, nightly, targetHostId, targetLive, targetRemotePrefs, targetHostPrefix, ui]);

  // 2. Push debounced field-level PATCH for local portable preference mutations.
  useEffect(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const patchPrefs = host.client.patchPreferences;
    const updatePrefs = host.client.updatePreferences;
    if (!syncEnabled || !targetLive || pushBlockedRef.current) return;
    if (!patchPrefs && !updatePrefs) return;
    if (prefsUpdatedAt <= 0) return;
    if (lastPushedRevRef.current.hostId === targetHostId && prefsUpdatedAt === lastPushedRevRef.current.updatedAt) {
      return;
    }

    const scope: SyncHostScope = { hostPrefix: targetHostPrefix };
    const baseData =
      baselineDataRef.current?.hostId === targetHostId
        ? baselineDataRef.current.data
        : (targetRemotePrefs?.data ?? null);
    const curDoc = extractSyncedPrefs(ui.getState().prefs, prefsUpdatedAt, scope);
    const pendingDiff = portablePatch(baseData, curDoc.data);
    if (Object.keys(pendingDiff).length === 0) return;

    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      const cur = ui.getState().prefs;
      if (!cur.syncEnabled) return;
      const liveTarget = resolvePreferencesSyncTarget(host.getState(), cur.syncHostId, isNightlyDistribution(platform));
      if (!liveTarget.live || liveTarget.hostId !== targetHostId) return;
      if (nightly && (!targetHostId || !canStillShare(host, ui, targetHostId) || !patchPrefs)) return;
      const latestDoc = extractSyncedPrefs(cur, cur.prefsUpdatedAt || Date.now(), liveTarget.scope);
      const effectiveBase =
        baselineDataRef.current?.hostId === liveTarget.hostId
          ? baselineDataRef.current.data
          : (liveTarget.remotePrefs?.data ?? null);
      const patchData = portablePatch(effectiveBase, latestDoc.data);
      if (Object.keys(patchData).length === 0) return;

      const reqOpts = liveTarget.hostId ? { hostId: liveTarget.hostId } : undefined;
      const op = patchPrefs
        ? patchPrefs(
            {
              version: 1,
              updatedAt: latestDoc.updatedAt,
              data: patchData,
              ...(nightly ? { baseRevision: cur.prefsSyncRevision } : {}),
            },
            undefined,
            reqOpts,
          )
        : updatePrefs?.(portableDocument(latestDoc, liveTarget.remotePrefs), undefined, reqOpts);
      if (!op) return;

      void op
        .then((saved) => {
          if (nightly && (!targetHostId || !canStillShare(host, ui, targetHostId))) return;
          lastPushedRevRef.current = {
            hostId: liveTarget.hostId,
            revision: saved.revision ?? 0,
            updatedAt: saved.updatedAt,
          };
          baselineDataRef.current = { hostId: liveTarget.hostId, data: latestDoc.data };
          ui.getState().set((s) => ({
            prefs: {
              ...s.prefs,
              prefsSyncRevision: saved.revision ?? s.prefs.prefsSyncRevision,
              prefsSyncHostId: liveTarget.hostId,
              ...(nightly ? { prefsSyncAcknowledgedAt: cur.prefsUpdatedAt } : {}),
            },
          }));
        })
        .catch(() => {
          if (nightly && targetHostId && canStillShare(host, ui, targetHostId)) {
            pauseForReview(ui);
            return;
          }
          // Read-only paired device or older Host: fail silently without blocking local UX.
          pushBlockedRef.current = true;
        });
    }, PUSH_DEBOUNCE_MS);

    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [
    host,
    prefsUpdatedAt,
    syncEnabled,
    targetHostId,
    targetLive,
    targetRemotePrefs,
    targetHostPrefix,
    ui,
    platform,
    nightly,
  ]);
}
