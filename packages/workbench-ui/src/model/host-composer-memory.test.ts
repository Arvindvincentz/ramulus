import { HostRequestError } from "@ramulus/client";
import type { UserPreferencesDocument, UserPreferencesPatch } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ShellApi } from "../shell/api.ts";
import {
  clearExecutorModelDefault,
  pinDefaultExecutor,
  pinExecutorModelDefault,
  recordModelChoice,
} from "../state/composer-memory.ts";
import { createUiStore } from "../state/ui-store.ts";
import { readComposerMemory, updateComposerMemory } from "./host-composer-memory.ts";
import { syncPreferencesNow } from "./use-prefs-sync.ts";

const stores: ShellApi["ui"][] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  localStorage.clear();
});

function host(id: string) {
  const source = {
    key: id,
    reference: id,
    enabled: true,
    local: id === "mac",
    connection: "live",
    capabilities: ["operate"],
    host: { id, dataEpoch: "one", compatibility: { protocol: 1, minClientProtocol: 1, features: ["preferences-v1"] } },
  };
  let doc: UserPreferencesDocument | null = null;
  const client = {
    getPreferences: vi.fn(async () => doc),
    patchPreferences: vi.fn(async (patch: UserPreferencesPatch): Promise<UserPreferencesDocument> => {
      const revision = doc?.revision ?? 0;
      if (patch.baseRevision !== undefined && patch.baseRevision !== revision)
        throw new HostRequestError(409, "preferences_changed", "conflict");
      doc = { version: 1, updatedAt: patch.updatedAt, revision: revision + 1, data: { ...doc?.data, ...patch.data } };
      return doc;
    }),
  };
  return { source, client };
}

function setup() {
  const mac = host("mac");
  const linux = host("linux");
  const state = {
    connection: "live",
    host: mac.source.host,
    hostSources: [mac.source, linux.source],
    userPreferencesByHost: { mac: null, linux: null } as Record<string, UserPreferencesDocument | null>,
  };
  const ui = createUiStore("test.host.composer");
  stores.push(ui);
  const api = {
    ui,
    t: (s: string) => s,
    overlays: { toast: vi.fn() },
    host: {
      getState: () => state,
      client: mac.client,
      directory: {
        sourceForWorkspace: (ws: string) => state.hostSources.find((s) => ws.startsWith(`${s.reference}~`)),
        clientForHost: (key: string) => (key === "mac" ? mac.client : linux.client),
      },
    },
  } as unknown as ShellApi;
  return { api, mac, linux, state };
}

describe("Host model preferences", () => {
  it("uses the owning Host without opting into UI sync and scopes both directions even for a local directory entry", async () => {
    const { api, mac, linux, state } = setup();
    expect(api.ui.getState().prefs.syncEnabled).toBe(false);
    for (const name of ["linux", "mac"]) {
      const workspaceId = `${name}~w%2F1`;
      const saved = await updateComposerMemory(api, workspaceId, (prefs) =>
        recordModelChoice(prefs, {
          executorId: `${name}~codex`,
          modelId: `${name}-model`,
          effort: "high",
          fast: true,
          workspaceId,
          origin: "draft",
        }),
      );
      expect(saved).toBe(true);
    }
    for (const { source, client } of [mac, linux]) {
      expect(client.getPreferences).not.toHaveBeenCalled();
      expect(client.patchPreferences).toHaveBeenCalledOnce();
      const patch = client.patchPreferences.mock.calls[0]![0];
      expect(Object.keys(patch.data)).toEqual(["composer"]);
      expect(patch).toMatchObject({
        baseRevision: 0,
        data: {
          composer: {
            byWorkspace: {
              "w/1": { byExecutor: { codex: { model: `${source.key}-model`, fast: true, effort: "high" } } },
            },
          },
        },
      });
    }
    state.userPreferencesByHost.linux = await linux.client.patchPreferences({
      version: 1,
      updatedAt: 5,
      data: { composer: { defaultExecutor: "claude", byWorkspace: { "w/1": { executor: "claude" } } } },
    });
    expect(readComposerMemory(api, { hostId: "linux" }).byWorkspace["linux~w%2F1"]?.executor).toBe("claude");
    expect(readComposerMemory(api, "mac~w%2F1").byExecutor.codex?.model).toBe("mac-model");
    expect(readComposerMemory(api, "missing~w").lastExecutor).toBeNull();
    expect(api.ui.getState().prefs.composer.lastExecutor).toBeNull();
  });

  it("rebases on a concurrent change and orders rapid edits while SSE is delayed", async () => {
    const { api, linux } = setup();
    await linux.client.patchPreferences({
      version: 1,
      updatedAt: 1,
      data: { theme: "paper", composer: { defaultExecutor: "pi" } },
    });
    const target = { hostId: "linux" };
    const pin = updateComposerMemory(api, target, (p) =>
      pinExecutorModelDefault(p, { executorId: "codex", modelId: "model", effort: "low" }),
    );
    expect(readComposerMemory(api, target).executorDefaults.codex?.model).toBe("model");
    const clear = updateComposerMemory(api, target, (p) => clearExecutorModelDefault(p, "codex"));
    expect(await Promise.all([pin, clear])).toEqual([true, true]);
    expect(linux.client.patchPreferences.mock.calls.map(([patch]) => patch.baseRevision)).toEqual([undefined, 0, 1, 2]);
    expect(linux.client.getPreferences).toHaveBeenCalledOnce();
    expect(readComposerMemory(api, target)).toMatchObject({ defaultExecutor: "pi", executorDefaults: {} });
    expect(await linux.client.getPreferences()).toMatchObject({
      data: { theme: "paper", composer: { defaultExecutor: "pi", executorDefaults: {} } },
    });
  });

  it("rolls back rejected edits, respects read-only access and never redirects writes to another Host", async () => {
    const { api, linux, mac } = setup();
    const change = () => updateComposerMemory(api, "linux~w", (p) => pinDefaultExecutor(p, "codex"));
    linux.client.patchPreferences.mockRejectedValueOnce(new HostRequestError(403, "forbidden", "read only"));
    expect(await change()).toBe(false);
    expect(readComposerMemory(api, "linux~w").defaultExecutor).toBeNull();
    linux.source.capabilities = [];
    expect(await change()).toBe(false);
    linux.source.capabilities = ["operate"];
    const queued = change();
    linux.source.host.dataEpoch = "two";
    expect(await queued).toBe(false);
    expect(linux.client.patchPreferences).toHaveBeenCalledOnce();
    expect(mac.client.patchPreferences).not.toHaveBeenCalled();
    expect(await change()).toBe(true);
    expect(readComposerMemory(api, "linux~w").defaultExecutor).toBe("codex");
  });

  it("keeps portable UI sync from replacing model preferences in either direction", async () => {
    const { api, mac } = setup();
    await mac.client.patchPreferences({ version: 1, updatedAt: 1, data: { composer: { defaultExecutor: "pi" } } });
    expect(await syncPreferencesNow(api.host, api.ui)).toBe("pulled");
    expect(api.ui.getState().prefs.composer.defaultExecutor).toBeNull();
    api.ui.getState().set((s) => ({ prefs: { ...s.prefs, theme: "paper" } }));
    expect(await syncPreferencesNow(api.host, api.ui)).toBe("pushed");
    expect(mac.client.patchPreferences.mock.calls.at(-1)?.[0].data).not.toHaveProperty("composer");
    expect(await mac.client.getPreferences()).toMatchObject({
      data: { theme: "paper", composer: { defaultExecutor: "pi" } },
    });
  });
});
