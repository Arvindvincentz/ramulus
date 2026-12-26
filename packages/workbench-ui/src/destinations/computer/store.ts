// Local state for the dedicated `Computer` destination:
// - Act 1 (Device Deck) <-> Act 2 (Immersive Cinema Stage) route
// - Bounded MRU session pool keeps the last painted frame and local controls ready for tab switching.
// - Per-Host status & target cache so Device Deck and Sidebar render immediately without flicker.
import { type ComputerClient, type ComputerStatus, cacheScopeKey, type HostStore } from "@ramulus/client";
import type { CommandInput, ComputerTarget } from "@ramulus/core";
import { create } from "zustand";
import { clearSessionThumbnail, hostCanViewComputer } from "../../computer/host-helpers.ts";
import { useLiveCapsule } from "../../computer/live-capsule.ts";
import type { UiStore } from "../../state/ui-store.ts";

type ComputerDestRoute = { view: "deck" } | { view: "session"; sessionId: string };

// A device key can survive re-pairing. A new client or authorization
// lifetime must not inherit pending reads, window titles or readiness.
const clientIds = new WeakMap<ComputerClient, number>();
let nextClientId = 0;
export function computerSnapshotScope(host: HostStore, key: string): string | null {
  const state = host.getState();
  const source = state.hostSources?.find((s) => s.key === key);
  if (source) {
    if (!source.enabled || source.connection !== "live" || !hostCanViewComputer(source)) return null;
  } else if (key !== "local" || host.directory || state.connection !== "live") {
    return null;
  }
  const client = host.directory?.computerForHost ? host.directory.computerForHost(key) : host.client.computer;
  if (!client) return null;
  let id = clientIds.get(client);
  if (!id) {
    id = ++nextClientId;
    clientIds.set(client, id);
  }
  const local = !source?.reference && host.scopeForResource?.();
  return JSON.stringify([
    id,
    source?.reference ?? (local ? cacheScopeKey(local) : [state.host?.id, state.host?.dataEpoch]),
  ]);
}

export interface HostComputerSnapshot {
  scope: string;
  status: ComputerStatus | null;
  targets: ComputerTarget[];
  loading: boolean;
  error: string | null;
  updatedAt: number;
}

const MAX_WARM_SESSIONS = 3;

function keepRecent(ids: string[]) {
  const owner = useLiveCapsule.getState().owner;
  const recent = ids.slice(0, MAX_WARM_SESSIONS);
  if (owner?.scope === "computer" && ids.includes(owner.sessionId) && !recent.includes(owner.sessionId))
    recent[recent.length - 1] = owner.sessionId;
  return recent;
}

export interface ComputerDestState {
  /** Only the explicit Composer selection, scoped to the new session. Never persist conversation text here. */
  liveDrafts: Record<string, CommandInput<"agent.create">>;
  setLiveDraft(sessionId: string, draft: CommandInput<"agent.create"> | null): void;
  route: ComputerDestRoute;
  /** Most recently viewed sessions kept warm in standby (first entry is most recent). */
  warmSessionIds: string[];
  /** Session IDs that have been confirmed present in Host projections (survives destination switches). */
  knownSessionIds: string[];
  /** Host key currently opening a desktop/target session (shared across Sidebar & Deck to prevent duplicates). */
  openingHostKey: string | null;
  /** Per-Host computer readiness & display/window target cache keyed by HostSourceSummary.key. */
  hostSnapshots: Record<string, HostComputerSnapshot>;
  openSession(sessionId: string): void;
  showDeck(): void;
  evictSession(sessionId: string): void;
  replaceSession(fromId: string, toId: string): void;
  markSessionsKnown(ids: readonly string[]): void;
  setOpeningHostKey(hostKey: string | null): void;
  setHostSnapshot(hostKey: string, patch: Partial<HostComputerSnapshot> & Pick<HostComputerSnapshot, "scope">): void;
  pruneHostSnapshots(scopes: ReadonlyMap<string, string>): void;
}

const EMPTY_SNAPSHOT: Omit<HostComputerSnapshot, "scope"> = {
  status: null,
  targets: [],
  loading: false,
  error: null,
  updatedAt: 0,
};

