export const RELAY_PROTOCOL = "ramulus-relay-v2";
export const RELAY_PATH = "/v1/relay";
export const RELAY_PEER_PATH = "/v1/peer-relay";
export const RELAY_PROVISION_PATH = "/v1/provision";
export const RELAY_INFO_PATH = "/v1/info";
export const RELAY_PROVISION_MAX_SKEW_MS = 5 * 60 * 1000;
export const RELAY_READY = "ready";
export const RELAY_PING = "ping";
export const RELAY_PONG = "pong";
export const RELAY_CHALLENGE_PREFIX = "challenge:";
export const RELAY_AUTH_PREFIX = "auth:";
export const RELAY_CTRL_PREFIX = "ctrl:";
export const RELAY_HOST_AUTH_HEADER = "x-ramulus-host-auth";
export const RELAY_HOST_FAST_AUTH_MAX_SKEW_MS = 5 * 60 * 1000;
export const RELAY_SUPERSEDED_CODE = 4001;
export const RELAY_AUTH_FAILED_CODE = 4003;
export const RELAY_HOST_OFFLINE_CODE = 4004;
export const RELAY_QUOTA_EXCEEDED_CODE = 4029;
/** Client/Host-initiated keepalive interval (answered at edge with zero DO wakeups on Cloudflare Hibernation).
 * 28s keeps cellular CGNAT / corporate NAT TCP mappings warm (commonly evicted at 30–45s). */
export const RELAY_PING_INTERVAL_MS = 28_000;
/** Maximum time a client/Host waits for a `"pong"` reply before considering the control link dead. */
export const RELAY_PONG_TIMEOUT_MS = 8_000;
/** Server-side passive dead-socket timeout when no traffic or `"ping"` arrives from a peer. */
export const RELAY_IDLE_TIMEOUT_MS = 180_000;
export const RELAY_FRAME_BYTES = 65_542;
/** Host-side binary WS frame limit: 4-byte session ID prefix + up to `RELAY_FRAME_BYTES` Noise payload. */
export const RELAY_HOST_FRAME_BYTES = RELAY_FRAME_BYTES + 4;
export const RELAY_BUFFER_BYTES = 512 * 1024;
/** Maximum concurrent multiplexed device sessions per Host control WebSocket. */
export const RELAY_HOST_SESSIONS = 32;
export const RELAY_TOKEN_PROTOCOL = "ramulus-token.";
export const RELAY_PUBLIC_HOOK_ID_RE = /^[a-zA-Z0-9_-]{32,64}$/;
export const RELAY_WEBHOOK_MAX_BODY_BYTES = 32_768;

export type RelayRole = "host" | "device";
export type RelayOfflinePolicy = "reject_503" | "relay_buffer";
export type RelayQuotaState = "ok" | "near_limit" | "limited";

export interface RelaySessionMeta {
  peerRelayUdpKey?: string;
  peerRelayIce?: boolean;
  region?: string | null;
  tier?: string | null;
  quotaState?: RelayQuotaState | null;
  quotaResetAt?: number | null;
  webAppUrl?: string | null;
}

export interface RelayPublicHookRegistration {
  publicHookId: string;
  offlinePolicy: RelayOfflinePolicy;
}

export interface RelayPublicWebhookDelivery {
  deliveryId: string;
  publicHookId: string;
  method: string;
  headers: Record<string, string>;
  bodyBase64: string;
  receivedAt: number;
  delayedDelivery: boolean;
}

export interface RelayPublicWebhookResponse {
  status: number;
  body?: unknown;
}

export interface RelayCtrlHookSyncMessage {
  type: "hook.sync";
  hooks: RelayPublicHookRegistration[];
}

export interface RelayCtrlHookDeliverMessage extends RelayPublicWebhookDelivery {
  type: "hook.deliver";
}

export interface RelayCtrlHookResultMessage extends RelayPublicWebhookResponse {
  type: "hook.result";
  deliveryId: string;
}

export interface RelayCtrlSessionOpenMessage {
  type: "session.open";
  sid: number;
}

export interface RelayCtrlSessionCloseMessage {
  type: "session.close";
  sid: number;
  reason?: string;
}

export interface RelayCtrlSessionMetaMessage extends RelaySessionMeta {
  type: "session.meta";
}

/** Short-lived ICE parameters for one dedicated peer connection. Never log
 * this control message. No DTLS keys, application credentials or SDP. */
export interface PeerIcePair {
  source: { ufrag: string; pwd: string };
  target: { ufrag: string; pwd: string };
}
export type PeerIceRegistration = (pair: PeerIcePair, lifetime: AbortSignal, onLost: () => void) => void;
export type RelayCtrlPeerIce =
  | { type: "peer.ice"; sid: number; id: string; pair: PeerIcePair }
  | { type: "peer.ice.close"; sid: number; id: string };

