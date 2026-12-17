import {
  ALL_CLOUD_SYNC_NAMESPACES,
  CLOUD_SYNC_CIPHERTEXT_RE,
  CLOUD_SYNC_ID_RE,
  CLOUD_SYNC_IV_RE,
  CLOUD_SYNC_MAX_BATCH_BYTES,
  CLOUD_SYNC_MAX_ITEM_BYTES,
  CLOUD_SYNC_MAX_PUSH_ITEMS,
  type CloudSyncEnvelope,
  type CloudSyncNamespace,
  CloudSyncPullResponse,
} from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { createCloudClient } from "./cloud-client.ts";
import {
  buildEmergencyKitHtml,
  createEmptyLocalSyncState,
  createHandoffKeyPair,
  decryptShareSnapshot,
  decryptSyncPayload,
  deriveSyncKeyMaterial,
  encryptShareSnapshot,
  encryptSyncPayload,
  extractPortableCompanionPersona,
  extractPortableLibraryRecord,
  extractPortableWorkspaceBlueprint,
  generateSyncRecoveryKey,
  generateSyncSalt,
  loadLocalSyncState,
  normalizeCloudSyncId,
  openSealedSyncKeyHandoff,
  parseCloudSyncEntityId,
  runE2eeSyncCycle,
  saveLocalSyncState,
  sealSyncKeyForHandoff,
} from "./e2ee-sync.ts";

const ALLOWED_NAMESPACES = new Set<string>(ALL_CLOUD_SYNC_NAMESPACES);

