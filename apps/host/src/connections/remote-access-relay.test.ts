import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../storage/db.ts";
import { RemoteAccessService } from "./remote-access.ts";

const setup = { relayMode: "official", onlyIfPending: true } as const;
const registered = () => Response.json({ registrationToken: "a".repeat(43), accessToken: "b".repeat(43) });
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function fixture(env: NodeJS.ProcessEnv = {}, ips = ["192.168.1.42"]) {
  const dataDir = mkdtempSync(join(tmpdir(), "pair-relay-"));
  const db = openDb(join(dataDir, "host.db"));
  cleanup.push(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const provisionFetch = vi.fn(async () => registered());
  const start = () =>
    new RemoteAccessService({
      db,
      dataDir,
      env,
      provisionFetch,
      hostId: "host-test-1",
      hostName: "Test",
      hostVersion: "0.0.0",
      listenHost: "127.0.0.1",
      port: 4317,
      listLanIps: () => ips,
      detectTailscale: async () => ({
        installed: false,
        running: false,
        dnsName: null,
        suggestedOrigin: null,
        httpsServeActive: false,
      }),
    });
  return { service: start(), start, db, dataDir, provisionFetch };
}

describe("first-use LAN", () => {
  it("stays local until confirmed and binds only private addresses even after a restart or network change", async () => {
    const ips = ["192.168.1.42", "100.64.0.10", "203.0.113.4"];
    const { service, start, provisionFetch } = fixture({}, ips);
    const listen = vi.fn((enabled: boolean) => service.setLanActive(enabled, service.lanListenerIps()));
    service.setRuntimeHooks({ onLanEnabledChanged: listen });
    expect(await service.getStatus()).toMatchObject({
      lanSetupPending: true,
      config: { lanEnabled: false },
      lan: { lanActive: false },
    });
    expect((await service.update({ pushEnabled: false })).lanSetupPending).toBe(true);
    expect(listen).not.toHaveBeenCalled();
    expect(await service.update({ setupLan: true, declineRelaySetup: true })).toMatchObject({
      lanSetupPending: false,
      relaySetupPending: false,
      config: { lanEnabled: true, relayMode: "off" },
      lan: { lanActive: true, lanIps: ips.slice(0, 2) },
    });
    expect(service.effectiveDirectRoutes().map((route) => route.kind)).toEqual(["lan", "tailscale"]);
    expect(provisionFetch).not.toHaveBeenCalled();
    expect(listen).toHaveBeenCalledTimes(1);
    ips.splice(0, ips.length, "10.1.2.3", "203.0.113.9");
    const reopened = start();
    expect(reopened.lanListenerIps()).toEqual(["10.1.2.3"]);
    await expect(reopened.update({ setupLan: false })).rejects.toMatchObject({ code: "lan_setup_changed" });
    expect(reopened.getConfig().lanEnabled).toBe(true);
  });

  it.each([true, false])("applies LAN %s only after successful managed registration", async (setupLan) => {
    const { service, start, provisionFetch } = fixture();
    const listen = vi.fn();
    service.setRuntimeHooks({ onLanEnabledChanged: listen });
    provisionFetch.mockRejectedValueOnce(new Error("offline"));
    await expect(service.provisionRelay({ ...setup, setupLan })).rejects.toMatchObject({ code: "relay_unreachable" });
    expect((await service.getStatus()).lanSetupPending).toBe(true);
    expect(listen).not.toHaveBeenCalled();
    expect(await service.provisionRelay({ ...setup, setupLan })).toMatchObject({
      config: { lanEnabled: setupLan, relayConfigured: true },
      lanSetupPending: false,
    });
    expect(listen).toHaveBeenCalledTimes(setupLan ? 1 : 0);
    expect((await start().getStatus()).config.lanEnabled).toBe(setupLan);
  });

  it("honors an opt-out during enrollment without saving stale network settings", async () => {
    const { service, start, provisionFetch, dataDir } = fixture();
    provisionFetch.mockImplementationOnce(async () => {
      await service.update({ lanEnabled: false });
      return registered();
    });
    await expect(service.provisionRelay({ ...setup, setupLan: true })).rejects.toMatchObject({
      code: "lan_setup_changed",
    });
    expect(existsSync(join(dataDir, "relay-tokens.json"))).toBe(false);
    const next = start();
    expect((await next.getStatus()).lanSetupPending).toBe(false);
    await expect(next.update({ setupLan: true })).rejects.toMatchObject({ status: 409 });
    expect(next.getConfig().lanEnabled).toBe(false);
  });

  it("honors locked origins, saved choices, and an older client registering just Relay", async () => {
    const locked = fixture({ RAMULUS_LAN_ORIGIN: "https://lan.example.org" }).service;
    expect((await locked.getStatus()).lanSetupPending).toBe(false);
    const { service } = fixture();
    expect(await service.provisionRelay(setup)).toMatchObject({
      lanSetupPending: false,
      config: { lanEnabled: false },
    });
    const local = fixture({ RAMULUS_OFFICIAL_RELAY_DISABLED: "1" }).service;
    expect((await local.getStatus()).lanSetupPending).toBe(true);
    await local.update({ setupLan: false });
    expect((await local.getStatus()).lanSetupPending).toBe(false);
  });
});

describe("first-use managed Relay", () => {
  it("keeps a fresh Host offline until confirmed and preserves a later opt-out", async () => {
    const { service, start, provisionFetch } = fixture();
    expect(await service.getStatus()).toMatchObject({ relaySetupPending: true, config: { relayMode: "off" } });
    expect((await service.update({ lanEnabled: true })).relaySetupPending).toBe(true);
    expect(provisionFetch).not.toHaveBeenCalled();
    expect(await start().provisionRelay(setup)).toMatchObject({
      relaySetupPending: false,
      config: { relayConfigured: true },
    });
    await start().update({ relayMode: "off" });
    await expect(start().provisionRelay(setup)).rejects.toMatchObject({ code: "relay_setup_changed" });
    expect(provisionFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps failed registration retryable and respects a decline while registering", async () => {
    const { service, start, provisionFetch, dataDir } = fixture();
    provisionFetch.mockRejectedValueOnce(new Error("offline"));
    await expect(service.provisionRelay(setup)).rejects.toMatchObject({ code: "relay_unreachable" });
    expect((await service.getStatus()).relaySetupPending).toBe(true);
    provisionFetch.mockImplementationOnce(async () => {
      await service.update({ declineRelaySetup: true });
      return registered();
    });
    await expect(service.provisionRelay(setup)).rejects.toMatchObject({ code: "relay_setup_changed" });
    expect(existsSync(join(dataDir, "relay-tokens.json"))).toBe(false);
    expect((await start().getStatus()).relaySetupPending).toBe(false);
  });

  it("does not replace an existing self-hosted route or reset it on a stale decline", async () => {
    const { service, provisionFetch } = fixture();
    await service.update({ relayMode: "self_hosted", relayUrl: "wss://relay.example.org" });
    await expect(service.provisionRelay(setup)).rejects.toMatchObject({ code: "relay_setup_changed" });
    expect((await service.update({ declineRelaySetup: true })).config.relayMode).toBe("self_hosted");
    expect(provisionFetch).not.toHaveBeenCalled();
  });

  it("treats an older stored off value as an opt-out", async () => {
    const { service, db } = fixture();
    db.stmt<[string]>("INSERT INTO remote_access_config (slot, updated_at, data) VALUES (1, 1, ?)").run(
      JSON.stringify({ relayMode: "off" }),
    );
    expect(await service.getStatus()).toMatchObject({ relaySetupPending: false, lanSetupPending: false });
  });

  it.each([{ RAMULUS_OFFICIAL_RELAY_DISABLED: "1" }, { RAMULUS_RELAY_URL: "wss://managed.example.org" }])(
    "honors restricted environments",
    async (env) => {
      const { service, provisionFetch } = fixture(env);
      expect((await service.getStatus()).relaySetupPending).toBe(false);
      await expect(service.provisionRelay(setup)).rejects.toThrow();
      expect(provisionFetch).not.toHaveBeenCalled();
    },
  );
});
