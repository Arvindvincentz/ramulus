import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { createFakeAdapter } from "@ramulus/agents";
import {
  type Agent,
  type AgentSearchHit,
  type Conversation,
  type ConversationSearchResponse,
  type DeviceCapability,
  type DeviceGrant,
  defaultPermissionPrefs,
  deviceProofPayload,
  type HistoryExportResult,
  type HistoryIndexStatus,
  type HistoryIndexStreamEvent,
  HistoryRoutes,
  HistorySearchResponse,
  type HistorySessionsResponse,
  HostAccessRoutes,
  type HostInvitation,
  type Item,
  type NativeSessionSummary,
  type Receipt,
  type RedeemInvite,
  Routes,
  type Turn,
} from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import type { HostConfig } from "../../config.ts";
import { createHost, type HostInstance } from "../../host.ts";
import { createApp } from "../../server.ts";
import { SCHEMA_VERSION } from "../../storage/db.ts";
import { executeCommand } from "../commands.ts";
import { ConversationSearchIndexer, extractItemSearchDoc } from "./indexer.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeConfig(prefix = "ramulus-history-"): HostConfig {
  const home = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "History Test Host",
  };
}

interface TestHarness {
  cfg: HostConfig;
  host: HostInstance;
  url: string;
  operatorHeaders: Record<string, string>;
  get: (path: string, headers?: Record<string, string>) => Promise<Response>;
  post: (path: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>;
  createDeviceHeaders: (opts: {
    scope?: "full" | "all_workspaces" | "selected_workspaces";
    workspaceIds: string[];
    capabilities: DeviceCapability[];
  }) => Promise<{ grant: DeviceGrant; headers: Record<string, string> }>;
  createAgentHeaders: (agentId: string) => Record<string, string>;
}

async function startHarness(opts?: {
  now?: () => number;
  adapters?: Parameters<typeof createHost>[1]["adapters"];
}): Promise<TestHarness> {
  const cfg = makeConfig();
  const fakeAdapter = createFakeAdapter({ id: "fake", name: "Fake" });
  const host = createHost(cfg, {
    adapters: opts?.adapters ?? [fakeAdapter],
    probeOnStart: false,
    routes: [{ kind: "lan", origin: "https://history-host.invalid" }],
    ...(opts?.now ? { runtime: { now: opts.now } } : {}),
  });
  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  const url = `http://127.0.0.1:${addr.port}`;
  cleanups.push(async () => {
    if (server.listening) {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    }
    await host.close();
  });

  const operatorHeaders = {
    authorization: `Bearer ${host.token}`,
    "content-type": "application/json",
  };
  const hostAdminHeaders = {
    authorization: `Ramulus-Host ${host.token}`,
    "content-type": "application/json",
  };

  const get = (path: string, headers: Record<string, string> = operatorHeaders) =>
    fetch(url + path, { headers, signal: AbortSignal.timeout(10_000) });

  const post = (path: string, body: unknown = {}, headers: Record<string, string> = operatorHeaders) =>
    fetch(url + path, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });

  const createDeviceHeaders = async (params: {
    scope?: "full" | "all_workspaces" | "selected_workspaces";
    workspaceIds: string[];
    capabilities: DeviceCapability[];
  }) => {
    const invRes = await post(
      HostAccessRoutes.invitations,
      {
        scope: params.scope ?? "selected_workspaces",
        workspaceIds: params.workspaceIds,
        capabilities: params.capabilities,
      },
      hostAdminHeaders,
    );
    expect(invRes.status).toBe(200);
    const invite = (await invRes.json()) as HostInvitation;

    const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    if (!("publicKey" in key)) throw new Error("Expected Ed25519 keypair");
    const deviceToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const devicePublicKey = Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url");
    const payload: Omit<RedeemInvite, "proof"> = {
      id: invite.id,
      code: invite.code,
      name: "Test Device",
      deviceToken,
      devicePublicKey,
    };
    const proof = Buffer.from(
      await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, payload)),
    ).toString("base64url");
    const redeemRes = await post(
      HostAccessRoutes.redeem,
      { ...payload, proof },
      { "content-type": "application/json" },
    );
    expect(redeemRes.status).toBe(200);
    const grant = (await redeemRes.json()) as DeviceGrant;
    return {
      grant,
      headers: {
        authorization: `Ramulus-Device ${deviceToken}`,
        "x-ramulus-host": invite.hostId,
        "x-ramulus-epoch": invite.dataEpoch,
        "content-type": "application/json",
      },
    };
  };

  const createAgentHeaders = (agentId: string) => {
    const token = host.agentAccess.issueSessionToken(agentId);
    if (!token) throw new Error(`Failed to issue agent session token for ${agentId}`);
    return {
      authorization: `Ramulus-Agent ${token}`,
      "content-type": "application/json",
    };
  };

  return { cfg, host, url, operatorHeaders, get, post, createDeviceHeaders, createAgentHeaders };
}

