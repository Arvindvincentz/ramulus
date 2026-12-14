import { generateKeyPairSync, verify } from "node:crypto";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPushGatewayOptionsFromEnv, PushGateway, validatePushSendRequest } from "./push-gateway.ts";
import { createRelayServer } from "./service.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function startServer(pushGateway?: PushGateway) {
  const relay = createRelayServer({
    routes: new Map(),
    ...(pushGateway ? { pushGateway } : {}),
  });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const addr = relay.server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  const url = `http://127.0.0.1:${addr.port}`;
  cleanup.push(() => relay.close());
  return { relay, url };
}

function validRequest(overrides: Record<string, unknown> = {}) {
  return {
    platform: "ios",
    token: "apns-token-1234567890abcdef",
    payload: {
      hostId: "host_test_1",
      agentId: "agent_test_1",
      event: "needs_approval",
      title: "Ramulus · Approval needed",
      body: "Approval needed",
      deepLink: "ramulus://agent/host_test_1/agent_test_1",
      timestamp: 1_700_000_000_000,
    },
    ...overrides,
  };
}

describe("Stateless Redacted Push Gateway", () => {
  it("reports placeholder health & honest placeholder delivery when APNs/FCM credentials are absent", async () => {
    const { url } = await startServer(new PushGateway());

    // Relay /healthz still works
    expect((await fetch(`${url}/healthz`)).status).toBe(200);

    const healthRes = await fetch(`${url}/push/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      ok: true,
      stateless: true,
      authRequired: false,
      apns: { configured: false, mode: "placeholder" },
      fcm: { configured: false, mode: "placeholder" },
    });

    const iosRes = await fetch(`${url}/push/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validRequest({ platform: "ios" })),
    });
    expect(iosRes.status).toBe(200);
    expect(await iosRes.json()).toEqual({
      delivered: false,
      mode: "placeholder",
      platform: "ios",
      reason: "apns_not_configured",
    });

    const androidRes = await fetch(`${url}/push/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validRequest({ platform: "android", token: "fcm-token-1234567890abcdef" })),
    });
    expect(androidRes.status).toBe(200);
    expect(await androidRes.json()).toEqual({
      delivered: false,
      mode: "placeholder",
      platform: "android",
      reason: "fcm_not_configured",
    });
  });

  it("enforces Bearer auth, method checks, and strict redaction payload validation", async () => {
    const { url } = await startServer(new PushGateway({ gatewayToken: "push-gateway-secret-token" }));

    expect((await fetch(`${url}/push/send`, { method: "GET" })).status).toBe(405);
    expect((await fetch(`${url}/push/health`, { method: "POST" })).status).toBe(405);

    // Missing or wrong bearer token -> 401
    expect(
      (
        await fetch(`${url}/push/send`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(validRequest()),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${url}/push/send`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer wrong" },
          body: JSON.stringify(validRequest()),
        })
      ).status,
    ).toBe(401);

    const authHeaders = {
      "content-type": "application/json",
      authorization: "Bearer push-gateway-secret-token",
    };

    // Rejects unknown extra fields (prose/code leakage prevention)
    const extraFieldRes = await fetch(`${url}/push/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(
        validRequest({
          payload: {
            ...validRequest().payload,
            rawMessage: "Here is my secret conversation prose",
          },
        }),
      ),
    });
    expect(extraFieldRes.status).toBe(400);

    // Rejects obvious secret tokens in body/title
    const secretBodyRes = await fetch(`${url}/push/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(
        validRequest({
          payload: {
            ...validRequest().payload,
            body: "Rotate sk-supersecret1234567890 now",
          },
        }),
      ),
    });
    expect(secretBodyRes.status).toBe(400);

    // Rejects multiline body
    const multilineRes = await fetch(`${url}/push/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(
        validRequest({
          payload: {
            ...validRequest().payload,
            body: "Line 1\nLine 2",
          },
        }),
      ),
    });
    expect(multilineRes.status).toBe(400);

    // Rejects invalid deepLink scheme
    expect(
      validatePushSendRequest(
        validRequest({
          payload: { ...validRequest().payload, deepLink: "https://evil.example/phish" },
        }),
      ).ok,
    ).toBe(false);

    // Valid request with valid bearer succeeds
    const okRes = await fetch(`${url}/push/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(validRequest()),
    });
    expect(okRes.status).toBe(200);
  });

  it("signs real APNs ES256 JWT and FCM RS256 OAuth2 JWT when credentials are configured", async () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const apnsPem = ec.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const fcmPem = rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const apnsCalls: Array<{ endpoint: string; jwt: string; bundleId: string; body: Record<string, unknown> }> = [];
    const fcmCalls: Array<{ url: string; body: string }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(input);
      fcmCalls.push({ url: urlStr, body: String(init?.body ?? "") });
      if (urlStr.includes("oauth2.googleapis.com")) {
        return new Response(JSON.stringify({ access_token: "ya29.mock-access-token", expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ name: "projects/ramulus-prod/messages/1" }), { status: 200 });
    }) as unknown as typeof fetch;

    const envOpts = createPushGatewayOptionsFromEnv({
      RAMULUS_APNS_KEY_ID: "KEY1234567",
      RAMULUS_APNS_TEAM_ID: "TEAM123456",
      RAMULUS_APNS_PRIVATE_KEY: Buffer.from(apnsPem, "utf8").toString("base64"),
      RAMULUS_APNS_BUNDLE_ID: "dev.ramulus.mobile",
      RAMULUS_FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
        project_id: "ramulus-prod",
        client_email: "push@ramulus-prod.iam.gserviceaccount.com",
        private_key: fcmPem,
      }),
    });

    const gateway = new PushGateway({
      ...envOpts,
      sendApns: async (args) => {
        apnsCalls.push(args);
        return { status: 200 };
      },
      fetch: mockFetch,
    });

    const { url } = await startServer(gateway);
    const health = await (await fetch(`${url}/push/health`)).json();
    expect(health).toMatchObject({
      ok: true,
      apns: { configured: true, mode: "live" },
      fcm: { configured: true, mode: "live" },
    });

    // Live APNs dispatch
    const apnsRes = await fetch(`${url}/push/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validRequest({ platform: "ios" })),
    });
    expect(apnsRes.status).toBe(200);
    expect(await apnsRes.json()).toEqual({ delivered: true, mode: "live", platform: "ios", status: 200 });
    expect(apnsCalls).toHaveLength(1);
    const firstApns = apnsCalls[0];
    expect(firstApns?.bundleId).toBe("dev.ramulus.mobile");
    // Verify the ES256 JWT signature against the EC public key
    const [hdr, payload, sig] = (firstApns?.jwt ?? "").split(".");
    expect(sig).toBeTruthy();
    expect(
      verify(
        "sha256",
        Buffer.from(`${hdr}.${payload}`),
        { key: ec.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(sig ?? "", "base64url"),
      ),
    ).toBe(true);

    // Live FCM dispatch (twice to also exercise access token caching)
    const fcmRes1 = await fetch(`${url}/push/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validRequest({ platform: "android", token: "fcm-token-1234567890abcdef" })),
    });
    expect(fcmRes1.status).toBe(200);
    expect(await fcmRes1.json()).toEqual({ delivered: true, mode: "live", platform: "android", status: 200 });

    const fcmRes2 = await fetch(`${url}/push/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validRequest({ platform: "android", token: "fcm-token-1234567890abcdef" })),
    });
    expect(fcmRes2.status).toBe(200);
    // 1 OAuth call (cached!) + 2 FCM message send calls = 3 total fetch calls
    expect(fcmCalls).toHaveLength(3);
    expect(fcmCalls[1]?.url).toBe("https://fcm.googleapis.com/v1/projects/ramulus-prod/messages:send");
  });

  it("accepts ramulus://companion/ deep links, forwards badge/category, and flags APNs 410 invalid tokens", async () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const apnsBodies: Array<Record<string, unknown>> = [];
    const gateway = new PushGateway({
      apns: {
        keyId: "KEY1234567",
        teamId: "TEAM123456",
        privateKey: ec.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        bundleId: "dev.ramulus.mobile",
      },
      sendApns: async ({ token, body }) => {
        apnsBodies.push(body);
        if (token.startsWith("gone-")) return { status: 410, body: '{"reason":"Unregistered"}' };
        return { status: 200 };
      },
    });

    const companionReq = validatePushSendRequest({
      platform: "ios",
      token: "apns-companion-token-123456",
      payload: {
        hostId: "host_1",
        agentId: "companion_1",
        event: "completed",
        title: "Ramulus Companion · Update",
        body: "Your Companion posted a new update",
        deepLink: "ramulus://companion/host_1/companion_1",
        timestamp: 1_700_000_000_000,
        badge: 4,
        category: "companion",
      },
    });
    expect(companionReq.ok).toBe(true);
    if (companionReq.ok) {
      const sent = await gateway.send(companionReq.data);
      expect(sent.delivered).toBe(true);
      expect((apnsBodies[0]?.aps as Record<string, unknown>)?.badge).toBe(4);
      expect((apnsBodies[0]?.aps as Record<string, unknown>)?.category).toBe("companion");

      const gone = await gateway.send({ ...companionReq.data, token: "gone-apns-token-123456" });
      expect(gone.delivered).toBe(false);
      expect(gone.invalidToken).toBe(true);
    }
  });
});
