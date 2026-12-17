import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Command, defaultPermissionPrefs, type HostEvent, Routes } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "./application/commands.ts";
import { loadToken } from "./auth.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function createConfig(root: string): HostConfig {
  return {
    home: root,
    dataDir: join(root, "host"),
    personalDir: join(root, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Prefs Host",
  };
}

describe("Host user preferences sync & Library revisions API", () => {
  it("persists user preferences across restarts, exposes them in snapshot, and emits preferences.updated", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-prefs-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const config = createConfig(root);
    let host = createHost(config, { adapters: [createControlledAdapter("codex")], probeOnStart: false });
    let app = createApp(host);
    const token = loadToken(config.dataDir);
    const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    const events: HostEvent[] = [];
    const unsub = host.repo.subscribe((ev) => {
      if ("seq" in ev) events.push(ev);
    });

    try {
      // Initially null
      const initialRes = await app.request("/api/preferences", { headers: authHeaders });
      expect(initialRes.status).toBe(200);
      expect(await initialRes.json()).toBeNull();

      // Save portable preferences document (server assigns monotonic revision & strips non-portable keys)
      const doc = {
        version: 1,
        updatedAt: 1_760_000_000_000,
        data: {
          theme: "iris",
          darkTheme: "slate",
          appearance: "dark",
          locale: "en",
          notifications: { sound: true },
          shortcuts: { terminalPolicy: "term" },
          autoResume: { mode: "off" },
        },
      };
      const expectedPut = {
        version: 1,
        updatedAt: 1_760_000_000_000,
        revision: 1,
        data: { theme: "iris", darkTheme: "slate" },
      };
      const putRes = await app.request("/api/preferences", {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify(doc),
      });
      expect(putRes.status).toBe(200);
      expect(await putRes.json()).toEqual(expectedPut);

      // PATCH merges fields atomically and bumps monotonic revision without clobbering sibling keys
      const patchRes = await app.request("/api/preferences", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          version: 1,
          updatedAt: 1_760_000_001_000,
          baseRevision: 1,
          data: { sendBusy: "queue", appearance: "light", locale: "zh-CN" },
        }),
      });
      const expectedPatched = {
        version: 1,
        updatedAt: 1_760_000_001_000,
        revision: 2,
        data: { theme: "iris", darkTheme: "slate", sendBusy: "queue" },
      };
      expect(patchRes.status).toBe(200);
      expect(await patchRes.json()).toEqual(expectedPatched);

      const stale = await app.request("/api/preferences", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ version: 1, baseRevision: 1, updatedAt: doc.updatedAt, data: { theme: "neutral" } }),
      });
      expect(stale.status).toBe(409);
      expect(host.repo.userPreferences()).toEqual(expectedPatched);
      // Event emitted and snapshot updated
      expect(
        events.some(
          (e) =>
            e.type === "preferences.updated" && e.preferences.revision === 2 && e.preferences.data.sendBusy === "queue",
        ),
      ).toBe(true);
      expect(host.snapshot().userPreferences).toEqual(expectedPatched);

      // Host auto-resume policy persists independently in host_kv without touching user_preferences
      const arPut = await app.request("/api/host/auto-resume", {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          mode: "safe",
          onHostRestart: true,
          onLiveDisconnect: false,
          freshnessWindowMs: 1_800_000,
          graceDelayMs: 10_000,
          maxAttempts: 3,
          crashLoopWindowMs: 30_000,
          maxConcurrent: 2,
          allowExpiredContextCarry: true,
        }),
      });
      expect(arPut.status).toBe(200);
      expect(events.some((e) => e.type === "host.autoResume.updated" && e.settings.mode === "safe")).toBe(true);
      expect(host.snapshot().autoResumeSettings?.mode).toBe("safe");
      expect(host.snapshot().userPreferences).toEqual(expectedPatched);

      // Both survive restart independently
      unsub();
      await host.close();
      host = createHost(config, { adapters: [createControlledAdapter("codex")], probeOnStart: false });
      app = createApp(host);
      const afterRestart = await app.request("/api/preferences", { headers: authHeaders });
      expect(afterRestart.status).toBe(200);
      expect(await afterRestart.json()).toEqual(expectedPatched);
      const arAfterRestart = await app.request("/api/host/auto-resume", { headers: authHeaders });
      expect(arAfterRestart.status).toBe(200);
      expect(await arAfterRestart.json()).toMatchObject({ mode: "safe", onLiveDisconnect: false, maxAttempts: 3 });
    } finally {
      unsub();
      await host.close();
    }
  });

  it.each(["matching format", "unsupported format", "write failure"])(
    "preserves later Host settings after startup migration (%s)",
    async (scenario) => {
      const root = mkdtempSync(join(tmpdir(), "ramulus-permission-settings-"));
      const config = createConfig(root);
      const open = () => createHost(config, { adapters: [createControlledAdapter("codex")], probeOnStart: false });
      let host = open();
      try {
        const { confirmedFullWorkspaces: _confirmations, ...portableDefaults } = defaultPermissionPrefs();
        const byWorkspace = { "ws-1": { mode: "full" as const, updatedAt: 1000 } };
        const oldDoc = {
          version: 1,
          updatedAt: 1000,
          data: {
            theme: "iris",
            permissions: {
              ...portableDefaults,
              defaultMode: "full",
              byWorkspace: scenario === "unsupported format" ? { "ws-1": "full" } : byWorkspace,
            },
          },
        };
        host.repo.db
          .stmt<[number, string]>("INSERT INTO user_preferences (slot, updated_at, data) VALUES (1, ?, ?)")
          .run(oldDoc.updatedAt, JSON.stringify(oldDoc));
        if (scenario === "write failure") {
          host.repo.db.exec(`
            CREATE TRIGGER fail_permission_migration BEFORE INSERT ON host_kv
            WHEN NEW.key = 'host.permission_settings'
            BEGIN SELECT RAISE(ABORT, 'permission migration write failed'); END;
          `);
        }
        await host.close();
        host = open();
        const migrated = scenario === "matching format";
        expect(host.snapshot().permissionSettings).toMatchObject({
          revision: migrated ? 1 : 0,
          prefs: migrated
            ? { ...defaultPermissionPrefs(), defaultMode: "full", byWorkspace }
            : defaultPermissionPrefs(),
        });
        if (scenario === "write failure") host.repo.db.exec("DROP TRIGGER fail_permission_migration");

        const app = createApp(host);
        const headers = { authorization: `Bearer ${host.token}`, "content-type": "application/json" };
        const before = host.repo.permissionSettings();
        const applyPreset = () =>
          app.request(Routes.hostPermissionSettings, {
            method: "PUT",
            headers,
            body: JSON.stringify({ revision: before.revision, prefs: defaultPermissionPrefs(), preset: "smooth" }),
          });
        expect((await applyPreset()).status).toBe(200);
        expect(host.repo.permissionSettings().prefs.defaultMode).toBe("auto");
        expect(host.repo.companionDefaults()?.permissionMode).toBe("auto");
        expect((await applyPreset()).status).toBe(409);

        const sync = await app.request(Routes.preferences, {
          method: "PATCH",
          headers,
          body: JSON.stringify(oldDoc),
        });
        expect(sync.status).toBe(200);
        expect(host.repo.userPreferences()?.data).not.toHaveProperty("permissions");
        await host.close();
        host = open();
        expect(host.repo.permissionSettings().revision).toBe(before.revision + 1);
        expect(host.snapshot().permissionSettings?.prefs.defaultMode).toBe("auto");
      } finally {
        await host.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("returns descending Library revision history after multiple edits", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-librev-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const config = createConfig(root);
    const host = createHost(config, { adapters: [createControlledAdapter("codex")], probeOnStart: false });
    const app = createApp(host);
    const token = loadToken(config.dataDir);
    const authHeaders = { authorization: `Bearer ${token}` };

    try {
      const add = await executeCommand(host, {
        type: "library.add",
        commandId: "rev-add-1",
        resource: { kind: "instruction", name: "Coding Style", order: 0, text: "v1 rules" },
      } satisfies Command);
      expect(add.status).toBe("accepted");
      const entryId = add.result?.entryId ?? "";

      const upd = await executeCommand(host, {
        type: "library.update",
        commandId: "rev-upd-2",
        entryId,
        revision: 1,
        resource: { kind: "instruction", name: "Coding Style", order: 0, text: "v2 refined rules" },
      } satisfies Command);
      expect(upd.status).toBe("accepted");

      const res = await app.request(`/api/library/entries/${encodeURIComponent(entryId)}/revisions`, {
        headers: authHeaders,
      });
      expect(res.status).toBe(200);
      const list = (await res.json()) as Array<{ revision: number; resource: { text: string } }>;
      expect(list.map((r) => r.revision)).toEqual([2, 1]);
      expect(list[0]?.resource.text).toBe("v2 refined rules");
      expect(list[1]?.resource.text).toBe("v1 rules");

      const missing = await app.request("/api/library/entries/does-not-exist/revisions", { headers: authHeaders });
      expect(missing.status).toBe(404);
    } finally {
      await host.close();
    }
  });
});
