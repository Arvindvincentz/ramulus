// @vitest-environment happy-dom
import { HostRequestError } from "@ramulus/client";
import type { HostMaintenanceOperation, HostMaintenanceStatus } from "@ramulus/core";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { type MaintenanceRequest, maintenanceError, useMaintenance } from "./use-maintenance.ts";

const id = "a219c9c8-144f-4617-aedd-1968d44481fa";
const key = "ramulus.maintenance.source";
function service(phase?: HostMaintenanceOperation["phase"]): HostMaintenanceStatus {
  return {
    protocol: 1,
    version: "1.0.0",
    source: "npm",
    state: phase === "waiting" ? "busy" : "running",
    issue: null,
    checkedAt: null,
    update: null,
    previousVersion: null,
    activity: { activeAgents: 1, pendingAgents: 0, busyJobs: 0, agents: [{ title: "Private task", state: "running" }] },
    operation: phase ? { id, version: "1.0.0", action: "restart", mode: "idle", phase, updatedAt: Date.now() } : null,
  };
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
});

it("pins only the receipt before sending and reconnects without resubmitting after a lost response", async () => {
  const request = vi.fn<MaintenanceRequest>(async (cmd) => {
    if (cmd.type === "apply") {
      expect(sessionStorage.getItem(key)).toBe(id);
      throw new Error("disconnected");
    }
    return service(cmd.type === "status" && cmd.id === id ? "complete" : undefined);
  });
  const first = renderHook(() => useMaintenance(request, "source", true, true));
  await waitFor(() => expect(first.result.current.status?.version).toBe("1.0.0"));
  await act(async () => first.result.current.run({ type: "apply", id }));
  expect(first.result.current.error).toBe("offline");
  first.unmount();
  expect(sessionStorage.length).toBe(1);
  expect(sessionStorage.getItem(key)).toBe(id);
  const other = renderHook(() => useMaintenance(request, "other", true, false));
  expect(other.result.current.pinned).toBeNull();
  other.unmount();
  const next = renderHook(() => useMaintenance(request, "source", true, false));
  await waitFor(() => expect(next.result.current.status?.operation?.phase).toBe("complete"));
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(request.mock.calls.map(([cmd]) => cmd)).toEqual([
    { type: "status" },
    { type: "apply", id },
    { type: "status", id },
  ]);
});

it("stops polling on revocation and clears sensitive activity immediately", async () => {
  vi.useFakeTimers();
  const request = vi
    .fn<MaintenanceRequest>()
    .mockResolvedValueOnce(service("waiting"))
    .mockRejectedValue(new HostRequestError(403, "maintenance_forbidden", "Forbidden"));
  const { result } = renderHook(() => useMaintenance(request, "source", true, true));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(result.current.status?.activity?.agents).toHaveLength(1);
  await act(async () => vi.advanceTimersByTimeAsync(2500));
  expect(result.current.status).toBeUndefined();
  expect(result.current.error).toBe("permission");
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(request).toHaveBeenCalledTimes(2);
});

it("keeps a confirmed HTTP receipt while the event stream catches up and resets on a later disconnect", async () => {
  sessionStorage.setItem(key, id);
  const request = vi.fn<MaintenanceRequest>(async () => service("complete"));
  const hook = renderHook((live: boolean) => useMaintenance(request, "source", true, live), { initialProps: false });
  await waitFor(() => expect(hook.result.current.recovered).toBe(true));
  expect(hook.result.current.pinned).toBeNull();
  expect(hook.result.current.status?.operation?.phase).toBe("complete");
  hook.rerender(true);
  await waitFor(() => expect(hook.result.current.recovered).toBe(false));
  hook.rerender(false);
  expect(hook.result.current.recovered).toBe(false);
  expect(request.mock.calls.map(([cmd]) => cmd)).toEqual([{ type: "status", id }, { type: "status" }]);
});

it("drops the previous result while reconnecting to a Host switched by another client", async () => {
  const request = vi
    .fn<MaintenanceRequest>()
    .mockResolvedValueOnce({ ...service("complete"), previousVersion: "0.9.0" })
    .mockResolvedValueOnce({ ...service(), version: "0.9.0" });
  const hook = renderHook((live: boolean) => useMaintenance(request, "source", true, live), { initialProps: true });
  await waitFor(() => expect(hook.result.current.status?.operation?.phase).toBe("complete"));
  hook.rerender(false);
  expect(hook.result.current.status).toBeUndefined();
  expect(hook.result.current.pinned).toBeNull();
  hook.rerender(true);
  expect(hook.result.current.status).toBeUndefined();
  await waitFor(() => expect(hook.result.current.status?.version).toBe("0.9.0"));
  expect(request.mock.calls.map(([cmd]) => cmd)).toEqual([{ type: "status" }, { type: "status" }]);
});

it("locks ambiguous receipts until the operator explicitly dismisses them", async () => {
  vi.useFakeTimers();
  sessionStorage.setItem(key, id);
  const request = vi.fn<MaintenanceRequest>(async () => service());
  const { result } = renderHook(() => useMaintenance(request, "source", true, true));
  for (const ms of [0, 5000, 7500, 60_000]) await act(async () => vi.advanceTimersByTimeAsync(ms));
  expect(result.current.error).toBe("unknown");
  expect(result.current.pinned).toBe(id);
  expect(request.mock.calls.map(([cmd]) => cmd)).toEqual(Array(3).fill({ type: "status", id }));
  await act(async () => result.current.clearUnknown());
  expect(request.mock.calls.at(-1)?.[0]).toEqual({ type: "status" });
  expect(result.current.pinned).toBeNull();
});

it("distinguishes older Hosts, browser step-up and unsupported proxy access", () => {
  expect(maintenanceError(new HostRequestError(404, "not_found", ""))).toBe("legacy");
  expect(maintenanceError(new HostRequestError(403, "operator_required", ""))).toBe("elevate");
  expect(maintenanceError(new HostRequestError(503, "maintenance_preflight_timeout", ""))).toBe("preflight_timeout");
  expect(maintenanceError(new HostRequestError(403, "maintenance_local_required", ""))).toBe("local");
});
