import { afterEach, expect, it, vi } from "vitest";
import {
  consumePendingOAuthPkce,
  createCloudClient,
  savePendingOAuthPkce,
  saveStoredCloudSession,
} from "./cloud-client.ts";
import {
  createEmptyLocalSyncState,
  deriveSyncKeyMaterial,
  encryptSyncPayload,
  generateSyncSalt,
  runE2eeSyncCycle,
} from "./e2ee-sync.ts";

afterEach(() => vi.unstubAllGlobals());

function memoryStorage() {
  const storage = new Map<string, string>();
  return {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  };
}

const pending = {
  provider: "github",
  state: "first",
  codeVerifier: "first-verifier",
  redirectUri: "https://ramulus.app/auth/callback",
} as const;

it("keeps the current sign-in when a previous or incomplete callback arrives first", () => {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
  savePendingOAuthPkce(pending);
  const retry = { ...pending, state: "retry", codeVerifier: "retry-verifier" };
  savePendingOAuthPkce(retry);
  expect(consumePendingOAuthPkce(pending.state)).toBeNull();
  expect(consumePendingOAuthPkce(null)).toBeNull();
  expect(consumePendingOAuthPkce(retry.state)).toMatchObject(retry);
  expect(consumePendingOAuthPkce(retry.state)).toBeNull();
});

it("matches each tab's OAuth state without clearing the other tab's shared fallback", () => {
  vi.stubGlobal("localStorage", memoryStorage());
  const firstTab = memoryStorage();
  vi.stubGlobal("sessionStorage", firstTab);
  savePendingOAuthPkce(pending);
  vi.stubGlobal("sessionStorage", memoryStorage());
  const second = { ...pending, provider: "google", state: "second", codeVerifier: "second-verifier" } as const;
  savePendingOAuthPkce(second);
  vi.stubGlobal("sessionStorage", firstTab);
  expect(consumePendingOAuthPkce(pending.state)).toMatchObject(pending);
  expect(consumePendingOAuthPkce(pending.state)).toBeNull();
  // The second callback opens in a new window with no tab-local copy.
  vi.stubGlobal("sessionStorage", memoryStorage());
  expect(consumePendingOAuthPkce(second.state)).toMatchObject(second);
});

