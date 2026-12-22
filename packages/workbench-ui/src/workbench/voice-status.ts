// Dictation and read-aloud use the same Host response. Share the request and
// its original timestamp without extending either reader's freshness window.
import type { HostClient } from "@ramulus/client";
import type { LocalVoiceStatus } from "@ramulus/core";

type VoiceStatusClient = Pick<HostClient, "getVoiceStatus">;
interface CachedVoiceStatus {
  status: LocalVoiceStatus;
  fetchedAt: number;
}

const statusCache = new WeakMap<VoiceStatusClient, CachedVoiceStatus>();
const inFlightReads = new WeakMap<VoiceStatusClient, Promise<CachedVoiceStatus | null>>();

export function peekVoiceStatus(client: VoiceStatusClient, maxAgeMs: number): CachedVoiceStatus | null {
  const hit = statusCache.get(client);
  return hit && Date.now() - hit.fetchedAt < maxAgeMs ? hit : null;
}

export function notifyVoiceStatusUpdated(client: VoiceStatusClient | null | undefined, status: LocalVoiceStatus): void {
  if (!client) return;
  inFlightReads.delete(client);
  statusCache.set(client, { status, fetchedAt: Date.now() });
}

export function invalidateCachedVoiceStatus(client: VoiceStatusClient | null | undefined): void {
  if (!client) return;
  inFlightReads.delete(client);
  statusCache.delete(client);
}

export async function readVoiceStatus(
  client: VoiceStatusClient,
  maxAgeMs: number,
  timeoutMs = 5_000,
): Promise<CachedVoiceStatus | null> {
  if (!client.getVoiceStatus) return null;
  const hit = peekVoiceStatus(client, maxAgeMs);
  if (hit) return hit;
  const existing = inFlightReads.get(client);
  if (existing) return existing;

  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), timeoutMs);
  const read = client
    .getVoiceStatus(ctrl.signal)
    .then((status) => {
      // Settings or an invalidation may have superseded this probe.
      if (inFlightReads.get(client) !== read) return statusCache.get(client) ?? null;
      if (!status || ctrl.signal.aborted) return null;
      const entry = { status, fetchedAt: Date.now() };
      statusCache.set(client, entry);
      return entry;
    })
    .catch(() => statusCache.get(client) ?? null)
    .finally(() => {
      clearTimeout(timeout);
      if (inFlightReads.get(client) === read) inFlightReads.delete(client);
    });
  inFlightReads.set(client, read);
  return read;
}
