import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@ramulus/client";
import { type LibraryEntry, Snapshot } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configuredDirectRoutes } from "./connections/relay-runtime.ts";
import { createHost, type HostInstance } from "./host.ts";
import { watchLinkedInstructions } from "./runtime/linked-instructions.ts";
import { HostHealthRegistry, installProcessGuards } from "./runtime/resilience.ts";
import { SecretVault } from "./security/vault.ts";
import { createApp } from "./server.ts";
import { countPendingAgents, openDb, repairFtsIndexIfCorrupt } from "./storage/db.ts";
import { Repo } from "./storage/repo.ts";
import { runMaintenanceCheckpoint } from "./storage/wal-checkpoints.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeIsolatedHost(options?: { root?: string; dataDir?: string; home?: string }) {
  const root = options?.root ?? mkdtempSync(join(tmpdir(), "ramulus-host-resilience-"));
  const dataDir = options?.dataDir ?? join(root, "data");
  const home = options?.home ?? join(root, "home");
  const wsDir = join(root, "ws");
  mkdirSync(wsDir, { recursive: true });
  const adapter = createControlledAdapter();
  const host: HostInstance = createHost(
    {
      host: "127.0.0.1",
      port: 0,
      hostName: "resilience-host",
      dataDir,
      home,
      personalDir: join(home, "personal"),
      webDist: null,
    },
    { adapters: [adapter], probeOnStart: false },
  );
  const app = createApp(host);
  const client = createHostClient({
    baseUrl: "http://127.0.0.1:4317",
    token: host.token,
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      return Promise.resolve(app.fetch(req, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }));
    },
  });
  return { root, dataDir, home, wsDir, adapter, host, app, client };
}

