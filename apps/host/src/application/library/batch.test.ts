import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command, type CommandOf, type DeviceGrant, type LibraryEntry, Routes } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { allowsCommand } from "../../connections/scope.ts";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import type { AgentPrincipal } from "../agents/access.ts";
import { executeCommand } from "../commands.ts";

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "library-batch-"));
  const home = join(root, "home");
  mkdirSync(home);
  const host = createHost(
    {
      home,
      personalDir: join(root, "workspace"),
      dataDir: join(root, "data"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Library batches",
    },
    {
      adapters: [createControlledAdapter("codex")],
      probeOnStart: false,
      nativeSyncHome: home,
      env: { HOME: home, PATH: "" },
    },
  );
  const onLibraryChanged = vi.fn();
  const onLibrarySkillRemoved = vi.fn();
  const ctx = { ...host, onLibraryChanged, onLibrarySkillRemoved };
  const ws = host.repo.workspaces()[0]!;
  const workspaceId = ws.id;
  const globalTarget = { workspaceId: null, executor: "codex", pinnedRevision: 1 };
  const entries: LibraryEntry[] = [
    {
      id: "one",
      revision: 1,
      createdAt: 1,
      note: "Preserve",
      group: "Today",
      targets: [globalTarget],
      resource: { kind: "skill", name: "one", description: "one", text: "# Guide" },
    },
    {
      id: "two",
      revision: 1,
      createdAt: 2,
      targets: [{ workspaceId, executor: "claude" }],
      disabled: true,
      resource: { kind: "instruction", name: "two", text: "Write tests", order: 1 },
    },
    {
      id: "hook",
      revision: 1,
      createdAt: 3,
      targets: [
        { workspaceId: null, executor: "codex" },
        { workspaceId, executor: "codex", mode: "disable" },
      ],
      resource: { kind: "hook", name: "hook", event: "before-tool", command: "echo ok", matcher: "", timeout: 5 },
    },
  ];
  host.repo.write(() => {
    for (const item of entries) host.repo.saveLibraryEntry(item);
  });
  const get = (id: string) => host.repo.libraryEntry(id)!;
  const select = (...ids: string[]) => ids.map((entryId) => ({ entryId, revision: get(entryId).revision }));
  const send = (cmd: Command) => executeCommand(ctx, cmd);
  const agent: AgentPrincipal = {
    agentId: "a",
    rootAgentId: "a",
    workspaceId,
    projectId: ws.projectId,
    hostId: host.hostId,
    permissionMode: "full",
    parentAgentId: null,
    readOnly: false,
    depth: 0,
    allowedPeerHostIds: [],
    scopeFence: null,
    suiteName: null,
    profileName: null,
  };
  const grant: DeviceGrant = {
    id: "device",
    name: "Device",
    scope: "selected_workspaces",
    capabilities: ["read", "operate"],
    devicePublicKey: "test",
    expiresAt: Date.now() + 60000,
    workspaceIds: [workspaceId],
    paths: [],
    revokedAt: null,
  };
  return {
    host,
    ctx,
    onLibraryChanged,
    onLibrarySkillRemoved,
    workspaceId,
    agent,
    grant,
    send,
    get,
    select,
    close: async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function withSelection(run: (fixture: ReturnType<typeof createFixture>) => Promise<void>) {
  const fixture = createFixture();
  try {
    await run(fixture);
  } finally {
    await fixture.close();
  }
}

it("accepts one to 200 versioned rows and validates a single typed metadata change", () => {
  const entries = Array.from({ length: 200 }, (_, i) => ({ entryId: String(i), revision: 1 }));
  const req = {
    type: "library.editBatch",
    commandId: "edit-metadata",
    entries,
    change: { kind: "group", value: "  shared  " },
  };
  expect(Command.parse(req)).toMatchObject({ change: { kind: "group", value: "shared" } });
  for (const change of [
    { kind: "group", value: "   " },
    { kind: "group", value: "a".repeat(129) },
    { kind: "disabled", value: 1 },
    { kind: "text", value: "ignored" },
  ]) {
    expect(Command.safeParse({ ...req, change }).success).toBe(false);
  }
  for (const invalid of [
    [],
    [...entries, { entryId: "extra", revision: 1 }],
    [{ entryId: "one", revision: 0 }],
    [{ entryId: "one" }],
  ]) {
    expect(Command.safeParse({ ...req, entries: invalid }).success).toBe(false);
  }
});

it("commits a mixed selection once, counts changed rows and preserves all other metadata", () =>
  withSelection(async ({ host, send, get, select, onLibraryChanged }) => {
    expect(host.nativeSync.status().supportsBatchEdit).toBe(true);
    const original = get("one"),
      untouched = get("two");
    const pause = {
      type: "library.editBatch",
      commandId: "pause-selection",
      entries: select("two", "one"),
      change: { kind: "disabled", value: true },
    } satisfies Command;
    const receipt = await send(pause);
    expect(receipt).toMatchObject({ status: "accepted", result: { updatedCount: "1" } });
    expect(await send(pause)).toEqual(receipt);
    expect((await send({ ...pause, change: { kind: "offHere", value: true } })).error?.code).toBe("command_conflict");
    expect(get("one")).toMatchObject({ ...original, revision: 2, disabled: true });
    expect(host.repo.libraryEntryRevision("one", 2)).toEqual(original.resource);
    expect(get("two")).toEqual(untouched);
    expect((await send({ ...pause, commandId: "pause-again", entries: select("one", "two") })).result).toEqual({
      updatedCount: "0",
    });
    expect(onLibraryChanged).toHaveBeenCalledTimes(1);
    const change = async (commandId: string, change: CommandOf<"library.editBatch">["change"]) => {
      const res = await send({ ...pause, commandId, entries: select("one", "two"), change });
      expect(res).toMatchObject({ status: "accepted", result: { updatedCount: "2" } });
    };
    await change("assign-both", { kind: "group", value: "Together" });
    expect(get("one").group).toBe("Together");
    await change("clear-both", { kind: "group", value: null });
    expect(get("two")).not.toHaveProperty("group");
    expect(onLibraryChanged).toHaveBeenCalledTimes(1);
    await change("local-pause", { kind: "offHere", value: true });
    await change("resume-both", { kind: "disabled", value: false });
    expect(get("one")).toMatchObject({ offHere: true, note: "Preserve", targets: original.targets });
    expect(get("one")).not.toHaveProperty("disabled");
    await change("local-resume", { kind: "offHere", value: false });
    expect(get("one")).not.toHaveProperty("offHere");
    expect(get("two").targets).toEqual(untouched.targets);
    expect(onLibraryChanged).toHaveBeenCalledTimes(4);
  }));

it("rejects stale, repeated and missing rows before committing any metadata, target or removal", () =>
  withSelection(async ({ host, send, select, onLibraryChanged, onLibrarySkillRemoved }) => {
    const original = host.repo.library();
    const stale = [...select("one"), { entryId: "two", revision: 42 }];
    const edit = {
      type: "library.editBatch",
      commandId: "stale-edit",
      entries: stale,
      change: { kind: "group", value: "Review" },
    } satisfies Command;
    const target = {
      type: "library.targetBatch",
      commandId: "stale-target",
      entryIds: ["one", "two"],
      workspaceId: null,
      executor: "pi",
      enabled: true,
    } satisfies Command;
    expect((await send(edit)).error?.code).toBe("library_changed");
    expect((await send({ ...target, revisions: { two: 42 } })).error?.code).toBe("library_changed");
    expect((await send({ type: "library.removeBatch", commandId: "stale-remove", entries: stale })).error?.code).toBe(
      "library_changed",
    );
    const duplicates = select("one", "one");
    expect((await send({ ...edit, commandId: "duplicate-edit", entries: duplicates })).error?.code).toBe("invalid");
    expect((await send({ ...target, commandId: "duplicate-target", entryIds: ["one", "one"] })).error?.code).toBe(
      "invalid",
    );
    expect(
      (await send({ type: "library.removeBatch", commandId: "duplicate-remove", entries: duplicates })).error?.code,
    ).toBe("invalid");
    const missing = [...select("one"), { entryId: "gone", revision: 1 }];
    expect((await send({ ...edit, commandId: "missing-edit", entries: missing })).error?.code).toBe("not_found");
    expect((await send({ ...target, commandId: "missing-target", entryIds: ["one", "gone"] })).error?.code).toBe(
      "not_found",
    );
    expect(host.repo.library()).toEqual(original);
    expect(onLibraryChanged).not.toHaveBeenCalled();
    expect(onLibrarySkillRemoved).not.toHaveBeenCalled();
    const remove = {
      type: "library.removeBatch",
      commandId: "remove-after-missing",
      entries: missing,
      putBack: true,
    } satisfies Command;
    const receipt = await send(remove);
    expect(receipt.result).toEqual({ removedCount: "1" });
    expect(await send(remove)).toEqual(receipt);
    expect(onLibrarySkillRemoved).toHaveBeenCalledTimes(1);
    expect(onLibrarySkillRemoved).toHaveBeenCalledWith(expect.objectContaining({ id: "one" }), true);
  }));

it("preserves pins when a legacy batch already matches and restores only workspace overrides", () =>
  withSelection(async ({ send, get, workspaceId }) => {
    const original = get("one");
    const target = {
      type: "library.targetBatch",
      commandId: "global-same",
      entryIds: ["one"],
      workspaceId: null,
      executor: "codex",
      enabled: true,
    } satisfies Command;
    expect((await send(target)).result).toEqual({ updatedCount: "0" });
    expect(get("one")).toEqual(original);
    const off = { ...target, workspaceId, enabled: false, commandId: "workspace-off" };
    expect((await send(off)).result).toEqual({ updatedCount: "1" });
    expect(get("one").targets).toContainEqual({ workspaceId, executor: "codex", mode: "disable" });
    expect((await send({ ...off, commandId: "workspace-reset", inherit: true })).result).toEqual({ updatedCount: "1" });
    expect(get("one").targets).toEqual(original.targets);
  }));

it("requires current approval when inheritance restores an enabled Hook and rolls back preceding rows", () =>
  withSelection(async ({ host, agent, workspaceId, send, get, onLibraryChanged }) => {
    const reset = {
      type: "library.targetBatch",
      commandId: "reset-hooks",
      entryIds: ["one", "hook"],
      workspaceId,
      executor: "codex",
      enabled: false,
      inherit: true,
    } satisfies Command;
    const off = { ...reset, commandId: "turn-off-first", entryIds: ["one"], inherit: false };
    await send(off);
    onLibraryChanged.mockClear();
    const original = host.repo.library();
    expect((await send(reset)).error?.code).toBe("library_changed");
    expect((await send({ ...reset, commandId: "old-hook-reset", revisions: { hook: 2 } })).error?.code).toBe(
      "library_changed",
    );
    const single = {
      type: "library.target",
      commandId: "single-reset",
      entryId: "hook",
      target: { workspaceId, executor: "codex" },
      enabled: false,
      inherit: true,
    } satisfies Command;
    expect((await send(single)).error?.code).toBe("library_changed");
    expect(host.repo.library()).toEqual(original);
    expect(onLibraryChanged).not.toHaveBeenCalled();
    expect(host.agentAccess.checkCommand(agent, { ...single, revision: 1 })?.code).toBe("human_only");
    const approved = { ...reset, commandId: "approved-reset", revisions: { hook: 1 } };
    expect(host.agentAccess.checkCommand(agent, approved)?.code).toBe("human_only");
    expect((await send(approved)).result).toEqual({ updatedCount: "2" });
    expect(get("hook").targets).toEqual([{ workspaceId: null, executor: "codex" }]);
    expect(get("one").targets).toEqual([{ workspaceId: null, executor: "codex", pinnedRevision: 1 }]);
  }));

it("keeps metadata operator-only and rejects unauthorized scopes for an entire selection", () =>
  withSelection(async ({ ctx, host, agent, grant, select, workspaceId }) => {
    const edit = {
      type: "library.editBatch",
      commandId: "denied-edit",
      entries: select("one"),
      change: { kind: "offHere", value: true },
    } satisfies Command;
    expect(host.agentAccess.checkCommand(agent, edit)?.code).toBe("human_only");
    expect(allowsCommand(host, grant, edit)).toBe(false);
    expect(allowsCommand(host, { ...grant, scope: "full", capabilities: ["admin", "operate", "read"] }, edit)).toBe(
      false,
    );
    const receipt = await executeCommand({ ...ctx, authority: { id: "remote", deviceGrant: grant } }, edit);
    expect(receipt.error?.code).toBe("forbidden");
    const batch = {
      type: "library.targetBatch",
      commandId: "denied-targets",
      entryIds: ["one", "two"],
      workspaceId,
      executor: "codex",
      enabled: false,
    } satisfies Command;
    expect(allowsCommand(host, grant, batch)).toBe(true);
    expect(allowsCommand(host, grant, { ...batch, workspaceId: "outside" })).toBe(false);
    expect(allowsCommand(host, grant, { ...batch, entryIds: ["one", "hook"] })).toBe(false);
    expect(host.agentAccess.checkCommand(agent, { ...batch, workspaceId: "outside" })?.code).toBe(
      "agent_scope_forbidden",
    );
    const one = host.repo.libraryEntry("one")!;
    host.repo.write(() =>
      host.repo.saveLibraryEntry({ ...one, targets: [...one.targets, { workspaceId: "outside", executor: "pi" }] }),
    );
    const remove = {
      type: "library.removeBatch",
      commandId: "denied-removal",
      entries: select("one", "two"),
    } satisfies Command;
    expect(allowsCommand(host, grant, remove)).toBe(false);
    expect(host.agentAccess.checkCommand(agent, remove)?.code).toBe("agent_scope_forbidden");
  }));

it("does not turn an invalid or empty MCP selection into a check of every server", () =>
  withSelection(async ({ host }) => {
    const app = createApp(host);
    const headers = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" };
    const check = vi.spyOn(host.mcpHealth, "checkMany").mockResolvedValue([]);
    const post = (body: string) => app.request(Routes.libraryMcpCheck, { method: "POST", headers, body });
    for (const input of [
      "not-json",
      "null",
      "[]",
      '{"entryIds":[]}',
      '{"entryIds":["one",null]}',
      '{"entryId":" "}',
      '{"entryIds":["one"],"entryId":"two"}',
      '{"entryID":"one"}',
    ]) {
      expect((await post(input)).status).toBe(400);
    }
    expect(check).not.toHaveBeenCalled();
    expect((await post('{"entryIds":["one","two"]}')).status).toBe(200);
    expect(check.mock.calls[0]?.[0]).toEqual(["one", "two"]);
    expect((await post('{"entryId":"only"}')).status).toBe(200);
    expect(check.mock.calls[1]?.[0]).toEqual(["only"]);
    expect((await post("{}")).status).toBe(200);
    expect(check.mock.calls[2]?.[0]).toBeUndefined();
  }));
