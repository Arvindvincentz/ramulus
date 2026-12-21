import { describe, expect, it } from "vitest";
import {
  HostBindingsDocument,
  HostConnections,
  HostInvitation,
  HostRoute,
  InviteRequest,
  isTailscaleIpv4Hostname,
  normalizePersistedDeviceCapabilities,
  normalizePersistedHostBindingsDocument,
  normalizePersistedHostConnections,
  peerIceAddress,
  peerIceSdp,
  RemoteHostBinding,
  supportsDirectTransport,
} from "./host-access.ts";

function sampleBinding(overrides: Record<string, unknown> = {}) {
  return {
    hostId: "host_1",
    dataEpoch: "epoch_1",
    publicKey: "pubKey_123",
    name: "Studio Mac",
    routes: [{ kind: "lan", origin: "https://studio.local:4317" }],
    grant: {
      id: "grant_1",
      name: "iPhone",
      expiresAt: Date.now() + 60_000,
      scope: "selected_workspaces",
      workspaceIds: ["ws_1"],
      capabilities: ["read"],
      devicePublicKey: "devPub_123",
      paths: ["lan"],
      revokedAt: null,
    },
    token: "A".repeat(43),
    mode: "auto",
    ...overrides,
  };
}

describe("host-access schemas", () => {
  it("keeps viewer policy and direct signaling independent of the application channel", () => {
    for (const path of [
      "/api/host/session/direct",
      "/api/host/session/peer-relay",
      "/api/computer/sessions/1/control",
      "/api/browser/sessions",
    ]) {
      expect(supportsDirectTransport(path)).toBe(false);
    }
    for (const path of ["/api/host/identity", "/api/events", "/api/commands", "/api/workspaces/w/files"]) {
      expect(supportsDirectTransport(path)).toBe(true);
    }
  });

  it("parses RemoteHostBinding and HostBindingsDocument with or without alias", () => {
    const withoutAlias = RemoteHostBinding.parse(sampleBinding());
    expect(withoutAlias.alias).toBeUndefined();

    const withAlias = RemoteHostBinding.parse(sampleBinding({ alias: "  Home Studio  " }));
    expect(withAlias.alias).toBe("Home Studio");

    const doc = HostBindingsDocument.parse({
      hosts: [
        { binding: sampleBinding(), enabled: true },
        { binding: sampleBinding({ hostId: "host_2", alias: "Work Mini" }), enabled: false },
      ],
      pending: null,
    });
    expect(doc.hosts[0]?.binding.alias).toBeUndefined();
    expect(doc.hosts[1]?.binding.alias).toBe("Work Mini");
  });

  it("rejects aliases longer than 120 characters", () => {
    const result = RemoteHostBinding.safeParse(sampleBinding({ alias: "x".repeat(121) }));
    expect(result.success).toBe(false);
  });

  it("allows private/local HTTP origins for LAN routes while keeping public LAN and Tailscale HTTPS-only", () => {
    expect(HostRoute.safeParse({ kind: "lan", origin: "http://192.168.1.22:4317" }).success).toBe(true);
    expect(HostRoute.safeParse({ kind: "lan", origin: "http://10.0.0.5:4317" }).success).toBe(true);
    expect(HostRoute.safeParse({ kind: "lan", origin: "http://172.16.4.8:4317" }).success).toBe(true);
    expect(HostRoute.safeParse({ kind: "lan", origin: "http://100.102.128.85:4317" }).success).toBe(true);
    expect(HostRoute.safeParse({ kind: "lan", origin: "http://studio.local:4317" }).success).toBe(true);
    expect(HostRoute.safeParse({ kind: "lan", origin: "https://my-mac.example.com:4317" }).success).toBe(true);
    // Cleartext HTTP on public hosts must remain rejected
    expect(HostRoute.safeParse({ kind: "lan", origin: "http://example.com:4317" }).success).toBe(false);
    expect(HostRoute.safeParse({ kind: "lan", origin: "http://8.8.8.8:4317" }).success).toBe(false);
    // Tailscale accepts HTTPS Serve origins and WireGuard-encrypted CGNAT 100.64.0.0/10 HTTP, rejecting cleartext DNS/public HTTP
    expect(HostRoute.safeParse({ kind: "tailscale", origin: "https://mac.tail123.ts.net" }).success).toBe(true);
    expect(HostRoute.safeParse({ kind: "tailscale", origin: "http://100.102.128.85:4317" }).success).toBe(true);
    expect(HostRoute.safeParse({ kind: "tailscale", origin: "http://mac.tail123.ts.net" }).success).toBe(false);
    expect(HostRoute.safeParse({ kind: "tailscale", origin: "http://192.168.1.22:4317" }).success).toBe(false);
    expect(isTailscaleIpv4Hostname("100.64.0.1")).toBe(true);
    expect(isTailscaleIpv4Hostname("100.127.255.254")).toBe(true);
    expect(isTailscaleIpv4Hostname("100.128.0.1")).toBe(false);
    expect(isTailscaleIpv4Hostname("192.168.1.22")).toBe(false);
  });

  it("allows wss:// and loopback ws:// for Relay routes and rejects non-loopback ws:// or invalid paths", () => {
    const base = { kind: "relay" as const, hostPublicKey: "pubKey_123", accessToken: "A".repeat(43) };
    expect(HostRoute.safeParse({ ...base, origin: "wss://relay.example.com" }).success).toBe(true);
    expect(HostRoute.safeParse({ ...base, origin: "wss://relay.example.com/v1/relay" }).success).toBe(true);
    expect(HostRoute.safeParse({ ...base, origin: "ws://127.0.0.1:4318" }).success).toBe(true);
    expect(HostRoute.safeParse({ ...base, origin: "ws://localhost:4318/v1/relay" }).success).toBe(true);
    expect(HostRoute.safeParse({ ...base, origin: "ws://relay.example.com" }).success).toBe(false);
    expect(HostRoute.safeParse({ ...base, origin: "wss://relay.example.com/other" }).success).toBe(false);
  });

  it("validates optional per-invitation lanOrigin and scope in InviteRequest", () => {
    expect(
      InviteRequest.safeParse({
        scope: "all_workspaces",
        capabilities: ["read"],
        lanOrigin: "http://100.102.128.85:4317",
      }).success,
    ).toBe(true);
    expect(
      InviteRequest.safeParse({
        scope: "full",
        capabilities: ["read", "admin"],
        lanOrigin: "https://host.example.com:4317",
      }).success,
    ).toBe(true);
    expect(
      InviteRequest.safeParse({
        scope: "all_workspaces",
        capabilities: ["read"],
        lanOrigin: "http://example.com:4317",
      }).success,
    ).toBe(false);
    expect(
      InviteRequest.safeParse({
        scope: "full",
        capabilities: ["read", "admin"],
        extraOrigins: ["https://my-mac.example.com:4317", "http://10.0.0.5:4317"],
      }).success,
    ).toBe(true);
    expect(
      HostInvitation.safeParse({
        id: "inv_1",
        code: "A".repeat(43),
        hostId: "host_1",
        dataEpoch: "epoch_1",
        publicKey: "pubKey_123",
        expiresAt: Date.now() + 60_000,
        routes: [
          { kind: "lan", origin: "http://192.168.1.22:4317" },
          { kind: "lan", origin: "http://10.0.0.5:4317" },
          { kind: "tailscale", origin: "https://mac.tail123.ts.net" },
          { kind: "tailscale", origin: "http://100.102.128.85:4317" },
          {
            kind: "relay",
            origin: "wss://relay.example.com",
            hostPublicKey: "pubKey_123",
            accessToken: "A".repeat(43),
          },
        ],
      }).success,
    ).toBe(true);
    expect(InviteRequest.parse({ capabilities: ["read"] }).scope).toBe("selected_workspaces");
  });

  it("migrates legacy pre-v22 capabilities in persisted bindings and host connections while rejecting unknown values", () => {
    const mapped = normalizePersistedDeviceCapabilities([
      "read",
      "run",
      "answer",
      "terminal",
      "computer.view",
      "computer.control",
      "manage_auth",
    ]);
    expect(mapped).toEqual({
      capabilities: ["read", "operate", "computer", "admin"],
      migrated: true,
    });

    const alreadyCanonical = normalizePersistedDeviceCapabilities(["read", "operate"]);
    expect(alreadyCanonical).toEqual({
      capabilities: ["read", "operate"],
      migrated: false,
    });

    const withDispatchWorkspaces = normalizePersistedDeviceCapabilities(["run"], ["ws_1"]);
    expect(withDispatchWorkspaces).toEqual({
      capabilities: ["read", "operate", "dispatch"],
      migrated: true,
    });

    const bogus = normalizePersistedDeviceCapabilities(["read", "bogus_cap"]);
    expect(bogus).toEqual({
      capabilities: ["read", "bogus_cap"],
      migrated: false,
    });

    const legacyBindings = normalizePersistedHostBindingsDocument({
      hosts: [
        {
          binding: sampleBinding({
            grant: {
              ...sampleBinding().grant,
              capabilities: ["read", "run", "computer.control", "register"],
            },
          }),
          enabled: true,
        },
      ],
      pending: null,
    });
    expect(legacyBindings.migrated).toBe(true);
    const parsedBindings = HostBindingsDocument.parse(legacyBindings.value);
    expect(parsedBindings.hosts[0]?.binding.grant.capabilities).toEqual(["read", "operate", "computer", "admin"]);

    const legacyConnections = normalizePersistedHostConnections({
      revision: 3,
      hosts: [
        {
          binding: sampleBinding({
            grant: {
              ...sampleBinding().grant,
              capabilities: ["run", "answer"],
            },
          }),
          enabled: true,
        },
      ],
      reviews: [
        {
          invitation: {
            id: "inv_legacy",
            code: "B".repeat(43),
            hostId: "host_2",
            dataEpoch: "epoch_2",
            publicKey: "pubKey_456",
            expiresAt: Date.now() + 60_000,
            routes: [{ kind: "lan", origin: "http://192.168.1.22:4317" }],
          },
          input: {
            id: "inv_legacy",
            code: "B".repeat(43),
            name: "Mac Mini",
            devicePublicKey: "devPub_456",
            deviceToken: "C".repeat(43),
            proof: "proof_456",
          },
          preview: {
            id: "inv_legacy",
            hostId: "host_2",
            name: "Mac Mini",
            expiresAt: Date.now() + 60_000,
            scope: "all_workspaces",
            workspaceIds: [],
            capabilities: ["read", "manage_software"],
            paths: ["lan"],
          },
        },
      ],
    });
    expect(legacyConnections.migrated).toBe(true);
    const parsedConnections = HostConnections.parse(legacyConnections.value);
    expect(parsedConnections.hosts[0]?.binding.grant.capabilities).toEqual(["read", "operate"]);
    expect(parsedConnections.reviews[0]?.preview.capabilities).toEqual(["read", "admin"]);
  });
});

