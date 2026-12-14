import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRelayFetch,
  generateRelayKey,
  RELAY_INFO_PATH,
  RELAY_PROVISION_PATH,
  signRelayProvisionRequest,
  startRelayHost,
} from "@ramulus/relay-transport";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayServer } from "./service.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const masterSecret = () => randomBytes(32).toString("base64url");

async function listenRelay(options: Parameters<typeof createRelayServer>[0]) {
  const relay = createRelayServer(options);
  cleanups.push(() => relay.close());
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const addr = relay.server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  return {
    relay,
    httpOrigin: `http://127.0.0.1:${addr.port}`,
    wsOrigin: `ws://127.0.0.1:${addr.port}`,
  };
}

describe("Relay stateless auto-provisioning & zero-install Web shell", () => {
  it("provisions Ed25519-signed Hosts without a database, enforces enrollment keys, and survives Relay restarts", async () => {
    const secret = masterSecret();
    const enrollmentKey = "private-team-enrollment-secret";
    const srv1 = await listenRelay({
      provisioning: { masterSecret: secret, enrollmentKey },
    });

    // /v1/info advertises provisioning and enrollment key requirement
    const infoRes = await fetch(`${srv1.httpOrigin}${RELAY_INFO_PATH}`);
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toEqual({
      protocol: "ramulus-relay-v2",
      provisioning: true,
      enrollmentKeyRequired: true,
      webAppAvailable: false,
      webAppUrl: null,
      region: "self-hosted",
      tier: "self_hosted",
    });

    const hostKey = await generateRelayKey();
    const signed = await signRelayProvisionRequest(hostKey.privateKey, "host-alpha");

    // Missing enrollment key -> 401
    const noKey = await fetch(`${srv1.httpOrigin}${RELAY_PROVISION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(signed),
    });
    expect(noKey.status).toBe(401);

    // Wrong enrollment key -> 401
    const wrongKey = await fetch(`${srv1.httpOrigin}${RELAY_PROVISION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong-key" },
      body: JSON.stringify(signed),
    });
    expect(wrongKey.status).toBe(401);

    // Tampered signature -> 403
    const badSig = await fetch(`${srv1.httpOrigin}${RELAY_PROVISION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${enrollmentKey}` },
      body: JSON.stringify({ ...signed, hostId: "host-tampered" }),
    });
    expect(badSig.status).toBe(403);

    // Stale timestamp -> 400
    const staleSigned = await signRelayProvisionRequest(hostKey.privateKey, "host-alpha", Date.now() - 10 * 60_000);
    const staleRes = await fetch(`${srv1.httpOrigin}${RELAY_PROVISION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${enrollmentKey}` },
      body: JSON.stringify(staleSigned),
    });
    expect(staleRes.status).toBe(400);

    // Valid signed request -> 200 with deterministic distinct tokens
    const okRes = await fetch(`${srv1.httpOrigin}${RELAY_PROVISION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${enrollmentKey}` },
      body: JSON.stringify(signed),
    });
    expect(okRes.status).toBe(200);
    const creds = (await okRes.json()) as {
      hostId: string;
      hostPublicKey: string;
      registrationToken: string;
      accessToken: string;
    };
    expect(creds.hostId).toBe("host-alpha");
    expect(creds.hostPublicKey).toBe(hostKey.publicKey);
    expect(creds.registrationToken).not.toBe(creds.accessToken);
    expect(creds.registrationToken.startsWith("r1_")).toBe(true);
    expect(creds.accessToken.startsWith("a1_")).toBe(true);

    // Connect Host and verify E2EE Noise HTTP round-trip
    const connector1 = startRelayHost({
      relayUrl: srv1.wsOrigin,
      hostId: "host-alpha",
      registrationToken: creds.registrationToken,
      privateKey: hostKey.privateKey,
      fetch: () => Response.json({ instance: "srv1", ok: true }),
    });
    cleanups.push(() => connector1.close());
    await vi.waitFor(() => expect(connector1.connected).toBe(true));

    const fetch1 = createRelayFetch({
      relayUrl: srv1.wsOrigin,
      hostId: "host-alpha",
      hostPublicKey: hostKey.publicKey,
      accessToken: creds.accessToken,
    });
    expect(await (await fetch1("https://ramulus.invalid/api/ping")).json()).toEqual({ instance: "srv1", ok: true });

    // Simulate full Relay restart (fresh in-memory instance with same masterSecret, zero persisted DB)
    await connector1.close();
    await srv1.relay.close();

    const srv2 = await listenRelay({
      provisioning: { masterSecret: secret, enrollmentKey },
    });
    const connector2 = startRelayHost({
      relayUrl: srv2.wsOrigin,
      hostId: "host-alpha",
      registrationToken: creds.registrationToken,
      privateKey: hostKey.privateKey,
      fetch: () => Response.json({ instance: "srv2", survivedRestart: true }),
    });
    cleanups.push(() => connector2.close());
    await vi.waitFor(() => expect(connector2.connected).toBe(true));

    // Previously paired device still connects with the original accessToken after Relay restart
    const fetch2 = createRelayFetch({
      relayUrl: srv2.wsOrigin,
      hostId: "host-alpha",
      hostPublicKey: hostKey.publicKey,
      accessToken: creds.accessToken,
    });
    expect(await (await fetch2("https://ramulus.invalid/api/ping")).json()).toEqual({
      instance: "srv2",
      survivedRestart: true,
    });
  });

  it("isolates two dynamically provisioned Hosts sharing the same hostId with distinct Ed25519 keys", async () => {
    const secret = masterSecret();
    const srv = await listenRelay({ provisioning: { masterSecret: secret } });

    const keyA = await generateRelayKey();
    const keyB = await generateRelayKey();

    const provA = (await (
      await fetch(`${srv.httpOrigin}${RELAY_PROVISION_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(await signRelayProvisionRequest(keyA.privateKey, "shared-host-id")),
      })
    ).json()) as { registrationToken: string; accessToken: string };

    const provB = (await (
      await fetch(`${srv.httpOrigin}${RELAY_PROVISION_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(await signRelayProvisionRequest(keyB.privateKey, "shared-host-id")),
      })
    ).json()) as { registrationToken: string; accessToken: string };

    const hostA = startRelayHost({
      relayUrl: srv.wsOrigin,
      hostId: "shared-host-id",
      registrationToken: provA.registrationToken,
      privateKey: keyA.privateKey,
      fetch: () => Response.json({ owner: "A" }),
    });
    const hostB = startRelayHost({
      relayUrl: srv.wsOrigin,
      hostId: "shared-host-id",
      registrationToken: provB.registrationToken,
      privateKey: keyB.privateKey,
      fetch: () => Response.json({ owner: "B" }),
    });
    cleanups.push(
      () => hostA.close(),
      () => hostB.close(),
    );
    await vi.waitFor(() => {
      expect(hostA.connected).toBe(true);
      expect(hostB.connected).toBe(true);
    });

    const fetchA = createRelayFetch({
      relayUrl: srv.wsOrigin,
      hostId: "shared-host-id",
      hostPublicKey: keyA.publicKey,
      accessToken: provA.accessToken,
    });
    const fetchB = createRelayFetch({
      relayUrl: srv.wsOrigin,
      hostId: "shared-host-id",
      hostPublicKey: keyB.publicKey,
      accessToken: provB.accessToken,
    });
    expect(await (await fetchA("https://ramulus.invalid/api/who")).json()).toEqual({ owner: "A" });
    expect(await (await fetchB("https://ramulus.invalid/api/who")).json()).toEqual({ owner: "B" });
  });

  it("serves the built Web/H5 shell with remote-mode meta injection, safe caching, and path-traversal protection", async () => {
    const webDir = mkdtempSync(join(tmpdir(), "ramulus-relay-web-"));
    cleanups.push(() => rmSync(webDir, { recursive: true, force: true }));
    mkdirSync(join(webDir, "assets"), { recursive: true });
    writeFileSync(
      join(webDir, "index.html"),
      "<!doctype html><html><head><title>Ramulus</title><script>window.__boot=1;</script></head><body><div id='root'></div></body></html>",
    );
    writeFileSync(join(webDir, "assets", "app-abc123.js"), "console.log('ramulus');");

    const srv = await listenRelay({
      provisioning: { masterSecret: masterSecret() },
      webDist: webDir,
      publicWebAppUrl: "https://relay.example.com",
    });

    // /v1/info advertises webAppUrl normalized to /invite
    const info = (await (await fetch(`${srv.httpOrigin}${RELAY_INFO_PATH}`)).json()) as {
      webAppAvailable: boolean;
      webAppUrl: string | null;
    };
    expect(info.webAppAvailable).toBe(true);
    expect(info.webAppUrl).toBe("https://relay.example.com/invite");

    // /invite serves remote-mode HTML with no-referrer policy
    const inviteRes = await fetch(`${srv.httpOrigin}/invite`);
    expect(inviteRes.status).toBe(200);
    expect(inviteRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(inviteRes.headers.get("x-content-type-options")).toBe("nosniff");
    const html = await inviteRes.text();
    expect(html).toContain('<meta name="ramulus-web-mode" content="remote" />');
    expect(html.indexOf('<meta name="ramulus-web-mode" content="remote" />')).toBeLessThan(
      html.indexOf("<script>window.__boot=1;</script>"),
    );

    // Hashed asset receives immutable cache header
    const assetRes = await fetch(`${srv.httpOrigin}/assets/app-abc123.js`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("cache-control")).toContain("immutable");
    expect(await assetRes.text()).toContain("ramulus");

    // Missing file with extension returns 404 (never HTML fallback)
    const missingAsset = await fetch(`${srv.httpOrigin}/assets/missing.js`);
    expect(missingAsset.status).toBe(404);

    // Path traversal returns 404
    const traversal = await fetch(`${srv.httpOrigin}/..%2F..%2Fetc%2Fpasswd`);
    expect(traversal.status).toBe(404);

    // Provision response also returns webAppUrl
    const hostKey = await generateRelayKey();
    const provRes = await fetch(`${srv.httpOrigin}${RELAY_PROVISION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(await signRelayProvisionRequest(hostKey.privateKey, "web-shell-host")),
    });
    expect(provRes.status).toBe(200);
    expect((await provRes.json()) as { webAppUrl?: string }).toMatchObject({
      webAppUrl: "https://relay.example.com/invite",
    });
  });
});