function addWorkspace(host: HostInstance, dir: string, name: string, projectId: string | null = null) {
  mkdirSync(dir, { recursive: true });
  return executeCommand(host, {
    type: "workspace.add",
    commandId: `cmd-ws-${name}-${Math.random().toString(36).slice(2)}`,
    projectId,
    path: dir,
    name,
  });
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type SeedItem = DistributiveOmit<Item, "agentId" | "turnId">;

function seedAgent(
  host: HostInstance,
  params: {
    id: string;
    workspaceId: string;
    title: string;
    executor?: string;
    model?: string | null;
    state?: Agent["state"];
    archived?: boolean;
    archivedAt?: number | null;
    pinned?: boolean;
    nativeRef?: Agent["nativeRef"];
    createdAt?: number;
    updatedAt?: number;
    turns?: Array<{
      id: string;
      index: number;
      status?: Turn["status"];
      startedAt?: number;
      items: SeedItem[];
      usage?: { inputTokens: number; outputTokens: number; costUsd: number | null };
    }>;
  },
): Agent {
  const now = params.updatedAt ?? Date.now();
  const createdAt = params.createdAt ?? now - 1000;
  const agent: Agent = {
    id: params.id,
    workspaceId: params.workspaceId,
    title: params.title,
    executor: params.executor ?? "claude",
    model: params.model ?? "claude-sonnet-4-5",
    effort: null,
    permissionMode: "auto",
    parentId: null,
    forkOf: null,
    state: params.state ?? "idle",
    attention: null,
    unread: false,
    archived: params.archived ?? false,
    ...(params.archived ? { archivedAt: params.archivedAt ?? now } : { archivedAt: null }),
    pinned: params.pinned ?? false,
    nativeRef: params.nativeRef ?? null,
    createdAt,
    updatedAt: now,
  };

  host.repo.write(() => {
    host.repo.saveAgent(agent);
    for (const t of params.turns ?? []) {
      const ts = t.startedAt ?? createdAt + t.index * 100;
      host.repo.saveTurn({
        id: t.id,
        agentId: agent.id,
        index: t.index,
        status: t.status ?? "completed",
        startedAt: ts,
        endedAt: ts + 50,
        message: null,
      });
      for (const rawItem of t.items) {
        host.repo.saveItem({
          ...rawItem,
          agentId: agent.id,
          turnId: t.id,
        } as Item);
      }
      if (t.usage) {
        host.repo.saveTurnUsage(t.id, agent.id, {
          turnId: t.id,
          agentId: agent.id,
          executor: agent.executor,
          model: agent.model,
          inputTokens: t.usage.inputTokens,
          outputTokens: t.usage.outputTokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          contextWindow: 200_000,
          costUsd: t.usage.costUsd,
          updatedAt: ts,
        });
      }
    }
  });
  return agent;
}

describe("M3 Host History & Full-Stack Search", () => {
  it("previews the first nonblank message by turn and timestamp, including unindexed turns", async () => {
    const h = await startHarness();
    const workspaceId = (await addWorkspace(h.host, join(h.cfg.home, "preview"), "Preview")).result!.workspaceId!;
    const item = (id: string, createdAt: number, text: string): SeedItem => ({
      id,
      order: 0,
      createdAt,
      kind: "user_message",
      text,
      mentions: [],
    });
    seedAgent(h.host, {
      id: "preview-agent",
      workspaceId,
      title: "Preview",
      turns: [
        {
          id: "preview-one",
          index: 1,
          items: [
            item("blank", 1, "\u2003\t"),
            item("late", 4, "later"),
            item("first", 3, `  first\t${"x".repeat(230)}`),
          ],
        },
        { id: "preview-large", index: 1_000_000, items: [item("large", 1, "large index")] },
      ],
    });
    const preview = async () => {
      const res = await h.get(HistoryRoutes.historySessions);
      expect(res.status).toBe(200);
      return ((await res.json()) as HistorySessionsResponse).items.find((s) => s.agentId === "preview-agent")?.preview;
    };
    expect(await preview()).toBe(`first ${"x".repeat(213)}…`);
    h.host.repo.db.prepare("UPDATE conv_fts_docs SET turn_idx = NULL WHERE turn_id = ?").run("preview-one");
    expect(await preview()).toBe(`first ${"x".repeat(213)}…`);
  });

  it("keeps synthetic fork context searchable without a numbered turn anchor", async () => {
    const h = await startHarness();
    const workspaceId = (await addWorkspace(h.host, join(h.cfg.home, "context"), "Context")).result!.workspaceId!;
    seedAgent(h.host, {
      id: "context-agent",
      workspaceId,
      title: "Context fork",
      turns: [0, 1].map((index) => ({
        id: `turn-${index}`,
        index,
        items: [
          {
            id: `item-${index}`,
            order: 0,
            createdAt: index + 1,
            kind: "note",
            text: "fork-test ZX",
          },
        ],
      })),
    });
    for (const q of ["fork-test", "ZX"]) {
      const response = await h.get(`${HistoryRoutes.historySearch}?q=${q}&limit=1`);
      expect(response.status).toBe(200);
      const page = HistorySearchResponse.parse(await response.json());
      expect(page.hits[0]?.snippets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ itemId: "item-0", turnId: "turn-0", turnIndex: null }),
          expect.objectContaining({ itemId: "item-1", turnId: "turn-1", turnIndex: 1 }),
        ]),
      );
    }
  });

  it("pages timestamp ties without duplicates and refreshes cached facets across time boundaries and writes", async () => {
    let now = 1_700_000_000_000;
    const h = await startHarness({ now: () => now });
    const ws = h.host.repo.workspaces()[0]!;
    const timestamp = now - 86_400_000;
    const ids = ["z", "A", "a", "ä", "B"];
    for (const id of ids) seedAgent(h.host, { id, workspaceId: ws.id, title: id, updatedAt: timestamp });
    let cursor = "";
    const keys: string[] = [];
    do {
      const page = (await (
        await h.get(`${HistoryRoutes.historySessions}?limit=2&cursor=${encodeURIComponent(cursor)}`)
      ).json()) as HistorySessionsResponse;
      keys.push(...page.items.map((s) => s.key));
      expect(page.facets.byTime.day).toBe(5);
      cursor = page.nextCursor ?? "";
    } while (cursor);
    expect(keys).toEqual(ids.map((id) => `ramulus:${id}`).sort((a, b) => b.localeCompare(a)));
    now++;
    const recent = () => h.host.history.listSessions({ bucket: "day", limit: 1 }, { kind: "operator" });
    expect(recent().facets).toMatchObject({ total: 0, byTime: { all: 5, day: 0 } });
    seedAgent(h.host, { id: "new", workspaceId: ws.id, title: "new", updatedAt: now });
    expect(recent().facets).toMatchObject({ total: 1, byTime: { all: 6, day: 1 } });
  });

  it("keeps relevance scores stable when continuing a cursor on a later day", async () => {
    let now = 1_700_000_000_000;
    const h = await startHarness({ now: () => now });
    const workspaceId = (await addWorkspace(h.host, join(h.cfg.home, "rank"), "Rank")).result!.workspaceId!;
    for (const id of ["alpha", "beta"]) {
      seedAgent(h.host, {
        id,
        workspaceId,
        title: id,
        updatedAt: now,
        turns: [
          {
            id: `turn-${id}`,
            index: 1,
            items: [
              {
                id: `note-${id}`,
                order: 0,
                createdAt: now,
                kind: "note",
                text: "rankingfixture",
              },
            ],
          },
        ],
      });
    }
    const path = `${HistoryRoutes.historySearch}?q=rankingfixture&limit=1`;
    const first = HistorySearchResponse.parse(await (await h.get(path)).json());
    expect(first.nextCursor).toBeTruthy();
    now += 86_400_000;
    const second = HistorySearchResponse.parse(await (await h.get(`${path}&cursor=${first.nextCursor}`)).json());
    expect([first.hits[0]?.session.agentId, second.hits[0]?.session.agentId]).toEqual(["beta", "alpha"]);
    expect(second.hits[0]?.score).toBe(first.hits[0]?.score);
    expect(second.nextCursor).toBeNull();
  });

  it("enforces Schema v14, incremental FTS5 indexing (skipping checkpointItem & streaming), redaction, and reindex integrity", async () => {
    const h = await startHarness();
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(18);

    const wsDir = join(h.cfg.home, "ws-alpha");
    const wsRec = await addWorkspace(h.host, wsDir, "Alpha");
    const wsId = wsRec.result!.workspaceId!;

    const baseTime = 1_700_000_000_000;
    const secretApiKey = "sk-ant-api03-supersecretvalue1234567890";
    const secretPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtoken\n-----END RSA PRIVATE KEY-----";
    const secretToken = "ghs_abcdefghijklmnopqrstuvwxyz123456";

    const agent = seedAgent(h.host, {
      id: "a-idx-1",
      workspaceId: wsId,
      title: "Fix SQLite WAL checkpoint contention",
      createdAt: baseTime,
      updatedAt: baseTime + 5000,
      turns: [
        {
          id: "t-idx-1",
          index: 1,
          items: [
            {
              id: "i-user-1",
              order: 0,
              createdAt: baseTime + 100,
              kind: "user_message",
              text: `Investigate lock timeout with Bearer my-secret-token-xyz and ${secretApiKey}`,
              mentions: [{ kind: "file", ref: "apps/host/src/storage/repo.ts", label: "repo.ts" }],
            },
            {
              id: "i-tool-1",
              order: 1,
              createdAt: baseTime + 200,
              kind: "tool_call",
              callId: "c-1",
              toolKind: "edit",
              title: "Edit repo.ts",
              input: {},
              output: `\u001b[31mERROR\u001b[0m leaked ${secretToken} and ${secretPem}`,
              status: "completed",
              exitCode: 0,
              locations: [{ path: "apps/host/src/storage/repo.ts", line: 42 }],
              diffs: [
                {
                  path: "apps/host/src/storage/repo.ts",
                  oldText: "old",
                  newText: "new",
                  patch: "@@ -1 +1 @@\n-old\n+new",
                },
              ],
            },
            {
              id: "i-err-1",
              order: 2,
              createdAt: baseTime + 300,
              kind: "error",
              code: "SQLITE_BUSY",
              message: "database is locked during transaction",
              retryable: true,
            },
          ],
        },
      ],
    });

    // Promoted columns on `agents` table must be populated accurately.
    const promoted = h.host.repo.db
      .stmt<[string], { executor: string; turn_count: number; has_diff: number; has_error: number; title: string }>(
        "SELECT executor, turn_count, has_diff, has_error, title FROM agents WHERE id = ?",
      )
      .get(agent.id);
    expect(promoted).toEqual({
      executor: "claude",
      turn_count: 1,
      has_diff: 1,
      has_error: 1,
      title: "Fix SQLite WAL checkpoint contention",
    });

    // checkpointItem() and streaming items MUST NOT enter conv_fts_docs!
    h.host.repo.checkpointItem({
      id: "i-checkpoint-only",
      agentId: agent.id,
      turnId: "t-idx-1",
      order: 3,
      createdAt: baseTime + 400,
      kind: "agent_message",
      text: "CHECKPOINT_SHOULD_NEVER_BE_INDEXED_UNIQUE_TOKEN",
      streaming: true,
    });
    h.host.repo.write(() => {
      h.host.repo.saveItem({
        id: "i-streaming-msg",
        agentId: agent.id,
        turnId: "t-idx-1",
        order: 4,
        createdAt: baseTime + 450,
        kind: "agent_message",
        text: "STREAMING_INTERMEDIATE_TOKEN",
        streaming: true,
      });
      h.host.repo.saveItem({
        id: "i-running-tool",
        agentId: agent.id,
        turnId: "t-idx-1",
        order: 5,
        createdAt: baseTime + 460,
        kind: "tool_call",
        callId: "c-running",
        toolKind: "execute",
        title: "RUNNING_TOOL_SHOULD_SKIP",
        input: {},
        output: "partial",
        status: "running",
        exitCode: null,
        locations: [],
        diffs: [],
      });
    });

    const ftsDocs = h.host.repo.db
      .stmt<[string], { doc_key: string; title: string; meta: string; has_primary: number; has_aux: number }>(
        "SELECT doc_key, title, meta, has_primary, has_aux FROM conv_fts_docs WHERE agent_id = ?",
      )
      .all(agent.id);
    const keys = ftsDocs.map((d) => d.doc_key);
    expect(keys).toContain("agent:a-idx-1");
    expect(keys).toContain("item:i-user-1");
    expect(keys).toContain("item:i-tool-1");
    expect(keys).toContain("item:i-err-1");
    expect(keys).not.toContain("item:i-checkpoint-only");
    expect(keys).not.toContain("item:i-streaming-msg");
    expect(keys).not.toContain("item:i-running-tool");

    // Secrets & ANSI codes must be completely absent from stored FTS metadata and searchable FTS5 indexes!
    const allMetaText = ftsDocs.map((d) => `${d.title}\n${d.meta}`).join("\n");
    expect(allMetaText).not.toContain(secretApiKey);
    expect(allMetaText).not.toContain("my-secret-token-xyz");
    expect(allMetaText).not.toContain(secretToken);
    expect(allMetaText).not.toContain("MIIEowIBAAKCAQEAtoken");
    expect(allMetaText).not.toContain("\u001b[31m");
    // Querying contentless conv_fts / conv_fts_aux directly must return zero matches for leaked secrets
    // and match the redacted placeholders cleanly.
    for (const secretProbe of [secretApiKey, "my-secret-token-xyz", secretToken, "MIIEowIBAAKCAQEAtoken"]) {
      const hitPrimary = h.host.repo.db
        .stmt<[string], { n: number }>("SELECT count(*) AS n FROM conv_fts WHERE conv_fts MATCH ?")
        .get(`"${secretProbe.replaceAll('"', '""')}"`);
      const hitAux = h.host.repo.db
        .stmt<[string], { n: number }>("SELECT count(*) AS n FROM conv_fts_aux WHERE conv_fts_aux MATCH ?")
        .get(`"${secretProbe.replaceAll('"', '""')}"`);
      expect(hitPrimary?.n ?? 0).toBe(0);
      expect(hitAux?.n ?? 0).toBe(0);
    }
    const redactedHit = h.host.repo.db
      .stmt<[string], { n: number }>("SELECT count(*) AS n FROM conv_fts WHERE conv_fts MATCH ?")
      .get('"[REDACTED]"');
    expect(redactedHit?.n ?? 0).toBeGreaterThan(0);
    const privKeyRedactedHit = h.host.repo.db
      .stmt<[string], { n: number }>("SELECT count(*) AS n FROM conv_fts_aux WHERE conv_fts_aux MATCH ?")
      .get('"[REDACTED PRIVATE KEY]"');
    expect(privKeyRedactedHit?.n ?? 0).toBeGreaterThan(0);

    // Finalizing the streaming item indexes it cleanly.
    h.host.repo.write(() => {
      h.host.repo.saveItem({
        id: "i-streaming-msg",
        agentId: agent.id,
        turnId: "t-idx-1",
        order: 4,
        createdAt: baseTime + 450,
        kind: "agent_message",
        text: `FINALIZED_ANSWER_VISIBLE_NOW data:image/png;base64,${"A".repeat(200)}`,
        streaming: false,
      });
    });
    const finalizedRow = h.host.repo.db
      .stmt<[string], { rowid: number; has_primary: number }>(
        "SELECT rowid, has_primary FROM conv_fts_docs WHERE doc_key = ?",
      )
      .get("item:i-streaming-msg");
    expect(finalizedRow?.has_primary).toBe(1);
    const finalizedSearch = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=FINALIZED_ANSWER_VISIBLE_NOW`)
    ).json()) as HistorySearchResponse;
    expect(finalizedSearch.totalHits).toBe(1);
    const dataUriHit = h.host.repo.db
      .stmt<[string], { n: number }>("SELECT count(*) AS n FROM conv_fts WHERE conv_fts MATCH ?")
      .get('"[DATA_URI_OMITTED]"');
    expect(dataUriHit?.n ?? 0).toBeGreaterThan(0);

    // Track history.index.updated ephemeral SSE/repo event during reindex.
    const indexEvents: HistoryIndexStreamEvent[] = [];
    const unsub = h.host.repo.subscribe((ev) => {
      if (ev.type === "history.index.updated") indexEvents.push(ev);
    });
    const reindexRes = await h.post(HistoryRoutes.historyReindex, { target: "ramulus" });
    unsub();
    expect(reindexRes.status).toBe(200);
    const reindexBody = (await reindexRes.json()) as { started: boolean; status: HistoryIndexStatus };
    expect(reindexBody.started).toBe(true);
    expect(reindexBody.status.ramulusIndexedAgents).toBe(1);
    expect(reindexBody.status.ramulusIndexedDocs).toBeGreaterThanOrEqual(5);
    expect(reindexBody.status.lastReindexAt).not.toBeNull();
    expect(indexEvents.some((e) => e.scope === "ramulus" && e.scanning === false)).toBe(true);

    // SQLite FTS5 internal integrity check MUST pass without error!
    expect(() => h.host.repo.db.exec("INSERT INTO conv_fts(conv_fts) VALUES('integrity-check')")).not.toThrow();
  });

  it("keeps deferred fields consistent with scoped snapshots for devices and Agents", async () => {
    const h = await startHarness();
    const ws = (await addWorkspace(h.host, join(h.cfg.home, "device"), "Device")).result!.workspaceId!;
    const other = (await addWorkspace(h.host, join(h.cfg.home, "hidden"), "Hidden")).result!.workspaceId!;
    seedAgent(h.host, { id: "a-visible", workspaceId: ws, title: "visible" });
    seedAgent(h.host, { id: "a-hidden", workspaceId: other, title: "hidden" });
    const device = await h.createDeviceHeaders({ workspaceIds: [ws], capabilities: ["read"] });
    for (const headers of [device.headers, h.createAgentHeaders("a-visible")]) {
      const full = await h.get("/api/snapshot?archivedLimit=0", headers);
      const deferred = await h.get("/api/snapshot/deferred", headers);
      expect(full.status).toBe(200);
      expect(deferred.status).toBe(200);
      const snapshot = await full.json();
      const slices = await deferred.json();
      expect(slices).toHaveProperty("reports");
      for (const [key, value] of Object.entries(slices)) expect(value, key).toEqual(snapshot[key] ?? []);
    }
  });

  it("applies workspace access and filters before bounding short search", async () => {
    const h = await startHarness();
    const visible = (await addWorkspace(h.host, join(h.cfg.home, "selected"), "Selected")).result!.workspaceId!;
    const other = (await addWorkspace(h.host, join(h.cfg.home, "other"), "Other")).result!.workspaceId!;
    const seedMessages = (workspaceId: string, n: number) => {
      const items = Array.from(
        { length: n },
        (_, order): SeedItem => ({
          id: `message-${workspaceId}-${order}`,
          kind: "user_message",
          order,
          createdAt: Date.now() + order,
          text: workspaceId === visible ? "卡顿了" : "unrelated",
          mentions: [],
        }),
      );
      seedAgent(h.host, {
        id: `agent-${workspaceId}`,
        title: "Test",
        workspaceId,
        turns: [{ id: `turn-${workspaceId}`, index: 1, items }],
      });
    };
    seedMessages(visible, 1);
    seedMessages(other, 1501);
    const device = await h.createDeviceHeaders({ workspaceIds: [visible], capabilities: ["read"] });
    const url = `${HistoryRoutes.historySearch}?q=${encodeURIComponent("卡顿")}`;
    for (const res of [await h.get(url, device.headers), await h.get(`${url}&workspaceId=${visible}`)]) {
      const result = (await res.json()) as HistorySearchResponse;
      expect(result.hits.map((hit) => hit.session.workspaceId)).toEqual([visible]);
      expect(result.truncated).toBe(false);
    }
    await expect((await h.get(url)).json()).resolves.toMatchObject({ truncated: true });
  });

  it("supports hybrid search (multi-word AND, CJK, short fallback, quotes, -exclude, qualifiers, facets, pagination, /api/search/agents)", async () => {
    const now = 1_760_000_000_000;
    const h = await startHarness({ now: () => now });
    const ws1Dir = join(h.cfg.home, "ws-core");
    const ws2Dir = join(h.cfg.home, "ws-ui");
    const ws1Id = (await addWorkspace(h.host, ws1Dir, "Core")).result!.workspaceId!;
    const ws2Id = (await addWorkspace(h.host, ws2Dir, "Workbench")).result!.workspaceId!;

    seedAgent(h.host, {
      id: "a-search-1",
      workspaceId: ws1Id,
      title: "Fix SQLite WAL timeout bug",
      executor: "claude",
      model: "claude-sonnet-4-5",
      createdAt: now - 3 * 86_400_000,
      updatedAt: now - 2 * 3_600_000, // within day
      turns: [
        {
          id: "t-s1-1",
          index: 1,
          items: [
            {
              id: "i-s1-u",
              order: 0,
              createdAt: now - 2 * 3_600_000,
              kind: "user_message",
              text: 'Handle "outcome_unknown" receipt and 数据库连接池锁竞争 timeout cleanly',
              mentions: [],
            },
            {
              id: "i-s1-t",
              order: 1,
              createdAt: now - 2 * 3_600_000 + 10,
              kind: "tool_call",
              callId: "tc-s1",
              toolKind: "edit",
              title: "Edit storage/repo.ts",
              input: {},
              output: "TOOL_AUX_LOG_MARKER applied patch ok",
              status: "completed",
              exitCode: 0,
              locations: [{ path: "apps/host/src/storage/repo.ts", line: 10 }],
              diffs: [{ path: "apps/host/src/storage/repo.ts", oldText: "a", newText: "b" }],
            },
            {
              id: "i-s1-r",
              order: 2,
              createdAt: now - 2 * 3_600_000 + 20,
              kind: "reasoning",
              text: "REASONING_PRIVATE_THOUGHT_XYZ analyzing deadlock graph",
              streaming: false,
            },
          ],
          usage: { inputTokens: 1200, outputTokens: 400, costUsd: 0.25 },
        },
      ],
    });

    seedAgent(h.host, {
      id: "a-search-2",
      workspaceId: ws1Id,
      title: "Worktree merge conflict diagnostics",
      executor: "codex",
      model: "gpt-6-luna",
      archived: true,
      archivedAt: now - 10 * 86_400_000,
      createdAt: now - 12 * 86_400_000,
      updatedAt: now - 10 * 86_400_000, // within month, outside week
      turns: [
        {
          id: "t-s2-1",
          index: 1,
          items: [
            {
              id: "i-s2-u",
              order: 0,
              createdAt: now - 10 * 86_400_000,
              kind: "user_message",
              text: "Debug worktree merge SQLite lock contention",
              mentions: [],
            },
            {
              id: "i-s2-e",
              order: 1,
              createdAt: now - 10 * 86_400_000 + 10,
              kind: "error",
              code: "MERGE_CONFLICT",
              message: "conflict in worktree rebase",
              retryable: false,
            },
          ],
          usage: { inputTokens: 800, outputTokens: 200, costUsd: 0.08 },
        },
      ],
    });

    seedAgent(h.host, {
      id: "a-search-3",
      workspaceId: ws2Id,
      title: "AI palette polish",
      executor: "pi",
      model: "gemini-2.5-pro",
      createdAt: now - 45 * 86_400_000,
      updatedAt: now - 45 * 86_400_000, // older (>30d)
      turns: [
        {
          id: "t-s3-1",
          index: 1,
          items: [
            {
              id: "i-s3-a",
              order: 0,
              createdAt: now - 45 * 86_400_000,
              kind: "agent_message",
              text: "Refined AI palette glass transitions for desktop and mobile",
              streaming: false,
            },
          ],
          usage: { inputTokens: 300, outputTokens: 150, costUsd: 0.02 },
        },
      ],
    });

    // 1. Multi-word AND + quoted phrase + exact UTF-16 highlights
    const q1 = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=${encodeURIComponent('"outcome_unknown" timeout')}`)
    ).json()) as HistorySearchResponse;
    expect(q1.totalHits).toBe(1);
    expect(q1.hits[0]?.session.agentId).toBe("a-search-1");
    expect(q1.hits[0]?.snippets.length).toBeGreaterThan(0);
    const sn = q1.hits[0]!.snippets[0]!;
    expect(sn.highlights.length).toBeGreaterThan(0);
    for (const [s, e] of sn.highlights) {
      const piece = sn.text.slice(s, e).toLowerCase();
      expect(["outcome_unknown", "timeout"]).toContain(piece);
    }

    // 2. Exclusion term (`sqlite -merge`) drops a-search-2
    const qExcl = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=${encodeURIComponent("sqlite -merge")}`)
    ).json()) as HistorySearchResponse;
    expect(qExcl.hits.map((x) => x.session.agentId)).toEqual(["a-search-1"]);

    // 3. CJK 3+ char trigram search
    const qCjk = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=${encodeURIComponent("数据库连接池")}`)
    ).json()) as HistorySearchResponse;
    expect(qCjk.hits.map((x) => x.session.agentId)).toEqual(["a-search-1"]);
    expect(qCjk.shortQueryFallback).toBeUndefined();

    // 4. Pure short query (1-2 chars) triggers bounded fallback
    const qShort = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=${encodeURIComponent("锁")}`)
    ).json()) as HistorySearchResponse;
    expect(qShort.shortQueryFallback).toBe(true);
    expect(qShort.hits.map((x) => x.session.agentId)).toEqual(["a-search-1"]);

    const qShortEn = (await (await h.get(`${HistoryRoutes.historySearch}?q=AI`)).json()) as HistorySearchResponse;
    expect(qShortEn.shortQueryFallback).toBe(true);
    expect(qShortEn.hits.map((x) => x.session.agentId)).toEqual(["a-search-3"]);

    // 5. Qualifiers: file:, exec:, has:diff, has:error, is:archived, after:7d
    const qFile = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=${encodeURIComponent("file:storage/repo.ts")}`)
    ).json()) as HistorySearchResponse;
    expect(qFile.hits.map((x) => x.session.agentId)).toEqual(["a-search-1"]);

    const qArchivedErr = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=${encodeURIComponent("is:archived has:error exec:codex")}`)
    ).json()) as HistorySearchResponse;
    expect(qArchivedErr.hits.map((x) => x.session.agentId)).toEqual(["a-search-2"]);

    const qAfter7d = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=${encodeURIComponent("after:7d has:diff")}`)
    ).json()) as HistorySearchResponse;
    expect(qAfter7d.hits.map((x) => x.session.agentId)).toEqual(["a-search-1"]);

    // 6. Reasoning & tool aux flags
    const qReasonOn = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=REASONING_PRIVATE_THOUGHT_XYZ`)
    ).json()) as HistorySearchResponse;
    expect(qReasonOn.totalHits).toBe(1);
    const qReasonOff = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=REASONING_PRIVATE_THOUGHT_XYZ&includeReasoning=0`)
    ).json()) as HistorySearchResponse;
    expect(qReasonOff.totalHits).toBe(0);

    const qToolAuxOn = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=TOOL_AUX_LOG_MARKER`)
    ).json()) as HistorySearchResponse;
    expect(qToolAuxOn.totalHits).toBe(1);
    const qToolAuxOff = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=TOOL_AUX_LOG_MARKER&includeToolOutput=0`)
    ).json()) as HistorySearchResponse;
    expect(qToolAuxOff.totalHits).toBe(0);

    // 7. Sort modes (cost DESC) + cursor pagination + facets
    const page1 = (await (
      await h.get(`${HistoryRoutes.historySessions}?sort=cost&limit=2`)
    ).json()) as HistorySessionsResponse;
    expect(page1.items.map((s) => s.agentId)).toEqual(["a-search-1", "a-search-2"]);
    expect(page1.nextCursor).not.toBeNull();
    expect(page1.facets.total).toBe(3);
    expect(page1.facets.byTime.day).toBe(1);
    expect(page1.facets.byTime.month).toBe(2);
    expect(page1.facets.byTime.older).toBe(1);
    expect(page1.facets.byLifecycle.active).toBe(2);
    expect(page1.facets.byLifecycle.archived).toBe(1);

    const page2 = (await (
      await h.get(`${HistoryRoutes.historySessions}?sort=cost&limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`)
    ).json()) as HistorySessionsResponse;
    expect(page2.items.map((s) => s.agentId)).toEqual(["a-search-3"]);
    expect(page2.nextCursor).toBeNull();

    // 8. Upgraded GET /api/search/agents returns message hits + archived + matchedTurnIndex!
    const agentSearch = (await (
      await h.get(`${Routes.searchAgents}?q=${encodeURIComponent("outcome_unknown")}&includeMessages=1`)
    ).json()) as AgentSearchHit[];
    expect(agentSearch.length).toBe(1);
    expect(agentSearch[0]?.agentId).toBe("a-search-1");
    expect(agentSearch[0]?.matchedIn).toContain("message");
    expect(agentSearch[0]?.matchedTurnIndex).toBe(1);

    const agentSearchArchived = (await (
      await h.get(`${Routes.searchAgents}?q=${encodeURIComponent("rebase")}&includeArchived=1`)
    ).json()) as AgentSearchHit[];
    expect(agentSearchArchived.length).toBe(1);
    expect(agentSearchArchived[0]?.agentId).toBe("a-search-2");
    expect(agentSearchArchived[0]?.archived).toBe(true);
    expect(agentSearchArchived[0]?.matchedIn).toContain("message");
  });

  it("supports branch: filtering, redacted Markdown/JSON exports, and on-demand per-workspace native discovery without background native tables", async () => {
    let listCalls = 0;
    const fakeAdapter = createFakeAdapter({
      id: "claude",
      name: "Claude Code",
      capabilities: { nativeSessions: true },
    });
    fakeAdapter.listNativeSessions = async (cwd) => {
      listCalls += 1;
      return [
        {
          executor: "claude",
          nativeId: "claude-sess-1",
          title: "Imported Claude Session",
          cwd,
          updatedAt: 1_760_000_000_000,
          turnCount: 2,
          preview: "Already linked in Ramulus",
        },
        {
          executor: "claude",
          nativeId: "claude-sess-2",
          title: "Unimported CLI Session",
          cwd,
          updatedAt: 1_760_000_005_000,
          turnCount: 3,
          preview: "Available for explicit import",
        },
      ];
    };

    const h = await startHarness({ adapters: [fakeAdapter] });
    await h.host.executors.refresh();

    // Pure-Ramulus DB must NOT create native_sessions_cache or native_fts* tables!
    const tables = h.host.repo.db
      .stmt<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name);
    expect(tables).not.toContain("native_sessions_cache");
    expect(tables).not.toContain("native_fts_docs");
    expect(tables).not.toContain("native_fts");
    expect(tables).not.toContain("native_fts_aux");

    const ws1Dir = join(h.cfg.home, "ws-feat");
    const ws2Dir = join(h.cfg.home, "ws-main");
    mkdirSync(join(ws1Dir, ".git"), { recursive: true });
    writeFileSync(join(ws1Dir, ".git", "HEAD"), "ref: refs/heads/feat/history-search\n");
    mkdirSync(join(ws2Dir, ".git"), { recursive: true });
    writeFileSync(join(ws2Dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const ws1Id = (await addWorkspace(h.host, ws1Dir, "Feature WS")).result!.workspaceId!;
    const ws2Id = (await addWorkspace(h.host, ws2Dir, "Main WS")).result!.workspaceId!;

    seedAgent(h.host, {
      id: "a-branch-feat",
      workspaceId: ws1Id,
      title: "Pure-Ramulus History Search",
      executor: "claude",
      nativeRef: { executor: "claude", nativeId: "claude-sess-1" },
      turns: [
        {
          id: "t-br-1",
          index: 1,
          items: [
            {
              id: "i-br-u",
              order: 0,
              createdAt: 1_760_000_000_000,
              kind: "user_message",
              text: "Inspect BRANCH_EXPORT_PHRASE with sk-ant-secret123456789012",
              mentions: [],
            },
            {
              id: "i-br-a",
              order: 1,
              createdAt: 1_760_000_005_000,
              kind: "agent_message",
              text: "Completed analysis of BRANCH_EXPORT_PHRASE safely.",
              streaming: false,
            },
          ],
        },
      ],
    });
    seedAgent(h.host, {
      id: "a-branch-main",
      workspaceId: ws2Id,
      title: "Main branch maintenance",
      executor: "codex",
      turns: [
        {
          id: "t-br-m1",
          index: 1,
          items: [
            {
              id: "i-br-mu",
              order: 0,
              createdAt: 1_760_000_001_000,
              kind: "user_message",
              text: "Inspect BRANCH_EXPORT_PHRASE on main branch",
              mentions: [],
            },
          ],
        },
      ],
    });

    // 1. First-class branch filter on both /api/history/sessions and /api/history/search (`branch:` qualifier)
    const byBranchList = (await (
      await h.get(`${HistoryRoutes.historySessions}?branch=feat/history`)
    ).json()) as HistorySessionsResponse;
    expect(byBranchList.items.map((s) => s.agentId)).toEqual(["a-branch-feat"]);
    expect(byBranchList.items[0]?.branch).toBe("feat/history-search");

    const byBranchSearch = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=${encodeURIComponent("branch:feat/history BRANCH_EXPORT_PHRASE")}`)
    ).json()) as HistorySearchResponse;
    expect(byBranchSearch.totalHits).toBe(1);
    expect(byBranchSearch.hits[0]?.session.agentId).toBe("a-branch-feat");

    // 2. Redacted Markdown & JSON exports of Ramulus sessions
    const expMdRes = await h.get(
      `${HistoryRoutes.historyExport}?key=${encodeURIComponent("ramulus:a-branch-feat")}&format=markdown`,
    );
    expect(expMdRes.status).toBe(200);
    const expMd = (await expMdRes.json()) as HistoryExportResult;
    expect(expMd.mime).toContain("text/markdown");
    expect(expMd.content).toContain("BRANCH_EXPORT_PHRASE");
    expect(expMd.content).not.toContain("sk-ant-secret123456789012");

    const expJsonRes = await h.get(
      `${HistoryRoutes.historyExport}?key=${encodeURIComponent("ramulus:a-branch-feat")}&format=json`,
    );
    expect(expJsonRes.status).toBe(200);
    const expJson = (await expJsonRes.json()) as HistoryExportResult;
    expect(expJson.mime).toContain("application/json");
    expect(expJson.content).not.toContain("sk-ant-secret123456789012");
    expect(JSON.parse(expJson.content).turns.length).toBe(1);

    // 3. On-demand single-workspace native discovery (`?unimported=1&refresh=1`) runs ONLY when explicitly called,
    // filters out already-imported sessions (`claude-sess-1`), and returns unimported sessions (`claude-sess-2`).
    expect(listCalls).toBe(0);
    const allNative = (await (
      await h.get(`/api/workspaces/${encodeURIComponent(ws1Id)}/native-sessions?refresh=1`)
    ).json()) as NativeSessionSummary[];
    expect(listCalls).toBe(1);
    expect(allNative.map((s) => s.nativeId)).toEqual(["claude-sess-2", "claude-sess-1"]);

    const unimportedNative = (await (
      await h.get(`/api/workspaces/${encodeURIComponent(ws1Id)}/native-sessions?unimported=1`)
    ).json()) as NativeSessionSummary[];
    // Reuses short workspace cache when refresh=0, still excludes linked claude-sess-1!
    expect(listCalls).toBe(1);
    expect(unimportedNative.map((s) => s.nativeId)).toEqual(["claude-sess-2"]);
  });

  it("handles idempotent agent.importNativeSession (active & restoreIfArchived) and atomic agent.archiveBatch with partial blockers", async () => {
    const fakeAdapter = createFakeAdapter({ id: "fake", name: "Fake" });
    // Attach readNativeHistory so importNativeSession imports real turns
    fakeAdapter.readNativeHistory = async () => [
      {
        turnIndex: 1,
        userText: "Hello imported native",
        assistantText: "Welcome back",
        status: "completed",
        timestamp: 1_750_000_000_000,
      },
    ];
    const h = await startHarness({ adapters: [fakeAdapter] });
    const wsDir = join(h.cfg.home, "ws-import");
    const wsId = (await addWorkspace(h.host, wsDir, "ImportWS")).result!.workspaceId!;

    // 1. First import creates Agent
    const imp1 = await executeCommand(h.host, {
      type: "agent.importNativeSession",
      commandId: "cmd-imp-001",
      workspaceId: wsId,
      nativeRef: { executor: "fake", nativeId: "nat-100" },
      permissionMode: "auto",
    });
    expect(imp1.status).toBe("accepted");
    expect(imp1.result?.alreadyExisted).toBe("false");
    expect(imp1.result?.restored).toBe("false");
    const importedId = imp1.result!.agentId!;

    // 2. Second import while active is idempotent (no duplicate created)
    const imp2 = await executeCommand(h.host, {
      type: "agent.importNativeSession",
      commandId: "cmd-imp-002",
      workspaceId: wsId,
      nativeRef: { executor: "fake", nativeId: "nat-100" },
      permissionMode: "auto",
    });
    expect(imp2.status).toBe("accepted");
    expect(imp2.result).toEqual({ agentId: importedId, alreadyExisted: "true", restored: "false" });
    expect(h.host.repo.agents().filter((a) => a.nativeRef?.nativeId === "nat-100").length).toBe(1);

    // 3. Archive it -> sets archivedAt
    const arch1 = await executeCommand(h.host, {
      type: "agent.archive",
      commandId: "cmd-arch-001",
      agentId: importedId,
      archived: true,
    });
    expect(arch1.status).toBe("accepted");
    expect(h.host.repo.agent(importedId)?.archived).toBe(true);
    expect(h.host.repo.agent(importedId)?.archivedAt).toBeTypeOf("number");

    // 4. Import with restoreIfArchived: false keeps it archived
    const impNoRestore = await executeCommand(h.host, {
      type: "agent.importNativeSession",
      commandId: "cmd-imp-003",
      workspaceId: wsId,
      nativeRef: { executor: "fake", nativeId: "nat-100" },
      permissionMode: "auto",
      restoreIfArchived: false,
    });
    expect(impNoRestore.result).toEqual({ agentId: importedId, alreadyExisted: "true", restored: "false" });
    expect(h.host.repo.agent(importedId)?.archived).toBe(true);

    // 5. Import with default restoreIfArchived: true restores it!
    const impRestore = await executeCommand(h.host, {
      type: "agent.importNativeSession",
      commandId: "cmd-imp-004",
      workspaceId: wsId,
      nativeRef: { executor: "fake", nativeId: "nat-100" },
      permissionMode: "auto",
    });
    expect(impRestore.result).toEqual({ agentId: importedId, alreadyExisted: "true", restored: "true" });
    expect(h.host.repo.agent(importedId)?.archived).toBe(false);
    expect(h.host.repo.agent(importedId)?.archivedAt).toBeNull();

    // 6. agent.archiveBatch with 2 idle + 1 running (auto-stopped & archived) + 1 enabled-schedule target (blocked)
    seedAgent(h.host, { id: "a-batch-1", workspaceId: wsId, title: "Idle One", state: "idle" });
    seedAgent(h.host, { id: "a-batch-2", workspaceId: wsId, title: "Idle Two", state: "done" });
    seedAgent(h.host, { id: "a-batch-busy", workspaceId: wsId, title: "Running Three", state: "running" });
    seedAgent(h.host, { id: "a-batch-sched", workspaceId: wsId, title: "Scheduled Four", state: "idle" });
    const schedCreate = await executeCommand(h.host, {
      type: "schedule.create",
      commandId: "cmd-batch-sched",
      workspaceId: wsId,
      enabled: true,
      spec: {
        title: "Keep Scheduled Four active",
        timeZone: "UTC",
        cadence: { kind: "daily", hour: 9, minute: 0 },
        missedPolicy: "skip",
        target: { kind: "agent", agentId: "a-batch-sched", text: "ping" },
      },
    });
    expect(schedCreate.status).toBe("accepted");

    const batchRes = await executeCommand(h.host, {
      type: "agent.archiveBatch",
      commandId: "cmd-batch-001",
      agentIds: ["a-batch-1", "a-batch-2", "a-batch-busy", "a-batch-sched"],
      archived: true,
    });
    expect(batchRes.status).toBe("accepted");
    expect(batchRes.result?.succeededCount).toBe("3");
    expect(batchRes.result?.blockedCount).toBe("1");
    expect(JSON.parse(batchRes.result!.succeededIds!)).toEqual(["a-batch-1", "a-batch-2", "a-batch-busy"]);
    const blocked = JSON.parse(batchRes.result!.blocked!) as Array<{ agentId: string; code: string; message: string }>;
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.agentId).toBe("a-batch-sched");
    expect(blocked[0]?.code).toBe("busy");
    expect(h.host.repo.agent("a-batch-1")?.archived).toBe(true);
    expect(h.host.repo.agent("a-batch-1")?.archivedAt).toBeTypeOf("number");
    expect(h.host.repo.agent("a-batch-2")?.archived).toBe(true);
    expect(h.host.repo.agent("a-batch-busy")?.archived).toBe(true);
    expect(h.host.repo.agent("a-batch-busy")?.state).not.toBe("running");
    expect(h.host.repo.agent("a-batch-sched")?.archived).toBe(false);

    // Batch restore both archived agents
    const batchRestore = await executeCommand(h.host, {
      type: "agent.archiveBatch",
      commandId: "cmd-batch-002",
      agentIds: ["a-batch-1", "a-batch-2"],
      archived: false,
    });
    expect(batchRestore.result?.succeededCount).toBe("2");
    expect(h.host.repo.agent("a-batch-1")?.archived).toBe(false);
    expect(h.host.repo.agent("a-batch-1")?.archivedAt).toBeNull();
  });

  it("supports full-conversation search (/api/agents/:id/search), aroundTurn/afterTurn windowing, and snapshot archive window hydration", async () => {
    const h = await startHarness();
    const wsDir = join(h.cfg.home, "ws-long");
    const wsId = (await addWorkspace(h.host, wsDir, "LongWS")).result!.workspaceId!;

    const turns = Array.from({ length: 25 }, (_, i) => {
      const idx = i + 1;
      const items: SeedItem[] = [
        {
          id: `i-long-u-${idx}`,
          order: 0,
          createdAt: 1_750_000_000_000 + idx * 1000,
          kind: "user_message",
          text: idx === 12 ? "Turn 12 NEEDLE_ALPHA needle_alpha twice" : `Prompt number ${idx}`,
          mentions: [],
        },
        {
          id: `i-long-a-${idx}`,
          order: 1,
          createdAt: 1_750_000_000_000 + idx * 1000 + 100,
          kind: "agent_message",
          text: idx === 3 ? "Early reply with NEEDLE_ALPHA" : `Reply number ${idx}`,
          streaming: false,
        },
      ];
      if (idx === 18) {
        items.push({
          id: "i-long-tool-18",
          order: 2,
          createdAt: 1_750_000_000_000 + idx * 1000 + 200,
          kind: "tool_call",
          callId: "tc-18",
          toolKind: "execute",
          title: "run NEEDLE_ALPHA check",
          input: {},
          output: "exit ok",
          status: "completed",
          exitCode: 0,
          locations: [],
          diffs: [],
        });
      }
      if (idx === 20) {
        items.push({
          id: "i-long-err-20",
          order: 2,
          createdAt: 1_750_000_000_000 + idx * 1000 + 200,
          kind: "error",
          code: "E_NEEDLE",
          message: "NEEDLE_ALPHA failure",
          retryable: false,
        });
      }
      if (idx === 22) {
        items.push({
          id: "i-long-reason-22",
          order: 2,
          createdAt: 1_750_000_000_000 + idx * 1000 + 200,
          kind: "reasoning",
          text: "Thinking about NEEDLE_ALPHA invariant",
          streaming: false,
        });
      }
      return { id: `t-long-${idx}`, index: idx, items };
    });

    seedAgent(h.host, {
      id: "a-long",
      workspaceId: wsId,
      title: "Long 25-turn Conversation",
      archived: true,
      turns,
    });

    // 1. Full conversation search across all scopes
    const allRes = (await (
      await h.get(`${HistoryRoutes.agentSearch("a-long")}?q=NEEDLE_ALPHA&scope=all`)
    ).json()) as ConversationSearchResponse;
    expect(allRes.totalItems).toBe(5);
    expect(allRes.totalOccurrences).toBe(6); // turn 12 has 2 occurrences
    expect(allRes.hits.map((x) => x.turnIndex)).toEqual([3, 12, 18, 20, 22]);
    expect(allRes.hits[1]?.matchCountInItem).toBe(2);
    expect(allRes.hits[1]?.highlights.length).toBe(2);

    const toolsOnly = (await (
      await h.get(`${HistoryRoutes.agentSearch("a-long")}?q=NEEDLE_ALPHA&scope=tools`)
    ).json()) as ConversationSearchResponse;
    expect(toolsOnly.hits.map((x) => x.turnIndex)).toEqual([18]);

    const errorsOnly = (await (
      await h.get(`${HistoryRoutes.agentSearch("a-long")}?q=NEEDLE_ALPHA&scope=errors`)
    ).json()) as ConversationSearchResponse;
    expect(errorsOnly.hits.map((x) => x.turnIndex)).toEqual([20]);

    const reasonOnly = (await (
      await h.get(`${HistoryRoutes.agentSearch("a-long")}?q=NEEDLE_ALPHA&scope=reasoning`)
    ).json()) as ConversationSearchResponse;
    expect(reasonOnly.hits.map((x) => x.turnIndex)).toEqual([22]);

    // 2. aroundTurn windowing + automatic agent summary hydration for archived agent
    const aroundRes = (await (
      await h.get(`${Routes.conversation("a-long")}?aroundTurn=12&limit=6`)
    ).json()) as Conversation;
    expect(aroundRes.turns.map((t) => t.index)).toEqual([10, 11, 12, 13, 14, 15]);
    expect(aroundRes.hasMore).toBe(true);
    expect(aroundRes.hasNewer).toBe(true);
    expect(aroundRes.oldestTurnIndex).toBe(10);
    expect(aroundRes.newestTurnIndex).toBe(15);
    expect(aroundRes.agent?.id).toBe("a-long");

    // 3. afterTurn forward pagination up to the tail
    const after1 = (await (
      await h.get(`${Routes.conversation("a-long")}?afterTurn=15&limit=6`)
    ).json()) as Conversation;
    expect(after1.turns.map((t) => t.index)).toEqual([16, 17, 18, 19, 20, 21]);
    expect(after1.hasMore).toBe(true);
    expect(after1.hasNewer).toBe(true);

    const after2 = (await (
      await h.get(`${Routes.conversation("a-long")}?afterTurn=21&limit=6`)
    ).json()) as Conversation;
    expect(after2.turns.map((t) => t.index)).toEqual([22, 23, 24, 25]);
    expect(after2.hasMore).toBe(true);
    expect(after2.hasNewer).toBe(false);

    // 4. Single-agent hydration endpoint GET /api/agents/:id
    const singleRes = await h.get(HistoryRoutes.agentById("a-long"));
    expect(singleRes.status).toBe(200);
    expect(((await singleRes.json()) as Agent).id).toBe("a-long");

    // 5. Snapshot reports archivedAgentTotal
    const snap = h.host.snapshot();
    expect(snap.archivedAgentTotal).toBe(1);
  });

  it("strictly enforces the 3-actor security matrix (Operator vs DeviceGrant vs Ramulus-Agent)", async () => {
    const h = await startHarness();
    const wsA = (await addWorkspace(h.host, join(h.cfg.home, "ws-a"), "WsA")).result!.workspaceId!;
    const wsB = (await addWorkspace(h.host, join(h.cfg.home, "ws-b"), "WsB")).result!.workspaceId!;

    const agentA = seedAgent(h.host, {
      id: "a-sec-a",
      workspaceId: wsA,
      title: "Agent in Workspace A",
      turns: [
        {
          id: "t-sec-a",
          index: 1,
          items: [
            {
              id: "i-sec-a",
              order: 0,
              createdAt: Date.now(),
              kind: "user_message",
              text: "SHARED_KEYWORD in workspace A",
              mentions: [],
            },
          ],
        },
      ],
    });
    const agentB = seedAgent(h.host, {
      id: "a-sec-b",
      workspaceId: wsB,
      title: "Agent in Workspace B",
      turns: [
        {
          id: "t-sec-b",
          index: 1,
          items: [
            {
              id: "i-sec-b",
              order: 0,
              createdAt: Date.now(),
              kind: "user_message",
              text: "SHARED_KEYWORD in workspace B",
              mentions: [],
            },
          ],
        },
      ],
    });

    // Restrict Agent project scope to current_project so agentA is isolated to Workspace A (not Workspace B).
    h.host.repo.write(() =>
      h.host.repo.savePermissionSettings({ ...defaultPermissionPrefs(), agentProjectScope: "current_project" }),
    );
    const agentHeaders = h.createAgentHeaders(agentA.id);

    // Issue DeviceGrant scoped ONLY to Workspace A (read only, then read+operate)
    const deviceReadOnly = await h.createDeviceHeaders({ workspaceIds: [wsA], capabilities: ["read"] });
    const deviceConfig = await h.createDeviceHeaders({ workspaceIds: [wsA], capabilities: ["read", "operate"] });

    // 1. GET /api/history/sessions scoping
    const opList = (await (await h.get(HistoryRoutes.historySessions)).json()) as HistorySessionsResponse;
    expect(opList.items.some((s) => s.agentId === agentA.id)).toBe(true);
    expect(opList.items.some((s) => s.agentId === agentB.id)).toBe(true);

    const devList = (await (
      await h.get(HistoryRoutes.historySessions, deviceReadOnly.headers)
    ).json()) as HistorySessionsResponse;
    expect(devList.items.some((s) => s.agentId === agentA.id)).toBe(true);
    expect(devList.items.some((s) => s.agentId === agentB.id)).toBe(false);

    const agList = (await (await h.get(HistoryRoutes.historySessions, agentHeaders)).json()) as HistorySessionsResponse;
    expect(agList.items.some((s) => s.agentId === agentA.id)).toBe(true);
    expect(agList.items.some((s) => s.agentId === agentB.id)).toBe(false);

    // 2. GET /api/history/search scoping
    const agSearch = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=SHARED_KEYWORD`, agentHeaders)
    ).json()) as HistorySearchResponse;
    expect(agSearch.hits.map((x) => x.session.agentId)).toEqual([agentA.id]);

    const devSearch = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=SHARED_KEYWORD`, deviceReadOnly.headers)
    ).json()) as HistorySearchResponse;
    expect(devSearch.hits.map((x) => x.session.agentId)).toEqual([agentA.id]);

    // 3. Reindex boundaries (operator-only)
    expect((await h.post(HistoryRoutes.historyReindex, {}, deviceReadOnly.headers)).status).toBe(403);
    expect((await h.post(HistoryRoutes.historyReindex, {}, deviceConfig.headers)).status).toBe(403);
    expect((await h.post(HistoryRoutes.historyReindex, {}, agentHeaders)).status).toBe(403);
    expect((await h.post(HistoryRoutes.historyReindex, { target: "ramulus" })).status).toBe(200);

    // 4. Export boundaries
    expect((await h.get(`${HistoryRoutes.historyExport}?key=ramulus:${agentA.id}`, agentHeaders)).status).toBe(200);
    expect((await h.get(`${HistoryRoutes.historyExport}?key=ramulus:${agentB.id}`, agentHeaders)).status).toBe(403);
    expect(
      (await h.get(`${HistoryRoutes.historyExport}?key=ramulus:${agentB.id}`, deviceReadOnly.headers)).status,
    ).toBe(403);

    // 5. Agent single search & hydration boundaries
    expect(
      (await h.get(`${HistoryRoutes.agentSearch(agentA.id)}?q=SHARED_KEYWORD`, deviceReadOnly.headers)).status,
    ).toBe(200);
    expect(
      (await h.get(`${HistoryRoutes.agentSearch(agentB.id)}?q=SHARED_KEYWORD`, deviceReadOnly.headers)).status,
    ).toBe(404);
    expect((await h.get(`${HistoryRoutes.agentSearch(agentB.id)}?q=SHARED_KEYWORD`, agentHeaders)).status).toBe(403);
    expect((await h.get(HistoryRoutes.agentById(agentB.id), deviceReadOnly.headers)).status).toBe(404);
    expect((await h.get(HistoryRoutes.agentById(agentB.id), agentHeaders)).status).toBe(404);

    // 5b. Switching back to all_projects restores cross-project history visibility for non-personal projects
    h.host.repo.write(() =>
      h.host.repo.savePermissionSettings({ ...defaultPermissionPrefs(), agentProjectScope: "all_projects" }),
    );
    const agListAll = (await (
      await h.get(HistoryRoutes.historySessions, agentHeaders)
    ).json()) as HistorySessionsResponse;
    expect(agListAll.items.some((s) => s.agentId === agentB.id)).toBe(true);

    // 6. agent.archiveBatch authorization for DeviceGrant
    const noConfigRes = await h.post(
      Routes.commands,
      { type: "agent.archiveBatch", commandId: "cmd-dev-arch-1", agentIds: [agentA.id], archived: true },
      deviceReadOnly.headers,
    );
    expect(noConfigRes.status).toBe(403);

    const crossWsRes = await h.post(
      Routes.commands,
      { type: "agent.archiveBatch", commandId: "cmd-dev-arch-2", agentIds: [agentA.id, agentB.id], archived: true },
      deviceConfig.headers,
    );
    expect(crossWsRes.status).toBe(403);

    const allowedBatchRes = await h.post(
      Routes.commands,
      { type: "agent.archiveBatch", commandId: "cmd-dev-arch-3", agentIds: [agentA.id], archived: true },
      deviceConfig.headers,
    );
    expect(allowedBatchRes.status).toBe(200);
    const allowedReceipt = (await allowedBatchRes.json()) as Receipt;
    expect(allowedReceipt.status).toBe("accepted");
    expect(allowedReceipt.result?.succeededCount).toBe("1");
  });

  it("extracts Item kinds with bounded truncation, removes withdrawn follow-ups, excludes permission_request, supports SSE history frames, and scopes archivedAgentTotal", async () => {
    const h = await startHarness();
    const ws1Dir = join(h.cfg.home, "ws-one");
    const ws2Dir = join(h.cfg.home, "ws-two");
    const ws1Id = (await addWorkspace(h.host, ws1Dir, "One")).result!.workspaceId!;
    const ws2Id = (await addWorkspace(h.host, ws2Dir, "Two")).result!.workspaceId!;

    // 1. Bounded truncation (tool_call output, reasoning) & withdrawn follow_up removal
    const hugeToolOut = `${"H".repeat(10_000)}MIDDLE_DROPPED_SENTINEL${"T".repeat(10_000)}`;
    const hugeReasoning = "R".repeat(20_000);
    const toolDoc = extractItemSearchDoc({
      id: "i-t-big",
      agentId: "a1",
      turnId: "t1",
      order: 0,
      createdAt: 1,
      kind: "tool_call",
      callId: "c1",
      toolKind: "execute",
      title: "big output",
      input: {},
      output: hugeToolOut,
      status: "completed",
      exitCode: 0,
      locations: [],
      diffs: [],
    });
    expect(toolDoc.action).toBe("upsert");
    expect(toolDoc.aux!.length).toBeLessThan(3_000);
    expect(toolDoc.aux).not.toContain("MIDDLE_DROPPED_SENTINEL");

    const reasonDoc = extractItemSearchDoc({
      id: "i-r-big",
      agentId: "a1",
      turnId: "t1",
      order: 1,
      createdAt: 1,
      kind: "reasoning",
      text: hugeReasoning,
      streaming: false,
    });
    expect(reasonDoc.action).toBe("upsert");
    expect(reasonDoc.aux!.length).toBeLessThanOrEqual(3_072);

    // Follow-up pending -> indexed, then withdrawn -> deleted from conv_fts_docs!
    seedAgent(h.host, {
      id: "a-fu",
      workspaceId: ws1Id,
      title: "Follow-up & Cross-Turn Search",
      turns: [
        {
          id: "t-fu-1",
          index: 1,
          items: [
            {
              id: "i-fu-u1",
              order: 0,
              createdAt: 1_760_000_000_000,
              kind: "user_message",
              text: "Turn one mentions ALPHA_CROSS_TERM",
              mentions: [],
            },
            {
              id: "i-fu-pend",
              order: 1,
              createdAt: 1_760_000_000_100,
              kind: "follow_up",
              text: "PENDING_FOLLOWUP_UNIQUE_XYZ",
              mentions: [],
              position: 0,
              revision: 0,
              status: "pending",
              afterTurnId: "t-fu-1",
              admittedTurnId: null,
            },
          ],
        },
        {
          id: "t-fu-2",
          index: 2,
          items: [
            {
              id: "i-fu-a2",
              order: 0,
              createdAt: 1_760_000_000_200,
              kind: "agent_message",
              text: "Turn two mentions BETA_CROSS_TERM and 锁",
              streaming: false,
            },
          ],
        },
      ],
    });

    // Cross-turn multi-word AND + mixed long+short term query works across Turn 1 and Turn 2!
    const crossSearch = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=${encodeURIComponent("ALPHA_CROSS_TERM BETA_CROSS_TERM 锁")}`)
    ).json()) as HistorySearchResponse;
    expect(crossSearch.hits.map((x) => x.session.agentId)).toEqual(["a-fu"]);

    // Withdrawing follow-up deletes its FTS row cleanly
    expect((await (await h.get(`${HistoryRoutes.historySearch}?q=PENDING_FOLLOWUP_UNIQUE_XYZ`)).json()).totalHits).toBe(
      1,
    );
    h.host.repo.write(() => {
      h.host.repo.saveItem({
        id: "i-fu-pend",
        agentId: "a-fu",
        turnId: "t-fu-1",
        order: 1,
        createdAt: 1_760_000_000_100,
        kind: "follow_up",
        text: "PENDING_FOLLOWUP_UNIQUE_XYZ",
        mentions: [],
        position: 0,
        revision: 1,
        status: "withdrawn",
        afterTurnId: "t-fu-1",
        admittedTurnId: null,
      });
    });
    expect((await (await h.get(`${HistoryRoutes.historySearch}?q=PENDING_FOLLOWUP_UNIQUE_XYZ`)).json()).totalHits).toBe(
      0,
    );

    // Permission requests are excluded from history search, in-conversation search, and JSON/Markdown exports,
    // and any legacy indexed permission_request docs are purged on startup.
    const permItem: Item = {
      id: "i-fu-perm",
      agentId: "a-fu",
      turnId: "t-fu-1",
      order: 2,
      createdAt: 1_760_000_000_150,
      kind: "permission_request",
      requestId: "req-perm-secret",
      toolCallId: null,
      title: "DELETE_PERM_TRACE_SENTINEL",
      detail: "$ rm -rf /tmp/perm-sentinel",
      options: [{ id: "allow_always", label: "Allow always", kind: "allow_always" }],
      status: "answered",
      decisionId: "allow_always",
      decision: "Allow always",
      decidedAt: 1_760_000_000_160,
    };
    expect(extractItemSearchDoc(permItem)).toEqual({ action: "delete" });
    h.host.repo.write(() => {
      h.host.repo.saveItem(permItem);
    });
    expect((await (await h.get(`${HistoryRoutes.historySearch}?q=DELETE_PERM_TRACE_SENTINEL`)).json()).totalHits).toBe(
      0,
    );
    const inChatPermSearch = (await (
      await h.get(`${HistoryRoutes.agentSearch("a-fu")}?q=DELETE_PERM_TRACE_SENTINEL&scope=all`)
    ).json()) as ConversationSearchResponse;
    expect(inChatPermSearch.hits).toHaveLength(0);
    const jsonExport = (await (
      await h.get(`${HistoryRoutes.historyExport}?key=${encodeURIComponent("ramulus:a-fu")}&format=json`)
    ).json()) as HistoryExportResult;
    expect(jsonExport.content).not.toContain("permission_request");
    expect(jsonExport.content).not.toContain("DELETE_PERM_TRACE_SENTINEL");

    // Simulate a legacy pre-upgrade indexed permission_request row and confirm startup cleanup purges it cleanly.
    h.host.repo.db.transaction(() => {
      const ins = h.host.repo.db
        .stmt<
          [
            string,
            string,
            string,
            string,
            number,
            string,
            string,
            string,
            string,
            number,
            string,
            string,
            string,
            number,
            number,
          ]
        >(
          `INSERT INTO conv_fts_docs
             (doc_key, agent_id, workspace_id, turn_id, turn_idx, item_id, kind, field_hint, context_label, created_at, title, meta, text_hash, has_primary, has_aux)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "item:legacy-perm",
          "a-fu",
          ws1Id,
          "t-fu-1",
          1,
          "legacy-perm",
          "permission_request",
          "tool",
          "legacy",
          1_760_000_000_170,
          "LEGACY_PERM_INDEX_SENTINEL",
          "Allow always",
          "legacy-hash",
          1,
          0,
        );
      h.host.repo.db
        .stmt<[number, string, string, string]>("INSERT INTO conv_fts(rowid, title, meta, content) VALUES (?, ?, ?, ?)")
        .run(Number(ins.lastInsertRowid), "LEGACY_PERM_INDEX_SENTINEL", "Allow always", "");
    })();
    expect((await (await h.get(`${HistoryRoutes.historySearch}?q=LEGACY_PERM_INDEX_SENTINEL`)).json()).totalHits).toBe(
      1,
    );
    const startupIndexer = new ConversationSearchIndexer({ db: h.host.repo.db, repo: h.host.repo });
    startupIndexer.dispose();
    expect((await (await h.get(`${HistoryRoutes.historySearch}?q=LEGACY_PERM_INDEX_SENTINEL`)).json()).totalHits).toBe(
      0,
    );
    expect(() => h.host.repo.db.exec("INSERT INTO conv_fts(conv_fts) VALUES('integrity-check')")).not.toThrow();

    // 3. Snapshot archive windowing & scoped archivedAgentTotal for DeviceGrant
    seedAgent(h.host, {
      id: "a-arch-1",
      workspaceId: ws1Id,
      title: "Archived WS1 #1",
      archived: true,
      updatedAt: 1000,
    });
    seedAgent(h.host, {
      id: "a-arch-2",
      workspaceId: ws1Id,
      title: "Archived WS1 #2",
      archived: true,
      updatedAt: 2000,
    });
    seedAgent(h.host, { id: "a-arch-ws2", workspaceId: ws2Id, title: "Archived WS2", archived: true, updatedAt: 3000 });

    const windowed = h.host.repo.snapshotAgents(1);
    expect(windowed.archivedAgentTotal).toBe(3);
    expect(windowed.agents.filter((a) => a.archived).map((a) => a.id)).toEqual(["a-arch-ws2"]);

    const devWs1 = await h.createDeviceHeaders({ workspaceIds: [ws1Id], capabilities: ["read"] });
    const devSnap = (await (await h.get(Routes.snapshot, devWs1.headers)).json()) as {
      archivedAgentTotal?: number;
      agents: Agent[];
    };
    expect(devSnap.archivedAgentTotal).toBe(2); // ONLY ws1's archived agents, NOT ws2's!

    // 4. SSE emits `event: history` frame for history.index.updated
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${h.url}${Routes.events}?since=${h.host.repo.lastSeq()}`, {
      headers: h.operatorHeaders,
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    // Wait for initial ": connected" chunk, then trigger reindex to receive `event: history`
    let sseBuf = "";
    const readUntil = async (needle: string): Promise<string> => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !sseBuf.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
      }
      return sseBuf;
    };
    await readUntil(": connected");
    await h.post(HistoryRoutes.historyReindex, { target: "ramulus" });
    const received = await readUntil("event: history");
    sseAbort.abort();
    await reader.cancel().catch(() => {});
    expect(received).toContain("event: history");
    expect(received).toContain('"type":"history.index.updated"');
  });

  it("handles two-tier contentless FTS5 (primary-first + automatic zero-hit aux fallback), exact-title boost, skips read-tool output dumps, and maintains agents.modified_files", async () => {
    const h = await startHarness();
    const wsDir = join(h.cfg.home, "v26-perf-ws");
    const wsId = (await addWorkspace(h.host, wsDir, "V26PerfWS")).result!.workspaceId!;

    // 1. Seed a Ramulus agent with a read tool, an execute tool, a reasoning block, and a diff.
    const t0 = 1_760_000_000_000;
    seedAgent(h.host, {
      id: "a-v26-1",
      workspaceId: wsId,
      executor: "claude",
      title: "Two-tier FTS & promoted modified_files",
      createdAt: t0,
      updatedAt: t0 + 5_000,
      turns: [
        {
          id: "t-v26-1",
          index: 1,
          items: [
            {
              id: "i-v26-user",
              order: 0,
              createdAt: t0 + 100,
              kind: "user_message",
              text: "Check application startup latency",
              mentions: [],
            },
            {
              id: "i-v26-read",
              order: 1,
              createdAt: t0 + 200,
              kind: "tool_call",
              callId: "c-read",
              toolKind: "read",
              title: "Read big-config.ts",
              input: { path: "src/big-config.ts" },
              output: "READ_TOOL_DUMP_SHOULD_NOT_INDEX_SENTINEL",
              status: "completed",
              exitCode: 0,
              locations: [{ path: "src/big-config.ts", line: null }],
              diffs: [],
            },
            {
              id: "i-v26-exec",
              order: 2,
              createdAt: t0 + 300,
              kind: "tool_call",
              callId: "c-exec",
              toolKind: "execute",
              title: "Run smoke test",
              input: { command: "pnpm test" },
              output: "EXEC_AUX_ONLY_SENTINEL passed with shared token BROAD_PRIMARY_AND_AUX",
              status: "completed",
              exitCode: 0,
              locations: [],
              diffs: [{ path: "src/startup-fast.ts", oldText: "a", newText: "b" }],
            },
            {
              id: "i-v26-reason",
              order: 3,
              createdAt: t0 + 400,
              kind: "reasoning",
              text: "REASONING_AUX_ONLY_SENTINEL",
              streaming: false,
            },
          ],
        },
      ],
    });

    // Seed a second agent that matches BROAD_PRIMARY_AND_AUX in its primary body.
    seedAgent(h.host, {
      id: "a-v26-primary-only",
      workspaceId: wsId,
      executor: "claude",
      title: "Primary match for shared token",
      createdAt: t0 + 1000,
      updatedAt: t0 + 1000,
      turns: [
        {
          id: "t-v26-p1",
          index: 1,
          items: [
            {
              id: "i-v26-p-u",
              order: 0,
              createdAt: t0 + 1000,
              kind: "user_message",
              text: "Discussing BROAD_PRIMARY_AND_AUX in primary conversation",
              mentions: [],
            },
          ],
        },
      ],
    });

    // Promoted agents.modified_files column is maintained on saveItem without scanning items.
    const modRow = h.host.repo.db
      .stmt<[string], { modified_files: string | null }>("SELECT modified_files FROM agents WHERE id = ?")
      .get("a-v26-1");
    expect(JSON.parse(modRow?.modified_files ?? "[]")).toContain("src/startup-fast.ts");

    // Read-tool output body is NOT indexed in conv_fts_aux (prevents inverted-index bloat).
    const readHit = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=READ_TOOL_DUMP_SHOULD_NOT_INDEX_SENTINEL&includeToolOutput=1`)
    ).json()) as HistorySearchResponse;
    expect(readHit.totalHits).toBe(0);

    // Smart primary-first search: when primary already has hits, default search does NOT mix in noisy aux-only hits!
    const primaryFirst = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=BROAD_PRIMARY_AND_AUX`)
    ).json()) as HistorySearchResponse;
    expect(primaryFirst.hits.map((hit) => hit.session.agentId)).toEqual(["a-v26-primary-only"]);

    // Explicitly opting into tool output surfaces both primary and aux hits.
    const withAuxOptIn = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=BROAD_PRIMARY_AND_AUX&includeToolOutput=1`)
    ).json()) as HistorySearchResponse;
    expect(withAuxOptIn.hits.map((hit) => hit.session.agentId).sort()).toEqual(["a-v26-1", "a-v26-primary-only"]);

    // Automatic zero-hit aux fallback: rare aux-only tokens still match when flags are omitted!
    const auxAutoFallback = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=EXEC_AUX_ONLY_SENTINEL`)
    ).json()) as HistorySearchResponse;
    expect(auxAutoFallback.totalHits).toBe(1);
    expect(auxAutoFallback.hits[0]?.session.agentId).toBe("a-v26-1");

    const reasonAutoFallback = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=REASONING_AUX_ONLY_SENTINEL`)
    ).json()) as HistorySearchResponse;
    expect(reasonAutoFallback.totalHits).toBe(1);
    expect(reasonAutoFallback.hits[0]?.session.agentId).toBe("a-v26-1");

    // Explicit includeToolOutput=0 / includeReasoning=0 strictly blocks aux fallback!
    const auxExcluded = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=EXEC_AUX_ONLY_SENTINEL&includeToolOutput=0`)
    ).json()) as HistorySearchResponse;
    expect(auxExcluded.totalHits).toBe(0);

    const reasonExcluded = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=REASONING_AUX_ONLY_SENTINEL&includeReasoning=0`)
    ).json()) as HistorySearchResponse;
    expect(reasonExcluded.totalHits).toBe(0);

    // file: filter matches promoted agents.modified_files!
    const fileRes = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=file:startup-fast.ts`)
    ).json()) as HistorySearchResponse;
    expect(fileRes.totalHits).toBe(1);
    expect(fileRes.hits[0]?.session.agentId).toBe("a-v26-1");

    // 2. Exact-title boost: an exact title match ranks ahead of a newer partial match.
    seedAgent(h.host, {
      id: "a-exact-title",
      workspaceId: wsId,
      title: "release checklist",
      createdAt: t0 - 20_000,
      updatedAt: t0 - 20_000,
    });
    seedAgent(h.host, {
      id: "a-partial-title",
      workspaceId: wsId,
      title: "Weekly release checklist notes and follow-ups",
      createdAt: t0 + 20_000,
      updatedAt: t0 + 20_000,
    });
    const exactRes = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=${encodeURIComponent("release checklist")}`)
    ).json()) as HistorySearchResponse;
    expect(exactRes.hits[0]?.session.agentId).toBe("a-exact-title");

    // 3. Broad keyword recall: even when 60 newer noisy sessions match "application",
    // a title match on an older session is always surfaced via Pass 1 title/meta recall.
    for (let i = 0; i < 60; i++) {
      seedAgent(h.host, {
        id: `a-broad-${i}`,
        workspaceId: wsId,
        title: `Routine session ${i}`,
        createdAt: t0 + 10_000 + i * 100,
        updatedAt: t0 + 10_000 + i * 100,
        turns: [
          {
            id: `t-broad-${i}`,
            index: 1,
            items: [
              {
                id: `i-broad-${i}`,
                order: 0,
                createdAt: t0 + 10_000 + i * 100,
                kind: "agent_message",
                text: `The application configuration value is ${i}`,
                streaming: false,
              },
            ],
          },
        ],
      });
    }
    seedAgent(h.host, {
      id: "a-broad-title-old",
      workspaceId: wsId,
      title: "Application architecture blueprint",
      createdAt: t0 - 50_000,
      updatedAt: t0 - 50_000,
    });
    const broadRes = (await (
      await h.get(`${HistoryRoutes.historySearch}?q=application&limit=20`)
    ).json()) as HistorySearchResponse;
    expect(broadRes.totalHits).toBeGreaterThanOrEqual(61);
    expect(broadRes.hits.some((hit) => hit.session.agentId === "a-broad-title-old")).toBe(true);
  });

  it("bounds slow ACP adapters on /native-sessions, supports operator scope=all, and blocks restricted grants from scope=all", async () => {
    const fastClaude = createFakeAdapter({
      id: "claude",
      name: "Claude Code",
      capabilities: { nativeSessions: true },
    });
    const seenScopes: Array<string | undefined> = [];
    fastClaude.listNativeSessions = async (cwd, opts) => {
      seenScopes.push(opts?.scope);
      return [
        {
          executor: "claude",
          nativeId: opts?.scope === "all" ? "claude-other-dir" : "claude-ws-only",
          title: opts?.scope === "all" ? "Other Directory Session" : "Workspace Session",
          cwd: opts?.scope === "all" ? "/elsewhere/repo" : cwd,
          updatedAt: 1_760_000_010_000,
          turnCount: 2,
          preview: "Fast disk read",
        },
      ];
    };

    let hungAborted = false;
    let hungCalls = 0;
    const hungAcp = createFakeAdapter({
      id: "opencode",
      name: "OpenCode",
      capabilities: { nativeSessions: true },
    });
    hungAcp.listNativeSessions = (_cwd, opts) => {
      hungCalls += 1;
      return new Promise((resolve) => {
        opts?.signal?.addEventListener(
          "abort",
          () => {
            hungAborted = true;
            resolve([]);
          },
          { once: true },
        );
      });
    };

    const h = await startHarness({ adapters: [fastClaude, hungAcp] });
    await h.host.executors.refresh();
    const wsDir = join(h.cfg.home, "ws-native-scope");
    mkdirSync(wsDir, { recursive: true });
    const wsId = (await addWorkspace(h.host, wsDir, "ScopeWS")).result!.workspaceId!;

    // 1. `scope=all` without explicit executor queries disk-fast adapters immediately (skips slow ACP subprocesses!).
    const startedAll = Date.now();
    const allRes = await h.get(`/api/workspaces/${encodeURIComponent(wsId)}/native-sessions?scope=all&refresh=1`);
    expect(allRes.status).toBe(200);
    const allItems = (await allRes.json()) as NativeSessionSummary[];
    expect(allItems.map((s) => s.nativeId)).toEqual(["claude-other-dir"]);
    expect(seenScopes).toEqual(["all"]);
    expect(hungCalls).toBe(0);
    expect(Date.now() - startedAll).toBeLessThan(2_000);

    // 2. Default `scope=workspace` bounds slow ACP adapters instead of hanging for 18s+ and aborts them cleanly.
    const startedWs = Date.now();
    const wsRes = await h.get(`/api/workspaces/${encodeURIComponent(wsId)}/native-sessions?refresh=1`);
    expect(wsRes.status).toBe(200);
    const wsItems = (await wsRes.json()) as NativeSessionSummary[];
    expect(wsItems.map((s) => s.nativeId)).toEqual(["claude-ws-only"]);
    expect(hungCalls).toBe(1);
    expect(hungAborted).toBe(true);
    expect(Date.now() - startedWs).toBeLessThan(5_000);

    // 3. Restricted DeviceGrant (selected_workspaces) and Ramulus-Agent tokens are blocked from `scope=all` with 403.
    const restrictedDevice = await h.createDeviceHeaders({ workspaceIds: [wsId], capabilities: ["read", "operate"] });
    const restrictedRes = await h.get(
      `/api/workspaces/${encodeURIComponent(wsId)}/native-sessions?scope=all`,
      restrictedDevice.headers,
    );
    expect(restrictedRes.status).toBe(403);

    const seeded = seedAgent(h.host, { id: "a-native-scope-agent", workspaceId: wsId, title: "Scoped Agent" });
    const agentRes = await h.get(
      `/api/workspaces/${encodeURIComponent(wsId)}/native-sessions?scope=all`,
      h.createAgentHeaders(seeded.id),
    );
    expect(agentRes.status).toBe(403);
  });
});
