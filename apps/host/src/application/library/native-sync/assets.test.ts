import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIBRARY_SETTINGS, type LibraryAsset, LibraryAssets, libraryProfileExecutor } from "@ramulus/core";
import { expect, it } from "vitest";
import { createHost } from "../../../host.ts";
import { createControlledAdapter } from "../../../testing/controlled-adapter.ts";
import { executeCommand } from "../../commands.ts";
import { libraryEnvironment } from "./assets.ts";

const envAsset = {
  kind: "environment",
  name: "PROJECT_REGION",
  variable: "RAMULUS_EXPORT_REGION",
  executors: ["codex"],
  disabled: false,
  workspaceId: null,
} satisfies LibraryAsset;
const command = {
  kind: "command",
  name: "check-docs",
  description: "Check docs",
  text: "Check $1 with $ARGUMENTS",
  executors: ["claude", "pi"],
  disabled: false,
  workspaceId: null,
} satisfies LibraryAsset;

it("validates names, path support and reserved environment keys before scope resolution", () => {
  for (const invalid of [
    { ...envAsset, name: "NODE_OPTIONS" },
    { ...envAsset, variable: "RAMULUS_AGENT_TOKEN" },
    { ...envAsset, value: "literal" },
    { ...command, name: "../escape" },
    { ...command, executors: ["gemini"] },
    {
      kind: "rule",
      paths: ["src/**"],
      name: "check",
      workspaceId: null,
      disabled: false,
      text: "Check",
      executors: ["cline"],
    },
  ])
    expect(LibraryAssets.safeParse([invalid]).success).toBe(false);
  expect(LibraryAssets.safeParse([command, command]).success).toBe(false);
  const refs = [
    envAsset,
    {
      ...envAsset,
      workspaceId: "ws",
      executors: [libraryProfileExecutor("codex", "id")],
      variable: "RAMULUS_EXPORT_OVERRIDE",
    },
  ];
  const env = { RAMULUS_EXPORT_OVERRIDE: "work", RAMULUS_EXPORT_REGION: "default" };
  expect(libraryEnvironment(refs, "ws", "codex", "id", env)).toEqual({ PROJECT_REGION: "work" });
  expect(libraryEnvironment(refs, "ws", "codex", "other", env)).toEqual({ PROJECT_REGION: "default" });
  expect(libraryEnvironment(refs, "ws", "pi", "id", env)).toEqual({});
  expect(libraryEnvironment(refs, "ws", "codex", "id", {})).toEqual({});
});

