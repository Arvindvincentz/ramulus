// Shared multi-Host Computer fleet hook: enumerates remote + local Hosts, probes readiness/targets,
// and resumes an active session or opens the target picker.
import type { ComputerStatus, HostSourceSummary, HostStore } from "@ramulus/client";
import type { ComputerSession } from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openComputerWizard } from "../../computer/ComputerWizard.tsx";
import {
  computerReadError,
  computerSessionOwnerKey,
  getComputerClientForHost,
  getHostSourceForSession,
  hostCanControlComputer,
  hostCanViewComputer,
} from "../../computer/host-helpers.ts";
import { formatUserError } from "../../errors.ts";
import { useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { useShell } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import { runtimeOwnerRank } from "../../workbench/model/runtime-sessions.ts";
import {
  computerSnapshotScope,
  enterComputerSession,
  type HostComputerSnapshot,
  useComputerDestStore,
} from "./store.ts";

export interface ComputerHostEntry {
  source: HostSourceSummary;
  canView: boolean;
  canControl: boolean;
  sessions: ComputerSession[];
}

const EMPTY_SESSIONS: readonly ComputerSession[] = [];
// Sidebar and Deck share one request per immutable loading snapshot. A reset,
// unpair or refresh replaces the snapshot, so an earlier probe cannot write back.
const inFlightProbes = new WeakMap<HostComputerSnapshot, Promise<void>>();

function startProbe(host: HostStore, key: string, scope: string) {
  const { setHostSnapshot } = useComputerDestStore.getState();
  setHostSnapshot(key, { scope, loading: true, error: null });
  const snapshot = () => useComputerDestStore.getState().hostSnapshots[key];
  const ticket = snapshot();
  if (!ticket) return null;
  const current = () => snapshot() === ticket && computerSnapshotScope(host, key) === scope;
  return {
    ticket,
    current,
    finish(result: Pick<HostComputerSnapshot, "status" | "targets" | "error">) {
      if (current()) setHostSnapshot(key, { ...result, scope, loading: false, updatedAt: Date.now() });
    },
    release() {
      if (snapshot() === ticket) setHostSnapshot(key, { scope, loading: false });
    },
  };
}

export function useComputerFleet({ probe = true }: { probe?: boolean } = {}) {
  const api = useShell();
  const t = useT();
  const host = useHostTree((s) => s.host);
  const connection = useHostTree((s) => s.connection);
  const rawSources = useHostTree((s) => s.hostSources);
  const allSessions = useHostTree((s) => s.computerSessions ?? EMPTY_SESSIONS);
  const snapshots = useComputerDestStore((s) => s.hostSnapshots);
  const openingHostKey = useComputerDestStore((s) => s.openingHostKey);
  const setOpeningHostKey = useComputerDestStore((s) => s.setOpeningHostKey);
  const pruneHostSnapshots = useComputerDestStore((s) => s.pruneHostSnapshots);
  const [recovering, setRecovering] = useState<{ key: string; ticket: HostComputerSnapshot } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Build unified list of HostSourceSummary (synthesizes local entry in single-Host mode);
  // prioritize live remote devices first so remote computers are always effortless to reach.
  const sources = useMemo<HostSourceSummary[]>(() => {
    const base: HostSourceSummary[] =
      rawSources && rawSources.length > 0
        ? [...rawSources]
        : host
          ? [
              {
                key: "local",
                reference: null,
                host,
                name: host.name,
                local: true,
                enabled: true,
                path: null,
                observations: [],
                observedAt: null,
                capabilities: null,
                authorization: null,
                paths: [],
                mode: "auto",
                connection,
                error: null,
                rttMs: null,
              },
            ]
          : [];
    return base.sort((a, b) => {
      // Remote Hosts with enabled connection first, then Local Host, then paused/disabled
      const score = (s: HostSourceSummary) => {
        if (!s.enabled) return 3;
        if (!s.local && s.connection === "live") return 0;
        if (!s.local) return 1;
        return 2;
      };
      return score(a) - score(b) || (a.name ?? a.key).localeCompare(b.name ?? b.key);
    });
  }, [connection, host, rawSources]);

  const scopes = useMemo(() => {
    const current = new Map<string, string>();
    for (const source of sources) {
      const scope = computerSnapshotScope(api.host, source.key);
      if (scope) current.set(source.key, scope);
    }
    return current;
  }, [api.host, sources]);
  // Mask stale rows during render, before the pruning effect can run.
  const hostSnapshots = useMemo(
    () => Object.fromEntries(Object.entries(snapshots).filter(([key, snap]) => scopes.get(key) === snap.scope)),
    [scopes, snapshots],
  );
  const recoveringHostKey = recovering && hostSnapshots[recovering.key] === recovering.ticket ? recovering.key : null;

  const { hosts, activeSessions } = useMemo(() => {
    const hosts: ComputerHostEntry[] = sources.map((source) => ({
      source,
      canView: hostCanViewComputer(source),
      canControl: hostCanControlComputer(source),
      sessions: [],
    }));
    const byKey = new Map(hosts.map((entry) => [entry.source.key, entry]));
    const activeSessions: ComputerSession[] = [];
    const ordered = allSessions
      .filter((s) => s.state !== "closed")
      .sort(
        (a, b) =>
          Number(b.state === "handoff_waiting" || b.state === "stopped") -
            Number(a.state === "handoff_waiting" || a.state === "stopped") ||
          runtimeOwnerRank(a.ownerKind) - runtimeOwnerRank(b.ownerKind) ||
          a.createdAt - b.createdAt ||
          a.id.localeCompare(b.id),
      );
    for (const session of ordered) {
      const key = computerSessionOwnerKey(api.host, session);
      const entry = key && byKey.get(key);
      if (!entry || !entry.canView) continue;
      entry.sessions.push(session);
      activeSessions.push(session);
    }
    return { hosts, activeSessions };
  }, [allSessions, api.host, sources]);

  const probeHost = useCallback(
    async (source: HostSourceSummary, signal?: AbortSignal, opts?: { fresh?: boolean }) => {
      if (!source.enabled || source.connection !== "live" || !hostCanViewComputer(source)) return;
      const scope = computerSnapshotScope(api.host, source.key);
      if (!scope) return;
      const cached = useComputerDestStore.getState().hostSnapshots[source.key];
      const existing = cached?.scope === scope && inFlightProbes.get(cached);
      if (existing && !opts?.fresh) return existing;
      const client = getComputerClientForHost(api.host, source.key);
      const request = startProbe(api.host, source.key, scope);
      if (!request) return;
      const task: Promise<void> = Promise.resolve().then(async () => {
        try {
          if (signal?.aborted || !request.current()) return;
          const status = await client.status(signal, opts?.fresh ? { fresh: true } : undefined);
          if (signal?.aborted || !request.current()) return;
          const targets = status.ready ? await client.listTargets(signal ? { signal } : undefined) : [];
          if (!signal?.aborted) request.finish({ status, targets, error: null });
        } catch (err) {
          if (!signal?.aborted) request.finish({ status: null, targets: [], error: computerReadError(err, t) });
        } finally {
          inFlightProbes.delete(request.ticket);
          request.release();
        }
      });
      inFlightProbes.set(request.ticket, task);
      return task;
    },
    [api.host, t],
  );

  const recoverHostService = useCallback(
    async (source: HostSourceSummary): Promise<ComputerStatus | null> => {
      if (!source.enabled || source.connection !== "live" || !hostCanViewComputer(source)) return null;
      const scope = computerSnapshotScope(api.host, source.key);
      if (!scope) return null;
      const client = getComputerClientForHost(api.host, source.key);
      const request = startProbe(api.host, source.key, scope);
      if (!request) return null;
      const current = () => mountedRef.current && request.current();
      setRecovering({ key: source.key, ticket: request.ticket });
      try {
        let latest: ComputerStatus | null = null;
        if (source.local && typeof api.platform.refreshComputerRuntime === "function") {
          const restarted = await api.platform.refreshComputerRuntime().catch(() => false);
          if (!current()) return null;
          if (restarted) {
            for (let attempt = 0; attempt < 5; attempt++) {
              await new Promise((r) => setTimeout(r, attempt === 0 ? 180 : 240));
              if (!current()) return null;
              try {
                latest =
                  attempt === 0 && typeof client.reconnect === "function"
                    ? await client.reconnect()
                    : await client.status(undefined, { fresh: true });
                if (latest.ready || latest.connected) break;
              } catch {
                // Retry briefly while embedded daemon finishes binding.
              }
            }
          }
        }
        if (!current()) return null;
        if (!latest) {
          latest =
            typeof client.reconnect === "function"
              ? await client.reconnect()
              : await client.status(undefined, { fresh: true });
        }
        if (!current()) return null;
        const targets = latest.ready ? await client.listTargets() : [];
        if (!current()) return null;
        request.finish({ status: latest, targets, error: null });
        return latest;
      } catch (err) {
        if (!current()) return null;
        const msg = computerReadError(err, t);
        request.finish({ status: null, targets: [], error: msg });
        api.overlays.toast(msg, { kind: "err" });
        return null;
      } finally {
        request.release();
        if (mountedRef.current) setRecovering((prev) => (prev?.ticket === request.ticket ? null : prev));
      }
    },
    [api.host, api.overlays, api.platform, t],
  );

  // Prune removed/unpaired Hosts from snapshot cache and probe live Hosts (15s freshness window).
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;
  useEffect(() => {
    pruneHostSnapshots(scopes);
  }, [scopes, pruneHostSnapshots]);
  const liveKeySig = scopes.size ? JSON.stringify([...scopes]) : "";

  useEffect(() => {
    if (!probe || !liveKeySig) return;
    const now = Date.now();
    for (const source of sourcesRef.current) {
      if (!source.enabled || source.connection !== "live" || !hostCanViewComputer(source)) continue;
      const snap = useComputerDestStore.getState().hostSnapshots[source.key];
      if (
        snap?.scope === computerSnapshotScope(api.host, source.key) &&
        (snap.loading || now - snap.updatedAt < 15_000)
      ) {
        continue;
      }
      // Do not tie shared store cache probes to a single consumer's unmount signal:
      // React StrictMode double-effects or Sidebar collapse would otherwise abort the shared fetch
      // before it populates hostSnapshots for remaining views.
      void probeHost(source);
    }
  }, [api.host, liveKeySig, probe, probeHost]);

  // Re-probe any non-ready Host (e.g. permissions-required) when the user switches back from System Settings.
  const focusRecheckAtRef = useRef(0);
  useEffect(() => {
    if (!probe || !liveKeySig) return;
    const onFocus = () => {
      const now = Date.now();
      if (now - focusRecheckAtRef.current < 1_000) return;
      const snaps = useComputerDestStore.getState().hostSnapshots;
      const needsRecheck = sourcesRef.current.filter(
        (s) =>
          s.enabled &&
          s.connection === "live" &&
          hostCanViewComputer(s) &&
          !snaps[s.key]?.loading &&
          !snaps[s.key]?.status?.ready,
      );
      if (needsRecheck.length === 0) return;
      focusRecheckAtRef.current = now;
      for (const source of needsRecheck) {
        void probeHost(source, undefined, { fresh: true });
      }
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
    };
  }, [liveKeySig, probe, probeHost]);

  const refreshAll = useCallback(async () => {
    const tasks: Array<Promise<unknown>> = [];
    for (const source of sourcesRef.current) {
      if (source.enabled && source.connection === "live" && hostCanViewComputer(source)) {
        tasks.push(probeHost(source, undefined, { fresh: true }));
      } else if (source.enabled && api.host.directory) {
        tasks.push(api.host.directory.recheck(source.key, { reason: "manual" }).catch(() => {}));
      }
    }
    await Promise.allSettled(tasks);
  }, [api.host.directory, probeHost]);

  const enterSession = useCallback(
    (sessionId: string) => {
      triggerHaptic(api.platform, api.ui, "selection");
      enterComputerSession(api.ui, sessionId);
    },
    [api.platform, api.ui],
  );

  const enterHostDesktop = useCallback(
    (entry: ComputerHostEntry, mode: "resume" | "pick" = "resume") => {
      const { source, canView, canControl, sessions } = entry;
      if (!canView) return;

      const firstSession = sessions[0];
      if ((mode === "resume" || !canControl) && firstSession) {
        enterSession(firstSession.id);
        return;
      }

      if (!canControl) {
        api.overlays.toast(t("computer.dest.noActiveToWatch"));
        return;
      }

      const snap = useComputerDestStore.getState().hostSnapshots[source.key];
      openComputerWizard(api, {
        ...(snap?.status?.ready ? { initialStep: "target" as const } : {}),
        hostKey: source.key,
        workspaceId: null,
        onOpened: (session) => enterSession(session.id),
      });
    },
    [api, enterSession, t],
  );

  const openTargetOnHost = useCallback(
    async (hostKey: string, targetId: string) => {
      const existing = activeSessions.find((s) => {
        const owner = getHostSourceForSession(api.host, s, s.id);
        return s.targetId === targetId && (owner?.key ?? "local") === hostKey;
      });
      if (existing) {
        enterSession(existing.id);
        return;
      }
      const source = sourcesRef.current.find((s) => s.key === hostKey);
      if (source && !hostCanControlComputer(source)) {
        api.overlays.toast(t("computer.dest.viewOnlyHint"));
        return;
      }
      if (useComputerDestStore.getState().openingHostKey === hostKey) return;
      setOpeningHostKey(hostKey);
      const client = getComputerClientForHost(api.host, hostKey);
      try {
        const sess = await client.openSession(targetId, { hostKey, workspaceId: null });
        if (mountedRef.current) enterSession(sess.id);
      } catch (err) {
        if (mountedRef.current) {
          api.overlays.toast(formatUserError(err, t), { kind: "err" });
        }
      } finally {
        if (useComputerDestStore.getState().openingHostKey === hostKey) {
          setOpeningHostKey(null);
        }
      }
    },
    [activeSessions, api, enterSession, setOpeningHostKey, t],
  );

  return {
    hosts,
    activeSessions,
    hostSnapshots,
    openingHostKey,
    recoveringHostKey,
    probeHost,
    recoverHostService,
    refreshAll,
    enterSession,
    enterHostDesktop,
    openTargetOnHost,
  };
}
