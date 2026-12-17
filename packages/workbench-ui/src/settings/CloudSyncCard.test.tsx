// @vitest-environment happy-dom
import {
  createCloudClient,
  createHostStore,
  deriveSyncKeyMaterial,
  generateSyncSalt,
  type HostState,
  type HostStore,
  loadLocalSyncState,
  loadStoredCloudSession,
  saveLocalSyncState,
  saveStoredCloudSession,
  saveStoredSyncKey,
} from "@ramulus/client";
import {
  ALL_CLOUD_SYNC_NAMESPACES,
  CLOUD_SYNC_CIPHERTEXT_RE,
  CLOUD_SYNC_ID_RE,
  CLOUD_SYNC_IV_RE,
  CLOUD_SYNC_MAX_BATCH_BYTES,
  CLOUD_SYNC_MAX_ITEM_BYTES,
  CLOUD_SYNC_MAX_PUSH_ITEMS,
  type CloudSessionTokens,
  type CloudSyncEnvelope,
  type CloudSyncNamespace,
  type CloudSyncVaultMeta,
  type CompanionSummary,
  type LibraryEntry,
  type Workspace,
} from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { ensureFreshCloudSession, isCloudE2eePreferencesActive } from "../model/use-cloud-account.ts";
import {
  clearPortableSyncSnapshot,
  readPortableSyncSnapshot,
  runWorkbenchCloudE2eeSync,
} from "../model/use-cloud-e2ee-sync.ts";
import { webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { CloudSyncCard } from "./CloudSyncCard.tsx";

const TEST_USER_ID = "u_sync_alice";
const MULTIHOST_USER_ID = "u_sync_multihost";
const ALLOWED_SYNC_NAMESPACES = new Set<string>(ALL_CLOUD_SYNC_NAMESPACES);

function validateCloudSyncPushItems(
  items: Array<{
    namespace: CloudSyncNamespace;
    syncId: string;
    baseVersion: number;
    ciphertext: string;
    iv: string;
    deletedAt: number | null;
  }>,
): Response | null {
  if (!Array.isArray(items) || items.length === 0 || items.length > CLOUD_SYNC_MAX_PUSH_ITEMS) {
    return new Response(
      JSON.stringify({ error: { code: "invalid_request", message: "items must contain 1..50 records" } }),
      { status: 400 },
    );
  }
  let batchBytes = 0;
  for (const item of items) {
    const validDeletedAt =
      item.deletedAt === null ||
      item.deletedAt === undefined ||
      (typeof item.deletedAt === "number" && Number.isFinite(item.deletedAt) && item.deletedAt > 0);
    if (
      !ALLOWED_SYNC_NAMESPACES.has(item.namespace) ||
      typeof item.syncId !== "string" ||
      !CLOUD_SYNC_ID_RE.test(item.syncId) ||
      typeof item.baseVersion !== "number" ||
      Math.trunc(item.baseVersion) < 0 ||
      typeof item.ciphertext !== "string" ||
      !CLOUD_SYNC_CIPHERTEXT_RE.test(item.ciphertext) ||
      typeof item.iv !== "string" ||
      !CLOUD_SYNC_IV_RE.test(item.iv) ||
      !validDeletedAt
    ) {
      return new Response(
        JSON.stringify({ error: { code: "invalid_item", message: "Sync item fields are malformed" } }),
        { status: 400 },
      );
    }
    if (item.ciphertext.length > CLOUD_SYNC_MAX_ITEM_BYTES) {
      return new Response(
        JSON.stringify({ error: { code: "item_too_large", message: "Single sync item exceeds 256 KiB limit" } }),
        { status: 413 },
      );
    }
    batchBytes += item.ciphertext.length;
    if (batchBytes > CLOUD_SYNC_MAX_BATCH_BYTES) {
      return new Response(
        JSON.stringify({ error: { code: "batch_too_large", message: "Sync batch exceeds 512 KiB limit" } }),
        { status: 413 },
      );
    }
  }
  return null;
}

beforeEach(() => {
  // The tested account client is injected. Background hooks must stay offline.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
});

afterEach(() => {
  cleanup();
  saveStoredCloudSession(null);
  saveStoredSyncKey(TEST_USER_ID, null);
  saveLocalSyncState(TEST_USER_ID, null);
  saveLocalSyncState(TEST_USER_ID, null, { distribution: "nightly" });
  saveStoredSyncKey(TEST_USER_ID, null, { distribution: "nightly" });
  saveStoredSyncKey(MULTIHOST_USER_ID, null);
  saveLocalSyncState(MULTIHOST_USER_ID, null);
  saveLocalSyncState(MULTIHOST_USER_ID, null, { distribution: "nightly" });
  clearPortableSyncSnapshot();
  vi.restoreAllMocks();
});

const testI18n = createI18n("en");

function makeSession(userId = TEST_USER_ID): CloudSessionTokens {
  const now = Date.now();
  return {
    accessToken: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.sync_access.sig",
    refreshToken: "rmr_sync_refresh_1234567890",
    expiresAt: now + 900_000,
    user: {
      id: userId,
      email: "alice@ramulus.dev",
      emailVerified: true,
      displayName: "Alice",
      avatarUrl: null,
      plan: "pro",
      createdAt: now,
    },
    entitlements: {
      accountId: userId,
      plan: "pro",
      relayTier: "pro",
      relayDailyFrameLimit: 1_000_000,
      maxOnlineHosts: 10,
      computerLiveRelay: true,
      largeMediaRelay: true,
      cloudSync: true,
      issuedAt: now,
      expiresAt: now + 86_400_000,
      offlineGraceMs: 7 * 86_400_000,
    },
    entitlementsJwt: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.sync_ent.sig",
  };
}

function Harness({ children, nightly = false }: { children: React.ReactNode; nightly?: boolean }) {
  const rawClient = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(rawClient, { reconnectDelayMs: 10 });
  const ui = createUiStore(null);

  useEffect(() => {
    store.start();
    return () => {
      store.stop();
      rawClient.dispose();
    };
  }, [rawClient, store]);

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform: nightly ? ({ ...webPlatform(), distribution: "nightly" } as ShellApi["platform"]) : webPlatform(),
      dests: { workbench: workbenchDest() } as ShellApi["dests"],
      t: (k, values) => translate(testI18n, k, values),
      actions: createWorkbenchActions,
    });
    return (
      <ShellContext.Provider value={api}>
        <div className="set-stage">{children}</div>
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  return (
    <I18nProvider i18n={testI18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
}

describe("CloudSyncCard (Zero-Knowledge E2EE Sync UI)", () => {
  it("shows calm signed-out guidance and opens direct sign-in dialog when no Ramulus Account session exists", () => {
    render(
      <Harness>
        <CloudSyncCard />
      </Harness>,
    );
    expect(screen.getByText("Cloud E2EE Sync")).toBeTruthy();
    expect(screen.getByText("Sign in to enable cross-Host E2EE sync")).toBeTruthy();
    const signInBtn = screen.getByRole("button", { name: "Sign in to Ramulus Account" });
    expect(signInBtn).toBeTruthy();
    fireEvent.click(signInBtn);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("initializes an E2EE Sync Vault with Recovery Key, pushes encrypted ciphertext, locks, and unlocks cleanly", async () => {
    saveStoredCloudSession(makeSession());
    let vault: CloudSyncVaultMeta | null = null;
    let cursor = 0;
    const records = new Map<string, CloudSyncEnvelope>();

    const cloudClient = createCloudClient({
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === "/v1/sync/vault" && (!init?.method || init.method === "GET")) {
          const counts: Record<string, number> = {};
          for (const rec of records.values()) counts[rec.namespace] = (counts[rec.namespace] ?? 0) + 1;
          return new Response(
            JSON.stringify({ configured: Boolean(vault), vault, lastCursor: cursor, recordCounts: counts }),
            { status: 200 },
          );
        }
        if (url.pathname === "/v1/sync/vault" && init?.method === "PUT") {
          const body = JSON.parse(String(init.body ?? "{}")) as {
            kdfSalt: string;
            kdfIterations: number;
            keyCheck: string;
          };
          const now = Date.now();
          vault = {
            kdfSalt: body.kdfSalt,
            kdfIterations: body.kdfIterations,
            keyCheck: body.keyCheck,
            vaultVersion: 1,
            createdAt: now,
            updatedAt: now,
          };
          return new Response(JSON.stringify({ configured: true, vault, lastCursor: 0, recordCounts: {} }), {
            status: 200,
          });
        }
        if (url.pathname === "/v1/sync/pull") {
          return new Response(JSON.stringify({ cursor, hasMore: false, records: [...records.values()] }), {
            status: 200,
          });
        }
        if (url.pathname === "/v1/sync/push") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            items: Array<{
              namespace: CloudSyncNamespace;
              syncId: string;
              baseVersion: number;
              ciphertext: string;
              iv: string;
              deletedAt: number | null;
            }>;
          };
          const invalidRes = validateCloudSyncPushItems(body.items);
          if (invalidRes) return invalidRes;
          const accepted = body.items.map((item) => {
            cursor += 1;
            const env: CloudSyncEnvelope = {
              namespace: item.namespace,
              syncId: item.syncId,
              cursor,
              version: item.baseVersion + 1,
              ciphertext: item.ciphertext,
              iv: item.iv,
              deletedAt: item.deletedAt,
              updatedAt: Date.now(),
              sizeBytes: item.ciphertext.length,
            };
            records.set(`${item.namespace}:${item.syncId}`, env);
            return {
              namespace: item.namespace,
              syncId: item.syncId,
              version: env.version,
              cursor,
              updatedAt: env.updatedAt,
            };
          });
          return new Response(JSON.stringify({ cursor, accepted, conflicts: [] }), { status: 200 });
        }
        if (url.pathname === "/v1/hosts") {
          return new Response(JSON.stringify({ hosts: [] }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      },
    });

    render(
      <Harness>
        <CloudSyncCard cloudClient={cloudClient} kdfIterationsOverride={100_000} />
      </Harness>,
    );

    // Setup view shows Recovery Key + requires acknowledgement checkbox before enabling
    const codeEl = await screen.findByText(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){5}$/);
    const recoveryKey = codeEl.textContent ?? "";
    const enableBtn = screen.getByText("Enable E2EE Sync").closest("button") as HTMLButtonElement;
    expect(enableBtn.disabled).toBe(true);

    fireEvent.click(screen.getByLabelText("I have saved my Recovery Key safely"));
    expect(enableBtn.disabled).toBe(false);
    fireEvent.click(enableBtn);

    // Transitions to Unlocked & Active state and pushes encrypted preferences
    await waitFor(() => {
      expect(screen.getByText("Encrypted & Active")).toBeTruthy();
      expect(screen.getByText("Preferences & themes")).toBeTruthy();
      expect(records.size).toBeGreaterThanOrEqual(1);
    });
    const firstCiphertext = [...records.values()][0]?.ciphertext ?? "";
    expect(firstCiphertext.length).toBeGreaterThan(20);
    expect(firstCiphertext).not.toContain("ramulus");

    // Wait for initial sync + refreshVaultStatus() to finish so `busy` clears
    const lockBtn = screen.getByText("Lock on this device").closest("button") as HTMLButtonElement;
    await waitFor(() => {
      expect(lockBtn.disabled).toBe(false);
    });

    // Lock on this device -> rejects wrong passphrase, accepts real Recovery Key!
    fireEvent.click(lockBtn);
    const unlockInput = await screen.findByPlaceholderText("Passphrase or XXXX-XXXX-…");
    fireEvent.change(unlockInput, { target: { value: "wrong-password-123" } });
    const unlockBtn = screen.getByText("Unlock & sync").closest("button") as HTMLButtonElement;
    expect(unlockBtn.disabled).toBe(false);
    fireEvent.click(unlockBtn);

    await waitFor(() => {
      expect(screen.getByText("Passphrase or Recovery Key does not match your cloud vault")).toBeTruthy();
    });

    fireEvent.change(unlockInput, { target: { value: recoveryKey } });
    await waitFor(() => {
      expect((screen.getByText("Unlock & sync").closest("button") as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByText("Unlock & sync").closest("button") as HTMLButtonElement);

    await waitFor(() => {
      expect(screen.getByText("Encrypted & Active")).toBeTruthy();
      expect((screen.getByText("Lock on this device").closest("button") as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it("requires Nightly category opt-in, pulls selected records, and never pushes before separate authorization", async () => {
    saveStoredCloudSession(makeSession());
    const salt = generateSyncSalt();
    const derived = await deriveSyncKeyMaterial("nightly-pull-passphrase", salt, 100_000);
    const now = Date.now();
    const vault: CloudSyncVaultMeta = {
      kdfSalt: salt,
      kdfIterations: 100_000,
      keyCheck: derived.keyCheck,
      vaultVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    saveStoredSyncKey(
      TEST_USER_ID,
      {
        rawKeyB64: derived.rawKeyB64,
        kdfSalt: salt,
        kdfIterations: 100_000,
        keyCheck: derived.keyCheck,
        vaultVersion: 1,
        unlockedAt: now,
      },
      { distribution: "nightly" },
    );

    const pulledNamespaces: string[] = [];
    let pushRequests = 0;
    const nightlyCloud = createCloudClient({
      distribution: "nightly",
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === "/v1/nightly/sync/vault" && (!init?.method || init.method === "GET")) {
          return new Response(JSON.stringify({ configured: true, vault, lastCursor: 0, recordCounts: {} }), {
            status: 200,
          });
        }
        if (url.pathname === "/v1/nightly/sync/pull") {
          const namespace = url.searchParams.get("namespace");
          if (namespace) pulledNamespaces.push(namespace);
          return new Response(JSON.stringify({ cursor: 0, hasMore: false, records: [], vault }), { status: 200 });
        }
        if (url.pathname === "/v1/nightly/sync/push") {
          pushRequests += 1;
          return new Response(JSON.stringify({ cursor: 0, accepted: [], conflicts: [] }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      },
    });

    render(
      <Harness nightly>
        <CloudSyncCard cloudClient={nightlyCloud} kdfIterationsOverride={100_000} />
      </Harness>,
    );

    await screen.findByRole("button", { name: "Pull selected categories" });
    await waitFor(() => expect(screen.getByText("Paused")).toBeTruthy());
    const preferencesSwitch = screen.getByRole("switch", { name: "Preferences & themes" });
    expect(preferencesSwitch.getAttribute("aria-checked")).toBe("false");
    expect(pulledNamespaces).toEqual([]);
    expect(pushRequests).toBe(0);

    fireEvent.click(preferencesSwitch);
    expect(preferencesSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Pull selected categories" }));
    const confirmDialog = await screen.findByRole("dialog");
    expect(
      within(confirmDialog).getByText(
        "Nightly will pull 1 selected category from the encrypted Nightly vault. Nothing will be uploaded.",
      ),
    ).toBeTruthy();
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Pull selected categories" }));

    await waitFor(() => expect(pulledNamespaces).toEqual(["preferences"]));
    await waitFor(() => expect(screen.getByText("Pull-only")).toBeTruthy());
    expect(pushRequests).toBe(0);
    expect(screen.queryByRole("button", { name: "Wipe cloud sync" })).toBeNull();
    expect(screen.getByRole("button", { name: "Clear Nightly vault" })).toBeTruthy();
    const uploads = await screen.findByRole("button", { name: "Allow uploads" });
    await waitFor(() => expect(uploads.hasAttribute("disabled")).toBe(false));
    fireEvent.click(uploads);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Allow uploads" }));
    await waitFor(() => expect(pushRequests).toBe(1));
    const pause = await screen.findByRole("button", { name: "Pause sync" });
    await waitFor(() => expect(pause.hasAttribute("disabled")).toBe(false));
    fireEvent.click(pause);
    expect(loadLocalSyncState(TEST_USER_ID, { distribution: "nightly" })).toMatchObject({
      syncEnabled: false,
      pushEnabled: false,
      enabledNamespaces: { preferences: true },
    });
    expect(await screen.findByText("Paused")).toBeTruthy();
  });

  it("accepts a refresh already stored by the SDK for a session without an ID", async () => {
    saveStoredCloudSession({ ...makeSession(), expiresAt: Date.now() });
    const client = createCloudClient();
    const rotated = { ...makeSession(), refreshToken: "rmr_rotated_for_local_test_only" };
    vi.spyOn(client, "refreshSession").mockImplementation(async () => {
      saveStoredCloudSession(rotated);
      return rotated;
    });
    expect((await ensureFreshCloudSession(client))?.user.id).toBe(TEST_USER_ID);
  });

  it("does not restore a previous account when session refresh completes late", async () => {
    saveStoredCloudSession({ ...makeSession(), expiresAt: Date.now() });
    const client = createCloudClient();
    vi.spyOn(client, "refreshSession").mockImplementation(async () => {
      saveStoredCloudSession(makeSession(MULTIHOST_USER_ID));
      return makeSession();
    });
    expect(await ensureFreshCloudSession(client)).toBeNull();
    expect(loadStoredCloudSession()?.user.id).toBe(MULTIHOST_USER_ID);
  });

  it("keeps portable snapshots separate by Nightly account and application", () => {
    const platform = { distribution: "nightly" } as const;
    saveStoredCloudSession(makeSession());
    const key = "ramulus.cloud.sync.portable.v1";
    localStorage.setItem(key, JSON.stringify({ host_aliases: { alpha: "original" } }));
    localStorage.setItem(
      `ramulus.cloud.sync.portable.v2:nightly:${TEST_USER_ID}`,
      JSON.stringify({ host_aliases: { alpha: "nightly" } }),
    );
    expect(readPortableSyncSnapshot(platform).host_aliases).toEqual({ alpha: "nightly" });
    saveStoredCloudSession(makeSession(MULTIHOST_USER_ID));
    expect(readPortableSyncSnapshot(platform).host_aliases).toEqual({});
    saveStoredCloudSession(makeSession());
    clearPortableSyncSnapshot(platform);
    expect(readPortableSyncSnapshot(platform).host_aliases).toEqual({});
    expect(readPortableSyncSnapshot().host_aliases).toEqual({ alpha: "original" });
  });

  it.each(["pause", "account", "lock", "categories", "unsupported"])(
    "stops a Nightly pull before any upload after a %s change",
    async (change) => {
      saveStoredCloudSession(makeSession());
      const salt = generateSyncSalt();
      const derived = await deriveSyncKeyMaterial("nightly-pause", salt, 100_000);
      saveStoredSyncKey(
        TEST_USER_ID,
        {
          rawKeyB64: derived.rawKeyB64,
          kdfSalt: salt,
          kdfIterations: 100_000,
          keyCheck: derived.keyCheck,
          vaultVersion: 1,
          unlockedAt: Date.now(),
        },
        { distribution: "nightly" },
      );
      const platform = { distribution: "nightly" } as const;
      const state = loadLocalSyncState(TEST_USER_ID, platform);
      state.enabledNamespaces.preferences = true;
      state.syncEnabled = true;
      state.pushEnabled = true;
      saveLocalSyncState(TEST_USER_ID, state, platform);
      const requests: string[] = [];
      const cloudClient = createCloudClient({
        distribution: "nightly",
        controlPlaneUrl: "https://api.ramulus.app",
        fetch: async (input) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          requests.push(url.pathname);
          if (change === "unsupported")
            return Response.json({ error: { code: "not_found", message: "Unsupported API" } }, { status: 404 });
          if (change === "pause")
            saveLocalSyncState(TEST_USER_ID, { ...state, syncEnabled: false, pushEnabled: false }, platform);
          if (change === "account") saveStoredCloudSession(makeSession(MULTIHOST_USER_ID));
          if (change === "lock") saveStoredSyncKey(TEST_USER_ID, null, platform);
          if (change === "categories")
            saveLocalSyncState(
              TEST_USER_ID,
              { ...state, enabledNamespaces: { ...state.enabledNamespaces, preferences: false } },
              platform,
            );
          return Response.json({ cursor: 7, hasMore: false, records: [] });
        },
      });
      const client = createFixtureClient({ latencyMs: 0, script: false });
      const host = createHostStore(client);
      try {
        await expect(
          runWorkbenchCloudE2eeSync(host, createUiStore(null), { platform, cloudClient, reconcileRoutes: false }),
        ).rejects.toMatchObject(change === "unsupported" ? { status: 404 } : { name: "AbortError" });
        expect(requests).toEqual(["/v1/nightly/sync/pull"]);
        expect(loadLocalSyncState(TEST_USER_ID, platform)).toMatchObject({
          syncEnabled: change !== "pause" && change !== "unsupported",
          pushEnabled: change !== "pause" && change !== "unsupported",
          cursor: 0,
        });
        expect(isCloudE2eePreferencesActive(true)).toBe(change === "lock");
      } finally {
        host.stop();
        client.dispose();
      }
    },
  );

  it("does not offer a shared vault reset on Nightly", async () => {
    saveStoredCloudSession(makeSession());
    const now = Date.now();
    const vault: CloudSyncVaultMeta = {
      kdfSalt: "nightly-vault-salt",
      kdfIterations: 100_000,
      keyCheck: "nightly-vault-check",
      vaultVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    const cloudClient = createCloudClient({
      distribution: "nightly",
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === "/v1/nightly/sync/vault") {
          return new Response(JSON.stringify({ configured: true, vault, lastCursor: 0, recordCounts: {} }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 404 });
      },
    });

    render(
      <Harness nightly>
        <CloudSyncCard cloudClient={cloudClient} />
      </Harness>,
    );

    await screen.findByText("Unlock E2EE Sync on this device");
    expect(screen.queryByRole("button", { name: "Forgot key? Reset vault" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reset Nightly vault" })).toBeTruthy();
  });

  it("syncs multi-Host HostDirectory-scoped workspaces, companions and canonical Library entries cleanly against strict cloud-api validation", async () => {
    saveStoredCloudSession(makeSession(MULTIHOST_USER_ID));
    const salt = generateSyncSalt();
    const derived = await deriveSyncKeyMaterial("multi-host-e2ee-passphrase", salt, 100_000);
    const now = Date.now();
    const vault: CloudSyncVaultMeta = {
      kdfSalt: salt,
      kdfIterations: 100_000,
      keyCheck: derived.keyCheck,
      vaultVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    saveStoredSyncKey(MULTIHOST_USER_ID, {
      rawKeyB64: derived.rawKeyB64,
      kdfSalt: salt,
      kdfIterations: 100_000,
      keyCheck: derived.keyCheck,
      vaultVersion: 1,
      unlockedAt: now,
    });

    const macHostId = "b735dbd3-c7e9-47ca-9c0a-eb82c66bb9fb";
    const tabletHostId = "a61538f2-4303-44f5-b4b4-57722162a1ec";
    const macSource = encodeURIComponent(JSON.stringify([macHostId, "2a62e1a5-e389-466c-85e1-62a8f23b252a", null]));
    const tabletSource = encodeURIComponent(
      JSON.stringify([tabletHostId, "1de851d2-4444-4444-8888-111122223333", "dg-remote-grant-1234567890abcdef"]),
    );

    // Seed pre-existing malformed portable cache key (from pre-fix version) to verify self-healing on load
    globalThis.localStorage.setItem(
      "ramulus.cloud.sync.portable.v1",
      JSON.stringify({
        library: {},
        companion_personas: {},
        prompt_templates: {},
        workspace_blueprints: { [`${macSource}~w-legacy`]: { id: "w-legacy", name: "legacy" } },
      }),
    );

    let cursor = 0;
    const records = new Map<string, CloudSyncEnvelope>();
    const strictCloud = createCloudClient({
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === "/v1/sync/pull") {
          const since = Number.parseInt(url.searchParams.get("since") ?? "0", 10);
          const list = [...records.values()].filter((r) => r.cursor > since).sort((a, b) => a.cursor - b.cursor);
          return new Response(JSON.stringify({ cursor, hasMore: false, records: list, vault }), { status: 200 });
        }
        if (url.pathname === "/v1/sync/push") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            items: Array<{
              namespace: CloudSyncNamespace;
              syncId: string;
              baseVersion: number;
              ciphertext: string;
              iv: string;
              deletedAt: number | null;
            }>;
          };
          const invalidRes = validateCloudSyncPushItems(body.items);
          if (invalidRes) return invalidRes;
          const accepted = body.items.map((item) => {
            cursor += 1;
            const env: CloudSyncEnvelope = {
              namespace: item.namespace,
              syncId: item.syncId,
              cursor,
              version: item.baseVersion + 1,
              ciphertext: item.ciphertext,
              iv: item.iv,
              deletedAt: item.deletedAt,
              updatedAt: Date.now(),
              sizeBytes: item.ciphertext.length,
            };
            records.set(`${item.namespace}:${item.syncId}`, env);
            return {
              namespace: item.namespace,
              syncId: item.syncId,
              version: env.version,
              cursor,
              updatedAt: env.updatedAt,
            };
          });
          return new Response(JSON.stringify({ cursor, accepted, conflicts: [] }), { status: 200 });
        }
        if (url.pathname === "/v1/hosts") {
          return new Response(JSON.stringify({ hosts: [] }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      },
    });

    const macLibraryEntry = {
      id: `${macSource}~lib-b2fq08kvptdj`,
      revision: 1,
      createdAt: 1000,
      updatedAt: 2000,
      note: "Connect SaaS apps",
      resource: {
        kind: "mcp",
        name: "composio",
        server: {
          transport: "http",
          url: "https://connect.composio.dev/mcp",
          bearerTokenEnv: null,
          headers: [{ name: "Authorization", value: "Bearer top-secret-token" }],
        },
      },
      targets: [],
    } as unknown as LibraryEntry;

    const tabletLibraryEntry = {
      id: `${tabletSource}~lib-tablet-skill`,
      revision: 1,
      createdAt: 1000,
      updatedAt: 2000,
      resource: {
        kind: "skill",
        name: "arm64-verify",
        description: "Verify on UserLAnd ARM64",
        text: "# ARM64 Verification",
      },
      targets: [],
    } as unknown as LibraryEntry;

    const localOnlyEntry = {
      id: `${macSource}~lib-local-only`,
      revision: 1,
      createdAt: 1000,
      localOnly: true,
      resource: { kind: "skill", name: "machine-secret", description: "Local", text: "never sync" },
      targets: [],
    } as unknown as LibraryEntry;

    let currentHostState: Partial<HostState> = {
      connection: "live",
      deferredSlicesHydrated: true,
      host: { id: macHostId, name: "This Mac", version: "0.0.1", kind: "local", status: "online" } as HostState["host"],
      hostSources: [
        {
          key: "local",
          reference: null,
          host: { id: macHostId, name: "This Mac", version: "0.0.1", kind: "local", status: "online" },
          name: "This Mac",
          local: true,
          enabled: true,
          connection: "live",
        } as unknown as NonNullable<HostState["hostSources"]>[number],
        {
          key: "remote-tablet",
          reference: null,
          host: { id: tabletHostId, name: "UserLAnd ARM64", version: "0.0.1", kind: "remote", status: "online" },
          name: "UserLAnd ARM64",
          alias: "Debian Tablet",
          local: false,
          enabled: true,
          connection: "live",
        } as unknown as NonNullable<HostState["hostSources"]>[number],
      ],
      workspaces: [
        {
          id: `${macSource}~w-0snv9naqtvip`,
          name: "ramulus",
          branch: "main",
          git: { github: { host: "github.com", owner: "ramulus-ai", repo: "ramulus" } },
        } as unknown as Workspace,
        {
          id: `${tabletSource}~w-tablet999999`,
          name: "ramulus-tablet",
          branch: "main",
        } as unknown as Workspace,
      ],
      schedules: [],
      library: [macLibraryEntry, tabletLibraryEntry, localOnlyEntry],
      allCompanions: [
        {
          companionId: `${macSource}~companion-mochi`,
          name: "Mochi",
          slug: "mochi",
          isPrimary: true,
          appearance: { palette: "sage" },
          updatedAt: 3000,
        } as unknown as CompanionSummary,
      ],
    };

    const fakeHostStore = {
      getState: () => currentHostState as HostState,
    } as unknown as HostStore;
    const ui = createUiStore(null);

    const res1 = await runWorkbenchCloudE2eeSync(fakeHostStore, ui, {
      platform: webPlatform(),
      cloudClient: strictCloud,
      reconcileRoutes: false,
    });
    expect(res1).toBeTruthy();
    expect([...records.keys()].sort()).toEqual(
      [
        "preferences:global",
        "host_aliases:aliases",
        `library:${macHostId}:lib-b2fq08kvptdj`,
        `library:${tabletHostId}:lib-tablet-skill`,
        `companion_personas:${macHostId}:companion-mochi`,
        `workspace_blueprints:${macHostId}:w-0snv9naqtvip`,
        `workspace_blueprints:${tabletHostId}:w-tablet999999`,
      ].sort(),
    );
    expect(res1!.pushed).toBe(7);

    // Every persisted portable snapshot key is valid against CLOUD_SYNC_ID_RE (no raw `%` / `~`)
    const snap = readPortableSyncSnapshot();
    for (const key of [
      ...Object.keys(snap.workspace_blueprints),
      ...Object.keys(snap.library),
      ...Object.keys(snap.companion_personas),
    ]) {
      expect(CLOUD_SYNC_ID_RE.test(key)).toBe(true);
    }
    expect(JSON.stringify(snap.library)).not.toContain("top-secret-token");

    // Cycle 2: UserLAnd tablet goes offline AND user deletes macLibraryEntry on Mac:
    // -> macLibraryEntry MUST be tombstoned, while offline tabletLibraryEntry MUST NOT be tombstoned!
    currentHostState = {
      ...currentHostState,
      hostSources: [
        currentHostState.hostSources![0]!,
        { ...currentHostState.hostSources![1]!, connection: "reconnecting" },
      ],
      library: [],
    };
    const res2 = await runWorkbenchCloudE2eeSync(fakeHostStore, ui, {
      platform: webPlatform(),
      cloudClient: strictCloud,
      reconcileRoutes: false,
    });
    expect(res2).toBeTruthy();
    expect(records.get(`library:${macHostId}:lib-b2fq08kvptdj`)?.deletedAt).not.toBeNull();
    expect(records.get(`library:${tabletHostId}:lib-tablet-skill`)?.deletedAt).toBeNull();
  });
});
