import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InstructionSetPreview,
  type LibraryEntry,
  type LibraryMcp,
  ProjectMcpPreview,
  portableMcpServer,
  Routes,
} from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { createHost } from "../../../host.ts";
import { createApp } from "../../../server.ts";
import { createControlledAdapter } from "../../../testing/controlled-adapter.ts";
import { executeCommand } from "../../commands.ts";
import { parseMcpFromNativeFile } from "./mcp-import.ts";
import { listCodexMcpServers } from "./toml-edit.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "delivery-preview-"));
  const home = join(root, "home");
  for (const dir of [".codex", ".config/opencode", ".pi/agent"]) mkdirSync(join(home, dir), { recursive: true });
  const host = createHost(
    {
      home,
      personalDir: join(root, "workspace"),
      dataDir: join(root, "data"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Preview",
    },
    {
      adapters: ["codex", "opencode", "pi"].map((name) => createControlledAdapter(name)),
      env: { HOME: home, PATH: "" },
      probeOnStart: false,
      nativeSyncHome: home,
    },
  );
  const app = createApp(host);
  const ws = host.repo.workspaces()[0];
  if (!ws) throw Error("Missing workspace");
  const post = (path: string, input: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  const save = (entries: LibraryEntry[]) =>
    host.repo.write(() => {
      for (const entry of entries) host.repo.saveLibraryEntry(entry);
    });
  const close = async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { host, post, save, close, ws, home };
}

it("generates only safe project MCP fragments using the selected native format", async () => {
  const { post, save, close, home } = fixture();
  try {
    const secret = "PRIVATE_SENTINEL";
    const remote = { transport: "http" as const, url: "https://example.org/mcp", bearerTokenEnv: "DOCS_TOKEN" };
    const stdio = {
      transport: "stdio" as const,
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-memory"],
      env: [],
    };
    const items: LibraryMcp[] = [
      remote,
      { ...stdio, localOverride: { command: secret, args: [secret] } },
      { ...remote, url: `${remote.url}?${secret}` },
      { ...remote, url: `https://example.org/${secret}` },
      { ...remote, headers: [{ name: "X-Api-Key", value: secret }] },
      { ...stdio, args: ["--token", secret] },
      { ...remote, oauth: { mode: "app", clientSecretCredentialId: secret } },
      { ...remote, transport: "sse" },
      {
        ...remote,
        headerAccounts: [{ id: secret, label: secret, headers: [{ name: "X-Api-Key", value: secret }] }],
        activeHeaderAccountId: secret,
      },
      { ...remote, bearerCredentialId: secret, bearerTokenEnv: null },
    ];
    const entries = items.map(
      (server, i): LibraryEntry => ({
        id: `e${i}`,
        createdAt: 0,
        revision: 1,
        targets: [],
        resource: { kind: "mcp", name: `m${i}`, server },
      }),
    );
    save(entries);
    for (const item of items) expect(JSON.stringify(portableMcpServer(item))).not.toContain(secret);
    const preview = async (executor: string) => {
      const res = await post(Routes.libraryProjectMcpPreview, {
        executor,
        entries: entries.map((e) => ({ entryId: e.id, revision: 1 })),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const text = await res.text();
      expect(text).not.toContain(secret);
      return ProjectMcpPreview.parse(JSON.parse(text));
    };
    const codex = await preview("codex");
    expect(codex.file).toBe(".codex/config.toml");
    expect(codex.format).toBe("toml");
    expect(codex.included).toEqual(["m0", "m1", "m9"]);
    expect(codex.variables).toContain("DOCS_TOKEN");
    expect(listCodexMcpServers(codex.text).map((s) => s.name)).toEqual(codex.included);
    expect(codex.skipped).toContainEqual({ name: "m7", reason: "unsupported" });
    expect(existsSync(join(home, ".codex/config.toml"))).toBe(false);
    const open = await preview("opencode");
    expect(open.file).toBe("opencode.json");
    expect(JSON.parse(open.text).mcp).toMatchObject({
      m0: { type: "remote" },
      m1: { type: "local" },
      m7: { type: "remote" },
    });
    const stale = await post(Routes.libraryProjectMcpPreview, {
      executor: "codex",
      entries: [{ entryId: "e0", revision: 2 }],
    });
    expect(await stale.json()).toMatchObject({ text: "", skipped: [{ name: "m0", reason: "changed" }] });
    expect((await post(Routes.libraryProjectMcpPreview, { executor: "codex", entries: [] })).status).toBe(400);
    expect(
      (await post(Routes.libraryProjectMcpPreview, { executor: "unknown", entries: [{ entryId: "e0", revision: 1 }] }))
        .status,
    ).toBe(400);
  } finally {
    await close();
  }
}, 30000);

it("binds set changes to target contents and revisions, preserving local files and reporting collisions", async () => {
  const { host, post, save, close, ws } = fixture();
  try {
    const initial = host.repo.librarySettings();
    host.repo.write(() =>
      host.repo.saveLibrarySettings({
        ...initial,
        instructionSets: [
          { id: "default", name: "Default" },
          { id: "new", name: "New" },
        ],
      }),
    );
    const rule = (name: string, setId: string, executor: string): LibraryEntry => ({
      id: name,
      createdAt: 1,
      revision: 1,
      targets: [{ workspaceId: ws.id, executor }],
      resource: {
        kind: "instruction",
        name,
        text: name,
        setId,
        order: 1,
        ...(setId === "default" ? { executorAddenda: { codex: "Include the test plan." } } : {}),
      },
    });
    const first = rule("old-rule", "default", "codex"),
      next = rule("new-rule", "new", "codex");
    save([first, next]);
    const path = join(ws.path, "AGENTS.override.md");
    const read = async () =>
      InstructionSetPreview.parse(await (await post(Routes.libraryInstructionSetPreview, { setId: "new" })).json());
    const preview = await read();
    expect(preview.changes).toContainEqual(
      expect.objectContaining({ file: path, added: ["new-rule"], removed: ["old-rule"], state: "write" }),
    );
    expect(preview.changes[0]?.addenda).toEqual(["old-rule"]);
    expect(host.repo.librarySettings().activeInstructionSetId).toBe("default");
    expect(existsSync(path)).toBe(false);
    const onLibraryChanged = vi.fn();
    const switchSet = (version: string, commandId: string) =>
      executeCommand(
        { ...host, onLibraryChanged },
        { type: "library.switchInstructionSet", version, setId: "new", commandId },
      );
    writeFileSync(path, "Outside the block");
    expect((await switchSet(preview.version, "stale-on-disk")).error?.code).toBe("library_changed");
    const refreshed = await read();
    save([{ ...next, revision: 2 }]);
    expect((await switchSet(refreshed.version, "stale-revision")).error?.code).toBe("library_changed");
    expect(onLibraryChanged).not.toHaveBeenCalled();
    save([rule("pi-only", "new", "pi")]);
    expect((await read()).changes.every((c) => c.state === "conflict")).toBe(true);
    const prefs = host.repo.librarySettings();
    host.repo.write(() =>
      host.repo.saveLibrarySettings({
        ...prefs,
        nativeSync: {
          ...prefs.nativeSync,
          localInstructionFiles: [{ workspaceId: ws.id, file: "AGENTS.override.md" }],
        },
      }),
    );
    const local = await read();
    expect(local.changes.map((c) => c.state)).toEqual(["local", "local"]);
    const result = await switchSet(local.version, "apply-preview");
    expect(result.status).toBe("accepted");
    expect(await switchSet(local.version, "apply-preview")).toEqual(result);
    expect(onLibraryChanged).toHaveBeenCalledTimes(1);
    await host.nativeSync.syncNow("test");
    expect(host.repo.librarySettings().activeInstructionSetId).toBe("new");
    expect(readFileSync(path, "utf8")).toBe("Outside the block");
  } finally {
    await close();
  }
}, 30000);

it("preserves manually edited global markers and stops before an unbacked replacement", async () => {
  const { host, save, close, home } = fixture();
  const file = join(home, ".codex", "AGENTS.md");
  const note = "Local prose.\r\n";
  try {
    const prefs = host.repo.librarySettings();
    host.repo.write(() =>
      host.repo.saveLibrarySettings({
        ...prefs,
        instructionSets: [
          { id: "default", name: "Default" },
          { id: "new", name: "New" },
        ],
      }),
    );
    save(
      ["default", "new"].map((setId, index) => ({
        id: setId,
        createdAt: index + 1,
        revision: 1,
        targets: [{ executor: "codex", workspaceId: null }],
        resource: { kind: "instruction", name: setId, setId, order: 1, text: `Rule ${index}` },
      })),
    );
    writeFileSync(file, note);
    await host.nativeSync.syncNow();
    const first = readFileSync(file, "utf8");
    expect(first).toContain("Rule 0");
    const personal = first.replace("Rule 0", "Personal edit");
    writeFileSync(file, personal);
    expect(host.nativeSync.instructionSetPreview("new").changes[0]?.state).toBe("conflict");
    await host.nativeSync.syncNow();
    expect(readFileSync(file, "utf8")).toBe(personal);
    writeFileSync(file, first);
    host.repo.write(() =>
      host.repo.saveLibrarySettings({ ...host.repo.librarySettings(), activeInstructionSetId: "new" }),
    );
    const fail = vi.spyOn(host.nativeSync.backups, "snapshot").mockReturnValue(null);
    try {
      const result = await host.nativeSync.syncNow();
      expect(result.problems.some((p) => p.path === file && p.code === "io_error")).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(first);
    } finally {
      fail.mockRestore();
    }
    await host.nativeSync.syncNow();
    expect(readFileSync(file, "utf8")).toBe(first.replace("Rule 0", "Rule 1"));
  } finally {
    await close();
  }
}, 30000);

it("isolates generated references for two vendors and rejects ambiguous credentials", async () => {
  const { save, post, close, home } = fixture();
  try {
    const entries: LibraryEntry[] = [];
    for (const name of ["a-b", "a-b-c"]) {
      const remote: LibraryMcp = {
        transport: "http",
        url: "https://example.org/mcp",
        bearerTokenEnv: null,
        bearerCredentialId: `vault-${name}`,
        headers: [{ name: "X-Key", value: "", credentialId: `header-${name}` }],
      };
      const local: LibraryMcp = {
        transport: "stdio",
        command: "server",
        args: [],
        env: [{ name: "TOKEN", variable: "SECRET", credentialId: `stdio-${name}` }],
      };
      for (const server of [remote, local]) {
        const id = `${name}-${server.transport}`;
        entries.push({ id, revision: 1, createdAt: 0, targets: [], resource: { kind: "mcp", name: id, server } });
        const safe = portableMcpServer(server, id);
        expect(safe).toBeTruthy();
        expect(JSON.stringify(safe)).not.toMatch(/vault-|stdio-|header-|SECRET/);
        expect(safe && portableMcpServer(safe, id)).toEqual(safe);
      }
      expect(portableMcpServer({ ...local, env: [...local.env, ...local.env] }, name)).toBeNull();
      expect(
        portableMcpServer(
          {
            ...remote,
            headers: [
              { name: "X-A", value: "1" },
              { name: "x-a", value: "2" },
            ],
          },
          name,
        ),
      ).toBeNull();
      expect(portableMcpServer({ ...remote, headers: [{ name: "authorization", value: "1" }] }, name)).toBeNull();
      expect(portableMcpServer(remote)).toBeNull();
    }
    save(entries);
    const res = await post(Routes.libraryProjectMcpPreview, {
      executor: "codex",
      entries: entries.map((e) => ({ entryId: e.id, revision: 1 })),
    });
    const preview = ProjectMcpPreview.parse(await res.json());
    expect(preview.variables).toHaveLength(6);
    expect(preview.text).not.toMatch(/vault-|stdio-|header-|SECRET/);
    const file = join(home, "preview.toml");
    writeFileSync(file, preview.text);
    for (const entry of entries) {
      if (entry.resource.kind !== "mcp") throw Error("Unexpected test type");
      const parsed = parseMcpFromNativeFile(file, "codex-toml", entry.id);
      expect(parsed?.transport).toEqual(entry.resource.server.transport);
    }
  } finally {
    await close();
  }
}, 30000);

it("guards creation and deletion against stale active sets and newly added or paused members", async () => {
  const { host, save, close } = fixture();
  try {
    const initial = host.repo.librarySettings();
    const config = {
      ...initial,
      instructionSets: [
        { id: "default", name: "Default" },
        { id: "empty", name: "Empty" },
        { id: "taken", name: "Taken" },
      ],
    };
    const submit = (commandId: string, expectedActiveSetId: string, removeEmptySetId?: string) =>
      executeCommand(host, {
        type: "library.settings.update",
        commandId,
        expectedActiveSetId,
        ...(removeEmptySetId ? { removeEmptySetId } : {}),
        settings: { ...config, instructionSets: config.instructionSets.filter((s) => s.id !== removeEmptySetId) },
      });
    expect((await submit("stale-create", "other")).error?.code).toBe("library_changed");
    expect((await submit("create-sets", "default")).status).toBe("accepted");
    save([
      {
        id: "late",
        createdAt: 1,
        revision: 1,
        targets: [],
        disabled: true,
        resource: { kind: "instruction", name: "Late", order: 1, text: "test", setId: "taken" },
      },
    ]);
    expect((await submit("stale-delete", "other", "empty")).error?.code).toBe("library_changed");
    expect((await submit("delete-taken", "default", "taken")).error?.code).toBe("library_changed");
    expect((await submit("delete-active", "default", "default")).error?.code).toBe("library_changed");
    expect((await submit("delete-empty", "default", "empty")).status).toBe("accepted");
    expect(host.repo.librarySettings().instructionSets.map((s) => s.id)).toEqual(["default", "taken"]);
  } finally {
    await close();
  }
}, 30000);

it("reports verified instructions only for the current delivery and confirms physical withdrawal", async () => {
  const { host, save, close, ws } = fixture();
  try {
    const rule: LibraryEntry = {
      id: "alpha",
      createdAt: 1,
      revision: 1,
      targets: [{ workspaceId: ws.id, executor: "codex" }],
      resource: { kind: "instruction", name: "alpha", order: 1, text: "Original policy" },
    };
    const file = join(ws.path, "AGENTS.override.md");
    save([rule]);
    const status = await host.nativeSync.syncNow();
    expect(status.instructionFiles).toContainEqual({
      executor: "codex",
      workspaceId: ws.id,
      setId: "default",
      path: file,
    });
    expect(status.executors.find((e) => e.executor === "codex")?.appliedItems?.some((i) => i.path === file)).toBe(true);
    if (rule.resource.kind !== "instruction") throw Error("Unexpected test type");
    save([{ ...rule, revision: 2, resource: { ...rule.resource, text: "Policy changed" } }]);
    expect(host.nativeSync.status().instructionFiles).toEqual([]);
    save([{ ...rule, revision: 3, targets: [] }]);
    const removed = await host.nativeSync.syncNow();
    expect(removed.withdrawnInstructionFiles).toContain(file);
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, "<!-- ramulus:begin · managed by Ramulus Library -->\nnew text\n<!-- ramulus:end -->");
    expect(host.nativeSync.status().withdrawnInstructionFiles).toEqual([]);
  } finally {
    await close();
  }
}, 30000);
