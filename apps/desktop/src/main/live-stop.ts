// The main process can stop the current window without a healthy renderer.
// A scoped session must still belong to this Host identity or this exact grant.
import type { DesktopLocalHostClient } from "@ramulus/client/desktop-main";
import type { ComputerEmergencyStopResult } from "@ramulus/core";

export interface LiveTarget {
  sessionId: string;
  rawId: string;
  hostId: string | null;
  dataEpoch: string | null;
  grantId: string | null;
}

export function liveTarget(id: unknown): LiveTarget | null {
  if (typeof id !== "string" || id.length > 4096) return null;
  const sessionId = id.trim();
  const split = sessionId.indexOf("~");
  try {
    const rawId = split < 0 ? sessionId : decodeURIComponent(sessionId.slice(split + 1));
    if (rawId === "all" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(rawId)) return null;
    if (split < 0) return { sessionId, rawId, hostId: null, dataEpoch: null, grantId: null };
    const tuple: unknown = JSON.parse(decodeURIComponent(sessionId.slice(0, split)));
    if (!Array.isArray(tuple) || tuple.length !== 3) return null;
    const [hostId, dataEpoch, grantId] = tuple;
    if (
      typeof hostId !== "string" ||
      !hostId ||
      typeof dataEpoch !== "string" ||
      !dataEpoch ||
      !(grantId === null || (typeof grantId === "string" && grantId))
    )
      return null;
    const canonical = `${encodeURIComponent(JSON.stringify(tuple)).replaceAll("~", "%7E")}~${encodeURIComponent(rawId)}`;
    if (canonical !== sessionId) return null;
    return { sessionId, rawId, hostId, dataEpoch, grantId };
  } catch {
    return null;
  }
}

export async function invokeDesktopStop(
  local: DesktopLocalHostClient,
  sessionId: string,
  reason: string,
  signal: AbortSignal,
  requestId: string,
): Promise<ComputerEmergencyStopResult> {
  signal.throwIfAborted();
  if (sessionId === "all") return local.computer.emergencyStop("all", reason, signal, requestId);
  const target = liveTarget(sessionId);
  if (!target || sessionId !== target.sessionId) throw new Error("live_capsule_inactive");
  const scopeResponse = (result: ComputerEmergencyStopResult) => {
    if (result.sessionId !== target.rawId || result.requestId !== requestId) {
      return { stoppedCount: result.stoppedCount, state: "unconfirmed" as const };
    }
    return { ...result, sessionId };
  };
  if (target.grantId === null) {
    if (target.hostId !== null) {
      const localId = await local.readHostIdentity(signal);
      if (localId.hostId !== target.hostId || localId.dataEpoch !== target.dataEpoch)
        throw new Error("host_identity_changed");
    }
    signal.throwIfAborted();
    return scopeResponse(await local.computer.emergencyStop(target.rawId, reason, signal, requestId));
  }
  const registry = await local.readHostConnections?.(signal);
  const match = registry?.hosts.find(
    ({ enabled, binding }) =>
      enabled &&
      binding.hostId === target.hostId &&
      binding.dataEpoch === target.dataEpoch &&
      binding.grant.id === target.grantId,
  );
  if (
    !match ||
    match.binding.grant.revokedAt ||
    match.binding.grant.expiresAt <= Date.now() ||
    !match.binding.grant.capabilities.includes("computer")
  )
    throw new Error("host_resource_missing");
  const { createRemoteHostConnection, defaultRouteFetch } = await import("@ramulus/client/remote-host");
  signal.throwIfAborted();
  const remote = createRemoteHostConnection(match.binding, defaultRouteFetch);
  try {
    return scopeResponse(await remote.client.computer.emergencyStop(target.rawId, reason, signal, requestId));
  } finally {
    remote.stop();
  }
}
