// Shared multi-Host Computer fleet hook: enumerates remote + local Hosts, probes readiness/targets,
// and resumes an active session or opens the target picker.
import type { ComputerStatus, HostSourceSummary } from "@ramulus/client";
import type { ComputerSession } from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openComputerWizard } from "../../computer/ComputerWizard.tsx";
import {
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
import { type HostComputerSnapshot, useComputerDestStore } from "./store.ts";

export interface ComputerHostEntry {
  source: HostSourceSummary;
  canView: boolean;
  canControl: boolean;
  sessions: ComputerSession[];
}

const EMPTY_SESSIONS: readonly ComputerSession[] = [];
// Deduplicate concurrent host probes across simultaneous Sidebar + Device Deck mounts
// and prevent slower superseded probes from overwriting newer fresh results.
const inFlightProbes = new Map<string, Promise<void>>();
const probeSeqByHost = new Map<string, number>();

export function useComputerFleet({ probe = true }: { probe?: boolean } = {}) {
  const api = useShell();
  const t = useT();
  const host = useHostTree((s) => s.host);
  const connection = useHostTree((s) => s.connection);
  const rawSources = useHostTree((s) => s.hostSources);
  const allSessions = useHostTree((s) => s.computerSessions ?? EMPTY_SESSIONS);
  const hostSnapshots: Record<string, HostComputerSnapshot> = useComputerDestStore((s) => s.hostSnapshots);
  const openingHostKey = useComputerDestStore((s) => s.openingHostKey);
  const setOpeningHostKey = useComputerDestStore((s) => s.setOpeningHostKey);
  const setHostSnapshot = useComputerDestStore((s) => s.setHostSnapshot);
  const pruneHostSnapshots = useComputerDestStore((s) => s.pruneHostSnapshots);
  const openDestSession = useComputerDestStore((s) => s.openSession);
  const [recoveringHostKey, setRecoveringHostKey] = useState<string | null>(null);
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

  const activeSessions = useMemo(
    () =>
      allSessions
        .filter((s) => s.state !== "closed")
        .sort(
          (a, b) =>
            Number(b.state === "handoff_waiting" || b.state === "stopped") -
              Number(a.state === "handoff_waiting" || a.state === "stopped") ||
            runtimeOwnerRank(a.ownerKind) - runtimeOwnerRank(b.ownerKind) ||
            a.createdAt - b.createdAt ||
            a.id.localeCompare(b.id),
        ),
    [allSessions],
  );

  const hosts = useMemo<ComputerHostEntry[]>(() => {
    return sources.map((source) => {
      const canView = hostCanViewComputer(source);
      const canControl = hostCanControlComputer(source);
      const sessions = activeSessions.filter((sess) => {
        const owner = getHostSourceForSession(api.host, sess, sess.id);
        return owner ? owner.key === source.key : source.local;
      });
      return { source, canView, canControl, sessions };
    });
  }, [activeSessions, api.host, sources]);

  const probeHost = useCallback(
    async (source: HostSourceSummary, signal?: AbortSignal, opts?: { fresh?: boolean }) => {
      if (!source.enabled || source.connection !== "live" || !hostCanViewComputer(source)) return;
      const existing = inFlightProbes.get(source.key);
      if (existing && !opts?.fresh) return existing;
      const client = getComputerClientForHost(api.host, source.key);
      const seq = (probeSeqByHost.get(source.key) ?? 0) + 1;
      probeSeqByHost.set(source.key, seq);
      setHostSnapshot(source.key, { loading: true, error: null });
      const task: Promise<void> = Promise.resolve().then(async () => {
        try {
          const status = await client.status(signal, opts?.fresh ? { fresh: true } : undefined);
          if (signal?.aborted || probeSeqByHost.get(source.key) !== seq) return;
          const targets = status.ready ? await client.listTargets(signal ? { signal } : undefined).catch(() => []) : [];
          if (signal?.aborted || probeSeqByHost.get(source.key) !== seq) return;
          setHostSnapshot(source.key, {
            status,
            targets,
            loading: false,
            error: null,
            updatedAt: Date.now(),
          });
        } catch (err) {
          if (signal?.aborted || probeSeqByHost.get(source.key) !== seq) return;
          setHostSnapshot(source.key, {
            loading: false,
            error: formatUserError(err, t),
            updatedAt: Date.now(),
          });
        } finally {
          if (inFlightProbes.get(source.key) === task) {
            inFlightProbes.delete(source.key);
          }
          // Never leave global Zustand loading stuck true when a caller aborts mid-probe.
          if (
            probeSeqByHost.get(source.key) === seq &&
            useComputerDestStore.getState().hostSnapshots[source.key]?.loading
          ) {
            setHostSnapshot(source.key, { loading: false });
          }
        }
      });
      inFlightProbes.set(source.key, task);
      return task;
    },
    [api.host, setHostSnapshot, t],
  );

  const recoverHostService = useCallback(
    async (source: HostSourceSummary): Promise<ComputerStatus | null> => {
      if (!source.enabled || source.connection !== "live" || !hostCanViewComputer(source)) return null;
      const client = getComputerClientForHost(api.host, source.key);
      setRecoveringHostKey(source.key);
      setHostSnapshot(source.key, { loading: true, error: null });
      try {
        let latest: ComputerStatus | null = null;
        if (source.local && typeof api.platform.refreshComputerRuntime === "function") {
          const restarted = await api.platform.refreshComputerRuntime().catch(() => false);
          if (restarted) {
            for (let attempt = 0; attempt < 5; attempt++) {
              await new Promise((r) => setTimeout(r, attempt === 0 ? 180 : 240));
              if (!mountedRef.current) return null;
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
        if (!latest) {
          latest =
            typeof client.reconnect === "function"
              ? await client.reconnect()
              : await client.status(undefined, { fresh: true });
        }
        if (!mountedRef.current) return null;
        const targets = latest.ready ? await client.listTargets().catch(() => []) : [];
        if (!mountedRef.current) return null;
        setHostSnapshot(source.key, {
          status: latest,
          targets,
          loading: false,
          error: null,
          updatedAt: Date.now(),
        });
        return latest;
      } catch (err) {
        if (!mountedRef.current) return null;
        const msg = formatUserError(err, t);
        setHostSnapshot(source.key, {
          loading: false,
          error: msg,
          updatedAt: Date.now(),
        });
        api.overlays.toast(msg, { kind: "err" });
        return null;
      } finally {
        if (useComputerDestStore.getState().hostSnapshots[source.key]?.loading) {
          setHostSnapshot(source.key, { loading: false });
        }
        if (mountedRef.current) setRecoveringHostKey(null);
      }
    },
    [api.host, api.overlays, api.platform, setHostSnapshot, t],
  );

  // Prune removed/unpaired Hosts from snapshot cache and probe live Hosts (15s freshness window).
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;
  const allKeySig = sources.map((s) => s.key).join(",");
  useEffect(() => {
    if (!allKeySig) return;
    pruneHostSnapshots(new Set(sourcesRef.current.map((s) => s.key)));
  }, [allKeySig, pruneHostSnapshots]);

  const liveKeySig = sources
    .filter((s) => s.enabled && s.connection === "live" && hostCanViewComputer(s))
    .map((s) => s.key)
    .join(",");

  useEffect(() => {
    if (!probe || !liveKeySig) return;
    const now = Date.now();
    for (const source of sourcesRef.current) {
      if (!source.enabled || source.connection !== "live" || !hostCanViewComputer(source)) continue;
      const snap = useComputerDestStore.getState().hostSnapshots[source.key];
      if (snap && (snap.loading || now - snap.updatedAt < 15_000)) continue;
      // Do not tie shared store cache probes to a single consumer's unmount signal:
      // React StrictMode double-effects or Sidebar collapse would otherwise abort the shared fetch
      // before it populates hostSnapshots for remaining views.
      void probeHost(source);
    }
  }, [liveKeySig, probe, probeHost]);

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
      openDestSession(sessionId);
      api.ui.getState().set((s) => ({
        dest: "computer",
        mobileTab: "computer",
        mobileView: "detail",
        sheet: false,
        ...(s.computerPrefs.autoCollapseSidebar ? { left: false } : {}),
      }));
    },
    [api.platform, api.ui, openDestSession],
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
