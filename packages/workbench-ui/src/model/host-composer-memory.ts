// Model choices belong to the executing Host, independently of the optional UI sync Host.
// Reuse its preferences snapshot / SSE projection. Only explicit edits issue a conditional PATCH.
import { type HostClient, HostRequestError, type HostStore } from "@ramulus/client";
import type { UserPreferencesDocument } from "@ramulus/core";
import { createStore, useStore } from "zustand";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { readNightlyHostBuildInfo } from "../nightly-build.ts";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import {
  type ComposerMemoryPrefs,
  defaultComposerMemoryPrefs,
  sanitizeComposerMemoryPrefs,
} from "../state/composer-memory.ts";
import { filterRecordForSyncScope, mergeScopedRecord, type SyncHostScope, useUi } from "../state/ui-store.ts";

export type ComposerTarget = string | null | undefined | { hostId: string };
type Change = (current: ComposerMemoryPrefs) => ComposerMemoryPrefs;
const empty = defaultComposerMemoryPrefs();

function owner(host: HostStore, target: ComposerTarget) {
  const state = host.getState();
  const source = !host.directory
    ? undefined
    : typeof target === "string" && target
      ? host.directory?.sourceForWorkspace(target)
      : state.hostSources?.find(
          (s) => s.host?.id === (target && typeof target === "object" ? target.hostId : state.host?.id),
        );
  const info = host.directory ? source?.host : state.host;
  if (!info || (target && typeof target !== "string" && info.id !== target.hostId)) return null;
  const client = source ? host.directory?.clientForHost?.(source.key) : host.client;
  if (!client) return null;
  const build = readNightlyHostBuildInfo(info);
  return {
    client,
    id: info.id,
    epoch: info.dataEpoch,
    hostPrefix: source?.reference ?? (source && !source.local ? source.key : null),
    local: !source || source.local,
    online: (source?.connection ?? state.connection) === "live",
    companionPins: info.compatibility?.features.includes("companion-model-pins-v1"),
    supported: build?.compatibility === "compatible" && build.supportsPreferencesV1,
    writable: source
      ? source.enabled &&
        source.connection === "live" &&
        (!source.capabilities || source.capabilities.includes("operate"))
      : state.connection === "live",
    doc: (source ? state.userPreferencesByHost?.[info.id] : state.userPreferences) ?? null,
  };
}

type Owner = NonNullable<ReturnType<typeof owner>>;

function toHost(memory: ComposerMemoryPrefs, scope: SyncHostScope) {
  return {
    ...memory,
    byWorkspace: filterRecordForSyncScope(memory.byWorkspace, scope),
    orchByWorkspace: filterRecordForSyncScope(memory.orchByWorkspace, scope),
  };
}

const projections = new WeakMap<UserPreferencesDocument, { prefix: string | null; memory: ComposerMemoryPrefs }>();
function project(doc: UserPreferencesDocument | null, scope: SyncHostScope, fallback: ComposerMemoryPrefs) {
  if (!doc?.data.composer) return fallback;
  const cached = projections.get(doc);
  if (cached?.prefix === scope.hostPrefix) return cached.memory;
  const raw = sanitizeComposerMemoryPrefs(doc.data.composer);
  const memory = {
    ...raw,
    byWorkspace: mergeScopedRecord({}, raw.byWorkspace, scope),
    orchByWorkspace: mergeScopedRecord({}, raw.orchByWorkspace, scope),
  };
  projections.set(doc, { prefix: scope.hostPrefix, memory });
  return memory;
}

// Keep fast, consecutive picks ordered and visible until SSE catches up with the response.
// A replacement grant gets a new client. A restored Host gets a new data epoch.
function createWrites() {
  return createStore<{
    pending: ComposerMemoryPrefs | null;
    saved: UserPreferencesDocument | null;
    tail: Promise<void>;
  }>(() => ({ pending: null, saved: null, tail: Promise.resolve() }));
}
const idle = createWrites();
const writes = new WeakMap<HostClient, { epoch: string | undefined; id: string; store: typeof idle }>();
function writesFor(target: Owner | null) {
  if (!target?.supported) return idle;
  const previous = writes.get(target.client);
  if (previous?.id === target.id && previous.epoch === target.epoch) return previous.store;
  const store = createWrites();
  writes.set(target.client, { id: target.id, epoch: target.epoch, store });
  return store;
}