it("writes native files, protects user edits, reports conflicts and resolves references only at launch", async () => {
  const root = mkdtempSync(join(tmpdir(), "native-assets-"));
  const home = join(root, "home");
  const personalDir = join(root, "personal");
  for (const dir of [".claude", ".pi/agent", ".gemini", ".kiro", ".factory", ".config/opencode", ".cline"])
    mkdirSync(join(home, dir), { recursive: true });
  const adapter = createControlledAdapter("codex");
  const start = () =>
    createHost(
      {
        home,
        personalDir,
        dataDir: join(root, "data"),
        port: 0,
        host: "127.0.0.1",
        hostName: "Asset fixture",
        webDist: null,
      },
      {
        adapters: [adapter],
        probeOnStart: false,
        nativeSyncHome: home,
        env: { HOME: home, RAMULUS_EXPORT_REGION: "launch-only-example", PATH: "" },
      },
    );
  let host = start();
  let seq = 0;
  const save = async (nativeAssets: LibraryAsset[]) => {
    const receipt = await executeCommand(host, {
      type: "library.settings.update",
      commandId: `save-library-assets-${seq++}`,
      settings: { ...DEFAULT_LIBRARY_SETTINGS, nativeAssets },
    });
    expect(receipt.status).toBe("accepted");
    return host.nativeSync.syncNow("library_command");
  };
  try {
    const workspaceId = host.snapshot().workspaces[0]?.id ?? "";
    const rule = {
      kind: "rule",
      workspaceId,
      disabled: false,
      name: "format",
      text: "Use TypeScript",
      paths: ["src/**/*.ts"],
      executors: ["claude", "kiro"],
    } satisfies LibraryAsset;
    const commands = {
      ...command,
      text: "Check $ARGUMENTS",
      name: "list-docs",
      executors: ["gemini", "factory-droid", "opencode"],
    };
    const source = [command, envAsset, rule, commands];
    const status = await save(source);
    expect(status.problems).toEqual([]);
    expect(status.nativeAssets?.find((a) => a.key.includes("check-docs"))?.executors).toEqual(["claude", "pi"]);
    const doc = join(home, ".claude", "commands", "check-docs.md");
    const pi = join(home, ".pi", "agent", "prompts", "check-docs.md");
    const path = join(personalDir, ".claude", "rules", "format.md");
    expect(readFileSync(doc, "utf8")).toContain("Check $ARGUMENTS[0] with $ARGUMENTS");
    expect(readFileSync(pi, "utf8")).toContain(command.text);
    expect(readFileSync(path, "utf8")).toContain('paths: ["src/**/*.ts"]');
    expect(readFileSync(join(personalDir, ".kiro", "steering", "format.md"), "utf8")).toContain(
      'fileMatchPattern: ["src/**/*.ts"]',
    );
    expect(readFileSync(join(home, ".gemini", "commands", "list-docs.toml"), "utf8")).toContain("Check {{args}}");
    expect(readFileSync(join(home, ".factory", "commands", "list-docs.md"), "utf8")).toContain("Check $ARGUMENTS");
    expect(readFileSync(join(home, ".config", "opencode", "commands", "list-docs.md"), "utf8")).toContain(
      "Check $ARGUMENTS",
    );
    await host.close();
    host = start();
    expect(host.snapshot().librarySettings?.nativeAssets).toEqual(source);
    await host.executors.refresh();
    const created = await executeCommand(host, {
      type: "agent.create",
      commandId: "env-agent-launch",
      workspaceId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Start",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const session = await adapter.waitForSend(1);
    expect(session.options.env?.PROJECT_REGION).toBe("launch-only-example");
    expect(JSON.stringify(session.options.library)).not.toContain("launch-only-example");
    expect(JSON.stringify(host.snapshot().librarySettings)).not.toContain("launch-only-example");
    session.emit({ type: "turn.done", status: "completed", message: null });
    writeFileSync(doc, "my version");
    const modified = await save([{ ...command, text: "New version" }]);
    const conflict = modified.problems.find((p) => p.nativeAsset);
    expect(conflict?.code).toBe("user_modified");
    expect(readFileSync(doc, "utf8")).toBe("my version");
    expect(existsSync(path)).toBe(false);
    await host.nativeSync.resolveConflict(conflict?.id ?? "", "use_ramulus");
    expect(readFileSync(doc, "utf8")).toContain("New version");
    expect(host.nativeSync.status().backups.some((snap) => snap.paths.includes(doc))).toBe(true);
    writeFileSync(doc, "mine");
    const keep = await host.nativeSync.syncNow("manual");
    await host.nativeSync.resolveConflict(keep.problems[0]?.id ?? "", "keep_mine");
    expect(host.snapshot().librarySettings?.nativeAssets?.[0]?.executors).toEqual(["pi"]);
    await save([]);
    expect(readFileSync(doc, "utf8")).toBe("mine");
    expect(existsSync(pi)).toBe(false);
    if (process.platform !== "win32") {
      symlinkSync(root, join(home, ".cline", "rules"), "dir");
      const skipped = await save([{ ...rule, workspaceId: null, executors: ["cline"], paths: [] }]);
      expect(skipped.problems[0]?.code).toBe("io_error");
      expect(existsSync(join(root, "format.md"))).toBe(false);
    }
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});