function validIceParams(value: unknown): value is PeerIcePair["source"] {
  return (
    isPlainRecord(value) &&
    typeof value.ufrag === "string" &&
    /^[a-zA-Z0-9+/]{4,256}$/.test(value.ufrag) &&
    typeof value.pwd === "string" &&
    /^[a-zA-Z0-9+/]{22,256}$/.test(value.pwd)
  );
}

export type RelayCtrlHostToRelayMessage =
  | RelayCtrlPeerIce
  | RelayCtrlHookSyncMessage
  | RelayCtrlHookResultMessage
  | RelayCtrlSessionCloseMessage;

export type RelayCtrlRelayToHostMessage =
  | RelayCtrlHookDeliverMessage
  | RelayCtrlSessionOpenMessage
  | RelayCtrlSessionCloseMessage
  | RelayCtrlSessionMetaMessage;

export type RelayCtrlMessage = RelayCtrlHostToRelayMessage | RelayCtrlRelayToHostMessage;

export function hostRegistrationPayload(hostId: string, nonce: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`ramulus-relay-host-v1:${hostId}:${nonce}`);
}

export function hostFastAuthPayload(hostId: string, hostPublicKey: string, timestamp: number): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`ramulus-relay-host-fast-v1:${hostId}:${hostPublicKey}:${timestamp}`);
}

export function relayProvisionPayload(
  hostId: string,
  hostPublicKey: string,
  timestamp: number,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`ramulus-relay-provision-v1:${hostId}:${hostPublicKey}:${timestamp}`);
}

export function isRelayPublicKey(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function isRelayHostId(value: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

export function isRelayToken(value: string): boolean {
  return /^[a-zA-Z0-9_-]{32,128}$/.test(value);
}

export function isRelaySessionId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 0x7fffffff;
}

export function isRelayPublicHookId(value: string): boolean {
  return RELAY_PUBLIC_HOOK_ID_RE.test(value);
}

export function encodeSessionFrame(sid: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!isRelaySessionId(sid)) throw new TypeError("Invalid Relay session ID");
  if (payload.byteLength === 0 || payload.byteLength > RELAY_FRAME_BYTES) {
    throw new RangeError("Relay session payload out of bounds");
  }
  const out = new Uint8Array(4 + payload.byteLength);
  new DataView(out.buffer).setUint32(0, sid >>> 0, false);
  out.set(payload, 4);
  return out;
}

export function decodeSessionFrame(
  data: ArrayBuffer | Uint8Array,
): { sid: number; payload: Uint8Array<ArrayBuffer> } | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength <= 4 || bytes.byteLength > RELAY_HOST_FRAME_BYTES) return null;
  const sid = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
  if (!isRelaySessionId(sid)) return null;
  // Zero-copy view when backed by an ordinary ArrayBuffer (all WS/Buffer inputs).
  const payload =
    bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset + 4, bytes.byteLength - 4)
      : bytes.slice(4);
  return { sid, payload };
}