describe("Dedicated relay ICE candidates", () => {
  const sdp = [
    "v=0",
    "o=- 123 456 IN IP4 192.168.0.1",
    "m=application 45678 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP6 fd00::1",
    "a=ice-ufrag:test",
    "a=candidate:1 1 UDP 12345 10.1.1.2 2222 typ host",
    "a=remote-candidates:1 10.1.1.2 2222",
    "a=end-of-candidates",
  ].join("\r\n");
  it("removes gathered addresses and inserts just the locally approved target", () => {
    const offer = peerIceSdp(sdp);
    expect(offer).not.toMatch(/candidate|192\.168|10\.1|fd00|45678/);
    expect(offer).toContain("a=ice-ufrag:test");
    const vetted = peerIceSdp(offer, "udp://203.0.113.1:4319");
    expect(vetted.match(/^a=candidate:.+$/gm)).toEqual([
      "a=candidate:1 1 UDP 16777215 203.0.113.1 4319 typ relay raddr 0.0.0.0 rport 0",
    ]);
    expect(peerIceSdp(vetted)).toBe(offer);
    expect(() => peerIceSdp(`${offer}m=audio 9 RTP 0`)).toThrow();
  });
  it.each([
    "0.0.0.0:9",
    "127.0.0.01:9",
    "169.254.1.1:9",
    "224.0.0.1:9",
    "1.2.3.4:0",
    "1.2.3.4:65536",
    "host:9",
    "[::1]:4319",
    "1.1.1.1:9/path",
  ])("rejects %s", (raw) => {
    expect(peerIceAddress(`udp://${raw}`)).toBeUndefined();
    expect(() => peerIceSdp(sdp, `udp://${raw}`)).toThrow();
  });
});