it("uses tab storage when local storage is blocked and still expires old sign-ins", () => {
  vi.stubGlobal("localStorage", {
    getItem() {
      throw new Error("Storage unavailable");
    },
  });
  vi.stubGlobal("sessionStorage", memoryStorage());
  savePendingOAuthPkce(pending);
  expect(consumePendingOAuthPkce(pending.state)).toMatchObject(pending);
  vi.useFakeTimers();
  try {
    savePendingOAuthPkce(pending);
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(consumePendingOAuthPkce(pending.state)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

function sessionFixture() {
  vi.stubGlobal("localStorage", memoryStorage());
  const session = {
    sessionId: "session-a",
    accessToken: "a".repeat(32),
    refreshToken: "r".repeat(32),
    expiresAt: Date.now() + 300000,
    user: {
      id: "u",
      email: null,
      emailVerified: false,
      displayName: "Demo",
      avatarUrl: null,
      plan: "free",
      createdAt: 1,
    },
    entitlements: {
      accountId: "u",
      plan: "free",
      relayTier: "free",
      relayDailyFrameLimit: 1,
      maxOnlineHosts: 1,
      computerLiveRelay: false,
      largeMediaRelay: false,
      cloudSync: true,
      issuedAt: 1,
      expiresAt: 2,
      offlineGraceMs: 0,
    },
    entitlementsJwt: "e".repeat(32),
  } as const;
  saveStoredCloudSession(session);
  return session;
}

it("reads the winning tab's rotation without replaying credentials", async () => {
  const initial = sessionFixture();
  const winner = { ...initial, refreshToken: "w".repeat(32) };
  const fetch = vi.fn(async () => {
    saveStoredCloudSession(winner);
    return Response.json({ error: { code: "refresh_in_progress" } }, { status: 409 });
  });
  expect((await createCloudClient({ fetch }).refreshSession(initial.refreshToken)).refreshToken).toBe(
    winner.refreshToken,
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("does not restore a logged-out session after a late response", async () => {
  const initial = sessionFixture();
  const cloud = createCloudClient({
    fetch: async () => {
      saveStoredCloudSession(null);
      return Response.json({ ...initial, refreshToken: "w".repeat(32) });
    },
  });
  await expect(cloud.refreshSession(initial.refreshToken)).rejects.toMatchObject({ code: "session_changed" });
});

it("does not advance the pull watermark over another writer and sends the observed generation", async () => {
  const salt = generateSyncSalt();
  const key = await deriveSyncKeyMaterial("test passphrase", salt, 100000);
  const vaultMeta = {
    kdfSalt: salt,
    kdfIterations: 100000,
    keyCheck: key.keyCheck,
    vaultVersion: 3,
    createdAt: 1,
    updatedAt: 1,
  };
  const cloud = createCloudClient({
    fetch: async (_url, init) => {
      if (init?.method === "GET") return Response.json({ vault: vaultMeta, records: [], cursor: 1, hasMore: false });
      expect(JSON.parse(String(init?.body)).vaultVersion).toBe(3);
      return Response.json({
        cursor: 3,
        conflicts: [],
        accepted: [{ namespace: "prompt_templates", syncId: "one", cursor: 3, version: 1, updatedAt: 1 }],
      });
    },
  });
  const result = await runE2eeSyncCycle({
    cloud,
    key: key.key,
    vaultMeta,
    state: createEmptyLocalSyncState(),
    accessToken: "token",
    accountId: "u",
    collectLocalRecords: () => [
      { namespace: "prompt_templates", syncId: "one", payload: { v: 1 }, deletedAt: null, updatedAt: 1 },
    ],
    applyRemoteRecord: () => {},
    applyRemoteTombstone: () => {},
  });
  expect(result.pushed).toBe(1);
  expect(result.state.cursor).toBe(1);
});

it("keeps generation conflicts separate from record conflicts", async () => {
  const cloud = createCloudClient({
    fetch: async () => Response.json({ error: { code: "vault_changed" } }, { status: 409 }),
  });
  await expect(cloud.pushSync("token", [], undefined, 1)).rejects.toMatchObject({ code: "vault_changed" });
});

it("stops a stale device from repopulating a cleared vault with the same key", async () => {
  const salt = generateSyncSalt();
  const key = await deriveSyncKeyMaterial("test passphrase", salt, 100000);
  const vaultMeta = {
    kdfSalt: salt,
    kdfIterations: 100000,
    keyCheck: key.keyCheck,
    vaultVersion: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  const fetch = vi.fn(async () =>
    Response.json({ vault: { ...vaultMeta, vaultVersion: 2 }, records: [], cursor: 0, hasMore: false }),
  );
  const collectLocalRecords = vi.fn(() => []);
  await expect(
    runE2eeSyncCycle({
      cloud: createCloudClient({ fetch }),
      key: key.key,
      vaultMeta,
      state: createEmptyLocalSyncState(),
      accessToken: "token",
      accountId: "u",
      collectLocalRecords,
      applyRemoteRecord: () => {},
      applyRemoteTombstone: () => {},
    }),
  ).rejects.toThrow(/unlock/);
  expect(collectLocalRecords).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("does not reuse a different login after a refresh conflict", async () => {
  const initial = sessionFixture();
  const cloud = createCloudClient({
    fetch: async () => {
      saveStoredCloudSession({ ...initial, sessionId: "another", refreshToken: "w".repeat(32) });
      return Response.json({ error: { code: "refresh_in_progress" } }, { status: 409 });
    },
  });
  await expect(cloud.refreshSession(initial.refreshToken)).rejects.toMatchObject({ code: "session_changed" });
});

it("merges local templates changed since the previous pull before applying the other writer", async () => {
  const salt = generateSyncSalt();
  const key = await deriveSyncKeyMaterial("test passphrase", salt, 100000);
  const vaultMeta = {
    kdfSalt: salt,
    kdfIterations: 100000,
    keyCheck: key.keyCheck,
    vaultVersion: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  const encrypted = await encryptSyncPayload(key.key, "u", "prompt_templates", "one", 2, {
    remote: true,
    updatedAt: 1,
  });
  const remote = {
    ...encrypted,
    syncId: "one",
    namespace: "prompt_templates",
    version: 2,
    cursor: 2,
    updatedAt: 1,
    deletedAt: null,
    sizeBytes: encrypted.ciphertext.length,
  };
  const cloud = createCloudClient({
    fetch: async (_url, init) => {
      if (init?.method === "GET")
        return Response.json({ vault: vaultMeta, records: [remote], cursor: 2, hasMore: false });
      const base = JSON.parse(String(init?.body)).items[0].baseVersion;
      if (base === 1)
        return Response.json(
          { cursor: 2, conflicts: [{ namespace: "prompt_templates", syncId: "one", remote }], accepted: [] },
          { status: 409 },
        );
      expect(base).toBe(2);
      return Response.json({
        cursor: 3,
        conflicts: [],
        accepted: [{ namespace: "prompt_templates", syncId: "one", cursor: 3, version: 3, updatedAt: 1 }],
      });
    },
  });
  const state = {
    ...createEmptyLocalSyncState(),
    vaultVersion: 1,
    cursor: 1,
    versions: { "prompt_templates:one": 1 },
    digests: { "prompt_templates:one": "prior" },
  };
  const applyRemoteRecord = vi.fn();
  const result = await runE2eeSyncCycle({
    cloud,
    key: key.key,
    vaultMeta,
    state,
    accessToken: "token",
    accountId: "u",
    collectLocalRecords: () => [
      {
        namespace: "prompt_templates",
        syncId: "one",
        payload: { local: true, updatedAt: 2 },
        deletedAt: null,
        updatedAt: 2,
      },
    ],
    applyRemoteRecord,
    applyRemoteTombstone: () => {},
  });
  expect(result.mergedConflicts).toBe(1);
  expect(applyRemoteRecord).toHaveBeenCalledTimes(1);
  expect(applyRemoteRecord.mock.calls[0]?.[2]).toMatchObject({ local: true, remote: true });
});

it("asks for a fresh login when the winning refresh response is lost without replaying the old token", async () => {
  const initial = sessionFixture();
  const fetch = vi.fn(async () => Response.json({ error: { code: "refresh_in_progress" } }, { status: 409 }));
  vi.useFakeTimers();
  try {
    const result = createCloudClient({ fetch }).refreshSession(initial.refreshToken);
    const rejected = expect(result).rejects.toMatchObject({ status: 401, code: "refresh_unavailable" });
    await vi.runAllTimersAsync();
    await rejected;
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