export function encodeRelayControlMessage(message: RelayCtrlMessage): string {
  return `${RELAY_CTRL_PREFIX}${JSON.stringify(message)}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isPlainRecord(value)) return false;
  for (const val of Object.values(value)) {
    if (typeof val !== "string") return false;
  }
  return true;
}

function parseOptionalNullableString(value: unknown, maxLen: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : null;
}

export function parseRelayControlMessage(raw: string): RelayCtrlMessage | null {
  if (!raw.startsWith(RELAY_CTRL_PREFIX)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(RELAY_CTRL_PREFIX.length));
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed) || typeof parsed.type !== "string") return null;

  if (parsed.type === "peer.ice" || parsed.type === "peer.ice.close") {
    if (!isRelaySessionId(parsed.sid) || typeof parsed.id !== "string" || !isRelayToken(parsed.id)) return null;
    if (parsed.type === "peer.ice.close") return { type: parsed.type, sid: parsed.sid, id: parsed.id };
    const pair = parsed.pair;
    if (
      !isPlainRecord(pair) ||
      !validIceParams(pair.source) ||
      !validIceParams(pair.target) ||
      pair.source.ufrag === pair.target.ufrag
    )
      return null;
    return { type: parsed.type, sid: parsed.sid, id: parsed.id, pair: { source: pair.source, target: pair.target } };
  }
  if (parsed.type === "session.open") {
    if (!isRelaySessionId(parsed.sid)) return null;
    return { type: "session.open", sid: parsed.sid };
  }

  if (parsed.type === "session.close") {
    if (!isRelaySessionId(parsed.sid)) return null;
    const reason =
      typeof parsed.reason === "string" && parsed.reason.length > 0 && parsed.reason.length <= 128
        ? parsed.reason
        : undefined;
    return { type: "session.close", sid: parsed.sid, ...(reason !== undefined ? { reason } : {}) };
  }

  if (parsed.type === "session.meta") {
    const region = parseOptionalNullableString(parsed.region, 32);
    const tier = parseOptionalNullableString(parsed.tier, 32);
    const webAppUrl = parseOptionalNullableString(parsed.webAppUrl, 512);
    const quotaState: RelayQuotaState | null | undefined =
      parsed.quotaState === "ok" || parsed.quotaState === "near_limit" || parsed.quotaState === "limited"
        ? parsed.quotaState
        : parsed.quotaState === null
          ? null
          : undefined;
    const quotaResetAt: number | null | undefined =
      typeof parsed.quotaResetAt === "number" && Number.isSafeInteger(parsed.quotaResetAt) && parsed.quotaResetAt >= 0
        ? parsed.quotaResetAt
        : parsed.quotaResetAt === null
          ? null
          : undefined;
    return {
      type: "session.meta",
      ...(parsed.peerRelayIce === true ? { peerRelayIce: true } : {}),
      ...(typeof parsed.peerRelayUdpKey === "string" && isRelayPublicKey(parsed.peerRelayUdpKey)
        ? { peerRelayUdpKey: parsed.peerRelayUdpKey }
        : {}),
      ...(region !== undefined ? { region } : {}),
      ...(tier !== undefined ? { tier } : {}),
      ...(quotaState !== undefined ? { quotaState } : {}),
      ...(quotaResetAt !== undefined ? { quotaResetAt } : {}),
      ...(webAppUrl !== undefined ? { webAppUrl } : {}),
    };
  }

  if (parsed.type === "hook.sync") {
    if (!Array.isArray(parsed.hooks)) return null;
    const hooks: RelayPublicHookRegistration[] = [];
    for (const item of parsed.hooks) {
      if (!isPlainRecord(item)) return null;
      if (typeof item.publicHookId !== "string") return null;
      if (item.offlinePolicy !== "reject_503" && item.offlinePolicy !== "relay_buffer") return null;
      hooks.push({ publicHookId: item.publicHookId, offlinePolicy: item.offlinePolicy });
    }
    return { type: "hook.sync", hooks };
  }

  if (parsed.type === "hook.deliver") {
    if (
      typeof parsed.deliveryId !== "string" ||
      parsed.deliveryId.length === 0 ||
      typeof parsed.publicHookId !== "string" ||
      typeof parsed.method !== "string" ||
      !isStringRecord(parsed.headers) ||
      typeof parsed.bodyBase64 !== "string" ||
      typeof parsed.receivedAt !== "number" ||
      !Number.isFinite(parsed.receivedAt) ||
      typeof parsed.delayedDelivery !== "boolean"
    ) {
      return null;
    }
    return {
      type: "hook.deliver",
      deliveryId: parsed.deliveryId,
      publicHookId: parsed.publicHookId,
      method: parsed.method,
      headers: { ...parsed.headers },
      bodyBase64: parsed.bodyBase64,
      receivedAt: parsed.receivedAt,
      delayedDelivery: parsed.delayedDelivery,
    };
  }

  if (parsed.type === "hook.result") {
    if (
      typeof parsed.deliveryId !== "string" ||
      parsed.deliveryId.length === 0 ||
      typeof parsed.status !== "number" ||
      !Number.isInteger(parsed.status) ||
      parsed.status < 100 ||
      parsed.status > 599
    ) {
      return null;
    }
    return {
      type: "hook.result",
      deliveryId: parsed.deliveryId,
      status: parsed.status,
      ...(parsed.body !== undefined ? { body: parsed.body } : {}),
    };
  }

  return null;
}

export function relayEndpoint(origin: string, hostId: string, role: RelayRole): URL {
  const endpoint = new URL(origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (
    (endpoint.protocol !== "wss:" && !(endpoint.protocol === "ws:" && loopback)) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    endpoint.search ||
    !["/", RELAY_PATH].includes(endpoint.pathname) ||
    !isRelayHostId(hostId) ||
    (role !== "host" && role !== "device")
  )
    throw new TypeError("Invalid Relay endpoint");

  endpoint.pathname = RELAY_PATH;
  endpoint.searchParams.set("host", hostId);
  endpoint.searchParams.set("role", role);
  return endpoint;
}

/** Converts a validated Relay WebSocket origin (`wss://` or loopback `ws://`) to its clean HTTP(S) origin. */
export function relayHttpOrigin(origin: string): URL {
  const endpoint = new URL(origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  const cleanPath = endpoint.pathname.replace(/\/+$/, "") || "/";
  if (
    (endpoint.protocol !== "wss:" && !(endpoint.protocol === "ws:" && loopback)) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    endpoint.search ||
    (cleanPath !== "/" && cleanPath !== RELAY_PATH)
  ) {
    throw new TypeError("Invalid Relay endpoint");
  }
  endpoint.protocol = endpoint.protocol === "wss:" ? "https:" : "http:";
  endpoint.pathname = "/";
  return endpoint;
}