describe("Host fault tolerance and self-healing", () => {
  it("only polls linked instructions while native sync has active files", async () => {
    const { host, root } = makeIsolatedHost();
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });
    const linkedFile = join(root, "instructions.md");
    writeFileSync(linkedFile, "initial");
    const entry: LibraryEntry = {
      id: "linked",
      createdAt: Date.now(),
      revision: 1,
      targets: [],
      resource: { kind: "instruction", name: "Linked", text: "initial", order: 1, linkedFile },
    };
    const settings = host.repo.librarySettings();
    const setEnabled = (enabled: boolean) =>
      host.repo.write(() =>
        host.repo.saveLibrarySettings({ ...settings, nativeSync: { ...settings.nativeSync, enabled } }),
      );
    const sync = vi.fn();
    const library = vi.spyOn(host.repo, "library");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stop = watchLinkedInstructions(host.repo, host.health, sync);
    try {
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(library).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      host.repo.write(() => host.repo.saveLibraryEntry(entry));
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      expect(sync).not.toHaveBeenCalled();
      writeFileSync(linkedFile, "modified externally");
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
      expect(library).toHaveBeenCalledTimes(2);
      setEnabled(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(0);
      setEnabled(true);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      host.repo.write(() => host.repo.deleteLibraryEntry(entry.id));
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(sync).toHaveBeenCalledOnce();
    } finally {
      stop();
      library.mockRestore();
      vi.useRealTimers();
    }
  });

  it("ignores health probes and unauthenticated traffic but wakes sampling for authenticated work", async () => {
    const { host, root, app, client } = makeIsolatedHost();
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });
    const headers = { authorization: `Ramulus-Host ${host.token}` };
    const loopback = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
    const activity = vi.spyOn(host.eventLoopMonitor, "noteActivity");
    expect((await app.request("/api/health", { headers }, loopback)).status).toBe(200);
    expect((await app.request("/api/runtime/telemetry", {}, loopback)).status).toBe(401);
    expect(activity).not.toHaveBeenCalled();
    await client.snapshot();
    expect(activity).toHaveBeenCalled();
    host.eventLoopMonitor.reset();
    const response = await app.request("/api/runtime/telemetry", { headers }, loopback);
    expect(response.status).toBe(200);
    const { sample } = await response.json();
    expect(sample.eventLoop.enabled).toBe(true);
    expect(sample.eventLoop.sampleCount).toBeGreaterThan(0);
  });

  it("releases a stalled SSE writer without interrupting a healthy reader", async () => {
    const { host, root, app, client } = makeIsolatedHost();
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });
    const headers = { authorization: `Ramulus-Host ${host.token}` };
    const loopback = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
    const stream = (id: string) =>
      app.request(`/api/events?since=${host.repo.lastSeq()}&streamId=${id}`, { headers }, loopback);
    const focus = async (streamId: string) =>
      (
        await app.request(
          "/api/events/focus",
          {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ streamId, agentIds: null }),
          },
          loopback,
        )
      ).status;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stalled = await stream("stalled");
      const reader = (await stream("healthy")).body!.getReader();
      cleanups.push(
        () => reader.cancel(),
        () => stalled.body!.cancel(),
      );
      const read = async () => new TextDecoder().decode((await reader.read()).value);
      expect(await read()).toContain(": connected");
      expect(await focus("stalled")).toBe(200);
      const event = read();
      await client.command("project.create", { name: "Foreground" });
      expect(await event).toContain("Foreground");
      await vi.advanceTimersByTimeAsync(30_001);
      expect(await focus("stalled")).toBe(404);
      expect(await focus("healthy")).toBe(200);
      expect((await client.snapshot()).host.id).toBe(host.hostId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never treats an unreadable activity count as an idle Host", async () => {
    const { host, root, client } = makeIsolatedHost();
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });
    const count = host.terminals.activeCount;
    try {
      host.terminals.activeCount = () => {
        throw new Error("terminal inventory unavailable");
      };
      expect(() => host.observeLocalActivity()).toThrow("terminal inventory unavailable");
      expect((await client.snapshot()).host.id).toBe(host.hostId);
    } finally {
      host.terminals.activeCount = count;
    }
  });

  it("keeps pending activity accurate across malformed rows, rollback, archive and index recreation", () => {
    const { root, dataDir, host } = makeIsolatedHost();
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });
    const db = host.repo.db;
    const insert = db.prepare("INSERT INTO agents(id, workspace_id, data) SELECT ?, id, ? FROM workspaces LIMIT 1");
    insert.run("bad", "{");
    insert.run("approval", JSON.stringify({ attention: "approval" }));
    insert.run("question", JSON.stringify({ attention: "question" }));
    expect(host.observeLocalActivity().pendingAgents).toBe(2);
    db.exec("BEGIN; UPDATE agents SET archived=1 WHERE id='approval'");
    expect(countPendingAgents(db)).toBe(1);
    db.exec("ROLLBACK");
    expect(countPendingAgents(db)).toBe(2);
    db.exec("UPDATE agents SET data='{}' WHERE id='question'");
    expect(countPendingAgents(db)).toBe(1);
    db.exec("DROP INDEX agents_pending_attention");
    const reopened = openDb(join(dataDir, "host.db"));
    try {
      expect(countPendingAgents(reopened)).toBe(1);
      expect(
        reopened.prepare("SELECT name FROM sqlite_master WHERE name='agents_pending_attention'").get(),
      ).toBeTruthy();
    } finally {
      reopened.close();
    }
  });

  it("isolates corrupted SQLite JSON rows across tables, keeps snapshot/doctor/SSE healthy, and fails closed on device grants", {
    timeout: 15_000,
  }, async () => {
    const { root, dataDir, home, wsDir, adapter, host, app, client } = makeIsolatedHost();
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    await host.executors.refresh();
    const added = await client.command("workspace.add", { projectId: null, path: wsDir, name: "ws" });
    const wsId = added.result!.workspaceId!;
    const created = await client.command("agent.create", {
      workspaceId: wsId,
      executor: adapter.id,
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Check resilience",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    expect(agentId).toBeTruthy();

    // Inject malformed JSON rows directly into SQLite across multiple tables.
    const now = Date.now();
    const db = host.repo.db;
    db.prepare("INSERT INTO library_entries (id, created_at, data) VALUES (?, ?, ?)").run(
      "lib-corrupt-1",
      now,
      "{broken-library-json",
    );
    db.prepare("INSERT OR REPLACE INTO library_settings (id, data) VALUES (1, ?)").run("{broken-library-settings");
    db.prepare(
      "INSERT INTO computer_sessions (id, agent_id, workspace_id, state, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("cs-corrupt-1", agentId, wsId, "active", now, now, "{broken-computer-session");
    db.prepare("INSERT INTO work_runs (id, workspace_id, pending, created_at, data) VALUES (?, ?, 1, ?, ?)").run(
      "wr-corrupt-1",
      wsId,
      now,
      "{broken-work-run",
    );
    db.prepare(
      "INSERT INTO device_grants (id, token_hash, expires_at, revoked_at, data) VALUES (?, ?, ?, NULL, ?)",
    ).run("dg-corrupt-1", "deadbeef".repeat(8), now + 60_000, "{broken-device-grant");
    const badEventSeq = Number(
      db.prepare("INSERT INTO events (data) VALUES (?)").run("{broken-event-row").lastInsertRowid,
    );
    expect(badEventSeq).toBeGreaterThan(0);

    // 1. Snapshot endpoint succeeds with valid schema despite corrupted rows.
    const snapRes = await app.fetch(
      new Request("http://127.0.0.1:4317/api/snapshot", {
        headers: { authorization: `Ramulus-Host ${host.token}` },
      }),
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
    expect(snapRes.status).toBe(200);
    const parsedSnap = Snapshot.parse(await snapRes.json());
    expect(parsedSnap.agents.some((a) => a.id === agentId)).toBe(true);
    expect((parsedSnap.library ?? []).some((e) => e.id === "lib-corrupt-1")).toBe(false);

    // 2. Local observation stays healthy.
    const activity = host.observeLocalActivity();
    expect(Number.isSafeInteger(activity.activeAgents)).toBe(true);
    expect(Number.isSafeInteger(activity.busyJobs)).toBe(true);

    // 3. Corrupted device_grant fails closed (never authenticates, never throws).
    expect(host.devices.list().some((g) => g.id === "dg-corrupt-1")).toBe(false);
    expect(host.devices.check("Ramulus-Device any-token", false)).toBeNull();

    // 4. Event replay skips the corrupt event row without throwing.
    const beforeCorruptSeq = Math.max(0, badEventSeq - 1);
    const replayed = host.repo.eventsSince(beforeCorruptSeq);
    expect(replayed.some((r) => r.seq === badEventSeq)).toBe(false);

    // 5. System Doctor surfaces the isolated storage issues honestly.
    const doctorRes = await app.fetch(
      new Request("http://127.0.0.1:4317/api/system/doctor", {
        headers: { authorization: `Ramulus-Host ${host.token}` },
      }),
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
    expect(doctorRes.status).toBe(200);
    const doctor = (await doctorRes.json()) as {
      checks: Array<{ id: string; status: string; code: string; detail: string }>;
    };
    const storageCheck = doctor.checks.find((c) => c.id === "host.storage_resilience");
    expect(storageCheck).toBeDefined();
    expect(storageCheck?.status).toBe("warn");
    expect(storageCheck?.code).toBe("host.storage.degraded");

    // Oversized JSON POST returns 413 with Connection: close so HTTP/1.1 keep-alive sockets are never poisoned.
    const oversizedRes = await app.fetch(
      new Request("http://127.0.0.1:4317/api/commands", {
        method: "POST",
        headers: {
          authorization: `Ramulus-Host ${host.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ commandId: "too-big", type: "workspace.add", payload: { name: "x".repeat(1_200_000) } }),
      }),
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.headers.get("connection")?.toLowerCase()).toBe("close");

    // 6. Restarting a fresh Host against the exact same corrupted DB still boots cleanly!
    await host.close();
    const rebooted = makeIsolatedHost({ root, dataDir, home });
    cleanups.push(async () => {
      await rebooted.host.close();
    });
    expect(rebooted.host.snapshot().agents.some((a) => a.id === agentId)).toBe(true);
  });

  it("isolates conv_fts index failure via SAVEPOINT so primary item writes commit and auto-repairs corrupt FTS5 indexes", async () => {
    const { root, dataDir, wsDir, adapter, host, client } = makeIsolatedHost();
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    await host.executors.refresh();
    const added = await client.command("workspace.add", { projectId: null, path: wsDir, name: "ws" });
    const wsId = added.result!.workspaceId!;
    const created = await client.command("agent.create", {
      workspaceId: wsId,
      executor: adapter.id,
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Verify FTS savepoint isolation",
      mentions: [],
    });
    const agentId = created.result!.agentId!;

    // Break the derived conv_fts virtual table by dropping it so FTS hook writes fail.
    host.repo.db.exec("DROP TABLE conv_fts");

    // Primary Agent item write MUST still succeed (never rolled back by broken FTS5 hook)!
    const now = Date.now();
    const turnId = created.result!.turnId!;
    const itemId = "item-survives-fts-failure";
    host.repo.write(() => {
      host.repo.saveItem({
        id: itemId,
        agentId,
        turnId,
        order: 99,
        kind: "agent_message",
        streaming: false,
        createdAt: now,
        text: "Primary conversation message survives broken FTS5 index",
      });
    });

    const savedItems = host.repo.items(agentId);
    expect(savedItems.some((item) => item.id === itemId)).toBe(true);
    // SAVEPOINT ramulus_conv_fts_hook MUST roll back the partial conv_fts_docs insert so derived index stays atomic.
    const orphanDoc = host.repo.db
      .prepare("SELECT count(*) AS count FROM conv_fts_docs WHERE item_id = ?")
      .get(itemId) as { count: number };
    expect(orphanDoc.count).toBe(0);

    // Explicit FTS5 self-repair recreates contentless conv_fts cleanly and flags async reindex.
    const repaired = repairFtsIndexIfCorrupt(host.repo.db, "conv_fts");
    expect(repaired.status).toBe("recreated");
    expect(repaired.needsReindex).toBe(true);
    expect(repairFtsIndexIfCorrupt(host.repo.db, "conv_fts").status).toBe("ok");

    // Contentless FTS5 drift (orphan index entry with no conv_fts_docs row) is detected & reset cleanly.
    host.repo.db.exec("INSERT INTO conv_fts(rowid, title, meta, content) VALUES (999999, 'orphan', '', 'drift')");
    const rebuilt = repairFtsIndexIfCorrupt(host.repo.db, "conv_fts");
    expect(rebuilt.status).toBe("rebuilt");
    expect(rebuilt.needsReindex).toBe(true);
    expect(repairFtsIndexIfCorrupt(host.repo.db, "conv_fts").status).toBe("ok");

    // Verify WAL maintenance checkpoint works cleanly against the real file-backed DB.
    const walResult = runMaintenanceCheckpoint(host.repo.db, join(dataDir, "host.db"));
    expect(walResult.mode).toBe("passive");
  });

  it("sanitizes malformed direct-route env URLs and malformed persisted remote-access URLs without crashing boot", async () => {
    const routes = configuredDirectRoutes({
      RAMULUS_LAN_ORIGIN: "not a valid url :::",
      RAMULUS_TAILSCALE_ORIGIN: "https://mac.tailnet.ts.net:8443",
    });
    expect(routes).toHaveLength(1);
    expect(routes[0]?.kind).toBe("tailscale");
    expect(routes[0]?.origin).toBe("https://mac.tailnet.ts.net:8443");

    const { root, dataDir, home, host } = makeIsolatedHost();
    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    // 1. Corrupt JSON in remote_access_config must fall back to clean defaults on reboot.
    host.repo.db
      .prepare(
        "INSERT INTO remote_access_config (slot, updated_at, data) VALUES (1, ?, ?) ON CONFLICT(slot) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data",
      )
      .run(Date.now(), "{corrupt-remote-access-json");
    await host.close();

    const rebooted = makeIsolatedHost({ root, dataDir, home });
    cleanups.push(async () => {
      await rebooted.host.close();
    });
    const remoteCfg = rebooted.host.remoteAccess.getConfig();
    expect(remoteCfg.lanOrigin).toBeNull();
    expect(remoteCfg.tailscaleOrigin).toBeNull();
    expect(rebooted.host.remoteAccess.effectiveDirectRoutes()).toEqual([]);

    // 2. Malformed persisted URLs must never throw TypeError inside HostRoute.safeParse / effectiveDirectRoutes().
    rebooted.host.repo.db
      .prepare(
        "INSERT INTO remote_access_config (slot, updated_at, data) VALUES (1, ?, ?) ON CONFLICT(slot) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data",
      )
      .run(Date.now(), JSON.stringify({ lanOrigin: "http://[bad-url", tailscaleOrigin: "not-a-url" }));
    expect(rebooted.host.remoteAccess.effectiveDirectRoutes()).toEqual([]);
  });

  it("quarantines malformed vault.key instead of silently clobbering it", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-vault-quarantine-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDb(join(dir, "host.db"));
    cleanups.push(() => {
      db.close();
    });
    const repo = new Repo(db, () => ({
      unavailable: null,
      branch: null,
      primary: true,
      worktree: false,
      git: null,
    }));

    const keyPath = join(dir, "vault.key");
    writeFileSync(keyPath, "corrupted-short-key", { mode: 0o600 });

    const vault = new SecretVault(dir, "test-host-id", repo, { RAMULUS_VAULT_SKIP_KEYRING: "1" });
    cleanups.push(() => vault.close());
    expect(vault).toBeTruthy();

    // Original corrupt key was quarantined (evidence preserved) and a fresh valid key was generated.
    const quarantined = readdirSync(dir).filter((name) => name.startsWith("vault.key.corrupt-"));
    expect(quarantined.length).toBe(1);
    expect(existsSync(keyPath)).toBe(true);

    // Explicit RAMULUS_VAULT_KEY_FILE with malformed content refuses to overwrite user-provided file.
    const explicitKey = join(dir, "custom.key");
    writeFileSync(explicitKey, "too-short", { mode: 0o600 });
    expect(
      () =>
        new SecretVault(dir, "test-host-id", repo, {
          RAMULUS_VAULT_KEY_FILE: explicitKey,
          RAMULUS_VAULT_SKIP_KEYRING: "1",
        }),
    ).toThrow(/32-byte hex key/i);
  });

  it("bounds HostHealthRegistry entries and triggers fatal shutdown on uncaughtException storms", () => {
    let clock = 1_000;
    const health = new HostHealthRegistry({ now: () => clock });

    for (let i = 0; i < 80; i++) {
      clock += 10;
      health.record({ subsystem: "test", code: `code_${i}`, detail: `fault ${i}`, silent: true });
    }
    expect(health.issues().length).toBe(64);
    expect(health.summary().status).toBe("degraded");

    const fatalReasons: string[] = [];
    const uninstall = installProcessGuards({
      health,
      maxUncaughtInWindow: 3,
      stormWindowMs: 5_000,
      now: () => clock,
      onFatal: (reason) => fatalReasons.push(reason),
    });
    cleanups.push(uninstall);

    // Transient rejections do not trigger fatal shutdown.
    const emitProcess = process.emit.bind(process) as (event: string, ...args: unknown[]) => boolean;
    emitProcess("unhandledRejection", new Error("transient network glitch"), Promise.resolve());
    expect(fatalReasons).toHaveLength(0);

    // 3 rapid uncaughtExceptions trip the storm detector cleanly.
    const err = new Error("storm fault");
    emitProcess("uncaughtException", err, "uncaughtException");
    emitProcess("uncaughtException", err, "uncaughtException");
    expect(fatalReasons).toHaveLength(0);
    emitProcess("uncaughtException", err, "uncaughtException");
    expect(fatalReasons).toHaveLength(1);
    expect(fatalReasons[0]).toMatch(/storm/i);
  });
});