function createInMemorySyncServer() {
  let lastCursor = 0;
  let pushRequestCount = 0;
  const pullNamespaces: Array<string | null> = [];
  const records = new Map<string, CloudSyncEnvelope>();

  const cloud = createCloudClient({
    controlPlaneUrl: "https://api.ramulus.app",
    fetch: async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === "/v1/sync/pull") {
        const since = Number.parseInt(url.searchParams.get("since") ?? "0", 10);
        const namespace = url.searchParams.get("namespace");
        pullNamespaces.push(namespace);
        const list = [...records.values()]
          .filter((r) => r.cursor > since && (!namespace || r.namespace === namespace))
          .sort((a, b) => a.cursor - b.cursor);
        return new Response(
          JSON.stringify({
            cursor: list.length > 0 ? (list[list.length - 1]?.cursor ?? lastCursor) : lastCursor,
            hasMore: false,
            records: list,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/v1/sync/push") {
        pushRequestCount += 1;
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
        if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > CLOUD_SYNC_MAX_PUSH_ITEMS) {
          return new Response(
            JSON.stringify({ error: { code: "invalid_request", message: "items must contain 1..50 records" } }),
            { status: 400 },
          );
        }
        // Mirror production cloud-api strict validation verbatim!
        let batchBytes = 0;
        for (const item of body.items) {
          const validDeletedAt =
            item.deletedAt === null ||
            item.deletedAt === undefined ||
            (typeof item.deletedAt === "number" && Number.isFinite(item.deletedAt) && item.deletedAt > 0);
          if (
            !ALLOWED_NAMESPACES.has(item.namespace) ||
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
          if (batchBytes > CLOUD_SYNC_BATCH_BYTES_STRICT) {
            return new Response(
              JSON.stringify({ error: { code: "batch_too_large", message: "Sync batch exceeds 512 KiB limit" } }),
              { status: 413 },
            );
          }
        }
        const accepted: Array<{
          namespace: CloudSyncNamespace;
          syncId: string;
          version: number;
          cursor: number;
          updatedAt: number;
        }> = [];
        const conflicts: Array<{ namespace: CloudSyncNamespace; syncId: string; remote: CloudSyncEnvelope }> = [];
        const now = Date.now();
        for (const item of body.items) {
          const key = `${item.namespace}:${item.syncId}`;
          const existing = records.get(key);
          const curVer = existing?.version ?? 0;
          if (existing && item.baseVersion !== curVer) {
            conflicts.push({ namespace: item.namespace, syncId: item.syncId, remote: existing });
            continue;
          }
          lastCursor += 1;
          const nextVer = curVer + 1;
          const saved: CloudSyncEnvelope = {
            namespace: item.namespace,
            syncId: item.syncId,
            cursor: lastCursor,
            version: nextVer,
            ciphertext: item.ciphertext,
            iv: item.iv,
            deletedAt: item.deletedAt,
            updatedAt: now,
            sizeBytes: item.ciphertext.length,
          };
          records.set(key, saved);
          accepted.push({
            namespace: item.namespace,
            syncId: item.syncId,
            version: nextVer,
            cursor: lastCursor,
            updatedAt: now,
          });
        }
        return new Response(JSON.stringify({ cursor: lastCursor, accepted, conflicts }), {
          status: conflicts.length > 0 && accepted.length === 0 ? 409 : 200,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  return {
    cloud,
    records,
    getPushRequestCount: () => pushRequestCount,
    getPullNamespaces: () => [...pullNamespaces],
  };
}

const CLOUD_SYNC_BATCH_BYTES_STRICT = CLOUD_SYNC_MAX_BATCH_BYTES;

describe("Layer 2 Zero-Knowledge E2EE Sync Engine", () => {
  it("derives PBKDF2-SHA256 keys, verifies keyCheck, encrypts with strict AAD, and rejects wrong keys or tampering", async () => {
    const recovery = generateSyncRecoveryKey();
    expect(recovery).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){5}$/);
    const salt = generateSyncSalt();
    const k1 = await deriveSyncKeyMaterial(recovery, salt, 100_000);
    const k1Again = await deriveSyncKeyMaterial(recovery, salt, 100_000);
    const kWrong = await deriveSyncKeyMaterial("wrong-passphrase-123", salt, 100_000);

    expect(k1.keyCheck).toBe(k1Again.keyCheck);
    expect(k1.keyCheck).not.toBe(kWrong.keyCheck);

    const enc = await encryptSyncPayload(k1.key, "u_alice", "preferences", "global", 1, {
      theme: "ramulus",
      zoom: 1.1,
    });
    // Ciphertext must never leak plaintext
    expect(enc.ciphertext).not.toContain("ramulus");

    const ok = await decryptSyncPayload<{ theme: string; zoom: number }>(k1.key, "u_alice", {
      namespace: "preferences",
      syncId: "global",
      version: 1,
      ciphertext: enc.ciphertext,
      iv: enc.iv,
    });
    expect(ok).toEqual({ ok: true, value: { theme: "ramulus", zoom: 1.1 } });

    // Wrong key rejected
    const badKey = await decryptSyncPayload(kWrong.key, "u_alice", {
      namespace: "preferences",
      syncId: "global",
      version: 1,
      ciphertext: enc.ciphertext,
      iv: enc.iv,
    });
    expect(badKey.ok).toBe(false);

    // Cross-namespace / version replay (AAD mismatch) rejected
    const badAad = await decryptSyncPayload(k1.key, "u_alice", {
      namespace: "library",
      syncId: "global",
      version: 1,
      ciphertext: enc.ciphertext,
      iv: enc.iv,
    });
    expect(badAad.ok).toBe(false);
  });

  it("syncs bidirectionally across 2 devices, resolves CAS 409 conflicts, and enforces Tombstone deletions without resurrection", async () => {
    const { cloud, records } = createInMemorySyncServer();
    const salt = generateSyncSalt();
    const derived = await deriveSyncKeyMaterial("my-strong-sync-passphrase", salt, 100_000);
    const vaultMeta = {
      kdfSalt: salt,
      kdfIterations: 100_000,
      keyCheck: derived.keyCheck,
      vaultVersion: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const devAStore = new Map<string, Record<string, unknown>>();
    const devBStore = new Map<string, Record<string, unknown>>();
    let stateA = createEmptyLocalSyncState();
    let stateB = createEmptyLocalSyncState();

    // Device A creates preferences & a portable skill
    devAStore.set("preferences:global", { theme: "ramulus", fontSize: 15, updatedAt: 1000 });
    devAStore.set("library:skill-review", { id: "skill-review", kind: "skill", name: "Code Review", updatedAt: 1000 });

    const r1 = await runE2eeSyncCycle({
      cloud,
      accessToken: "tok",
      accountId: "u_alice",
      key: derived.key,
      vaultMeta,
      state: stateA,
      collectLocalRecords: () => [
        {
          namespace: "preferences",
          syncId: "global",
          payload: devAStore.get("preferences:global") ?? null,
          deletedAt: null,
          updatedAt: 1000,
        },
        {
          namespace: "library",
          syncId: "skill-review",
          payload: devAStore.get("library:skill-review") ?? null,
          deletedAt: null,
          updatedAt: 1000,
        },
      ],
      applyRemoteRecord: (ns, id, p) => {
        devAStore.set(`${ns}:${id}`, p);
      },
      applyRemoteTombstone: (ns, id) => {
        devAStore.delete(`${ns}:${id}`);
      },
    });
    stateA = r1.state;
    expect(r1.pushed).toBe(2);
    expect(records.size).toBe(2);

    // Device B (offline edit on same preferences key WITHOUT pulling first -> triggers real CAS 409!)
    devBStore.set("preferences:global", { theme: "rose", compact: true, updatedAt: 2000 });
    const r2 = await runE2eeSyncCycle({
      cloud,
      accessToken: "tok",
      accountId: "u_alice",
      key: derived.key,
      vaultMeta,
      state: { ...stateB, vaultVersion: 1, cursor: 999 }, // Simulate stale cursor skipping pull to force genuine CAS 409 push!
      collectLocalRecords: () => [
        {
          namespace: "preferences",
          syncId: "global",
          payload: devBStore.get("preferences:global") ?? null,
          deletedAt: null,
          updatedAt: 2000,
        },
      ],
      applyRemoteRecord: (ns, id, p) => {
        devBStore.set(`${ns}:${id}`, p);
      },
      applyRemoteTombstone: (ns, id) => {
        devBStore.delete(`${ns}:${id}`);
      },
    });
    stateB = r2.state;
    expect(r2.mergedConflicts).toBe(1);
    // Merged object preserves Device A's fontSize AND Device B's newer theme + compact!
    expect(devBStore.get("preferences:global")).toEqual({
      theme: "rose",
      fontSize: 15,
      compact: true,
      updatedAt: 2000,
    });

    // Device A deletes `library:skill-review` via tombstone
    devAStore.delete("library:skill-review");
    const r3 = await runE2eeSyncCycle({
      cloud,
      accessToken: "tok",
      accountId: "u_alice",
      key: derived.key,
      vaultMeta,
      state: stateA,
      collectLocalRecords: () => [
        { namespace: "library", syncId: "skill-review", payload: null, deletedAt: 3000, updatedAt: 3000 },
      ],
      applyRemoteRecord: (ns, id, p) => {
        devAStore.set(`${ns}:${id}`, p);
      },
      applyRemoteTombstone: (ns, id) => {
        devAStore.delete(`${ns}:${id}`);
      },
    });
    stateA = r3.state;
    expect(r3.pulled).toBe(1); // Pulled merged preferences from B!
    expect(devAStore.get("preferences:global")).toEqual({
      theme: "rose",
      fontSize: 15,
      compact: true,
      updatedAt: 2000,
    });

    // Device B (still holding stale older skill-review locally at updatedAt=1000) syncs -> tombstone deletes it, NO resurrection!
    devBStore.set("library:skill-review", { id: "skill-review", kind: "skill", name: "Code Review", updatedAt: 1000 });
    const r4 = await runE2eeSyncCycle({
      cloud,
      accessToken: "tok",
      accountId: "u_alice",
      key: derived.key,
      vaultMeta,
      state: { ...stateB, cursor: 0 },
      collectLocalRecords: () =>
        devBStore.has("library:skill-review")
          ? [
              {
                namespace: "library",
                syncId: "skill-review",
                payload: devBStore.get("library:skill-review") ?? null,
                deletedAt: null,
                updatedAt: 1000,
              },
            ]
          : [],
      applyRemoteRecord: (ns, id, p) => {
        devBStore.set(`${ns}:${id}`, p);
      },
      applyRemoteTombstone: (ns, id) => {
        devBStore.delete(`${ns}:${id}`);
      },
    });
    expect(devBStore.has("library:skill-review")).toBe(false);
    expect(r4.pushed).toBe(0);
  });

  it("pulls only enabled Nightly categories and keeps the first exchange read-only", async () => {
    const server = createInMemorySyncServer();
    const salt = generateSyncSalt();
    const derived = await deriveSyncKeyMaterial("nightly-pull-passphrase", salt, 100_000);
    const vaultMeta = {
      kdfSalt: salt,
      kdfIterations: 100_000,
      keyCheck: derived.keyCheck,
      vaultVersion: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const localRecords = ["preferences", "library"] as const;
    await runE2eeSyncCycle({
      cloud: server.cloud,
      accessToken: "tok",
      accountId: "u_alice",
      key: derived.key,
      vaultMeta,
      state: createEmptyLocalSyncState(),
      collectLocalRecords: () =>
        localRecords.map((namespace) => ({
          namespace,
          syncId: namespace === "preferences" ? "global" : "skill-one",
          payload: { value: namespace },
          deletedAt: null,
          updatedAt: 1000,
        })),
      applyRemoteRecord: () => {},
      applyRemoteTombstone: () => {},
    });

    const nightly = createEmptyLocalSyncState({ distribution: "nightly" });
    nightly.enabledNamespaces.preferences = true;
    const pushRequestsBeforePull = server.getPushRequestCount();
    const applied: string[] = [];
    const result = await runE2eeSyncCycle({
      cloud: server.cloud,
      accessToken: "tok",
      accountId: "u_alice",
      key: derived.key,
      vaultMeta,
      state: nightly,
      namespaceScopedPull: true,
      push: false,
      collectLocalRecords: () => [
        {
          namespace: "preferences",
          syncId: "removed-locally",
          payload: null,
          deletedAt: 2000,
          updatedAt: 2000,
        },
      ],
      applyRemoteRecord: (namespace, syncId) => {
        applied.push(`${namespace}:${syncId}`);
      },
      applyRemoteTombstone: (namespace, syncId) => {
        applied.push(`${namespace}:${syncId}:deleted`);
      },
    });

    expect(server.getPullNamespaces().slice(-1)).toEqual(["preferences"]);
    expect(applied).toEqual(["preferences:global"]);
    expect(result.pulled).toBe(1);
    expect(result.pushed).toBe(0);
    expect(server.getPushRequestCount()).toBe(pushRequestsBeforePull);
    expect(result.state.namespaceCursors.preferences).toBeGreaterThan(0);
    expect(result.state.namespaceCursors.library).toBeUndefined();
    expect(createEmptyLocalSyncState({ distribution: "nightly" }).syncEnabled).toBe(false);
    expect(createEmptyLocalSyncState({ distribution: "nightly" }).pushEnabled).toBe(false);
  });

  it("pauses a Nightly CAS conflict until that exact remote revision is confirmed", async () => {
    const server = createInMemorySyncServer();
    const salt = generateSyncSalt();
    const derived = await deriveSyncKeyMaterial("nightly-conflict-passphrase", salt, 100_000);
    const vaultMeta = {
      kdfSalt: salt,
      kdfIterations: 100_000,
      keyCheck: derived.keyCheck,
      vaultVersion: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };
    await runE2eeSyncCycle({
      cloud: server.cloud,
      accessToken: "tok",
      accountId: "u_alice",
      key: derived.key,
      vaultMeta,
      state: createEmptyLocalSyncState(),
      collectLocalRecords: () => [
        {
          namespace: "preferences",
          syncId: "global",
          payload: { theme: "paper", updatedAt: 1 },
          deletedAt: null,
          updatedAt: 1,
        },
      ],
      applyRemoteRecord: () => {},
      applyRemoteTombstone: () => {},
    });

    const state = { ...createEmptyLocalSyncState(), vaultVersion: 1 };
    const collectLocalRecords = () => [
      {
        namespace: "preferences" as const,
        syncId: "global",
        payload: { theme: "rose", updatedAt: Date.now() + 10_000 },
        deletedAt: null,
        updatedAt: Date.now() + 10_000,
      },
    ];
    const common = {
      cloud: server.cloud,
      accessToken: "tok",
      accountId: "u_alice",
      key: derived.key,
      vaultMeta,
      state,
      pull: false,
      requireConflictConfirmation: true,
      collectLocalRecords,
      applyRemoteRecord: () => {},
      applyRemoteTombstone: () => {},
    } as const;

    const pending = await runE2eeSyncCycle(common);
    expect(pending.conflicts).toEqual([{ namespace: "preferences", syncId: "global", remoteVersion: 1 }]);
    expect(pending.mergedConflicts).toBe(0);

    const staleConfirmation = await runE2eeSyncCycle({
      ...common,
      confirmedConflicts: [{ namespace: "preferences", syncId: "global", remoteVersion: 2 }],
    });
    expect(staleConfirmation.conflicts).toEqual([{ namespace: "preferences", syncId: "global", remoteVersion: 1 }]);
    expect(staleConfirmation.mergedConflicts).toBe(0);

    const confirmed = await runE2eeSyncCycle({
      ...common,
      confirmedConflicts: pending.conflicts,
    });
    expect(confirmed.conflicts).toBeUndefined();
    expect(confirmed.mergedConflicts).toBe(1);
  });

  it("strips local paths, localOverride, and secret fields from portable Library & Companion records", () => {
    const sanitizedLib = extractPortableLibraryRecord({
      id: "mcp-github",
      kind: "mcp",
      name: "GitHub MCP",
      path: "/Users/alice/secret/path",
      localOverride: { enabled: false },
      config: {
        command: "npx",
        binaryPath: "/opt/homebrew/bin/node",
        apiKey: "ghp_SHOULD_BE_STRIPPED",
        token: "secret_token",
        args: ["-y", "@modelcontextprotocol/server-github"],
      },
    });
    expect(sanitizedLib).toBeTruthy();
    const raw = JSON.stringify(sanitizedLib);
    expect(raw).not.toContain("/Users/alice");
    expect(raw).not.toContain("ghp_SHOULD_BE_STRIPPED");
    expect(raw).not.toContain("localOverride");
    expect(raw).not.toContain("binaryPath");
    expect(raw).toContain("@modelcontextprotocol/server-github");

    const sanitizedCompanion = extractPortableCompanionPersona({
      id: "companion_1",
      name: "Mochi",
      soul: "Helpful coding companion",
      look: { palette: "sage" },
      privateMemory: "never_sync_this_memory",
      conversationHistory: ["private chat"],
      apiKey: "never_sync_me",
    });
    expect(JSON.stringify(sanitizedCompanion)).not.toContain("never_sync_me");
    expect(JSON.stringify(sanitizedCompanion)).not.toContain("never_sync_this_memory");
    expect(JSON.stringify(sanitizedCompanion)).not.toContain("private chat");
    expect(sanitizedCompanion?.name).toBe("Mochi");
  });

  it("performs zero-knowledge ECDH P-256 vault handoff, encrypted URL-hash sharing, emergency kit HTML, and workspace blueprint sanitization", async () => {
    const initiator = await createHandoffKeyPair();
    const other = await createHandoffKeyPair();
    const record = {
      rawKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      kdfSalt: generateSyncSalt(),
      kdfIterations: 310_000,
      keyCheck: "BBBBBBBBBBBBBBBBBBBBBB",
      vaultVersion: 2,
      unlockedAt: 12345,
    };
    const sealed = await sealSyncKeyForHandoff(initiator.publicJwk, record);
    expect(sealed).not.toContain(record.rawKeyB64);

    const opened = await openSealedSyncKeyHandoff(initiator.privateKey, sealed);
    expect(opened.rawKeyB64).toBe(record.rawKeyB64);
    expect(opened.vaultVersion).toBe(2);
    await expect(openSealedSyncKeyHandoff(other.privateKey, sealed)).rejects.toThrow();

    const share = await encryptShareSnapshot({
      kind: "markdown",
      title: "Architecture Spec",
      content: "# Zero-Knowledge\nNever hits server in plaintext.",
    });
    expect(share.ciphertext).not.toContain("Zero-Knowledge");
    const dec = await decryptShareSnapshot("markdown", share.ciphertext, share.iv, share.fragmentKey);
    expect(dec.title).toBe("Architecture Spec");
    expect(dec.content).toContain("Never hits server");
    await expect(
      decryptShareSnapshot("markdown", share.ciphertext, share.iv, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
    ).rejects.toThrow();

    const html = buildEmergencyKitHtml({
      accountEmail: "alice@ramulus.dev",
      recoveryKey: "ABCD-EFGH-JKLM-NPQR-STVW-XY23",
      vaultVersion: 2,
    });
    expect(html).toContain("ABCD-EFGH-JKLM-NPQR-STVW-XY23");
    expect(html).toContain("alice@ramulus.dev");
    expect(html).toContain("https://ramulus.app");
    expect(html).toContain("https://ramulus.dev/docs/");

    const bp = extractPortableWorkspaceBlueprint({
      id: "ws_1",
      name: "ramulus",
      remoteUrl: "https://github.com/ramulus-ai/ramulus.git",
      defaultBranch: "main",
      schedules: [{ id: "sch_1", name: "Nightly QA", cron: "0 3 * * *", prompt: "Run smoke suite", enabled: true }],
    });
    expect(bp?.name).toBe("ramulus");
    expect(bp?.remoteUrl).toBe("https://github.com/ramulus-ai/ramulus.git");
    const schedules = bp?.schedules as Array<{ enabled: boolean }> | undefined;
    expect(schedules?.[0]?.enabled).toBe(false);
  });

  it("never re-pushes unchanged records when updatedAt/exportedAt or object key order varies, and catches rotated vault on pull", async () => {
    const { cloud } = createInMemorySyncServer();
    const salt = generateSyncSalt();
    const derived = await deriveSyncKeyMaterial("stable-digest-passphrase-1", salt, 100_000);
    const vaultMeta = {
      kdfSalt: salt,
      kdfIterations: 100_000,
      keyCheck: derived.keyCheck,
      vaultVersion: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };

    // Cycle 1: initial push of preferences + aliases
    const r1 = await runE2eeSyncCycle({
      cloud,
      accessToken: "tok",
      accountId: "u_alice",
      key: derived.key,
      vaultMeta,
      state: createEmptyLocalSyncState(),
      collectLocalRecords: () => [
        {
          namespace: "preferences",
          syncId: "global",
          payload: { theme: "ramulus", fontSize: 15, exportedAt: 1_700_000_000_001, updatedAt: 1_700_000_000_001 },
          deletedAt: null,
          updatedAt: 1_700_000_000_001,
        },
        {
          namespace: "host_aliases",
          syncId: "aliases",
          payload: { aliases: { h2: "Linux Box", h1: "MacBook" }, updatedAt: 1_700_000_000_001 },
          deletedAt: null,
          updatedAt: 1_700_000_000_001,
        },
      ],
      applyRemoteRecord: () => {},
      applyRemoteTombstone: () => {},
    });
    expect(r1.pushed).toBe(2);

    // Cycle 2: identical semantic content with DIFFERENT updatedAt/exportedAt and shuffled object keys → ZERO pushes!
    const r2 = await runE2eeSyncCycle({
      cloud,
      accessToken: "tok",
      accountId: "u_alice",
      key: derived.key,
      vaultMeta,
      state: r1.state,
      collectLocalRecords: () => [
        {
          namespace: "preferences",
          syncId: "global",
          payload: { fontSize: 15, exportedAt: 1_700_999_999_999, theme: "ramulus", updatedAt: 1_700_999_999_999 },
          deletedAt: null,
          updatedAt: 1_700_999_999_999,
        },
        {
          namespace: "host_aliases",
          syncId: "aliases",
          payload: { updatedAt: 1_700_999_999_999, aliases: { h1: "MacBook", h2: "Linux Box" } },
          deletedAt: null,
          updatedAt: 1_700_999_999_999,
        },
      ],
      applyRemoteRecord: () => {},
      applyRemoteTombstone: () => {},
    });
    expect(r2.pushed).toBe(0);

    // Single-request pull returning a rotated vault keyCheck rejects immediately before any push!
    const rotatedCloud = createCloudClient({
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async () =>
        new Response(
          JSON.stringify({
            cursor: 0,
            hasMore: false,
            records: [],
            vault: { ...vaultMeta, vaultVersion: 2, keyCheck: "rotated_key_check_0123456789" },
          }),
          { status: 200 },
        ),
    });
    await expect(
      runE2eeSyncCycle({
        cloud: rotatedCloud,
        accessToken: "tok",
        accountId: "u_alice",
        key: derived.key,
        vaultMeta,
        state: r2.state,
        collectLocalRecords: () => [],
        applyRemoteRecord: () => {},
        applyRemoteTombstone: () => {},
      }),
    ).rejects.toThrow(/rotated/i);
  });

  it("skips retired envelopes without losing live records or the page cursor", () => {
    const active = {
      namespace: "preferences",
      syncId: "global",
      cursor: 1,
      version: 1,
      ciphertext: "abcdefghijklmnop",
      iv: "abcdefghijkl",
      deletedAt: null,
      updatedAt: 1,
      sizeBytes: 16,
    };
    const retired = { ...active, cursor: 2, namespace: "drafts" };
    const page = { cursor: 2, hasMore: true, records: [active, retired] };
    expect(CloudSyncPullResponse.parse(page)).toEqual({ ...page, records: [active] });
    expect(CloudSyncPullResponse.parse({ ...page, records: [retired] })).toEqual({ ...page, records: [] });
    expect(CloudSyncPullResponse.safeParse({ ...page, records: [{ ...retired, namespace: "unknown" }] }).success).toBe(
      false,
    );
  });

  it("normalizes HostDirectory-scoped IDs, and oversized/Unicode IDs into stable collision-free syncIds", () => {
    const hostId = "b735dbd3-c7e9-47ca-9c0a-eb82c66bb9fb";
    const epoch = "2a62e1a5-e389-466c-85e1-62a8f23b252a";
    const localSource = encodeURIComponent(JSON.stringify([hostId, epoch, null]));
    const remoteSource = encodeURIComponent(JSON.stringify([hostId, epoch, "dg-iphone-paired-grant-1234567890"]));

    // Local Desktop, paired Mobile (different grantId), and single-Host mode produce identical syncId!
    const localWs = normalizeCloudSyncId(`${localSource}~w-0snv9naqtvip`);
    const remoteWs = normalizeCloudSyncId(`${remoteSource}~w-0snv9naqtvip`);
    const singleHostWs = normalizeCloudSyncId("w-0snv9naqtvip", { hostId });
    expect(localWs).toBe(`${hostId}:w-0snv9naqtvip`);
    expect(remoteWs).toBe(localWs);
    expect(singleHostWs).toBe(localWs);
    expect(CLOUD_SYNC_ID_RE.test(localWs!)).toBe(true);

    // Already-valid plain IDs pass through untouched
    expect(normalizeCloudSyncId("global")).toBe("global");
    expect(normalizeCloudSyncId("aliases")).toBe("aliases");

    // Arbitrary >128-char / Unicode / punctuation IDs stay valid, deterministic, and distinct
    const long1 = normalizeCloudSyncId(`${"x".repeat(140)}/中文 template #1`);
    const long2 = normalizeCloudSyncId(`${"x".repeat(140)}/中文 template #2`);
    expect(long1).toBeTruthy();
    expect(long2).toBeTruthy();
    expect(CLOUD_SYNC_ID_RE.test(long1!)).toBe(true);
    expect(CLOUD_SYNC_ID_RE.test(long2!)).toBe(true);
    expect(long1!.length).toBeLessThanOrEqual(128);
    expect(long1).not.toBe(long2);
    expect(normalizeCloudSyncId(`${"x".repeat(140)}/中文 template #1`)).toBe(long1);

    // Empty input returns null
    expect(normalizeCloudSyncId("   ")).toBeNull();
    expect(parseCloudSyncEntityId(`${remoteSource}~companion-1`)).toEqual({
      prefix: null,
      hostId,
      rawId: "companion-1",
    });
  });

  it("extracts canonical nested Host LibraryEntry records while excluding hooks, localOnly, paths, and literal header secrets", () => {
    const hostId = "b735dbd3-c7e9-47ca-9c0a-eb82c66bb9fb";
    const scopedId = `${encodeURIComponent(JSON.stringify([hostId, "ep-1", null]))}~lib-b2fq08kvptdj`;
    const envPlaceholder = ["$", "{RAMULUS_WS}"].join("");

    const mcp = extractPortableLibraryRecord({
      id: scopedId,
      revision: 2,
      createdAt: 1000,
      updatedAt: 2000,
      note: "Connect SaaS apps",
      group: "connectors",
      resource: {
        kind: "mcp",
        name: "composio",
        server: {
          transport: "http",
          url: "https://connect.composio.dev/mcp",
          bearerTokenEnv: "COMPOSIO_TOKEN",
          bearerCredentialId: "cred-secret-1",
          headers: [
            { name: "X-API-Key", value: "sk-live-secret-should-not-leak" },
            { name: "X-Workspace", value: envPlaceholder },
          ],
          headerAccounts: [
            { id: "acc-1", label: "Work", headers: [{ name: "Authorization", value: "Bearer topsecret" }] },
          ],
        },
      },
      targets: [],
    });
    expect(mcp).toBeTruthy();
    expect(mcp?.id).toBe("lib-b2fq08kvptdj");
    expect(mcp?.kind).toBe("mcp");
    expect(mcp?.name).toBe("composio");
    expect(mcp?.description).toBe("Connect SaaS apps");
    const mcpJson = JSON.stringify(mcp);
    expect(mcpJson).not.toContain("sk-live-secret-should-not-leak");
    expect(mcpJson).not.toContain("topsecret");
    expect(mcpJson).not.toContain("cred-secret-1");
    expect(mcpJson).toContain(envPlaceholder);

    const skill = extractPortableLibraryRecord({
      id: "lib-skill-1",
      createdAt: 1000,
      resource: {
        kind: "skill",
        name: "code-review",
        description: "Review diffs carefully",
        text: "# Code Review\nCheck invariants.",
        linkedDir: "/Users/alice/private/skills/code-review",
      },
    });
    expect(skill?.kind).toBe("skill");
    expect(skill?.content).toContain("# Code Review");
    expect(JSON.stringify(skill)).not.toContain("/Users/alice");

    // localOnly and hook entries are excluded
    expect(
      extractPortableLibraryRecord({
        id: "lib-local",
        localOnly: true,
        resource: { kind: "skill", name: "local-only", description: "Local", text: "secret" },
      }),
    ).toBeNull();
    expect(
      extractPortableLibraryRecord({
        id: "lib-hook",
        resource: { kind: "hook", name: "pre-tool", event: "PreToolUse", command: "rm -rf" },
      }),
    ).toBeNull();
  });

  it.each(["remote", "local", "tombstone"] as const)(
    "keeps a pull-only conflict across restart and honors %s without uploading",
    async (decision) => {
      const server = createInMemorySyncServer();
      const scope = { distribution: "nightly" } as const;
      const state = createEmptyLocalSyncState(scope);
      state.syncEnabled = true;
      state.enabledNamespaces.preferences = true;
      const accountId = "u_nightly_review";
      const salt = generateSyncSalt();
      const { key, keyCheck } = await deriveSyncKeyMaterial("pull-only-fixture", salt, 100_000);
      const namespace = "preferences" as const;
      const syncId = "global";
      const rKey = "preferences:global";
      let theme = "";
      const writeRemote = async (version: number, deletedAt: number | null = null) => {
        const payload = deletedAt ? { tombstoned: true, deletedAt } : { theme: version === 1 ? "iris" : "mint" };
        const encrypted = await encryptSyncPayload(key, accountId, namespace, syncId, version, payload);
        server.records.set(rKey, {
          ...encrypted,
          version,
          cursor: version,
          deletedAt,
          updatedAt: version,
          namespace,
          syncId,
          sizeBytes: encrypted.ciphertext.length,
        });
      };
      const base = {
        cloud: server.cloud,
        accountId,
        key,
        accessToken: "test",
        namespaceScopedPull: true,
        push: false,
        requireConflictConfirmation: true,
        vaultMeta: { vaultVersion: 1, kdfSalt: salt, kdfIterations: 100_000, keyCheck, createdAt: 1, updatedAt: 1 },
        collectLocalRecords: () => [{ namespace, syncId, payload: { theme }, deletedAt: null, updatedAt: 20 }],
        applyRemoteRecord: (_ns: CloudSyncNamespace, _id: string, data: Record<string, unknown>) => {
          theme = String(data.theme);
        },
        applyRemoteTombstone: () => {
          theme = "deleted";
        },
      };
      await writeRemote(1);
      const initial = await runE2eeSyncCycle({ ...base, state });
      expect(theme).toBe("iris");
      theme = "rose";
      await writeRemote(2, decision === "tombstone" ? 42 : null);
      const pending = await runE2eeSyncCycle({ ...base, state: initial.state });
      expect(pending.state.namespaceCursors.preferences).toBe(2);
      expect(pending.state.lastSyncedAt).toBeNull();
      expect(pending.state.versions[rKey]).toBe(1);
      expect(theme).toBe("rose");
      const choose = (s: typeof state, resolution: "local" | "remote" | "defer") => ({
        namespace,
        syncId,
        remoteVersion: 2,
        localDigest: s.pendingConflicts[0]?.localDigest ?? "",
        resolution,
      });
      const deferred = await runE2eeSyncCycle({
        ...base,
        state: pending.state,
        conflictResolutions: [choose(pending.state, "defer")],
      });
      const storage = new Map<string, string>();
      const previous = globalThis.localStorage;
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: { getItem: (k: string) => storage.get(k), setItem: (k: string, v: string) => storage.set(k, v) },
      });
      try {
        saveLocalSyncState(accountId, deferred.state, scope);
        expect([...storage.values()].join("")).not.toMatch(/rose|mint/);
        const restart = loadLocalSyncState(accountId, scope);
        expect(restart.pendingConflicts[0]?.deferredAt).toBeGreaterThan(0);
        const waiting = await runE2eeSyncCycle({ ...base, state: restart });
        expect(waiting.conflicts).toEqual([{ namespace, syncId, remoteVersion: 2 }]);
        expect(waiting.state.lastSyncedAt).toBeNull();
        const disabled = await runE2eeSyncCycle({
          ...base,
          state: { ...restart, enabledNamespaces: { ...restart.enabledNamespaces, preferences: false } },
          conflictResolutions: [choose(restart, "remote")],
        });
        expect(disabled.state.pendingConflicts).toHaveLength(1);
        expect(theme).toBe("rose");
        if (decision === "remote") theme = "iris";
        const action = decision === "local" ? "local" : "remote";
        let final = await runE2eeSyncCycle({ ...base, state: restart, conflictResolutions: [choose(restart, action)] });
        if (decision === "remote") {
          expect(theme).toBe("iris");
          expect(final.state.pendingConflicts).toHaveLength(1);
          final = await runE2eeSyncCycle({
            ...base,
            state: final.state,
            conflictResolutions: [choose(final.state, action)],
          });
        }
        expect(theme).toBe(decision === "local" ? "rose" : decision === "remote" ? "mint" : "deleted");
        expect(final.state.versions[rKey]).toBe(2);
        expect(final.state.pendingConflicts).toEqual([]);
        expect(final.state.pushEnabled).toBe(false);
        expect(server.getPushRequestCount()).toBe(0);
      } finally {
        Object.defineProperty(globalThis, "localStorage", { configurable: true, value: previous });
      }
    },
  );

  it("keeps stable and Nightly sync consent in separate installation-local states", () => {
    const previousStorage = globalThis.localStorage;
    const memory = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => memory.get(key) ?? null,
        setItem: (key: string, value: string) => memory.set(key, value),
        removeItem: (key: string) => memory.delete(key),
      },
    });
    try {
      const stable = createEmptyLocalSyncState();
      stable.syncEnabled = false;
      stable.pushEnabled = false;
      const nightly = createEmptyLocalSyncState({ distribution: "nightly" });
      nightly.enabledNamespaces.preferences = true;
      nightly.syncEnabled = true;
      nightly.pushEnabled = false;
      memory.set(
        "ramulus.cloud.sync.state.v1:u_nightly_state:nightly",
        JSON.stringify({ ...nightly, pushEnabled: true, cursor: 9 }),
      );
      expect(loadLocalSyncState("u_nightly_state", { distribution: "nightly" })).toMatchObject({
        syncEnabled: false,
        pushEnabled: false,
        cursor: 0,
      });
      saveLocalSyncState("u_nightly_state", stable);
      saveLocalSyncState("u_nightly_state", nightly, { distribution: "nightly" });

      expect(loadLocalSyncState("u_nightly_state").syncEnabled).toBe(false);
      expect(loadLocalSyncState("u_nightly_state", { distribution: "nightly" })).toMatchObject({
        enabledNamespaces: { preferences: true, library: false },
        syncEnabled: true,
        pushEnabled: false,
      });
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: previousStorage });
    }
  });

  it("handles raw HostDirectory-scoped IDs, byte-bounded push chunking (>512 KiB), oversized item skipping (>256 KiB), and corrupt cache pruning", async () => {
    const { cloud, records, getPushRequestCount } = createInMemorySyncServer();
    const salt = generateSyncSalt();
    const derived = await deriveSyncKeyMaterial("hardened-batch-passphrase-1", salt, 100_000);
    const vaultMeta = {
      kdfSalt: salt,
      kdfIterations: 100_000,
      keyCheck: derived.keyCheck,
      vaultVersion: 1,
      createdAt: 1000,
      updatedAt: 1000,
    };

    const hostId = "b735dbd3-c7e9-47ca-9c0a-eb82c66bb9fb";
    const scopedSource = encodeURIComponent(JSON.stringify([hostId, "2a62e1a5-e389-466c-85e1-62a8f23b252a", null]));

    // 4 items of ~140 KiB ciphertext (~560 KiB total > 512 KiB batch limit) + 1 oversized >256 KiB item + 1 scoped workspace + duplicate
    const largeChunk = "A".repeat(105_000); // ~140 KiB base64url ciphertext
    const oversizedChunk = "B".repeat(210_000); // ~280 KiB base64url ciphertext > 256 KiB server cap

    const res = await runE2eeSyncCycle({
      cloud,
      accessToken: "tok",
      accountId: "u_alice",
      key: derived.key,
      vaultMeta,
      state: createEmptyLocalSyncState(),
      collectLocalRecords: () => [
        {
          namespace: "workspace_blueprints",
          syncId: `${scopedSource}~w-0snv9naqtvip`,
          payload: { id: "w-0snv9naqtvip", name: "ramulus" },
          deletedAt: null,
          updatedAt: 100,
        },
        // Duplicate with newer timestamp should win cleanly without sending duplicate wire items
        {
          namespace: "workspace_blueprints",
          syncId: `${scopedSource}~w-0snv9naqtvip`,
          payload: { id: "w-0snv9naqtvip", name: "ramulus-latest" },
          deletedAt: null,
          updatedAt: 200,
        },
        ...Array.from({ length: 4 }, (_, idx) => ({
          namespace: "library" as const,
          syncId: `${scopedSource}~lib-large-${idx}`,
          payload: { id: `lib-large-${idx}`, kind: "skill", content: `${idx}:${largeChunk}` },
          deletedAt: null,
          updatedAt: 300 + idx,
        })),
        {
          namespace: "library",
          syncId: `${scopedSource}~lib-too-big`,
          payload: { id: "lib-too-big", kind: "skill", content: oversizedChunk },
          deletedAt: null,
          updatedAt: 400,
        },
      ],
      applyRemoteRecord: () => {},
      applyRemoteTombstone: () => {},
    });

    expect(res.pushed).toBe(5);
    expect(res.skippedOversized).toBe(1);
    expect(getPushRequestCount()).toBeGreaterThanOrEqual(2);
    expect(records.has(`workspace_blueprints:${hostId}:w-0snv9naqtvip`)).toBe(true);
    expect(records.has(`library:${hostId}:lib-too-big`)).toBe(false);

    // Corrupt localStorage state keys (from pre-fix scoped IDs) are pruned automatically on load
    const prevStorage = globalThis.localStorage;
    const mem = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => {
          mem.set(k, v);
        },
        removeItem: (k: string) => {
          mem.delete(k);
        },
      },
    });
    try {
      mem.set(
        "ramulus.cloud.sync.state.v1:u_corrupt",
        JSON.stringify({
          cursor: 3,
          vaultVersion: 1,
          enabledNamespaces: { drafts: true, library: false },
          versions: {
            "drafts:one": 2,
            "preferences:global": 2,
            [`workspace_blueprints:${scopedSource}~w-bad`]: 1,
            "library:neg-ver": -5,
          },
          digests: {
            "preferences:global": "abc",
            [`library:${scopedSource}~lib-bad`]: "def",
          },
          tombstones: {
            [`library:${scopedSource}~lib-bad`]: 1234,
          },
        }),
      );
      const loaded = loadLocalSyncState("u_corrupt");
      expect(loaded.versions).toEqual({ "preferences:global": 2 });
      expect(loaded.digests).toEqual({ "preferences:global": "abc" });
      expect(loaded.tombstones).toEqual({});
      expect(loaded.enabledNamespaces.library).toBe(false);
      expect(loaded.enabledNamespaces).not.toHaveProperty("drafts");
      expect(mem.get("ramulus.cloud.sync.state.v1:u_corrupt")).not.toContain("drafts");
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevStorage });
    }
  });
});
