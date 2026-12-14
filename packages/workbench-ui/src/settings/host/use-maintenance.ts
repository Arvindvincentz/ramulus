import { type HostClient, HostProtocolDecodeError, HostRequestError } from "@ramulus/client";
import type { HostMaintenanceCommand, HostMaintenanceOperation, HostMaintenanceStatus } from "@ramulus/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export type MaintenanceRequest = NonNullable<HostClient["maintenance"]>;
export type MaintenanceError =
  | "legacy"
  | "local"
  | "permission"
  | "elevate"
  | "changed"
  | "offline"
  | "unknown"
  | "check"
  | "preflight_timeout"
  | "database_check"
  | "storage_full"
  | "unauthorized";

export const failedCheck = (error: MaintenanceError | null) =>
  error === "check" || error === "preflight_timeout" || error === "database_check" || error === "storage_full";

export function maintenanceError(cause: unknown): MaintenanceError {
  if (cause instanceof HostProtocolDecodeError) return "legacy";
  if (cause instanceof HostRequestError) {
    if (cause.code === "maintenance_local_required") return "local";
    if (cause.status === 401) return "unauthorized";
    if (cause.code === "operator_required") return "elevate";
    if (cause.code === "maintenance_forbidden") return "permission";
    if (cause.code === "maintenance_check_failed") return "check";
    if (cause.code === "maintenance_preflight_timeout") return "preflight_timeout";
    if (cause.code === "maintenance_database_check") return "database_check";
    if (cause.code === "maintenance_storage_full") return "storage_full";
    if (cause.status === 409) return "changed";
    if ([403, 404, 405, 501].includes(cause.status)) return "legacy";
  }
  return "offline";
}

export const inProgress = (op: HostMaintenanceOperation | null | undefined) =>
  !!op && !["complete", "failed", "cancelled", "unknown"].includes(op.phase);

function original(key: string) {
  try {
    const id = sessionStorage.getItem(key);
    return id && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Scope by Host, data epoch and grant. Never persist the review, activity or any credential. */
export function useMaintenance(
  request: MaintenanceRequest | undefined,
  scope: string,
  enabled: boolean,
  live: boolean,
) {
  const storageKey = `ramulus.maintenance.${scope}`;
  const [pinned, setPinned] = useState(() => original(storageKey));
  const pendingId = useRef(pinned);
  const [status, setStatus] = useState<HostMaintenanceStatus>();
  // A receipt can arrive over HTTP before the event stream has reconnected.
  const [recovered, setRecovered] = useState(false);
  const [error, setError] = useState<MaintenanceError | null>(null);
  const [busy, setBusy] = useState<HostMaintenanceCommand["type"] | null>(null);
  const [poll, setPoll] = useState(0);
  const active = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const failures = useRef(0);
  const pin = useCallback(
    (id: string | null) => {
      pendingId.current = id;
      setPinned(id);
      try {
        if (id) sessionStorage.setItem(storageKey, id);
        else sessionStorage.removeItem(storageKey);
      } catch {
        // Private tabs can still recover by querying the supervisor's last operation.
      }
    },
    [storageKey],
  );

  const run = useCallback(
    async (command: HostMaintenanceCommand = { type: "status" }) => {
      if (!request || !enabled || !mounted.current || active.current) return;
      const controller = new AbortController();
      active.current = controller;
      setBusy(command.type);
      if (command.type === "apply" || command.type === "cancel") pin(command.id);
      const id = pendingId.current;
      try {
        const next = await request(
          command.type === "status" && id ? { type: "status", id } : command,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (id && next.operation?.id !== id) {
          failures.current++;
          setError(failures.current < 3 ? "offline" : "unknown");
        } else {
          setStatus(next);
          setRecovered(!live && !!id && !inProgress(next.operation));
          if (id && !inProgress(next.operation)) pin(null);
          setError(null);
          failures.current = 0;
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        const problem = maintenanceError(cause);
        const denied = ["permission", "legacy", "unauthorized", "elevate", "local"].includes(problem);
        if (denied || problem === "changed") {
          setStatus(undefined);
          pin(null);
        }
        if (failedCheck(problem)) setStatus((value) => value && { ...value, update: null, checkedAt: null });
        setError(problem);
        failures.current++;
      } finally {
        if (active.current === controller) {
          active.current = null;
          setBusy(null);
          setPoll((n) => n + 1);
        }
      }
    },
    [enabled, live, pin, request],
  );

  // A different client can switch the Host. Drop the old offer and receipt before
  // painting the disconnected state, unless we're resolving our own operation by ID.
  useLayoutEffect(() => {
    if (!live && !pendingId.current) setStatus(undefined);
  }, [live]);

  useEffect(() => {
    mounted.current = true;
    setBusy(null);
    if (live) setRecovered(false);
    if (live || pendingId.current) void run();
    return () => {
      mounted.current = false;
      active.current?.abort();
      active.current = null;
    };
  }, [live, run]);

  useEffect(() => {
    if (!recovered || live) return;
    // Do not suppress the normal offline recovery controls on a prolonged stream outage.
    const timer = setTimeout(() => setRecovered(false), 3000);
    return () => clearTimeout(timer);
  }, [live, recovered]);

  useEffect(() => {
    if (!enabled || !request || !poll || busy || error === "unknown" || failures.current >= 16) return;
    if (!pinned && (!live || (!inProgress(status?.operation) && status?.state !== "busy"))) return;
    const base = status?.operation?.phase === "waiting" || !status?.operation ? 2500 : 1000;
    const timer = setTimeout(() => void run(), Math.min(10_000, base * (1 + failures.current)));
    return () => clearTimeout(timer);
  }, [busy, enabled, error, live, pinned, poll, request, run, status]);

  return {
    status,
    recovered,
    error,
    busy,
    run,
    pinned,
    paused: failures.current >= 16,
    retry: () => {
      failures.current = 0;
      void run();
    },
    clearUnknown: () => {
      pin(null);
      void run();
    },
  };
}
