import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Command, EXECUTOR_DISPLAY_ORDER, type LibraryResource, libraryProfileExecutor } from "@ramulus/core";
import { expect, it } from "vitest";
import { createHost } from "../../host.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";

it("commits one revision for a full assignment, replays the receipt and rolls back rejected changes", async () => {
  const home = mkdtempSync(join(tmpdir(), "lib-assign-"));
  const config = {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Assignment test",
  };
  const env = { HOME: home, PATH: "", RAMULUS_NATIVE_SYNC_HOME: join(home, "native") };
  const options = { adapters: [createControlledAdapter("codex")], probeOnStart: false, env };
  let host = createHost(config, options);
  const send = (command: Command) => executeCommand(host, command);
  try {
    const workspaceId = host.repo.workspaces()[0]?.id ?? "";
    const receipt = await send({
      type: "library.add",
      commandId: "lib-add",
      resource: { kind: "skill", name: "example", text: "Hello", description: "Example" },
    });
    const entryId = receipt.result?.entryId ?? "";
    const command = {
      type: "library.assign",
      commandId: "lib-all",
      entryId,
      workspaceId: null,
      changes: EXECUTOR_DISPLAY_ORDER.map((executor) => ({ executor, enabled: true })),
    } satisfies Command;
    expect((await send(command)).status).toBe("accepted");
    expect((await send(command)).status).toBe("accepted");
    expect(host.repo.libraryEntry(entryId)?.revision).toBe(2);
    expect(host.repo.libraryEntry(entryId)?.targets.map((t) => t.executor)).toEqual(EXECUTOR_DISPLAY_ORDER);
    expect(
      (
        await send({
          ...command,
          commandId: "lib-bad",
          changes: [
            { executor: "codex", enabled: false },
            { executor: libraryProfileExecutor("codex", "missing"), enabled: true },
          ],
        })
      ).status,
    ).toBe("rejected");
    expect(host.repo.libraryEntry(entryId)?.revision).toBe(2);
    const override = {
      ...command,
      commandId: "lib-override",
      workspaceId,
      changes: [{ executor: "codex", enabled: false }],
    };
    expect((await send(override)).status).toBe("accepted");
    expect(host.libraryCatalog.previewEffective(workspaceId, "codex").skills).toHaveLength(0);
    expect(host.libraryCatalog.previewEffective(workspaceId, "claude").skills).toHaveLength(1);
    await host.close();
    host = createHost(config, options);
    expect(host.repo.libraryEntry(entryId)?.revision).toBe(3);
    expect(
      (
        await send({
          ...override,
          commandId: "lib-inherit",
          changes: [{ executor: "codex", enabled: true, inherit: true }],
        })
      ).status,
    ).toBe("accepted");
    expect(host.libraryCatalog.previewEffective(workspaceId, "codex").skills).toHaveLength(1);
    const hook = await send({
      type: "library.add",
      commandId: "lib-hook",
      resource: { kind: "hook", name: "audit", event: "before-tool", command: "true", matcher: "", timeout: 5 },
    });
    expect(hook.status).toBe("accepted");
    expect((await send({ ...command, commandId: "lib-no-hook", entryId: hook.result?.entryId ?? "" })).status).toBe(
      "rejected",
    );
    expect(host.repo.libraryEntry(hook.result?.entryId ?? "")?.targets).toEqual([]);
  } finally {
    await host.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it("materializes only the bound launch profile's additional resources and keeps other profiles private", async () => {
  const home = mkdtempSync(join(tmpdir(), "lib-profiles-"));
  const adapter = createControlledAdapter("codex");
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Profile test",
    },
    {
      adapters: [adapter],
      probeOnStart: false,
      env: { HOME: home, PATH: "", RAMULUS_NATIVE_SYNC_HOME: join(home, "native") },
    },
  );
  const send = (command: Command) => executeCommand(host, command);
  try {
    await host.executors.refresh();
    const workspaceId = host.repo.workspaces()[0]?.id ?? "";
    const profiles = await Promise.all(
      ["work", "personal"].map((name) =>
        host.profiles.create({ mode: "managed", executor: "codex", name, cloneBaseConfig: false }),
      ),
    );
    for (const profile of profiles) {
      const executor = libraryProfileExecutor("codex", profile.id);
      expect(
        (
          await send({
            type: "library.add",
            commandId: `lib-add-${profile.id}`,
            targets: [{ workspaceId: null, executor }],
            resource: {
              kind: "skill",
              name: profile.name,
              text: `Secret instructions for ${profile.name}`,
              description: "Example",
            },
          })
        ).status,
      ).toBe("accepted");
    }
    for (const [index, profile] of [...profiles, null].entries()) {
      const receipt = await send({
        type: "agent.create",
        commandId: `lib-create-${index}`,
        workspaceId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text: "Start",
        mentions: [],
        ...(profile ? { authBindingOverride: { kind: "isolated_profile", profileId: profile.id } } : {}),
      });
      expect(receipt.status).toBe("accepted");
      const session = await adapter.waitForSend(index + 1);
      const library = session.options.library;
      expect(library?.skills.filter((s) => s.source !== "builtin").map((s) => s.name)).toEqual(
        profile ? [profile.name] : [],
      );
      expect(library).not.toHaveProperty("accountAdditions");
      const view = host.orchestration.agentContext(receipt.result?.agentId ?? "");
      expect(view.adoption?.skills.filter((s) => s.source !== "builtin").map((s) => s.name)).toEqual(
        profile ? [profile.name] : [],
      );
      const address = profile ? libraryProfileExecutor("codex", profile.id) : "codex";
      expect(host.libraryCatalog.previewEffective(workspaceId, address).skills.map((s) => s.name)).toEqual(
        profile ? [profile.name] : [],
      );
      session.emit({ type: "turn.done", status: "completed", message: null });
    }
  } finally {
    await host.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it("writes global Instructions, Skills and stdio MCP to every registered native adapter and withdraws them", async () => {
  const home = mkdtempSync(join(tmpdir(), "lib-matrix-"));
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Native assignment matrix",
    },
    {
      adapters: EXECUTOR_DISPLAY_ORDER.map((executor) => createControlledAdapter(executor)),
      nativeSyncHome: join(home, "native"),
      probeOnStart: false,
    },
  );
  try {
    const initial = host.nativeSync.status();
    const agents = host.executors.list().map((e) => e.id);
    expect(initial.executors.map((e) => e.executor).sort()).toEqual([...agents].sort());
    const targets = agents.map((executor) => ({ workspaceId: null, executor }));
    const settings = host.repo.librarySettings();
    const sync = async (enabled: boolean) => {
      const result = await executeCommand(host, {
        type: "library.settings.update",
        commandId: enabled ? "matrix-on" : "matrix-off",
        settings: {
          ...settings,
          nativeSync: {
            ...settings.nativeSync,
            enabled,
            executors: Object.fromEntries(
              initial.executors.map((e) => [
                e.executor,
                { enabled, kinds: e.supportedKinds, skillDelivery: "inherit" },
              ]),
            ),
          },
        },
      });
      expect(result.status).toBe("accepted");
      return host.nativeSync.syncNow("matrix");
    };
    const resources: LibraryResource[] = [
      { kind: "instruction", name: "Global", text: "Run the verification matrix.", order: 0 },
      { kind: "skill", name: "review-notes", description: "Read notes", text: "List changes." },
      { kind: "mcp", name: "matrix-docs", server: { transport: "stdio", command: "matrix-docs", args: [], env: [] } },
    ];
    for (const resource of resources)
      expect(
        (await executeCommand(host, { type: "library.add", commandId: `matrix-${resource.kind}`, resource, targets }))
          .status,
      ).toBe("accepted");
    const status = await sync(true);
    expect(status.problems).toEqual([]);
    for (const ex of status.executors) {
      const records = host.repo.nativeApplied(ex.executor);
      for (const kind of ["instruction", "skill", "mcp"] as const) {
        const row = records.find((r) => r.kind === kind);
        expect(row, `${ex.executor} ${kind}`).toBeDefined();
        if (!row) continue;
        const file = kind === "skill" ? join(row.path, "SKILL.md") : row.path;
        expect(file.startsWith(join(home, "native"))).toBe(true);
        expect(readFileSync(file, "utf8")).toContain(
          kind === "instruction" ? "Run the verification matrix." : kind === "mcp" ? "matrix-docs" : "List changes.",
        );
        expect(ex.appliedItems?.some((item) => item.kind === kind && item.workspaceId === null)).toBe(true);
      }
    }
    const off = await sync(false);
    expect(off.executors.flatMap((e) => e.appliedItems)).toEqual([]);
  } finally {
    await host.close();
    rmSync(home, { recursive: true, force: true });
  }
});
