// Shared ResourceCache key, priming helper, and grace-aware local Host liveness hook
// used across RemoteAccessCard, WebLanQrPairCard, AuthorizedDevices, and InviteBody.
import type { HostStore } from "@ramulus/client";
import { isLoopbackHostname, type RemoteAccessStatus } from "@ramulus/core";
import { useHostTree } from "../../host.tsx";

const RELAY_TOKEN_RE = /^[a-zA-Z0-9_-]{32,128}$/;

export function isValidRelayToken(raw: string): boolean {
  return RELAY_TOKEN_RE.test(raw.trim());
}

export function isValidRelayEndpointUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  const protocolOk = url.protocol === "wss:" || (url.protocol === "ws:" && isLoopbackHostname(url.hostname));
  const cleanPath = url.pathname.replace(/\/+$/, "") || "/";
  return (
    protocolOk &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (cleanPath === "/" || cleanPath === "/v1/relay")
  );
}

function generateRelayToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function generateRelayTokenPair(): { registrationToken: string; accessToken: string } {
  const registrationToken = generateRelayToken();
  let accessToken = generateRelayToken();
  while (accessToken === registrationToken) {
    accessToken = generateRelayToken();
  }
  return { registrationToken, accessToken };
}

export function buildRelayRoutesJson(hostId: string, registrationToken: string, accessToken: string): string {
  return JSON.stringify(
    {
      [hostId]: {
        registrationToken,
        accessToken,
      },
    },
    null,
    2,
  );
}

export const REMOTE_ACCESS_RESOURCE_KEY = "host:remoteAccess";
export const REMOTE_ACCESS_RESOURCE_TAGS = ["host:remoteAccess"] as const;
export const REMOTE_ACCESS_STALE_MS = 30_000;

export function peekRemoteAccessStatus(host: HostStore): RemoteAccessStatus | null {
  return host.resources?.peek<RemoteAccessStatus>(REMOTE_ACCESS_RESOURCE_KEY)?.data ?? null;
}

export function primeRemoteAccessStatus(host: HostStore, next: RemoteAccessStatus): void {
  host.resources?.prime(REMOTE_ACCESS_RESOURCE_KEY, next, {
    staleTimeMs: REMOTE_ACCESS_STALE_MS,
    tags: REMOTE_ACCESS_RESOURCE_TAGS,
  });
}

// Registration can succeed even when the connector fails. Older Hosts may omit runtime status.
export function hasRelayRoute(status: RemoteAccessStatus): boolean {
  return (
    status.config.relayConfigured &&
    (!status.relay || status.relay.state === "connecting" || status.relay.state === "connected")
  );
}

// An off switch alone cannot distinguish an untouched Host from a saved refusal.
export function canOfferDefaultLan(host: HostStore, status: RemoteAccessStatus | null): boolean {
  return Boolean(
    status?.lanSetupPending &&
      !status.config.lanEnabled &&
      !status.lan.lanActive &&
      !status.config.lanOrigin &&
      !status.envLocked.lanOrigin &&
      host.client.updateRemoteAccess,
  );
}

// Older Hosts omit relaySetupPending. Never infer consent from an empty endpoint.
export function canOfferDefaultRelay(host: HostStore, status: RemoteAccessStatus | null): boolean {
  return Boolean(
    status?.relaySetupPending &&
      status.officialRelayAvailable !== false &&
      !status.envLocked.relay &&
      status.config.relayMode === "off" &&
      !status.config.relayConfigured &&
      !status.config.relayUrl &&
      host.client.provisionRelay &&
      host.client.updateRemoteAccess,
  );
}

export interface LocalHostLiveState {
  /** Strictly true only when the local Host stream is currently `"live"`. */
  live: boolean;
  /** True when live or within the short silent reconnect grace window (prevents UI collapse/jitter). */
  effectiveLive: boolean;
  /** True during initial boot connection before first snapshot/live state. */
  connecting: boolean;
}

export function useLocalHostLive(): LocalHostLiveState {
  const status = useHostTree((s) => {
    const localSource = s.hostSources?.find((source) => source.local);
    if (localSource) {
      if (localSource.connection === "live") return "live";
      if (localSource.connection === "reconnecting" && localSource.silentReconnectGrace) return "grace";
      if (localSource.connection === "connecting") return "connecting";
      return "offline";
    }
    if (!s.hostSources) {
      if (s.connection === "live") return "live";
      if (s.connection === "reconnecting" && s.silentReconnectGrace) return "grace";
      if (s.connection === "connecting") return "connecting";
    }
    return "offline";
  });
  return {
    live: status === "live",
    effectiveLive: status === "live" || status === "grace",
    connecting: status === "connecting",
  };
}
