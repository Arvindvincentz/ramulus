import { describe, expect, it } from "vitest";
import {
  createLocalHostEventPlane,
  LOCAL_HOST_PROTOCOL_VERSION,
  type LocalHostHandshake,
  type LocalHostHandshakeExpectation,
  localHostFallbackReason,
  validateLocalHostHandshake,
} from "./local-host-transport.ts";

const identity = {
  hostId: "host-a",
  dataEpoch: "epoch-a",
  instanceId: "instance-a",
  grantId: "grant-a",
  scope: "operator",
};

const expected: LocalHostHandshakeExpectation = {
  managedByDesktop: true,
  trustedPreload: true,
  nonce: "nonce-a",
  tokenProof: "proof-a",
  identity,
};

const actual: LocalHostHandshake = {
  protocolVersion: LOCAL_HOST_PROTOCOL_VERSION,
  nonce: "nonce-a",
  tokenProof: "proof-a",
  identity,
  capabilities: ["event-plane-v1"],
};

describe("local Host transport contract", () => {
  it("accepts a Desktop-managed trusted handshake bound to one Host scope", () => {
    expect(validateLocalHostHandshake(expected, actual)).toEqual({
      ok: true,
      capabilities: ["event-plane-v1"],
    });
  });

  it.each([
    ["managedByDesktop", { managedByDesktop: false }, "not-managed"],
    ["trustedPreload", { trustedPreload: false }, "untrusted-preload"],
    ["nonce", { nonce: "other" }, "nonce-mismatch"],
    ["proof", { tokenProof: "other" }, "token-proof-mismatch"],
    ["host", { identity: { ...identity, hostId: "other" } }, "host-id-mismatch"],
    ["epoch", { identity: { ...identity, dataEpoch: "other" } }, "data-epoch-mismatch"],
    ["instance", { identity: { ...identity, instanceId: "other" } }, "instance-id-mismatch"],
    ["grant", { identity: { ...identity, grantId: "other" } }, "grant-mismatch"],
    ["scope", { identity: { ...identity, scope: "agent" } }, "scope-mismatch"],
  ])("rejects a %s mismatch with an explicit fallback reason", (_name, override, reason) => {
    const candidate = { ...expected, ...override } as LocalHostHandshakeExpectation;
    expect(validateLocalHostHandshake(candidate, actual)).toEqual({ ok: false, reason });
  });

  it("rejects protocol changes and sequence/decode failures without throwing", () => {
    expect(validateLocalHostHandshake(expected, { ...actual, protocolVersion: 2 })).toEqual({
      ok: false,
      reason: "protocol-version",
    });
    expect(localHostFallbackReason({ expectedSeq: 4, receivedSeq: 6, decoded: true })).toBe("sequence-gap");
    expect(localHostFallbackReason({ expectedSeq: 4, receivedSeq: 4, decoded: false })).toBe("decode-failure");
    expect(localHostFallbackReason({ expectedSeq: 4, receivedSeq: 4, decoded: true, closed: true })).toBe("closed");
  });

  it("gates shared-SSE event delivery behind the local handshake", () => {
    const controller = new AbortController();
    const observe = {
      key: "local-host",
      since: 0,
      signal: controller.signal,
      initialFocus: null,
      openDirect: async function* () {
        yield { seq: 1 };
      },
    };
    expect(
      createLocalHostEventPlane({
        expected,
        actual: { ...actual, identity: { ...identity, hostId: "other" } },
        observe,
      }),
    ).toEqual({ session: null, fallbackReason: "host-id-mismatch" });
    const result = createLocalHostEventPlane({ expected, actual, observe });
    expect(result.fallbackReason).toBeNull();
    expect(result.session).toBeTruthy();
    controller.abort();
  });
});
