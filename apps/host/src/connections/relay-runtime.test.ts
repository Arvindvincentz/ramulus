import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayHostStateSnapshot } from "@ramulus/relay-transport";
import * as relayTransport from "@ramulus/relay-transport";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonMediaRelayStatusNotify } from "../computer/ipc-client.ts";
import type { HostInstance } from "../host.ts";
import { isRustRelayMuxEnabled, startConfiguredRelay } from "./relay-runtime.ts";

describe("relay-runtime RAMULUS_RUST_RELAY_MUX canary", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("configures Rust RelayMux via media.relay.configure, mirrors status notifications, and stops cleanly on close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-rust-relay-"));
    dirs.push(dir);

    const ipcEmitter = new EventEmitter();
    const configureCalls: Array<Record<string, unknown>> = [];
    const ipc = Object.assign(ipcEmitter, {
      isConnected: () => true,
      helloInfo: () => ({
        capabilities: {
          pointerShape: true,
          backgroundInput: true,
          media: {
            rustWebrtc: true,
            hevcWebrtc: true,
            opusAudio: true,
            directWs: true,
            browserMedia: true,
            inputFastPath: true,
            relayMux: true,
          },
        },
      }),
      mediaRelayConfigure: vi.fn(async (params: Record<string, unknown>) => {
        configureCalls.push(params);
        return {
          enabled: Boolean(params.enabled),
          state: params.enabled ? "connecting" : "idle",
          connected: false,
          error: null,
          hostPublicKey: "pub",
          edgeRegion: null,
          edgeRttMs: null,
          tier: null,
          quotaState: null,
          quotaResetAt: null,
          webAppUrl: null,
          activeSessions: 0,
          activeStreams: 0,
          directMediaFramesForwarded: 0,
        } satisfies DaemonMediaRelayStatusNotify;
      }),
    });

    const statuses: Array<Record<string, unknown>> = [];
    const host = {
      hostId: "host-rust-relay-1",
      config: { dataDir: dir, port: 4812 },
      computer: { ipc },
      companion: { listPublicHooks: () => [] },
      repo: { subscribe: () => () => {} },
      cloudAccount: { getEntitlementsJwt: () => "jwt-test", notifyRoutesChanged: vi.fn() },
      remoteAccess: {
        getRelayRuntimeConfig: () => null,
        setRelayStatus: (s: Record<string, unknown>) => statuses.push(s),
      },
      setRelayRoute: vi.fn(),
    } as unknown as HostInstance;

    const env: NodeJS.ProcessEnv = {
      RAMULUS_RUST_RELAY_MUX: "1",
      RAMULUS_RELAY_URL: "wss://relay.example.com",
      RAMULUS_RELAY_REGISTRATION_TOKEN: "reg_token_012345678901234567890123456789",
      RAMULUS_RELAY_ACCESS_TOKEN: "acc_token_012345678901234567890123456789",
    };

    expect(isRustRelayMuxEnabled(host, env)).toBe(true);
    expect(isRustRelayMuxEnabled(host, { ...env, RAMULUS_RUST_RELAY_MUX: "0" })).toBe(false);

    const dispatched: Array<{ url: string; peerKey: string | null }> = [];
    const handle = await startConfiguredRelay(host, env, (request, peer) => {
      dispatched.push({ url: new URL(request.url).pathname, peerKey: peer?.key ?? null });
      return new Response("ok-bridge");
    });
    expect(handle).not.toBeNull();
    expect(configureCalls).toHaveLength(1);
    expect(configureCalls[0]).toMatchObject({
      enabled: true,
      relayUrl: "wss://relay.example.com",
      hostId: "host-rust-relay-1",
      entitlementsJwt: "jwt-test",
    });
    const bridgeOrigin = String(configureCalls[0]?.localHttpOrigin ?? "");
    expect(bridgeOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const bridgeRes = await fetch(`${bridgeOrigin}/api/host/identity?nonce=test`, {
      headers: { "x-ramulus-relay-peer-key": "peer-key-1" },
    });
    expect(bridgeRes.status).toBe(200);
    expect(await bridgeRes.text()).toBe("ok-bridge");
    expect(dispatched).toEqual([{ url: "/api/host/identity", peerKey: "peer-key-1" }]);

    // Simulate Rust daemon reporting connected + edge metadata
    ipcEmitter.emit("media.relay.status", {
      enabled: true,
      state: "connected",
      connected: true,
      error: null,
      hostPublicKey: "pub",
      edgeRegion: "SJC",
      edgeRttMs: 18,
      tier: "pro",
      quotaState: "ok",
      quotaResetAt: null,
      webAppUrl: "https://app.ramulus.dev/invite",
      activeSessions: 1,
      activeStreams: 2,
      directMediaFramesForwarded: 120,
    } satisfies DaemonMediaRelayStatusNotify);

    expect(handle?.connected).toBe(true);
    expect(statuses.some((s) => s.connected === true && s.edgeRegion === "SJC" && s.edgeRttMs === 18)).toBe(true);
    expect(host.cloudAccount?.notifyRoutesChanged).toHaveBeenCalledTimes(2);

    await handle?.close();
    expect(configureCalls).toHaveLength(2);
    expect(configureCalls[1]).toMatchObject({ enabled: false });
  });

  it("connects to additional regional Relays and publishes every verified route", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-regional-relay-"));
    dirs.push(dir);
    const hostId = "regional-host";
    const registrationToken = "r".repeat(43);
    const accessToken = "a".repeat(43);
    const relayUrls = ["wss://relay-one.example.com", "wss://relay-two.example.com"];
    const setRelayRoutes = vi.fn();
    const relayStatuses: Array<(snapshot: RelayHostStateSnapshot) => void> = [];
    const startRelayHost = vi.spyOn(relayTransport, "startRelayHost").mockImplementation((options) => {
      relayStatuses.push(options.onStateChange ?? (() => {}));
      const primary = relayStatuses.length === 1;
      return {
        connected: !primary,
        state: primary ? "error" : "connected",
        lastError: primary ? "primary unavailable" : null,
        syncPublicHooks: vi.fn(),
        probeNow: vi.fn(async () => !primary),
        close: vi.fn(async () => {}),
      };
    });
    const host = {
      hostId,
      config: { dataDir: dir, port: 4317 },
      companion: { listPublicHooks: () => [] },
      repo: { subscribe: () => () => {} },
      cloudAccount: { getEntitlementsJwt: () => null, notifyRoutesChanged: vi.fn() },
      remoteAccess: {
        natTraversalSignal: new AbortController().signal,
        getRelayRuntimeConfig: () => null,
        setRelayStatus: vi.fn(),
      },
      devices: { check: () => null, watch: () => () => {} },
      identity: { identity: { instanceId: "instance-1" } },
      setRelayRoute: vi.fn(),
      setRelayRoutes,
    } as unknown as HostInstance;
    const env: NodeJS.ProcessEnv = {
      RAMULUS_RELAY_URL: relayUrls[0],
      RAMULUS_RELAY_ADDITIONAL_URLS: relayUrls[1],
      RAMULUS_RELAY_PEER_UDP_ENDPOINT: "udp://203.0.113.1:4319",
      RAMULUS_RELAY_PEER_WEBRTC: "1",
      RAMULUS_RELAY_REGISTRATION_TOKEN: registrationToken,
      RAMULUS_RELAY_ACCESS_TOKEN: accessToken,
    };
    try {
      const connector = await startConfiguredRelay(host, env, (_request, peer) =>
        Response.json({
          udp: !!peer?.issuePeerRelay,
          ice: !!peer?.answerPeerIce,
        }),
      );
      expect(connector).not.toBeNull();
      await vi.waitFor(() => expect(connector?.connected).toBe(true));
      const signals = await Promise.all(
        startRelayHost.mock.calls.map(async ([options]) => {
          const result = await options.fetch(
            new Request("https://host.invalid/api/host/identity"),
            "a".repeat(43),
            "b".repeat(43),
            vi.fn(),
          );
          return result.json();
        }),
      );
      expect(signals).toEqual([
        { udp: true, ice: true },
        { udp: false, ice: false },
      ]);
      expect(setRelayRoutes).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ origin: relayUrls[0] }),
          expect.objectContaining({ origin: relayUrls[1] }),
        ]),
      );
      relayStatuses[1]?.({
        state: "connected",
        connected: true,
        error: null,
        edgeRegion: "secondary",
        edgeRttMs: 12,
        tier: "self_hosted",
        quotaState: "ok",
        webAppUrl: null,
      });
      expect(host.remoteAccess.setRelayStatus).toHaveBeenCalledWith(
        expect.objectContaining({ connected: true, edgeRegion: "secondary" }),
      );
      await connector?.close();
    } finally {
      startRelayHost.mockRestore();
    }
  });
});
