/**
 * Minimal contract for a Desktop-only local Host event transport.
 *
 * This module defines the trust and fallback boundary. It deliberately does
 * not select a transport or bypass the existing HTTP/SSE client. A future
 * MessagePort or socket adapter must pass this handshake before it can carry
 * event-plane traffic.
 */

import {
  createSharedSseSession,
  type ObservedStreamEvent,
  type ObserveSharedSseInput,
  type SharedSseSession,
} from "./shared-sse.ts";

export const LOCAL_HOST_PROTOCOL_VERSION = 1;

export type LocalHostTransportPlane = "control" | "snapshot" | "event";

export type LocalHostFallbackReason =
  | "not-managed"
  | "untrusted-preload"
  | "protocol-version"
  | "nonce-mismatch"
  | "token-proof-mismatch"
  | "host-id-mismatch"
  | "data-epoch-mismatch"
  | "instance-id-mismatch"
  | "grant-mismatch"
  | "scope-mismatch"
  | "sequence-gap"
  | "decode-failure"
  | "closed"
  | "transport-unavailable";

export interface LocalHostIdentity {
  hostId: string;
  dataEpoch: string;
  instanceId: string;
  grantId: string | null;
  scope: string;
}

export interface LocalHostHandshake {
  protocolVersion: number;
  nonce: string;
  tokenProof: string;
  identity: LocalHostIdentity;
  capabilities: readonly string[];
}

export interface LocalHostHandshakeExpectation {
  managedByDesktop: boolean;
  trustedPreload: boolean;
  protocolVersion?: number;
  nonce: string;
  tokenProof: string;
  identity: LocalHostIdentity;
}

export type LocalHostHandshakeResult =
  | { ok: true; capabilities: readonly string[] }
  | { ok: false; reason: LocalHostFallbackReason };

export interface LocalHostTransportAdapter {
  readonly plane: LocalHostTransportPlane;
  readonly handshake: LocalHostHandshake;
  close(reason?: LocalHostFallbackReason): void;
}

export interface LocalHostEventPlaneResult<E extends object = ObservedStreamEvent> {
  session: SharedSseSession<E> | null;
  fallbackReason: LocalHostFallbackReason | null;
}

function sameIdentity(expected: LocalHostIdentity, actual: LocalHostIdentity): LocalHostFallbackReason | null {
  if (expected.hostId !== actual.hostId) return "host-id-mismatch";
  if (expected.dataEpoch !== actual.dataEpoch) return "data-epoch-mismatch";
  if (expected.instanceId !== actual.instanceId) return "instance-id-mismatch";
  if (expected.grantId !== actual.grantId) return "grant-mismatch";
  if (expected.scope !== actual.scope) return "scope-mismatch";
  return null;
}

/** Validates all fields that bind a local channel to one Desktop-managed Host scope. */
export function validateLocalHostHandshake(
  expected: LocalHostHandshakeExpectation,
  actual: LocalHostHandshake,
): LocalHostHandshakeResult {
  if (!expected.managedByDesktop) return { ok: false, reason: "not-managed" };
  if (!expected.trustedPreload) return { ok: false, reason: "untrusted-preload" };
  if ((expected.protocolVersion ?? LOCAL_HOST_PROTOCOL_VERSION) !== actual.protocolVersion) {
    return { ok: false, reason: "protocol-version" };
  }
  if (expected.nonce !== actual.nonce) return { ok: false, reason: "nonce-mismatch" };
  if (expected.tokenProof !== actual.tokenProof) return { ok: false, reason: "token-proof-mismatch" };
  const identityFailure = sameIdentity(expected.identity, actual.identity);
  if (identityFailure) return { ok: false, reason: identityFailure };
  return { ok: true, capabilities: actual.capabilities };
}

/** Returns the explicit fallback reason for a local stream invariant failure. */
export function localHostFallbackReason(input: {
  expectedSeq: number;
  receivedSeq: number;
  decoded: boolean;
  closed?: boolean;
}): LocalHostFallbackReason | null {
  if (input.closed) return "closed";
  if (!input.decoded) return "decode-failure";
  if (input.receivedSeq !== input.expectedSeq) return "sequence-gap";
  return null;
}

/** Gates shared-SSE event delivery behind the local Host handshake. */
export function createLocalHostEventPlane<E extends object = ObservedStreamEvent>(input: {
  expected: LocalHostHandshakeExpectation;
  actual: LocalHostHandshake;
  observe: ObserveSharedSseInput<E>;
}): LocalHostEventPlaneResult<E> {
  const handshake = validateLocalHostHandshake(input.expected, input.actual);
  if (!handshake.ok) return { session: null, fallbackReason: handshake.reason };
  const session = createSharedSseSession(input.observe);
  return session ? { session, fallbackReason: null } : { session: null, fallbackReason: "transport-unavailable" };
}