export const useComputerDestStore = create<ComputerDestState>((set) => ({
  liveDrafts: {},
  setLiveDraft(sessionId, draft) {
    set((s) => {
      const liveDrafts = { ...s.liveDrafts };
      delete liveDrafts[sessionId];
      if (draft) liveDrafts[sessionId] = draft;
      for (const key of Object.keys(liveDrafts).slice(0, -12)) delete liveDrafts[key];
      return { liveDrafts };
    });
  },
  route: { view: "deck" },
  warmSessionIds: [],
  knownSessionIds: [],
  openingHostKey: null,
  hostSnapshots: {},

  openSession(sessionId) {
    set((s) => {
      const nextWarm = keepRecent([sessionId, ...s.warmSessionIds.filter((id) => id !== sessionId)]);
      return {
        route: { view: "session", sessionId },
        warmSessionIds: nextWarm,
      };
    });
  },

  showDeck() {
    set({ route: { view: "deck" } });
  },

  evictSession(sessionId) {
    clearSessionThumbnail(sessionId);
    set((s) => {
      const nextWarm = s.warmSessionIds.filter((id) => id !== sessionId);
      const nextKnown = s.knownSessionIds.filter((id) => id !== sessionId);
      const isViewing = s.route.view === "session" && s.route.sessionId === sessionId;
      const liveDrafts = { ...s.liveDrafts };
      delete liveDrafts[sessionId];
      return {
        liveDrafts,
        warmSessionIds: nextWarm,
        knownSessionIds: nextKnown,
        route: isViewing ? { view: "deck" } : s.route,
      };
    });
  },

  replaceSession(fromId, toId) {
    clearSessionThumbnail(fromId);
    set((s) => {
      const isViewingFrom = s.route.view === "session" && s.route.sessionId === fromId;
      const liveDrafts = { ...s.liveDrafts };
      delete liveDrafts[fromId];
      const nextWarm = isViewingFrom
        ? keepRecent([toId, ...s.warmSessionIds.filter((id) => id !== fromId && id !== toId)])
        : s.warmSessionIds.map((id) => (id === fromId ? toId : id)).slice(0, MAX_WARM_SESSIONS);
      return {
        warmSessionIds: nextWarm,
        knownSessionIds: s.knownSessionIds.filter((id) => id !== fromId),
        route: isViewingFrom ? { view: "session", sessionId: toId } : s.route,
        liveDrafts,
      };
    });
  },

  markSessionsKnown(ids) {
    set((s) => {
      const warmSet = new Set(s.warmSessionIds);
      const next = new Set(s.knownSessionIds.filter((id) => warmSet.has(id)));
      let changed = next.size !== s.knownSessionIds.length;
      for (const id of ids) {
        if (warmSet.has(id) && !next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? { knownSessionIds: [...next] } : s;
    });
  },

  setOpeningHostKey(hostKey) {
    set({ openingHostKey: hostKey });
  },

  setHostSnapshot(hostKey, patch) {
    set((s) => ({
      hostSnapshots: {
        ...s.hostSnapshots,
        [hostKey]: {
          ...(s.hostSnapshots[hostKey]?.scope === patch.scope ? s.hostSnapshots[hostKey] : EMPTY_SNAPSHOT),
          ...patch,
        },
      },
    }));
  },

  pruneHostSnapshots(scopes) {
    set((s) => {
      const entries = Object.entries(s.hostSnapshots);
      const retained = entries.filter(([key, snapshot]) => scopes.get(key) === snapshot.scope);
      return retained.length === entries.length ? s : { hostSnapshots: Object.fromEntries(retained) };
    });
  },
}));

/** Route keyboard and card actions through the same desktop and mobile navigation. */
export function enterComputerSession(ui: UiStore, sessionId: string) {
  useComputerDestStore.getState().openSession(sessionId);
  ui.getState().set((s) => ({
    dest: "computer",
    mobileTab: "computer",
    mobileView: "detail",
    sheet: false,
    ...(s.computerPrefs.autoCollapseSidebar ? { left: false } : {}),
  }));
}