function latest(current: Owner, saved: UserPreferencesDocument | null) {
  return (saved?.revision ?? 0) > (current.doc?.revision ?? 0) ? saved : current.doc;
}

function read(current: Owner | null, legacy: ComposerMemoryPrefs, state: ReturnType<typeof idle.getState>) {
  if (!current) return empty;
  if (!current.supported) return legacy;
  // An unassigned device preference must never seed every paired Host.
  return state.pending ?? project(latest(current, state.saved), current, current.local ? legacy : empty);
}

export function readComposerMemory(api: Pick<ShellApi, "host" | "ui">, target: ComposerTarget) {
  const current = owner(api.host, target);
  return read(current, api.ui.getState().prefs.composer, writesFor(current).getState());
}

export function useComposerMemory(target: ComposerTarget) {
  const api = useShell();
  const legacy = useUi((s) => s.prefs.composer);
  const store = useHostTree(() => writesFor(owner(api.host, target)));
  const state = useStore(store);
  return useHostTree(() => read(owner(api.host, target), legacy, state));
}

/** A new UI on an older Host must not preview a model that the dispatcher will ignore. */
export function useCompanionModelPreferences(hostId: string) {
  const api = useShell();
  const target = { hostId };
  const memory = useComposerMemory(target);
  const supported = useHostTree(() => Boolean(owner(api.host, target)?.companionPins));
  const shared = useHostTree(() => {
    const current = owner(api.host, target);
    return current && Boolean(latest(current, writesFor(current).getState().saved)?.data.composer);
  });
  return { target, memory, supported, preferences: supported && shared ? memory : null };
}

export async function updateComposerMemory(api: ShellApi, target: ComposerTarget, change: Change): Promise<boolean> {
  const current = owner(api.host, target);
  if (current && !current.supported) {
    // Older Hosts keep the pre-existing device-local behavior.
    api.ui.getState().set((s) => ({ prefs: { ...s.prefs, composer: change(s.prefs.composer) } }));
    return true;
  }
  if (!current?.writable || !current.client.patchPreferences) {
    api.overlays.toast(api.t(current?.online ? "set.perm.hostReadOnly" : "changes.offline"), { kind: "err" });
    return false;
  }
  const store = writesFor(current);
  const legacy = current.local ? api.ui.getState().prefs.composer : empty;
  const before = read(current, legacy, store.getState());
  const pending = change(before);
  if (before === pending) return true;
  const { client } = current;
  const patch = current.client.patchPreferences;
  const save = async () => {
    let refreshed: UserPreferencesDocument | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const live = owner(api.host, target);
      if (!live?.writable || writesFor(live) !== store || live.hostPrefix !== current.hostPrefix)
        throw new HostRequestError(503, "host_disconnected", "Host disconnected");
      const doc = refreshed ?? latest(live, store.getState().saved);
      const base = project(doc, live, legacy);
      const next = base === before ? pending : change(base);
      if (base === next) return;
      try {
        const saved = await patch({
          version: 1,
          updatedAt: Date.now(),
          baseRevision: doc?.revision ?? 0,
          data: { composer: toHost(next, live) },
        });
        store.setState({ saved });
        return;
      } catch (error) {
        if (
          attempt ||
          !(error instanceof HostRequestError) ||
          error.code !== "preferences_changed" ||
          !client.getPreferences
        )
          throw error;
        // Reapply only this edit to the newer document. Never replace another device's unrelated picks.
        refreshed = await client.getPreferences();
      }
    }
  };
  const op = store.getState().tail.then(save);
  store.setState({ pending, tail: op.catch(() => {}) });
  try {
    await op;
    return true;
  } catch (error) {
    api.overlays.toast(api.t("set.sync.failed", { message: formatUserError(error, api.t) }), { kind: "err" });
    return false;
  } finally {
    if (store.getState().pending === pending) store.setState({ pending: null });
  }
}
