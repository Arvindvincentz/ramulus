import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIBRARY_SETTINGS } from "@ramulus/core";
import { expect, it } from "vitest";
import { createHost } from "../../../host.ts";
import { executeCommand } from "../../commands.ts";
import { extractMarkerBlock, mergeMarkerBlock, sha256Hex } from "./markers.ts";
import { parseMcpFromNativeFile } from "./mcp-import.ts";
import { listCodexMcpServers, removeCodexMcpSection, upsertCodexMcpSection } from "./toml-edit.ts";
import {
  insertHermesManualEntry,
  listGooseMcpExtensions,
  mergeGooseConfigYaml,
  mergeHermesMcpYaml,
  readHermesMcpNames,
  removeHermesMcpYaml,
} from "./yaml-edit.ts";

const bom = "\uFEFF";
const program = "C:\\Program Files\\工具\\start.cmd";

function expectWindowsText(text: string) {
  expect(text.startsWith(bom)).toBe(true);
  expect(text.slice(1)).not.toContain(bom);
  expect(text).toContain("\r\n");
  expect(text.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
}

it("recognizes BOM-prefixed Goose and Hermes YAML and preserves CRLF through insert, merge and withdrawal", () => {
  const original = `${bom}mcp_servers:\r\n  mine:\r\n    command: 'local'\r\n`;
  const goose = `${bom}extensions:\r\n  mine:\r\n    cmd: 'local'\r\n`;
  const untouched = `${original}# keep spacing  \r\n\r\n`;
  expect(mergeHermesMcpYaml(untouched, "")).toBe(untouched);
  expect(readHermesMcpNames(original)).toEqual(["mine"]);
  expect(listGooseMcpExtensions(goose).map((x) => x.name)).toEqual(["mine"]);
  const block = '  demo:\r\n    command: "C:\\\\$1\\\\demo.cmd"';
  const merged = mergeHermesMcpYaml(original, block)!;
  expectWindowsText(merged);
  expect(merged).toContain(block);
  expect(merged.match(/mcp_servers:/g)).toHaveLength(1);
  expect(mergeHermesMcpYaml(merged, block)).toBe(merged);
  expect(removeHermesMcpYaml(merged, "demo")).toBe(original);
  expect(mergeHermesMcpYaml(merged, "")).toBe(original);
  expectWindowsText(insertHermesManualEntry(merged, "  other:\n    command: 'test'"));
  const gooseNext = mergeGooseConfigYaml(goose, "  demo:\n    cmd: 'other'")!;
  expectWindowsText(gooseNext);
  expect(mergeGooseConfigYaml(gooseNext, "")).toBe(goose);
});

it("reads literal and escaped TOML paths and does not double Windows carriage returns", () => {
  const initial = `${bom}# user\r\n[mcp_servers.user]\r\ncommand = ${JSON.stringify(program)}\r\n`;
  const block = `[mcp_servers.demo]\r\ncommand = '${program}'`;
  const next = upsertCodexMcpSection(initial, "demo", block);
  expectWindowsText(next);
  expect(listCodexMcpServers(next).map((item) => item.summary)).toEqual([program, program]);
  expect(upsertCodexMcpSection(next, "demo", block)).toBe(next);
  expect(removeCodexMcpSection(next, "demo")).toBe(initial);
});

it("keeps the instruction block hash stable when both file and input use CRLF", () => {
  const source = `${bom}# 用户规则\r\n`;
  const result = mergeMarkerBlock(source, "one\r\ntwo");
  expectWindowsText(result.nextContent!);
  expect(extractMarkerBlock(result.nextContent!).blockBody).toBe("one\ntwo");
  expect(result.blockHash).toBe(sha256Hex("one\ntwo"));
  expect(mergeMarkerBlock(result.nextContent, null).nextContent).toBe(source);
});

it("syncs a Windows MCP entry across BOM and CRLF config files without dropping a user-owned server", async () => {
  const root = mkdtempSync(join(tmpdir(), "windows-sync-"));
  const home = join(root, "home");
  for (const dir of [".hermes", ".claude", ".codex"]) mkdirSync(join(home, dir), { recursive: true });
  const files = {
    claude: join(home, ".claude.json"),
    codex: join(home, ".codex", "config.toml"),
    hermes: join(home, ".hermes", "config.yaml"),
  };
  writeFileSync(files.claude, `${bom}{\r\n  "mcpServers": { "mine": { "command": "local" } }\r\n}\r\n`);
  writeFileSync(files.codex, `${bom}[mcp_servers.mine]\r\ncommand = 'local'\r\n`);
  writeFileSync(files.hermes, `${bom}mcp_servers:\r\n  mine:\r\n    command: 'local'\r\n`);
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, ".codex"), { recursive: true });
  mkdirSync(join(workspace, ".git", "info"), { recursive: true });
  const projectToml = join(workspace, ".codex", "config.toml");
  const projectJson = join(workspace, ".mcp.json");
  const exclude = join(workspace, ".git", "info", "exclude");
  copyFileSync(files.codex, projectToml);
  copyFileSync(files.claude, projectJson);
  writeFileSync(exclude, "# local ignore\r\n.env\r\n");
  const host = createHost(
    {
      home,
      dataDir: join(root, "data"),
      personalDir: workspace,
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Windows config test",
    },
    { adapters: [], probeOnStart: false, nativeSyncHome: home },
  );
  try {
    const executors = ["claude", "codex", "hermes"] as const;
    const add = await executeCommand(host, {
      type: "library.add",
      commandId: "windows-add",
      resource: {
        kind: "mcp",
        name: "demo",
        server: {
          transport: "stdio",
          command: program,
          args: ["D:\\Projects\\我的 文件"],
          env: [],
          routerPolicy: "direct",
        },
      },
      targets: executors.map((executor) => ({ executor, workspaceId: null })),
    });
    expect(add.status).toBe("accepted");
    const workspaceId = host.snapshot().workspaces[0]!.id;
    const project = await executeCommand(host, {
      type: "library.add",
      commandId: "windows-project",
      resource: {
        kind: "mcp",
        name: "project-demo",
        server: { transport: "stdio", command: program, args: [], env: [] },
      },
      targets: [
        { workspaceId, executor: "codex" },
        { workspaceId, executor: "claude" },
      ],
    });
    expect(project.status).toBe("accepted");
    const configure = async (enabled: boolean) => {
      const result = await executeCommand(host, {
        type: "library.settings.update",
        commandId: `windows-sync-${String(enabled)}`,
        settings: {
          ...DEFAULT_LIBRARY_SETTINGS,
          nativeSync: {
            ...DEFAULT_LIBRARY_SETTINGS.nativeSync,
            enabled,
            projectSync: true,
            includeBuiltinSkills: false,
            sharedAgentsSkillsDir: false,
            executors: Object.fromEntries(
              executors.map((executor) => [executor, { enabled: true, kinds: ["mcp"], skillDelivery: "inherit" }]),
            ),
          },
        },
      });
      expect(result.status).toBe("accepted");
      await host.nativeSync.syncNow("test");
    };
    await configure(true);
    const snapshot = () =>
      [...Object.values(files), projectToml, projectJson].map((file) => readFileSync(file, "utf8"));
    for (const file of [projectToml, projectJson]) expect(readFileSync(file, "utf8")).toContain("project-demo");
    const exclusions = readFileSync(exclude, "utf8");
    expect(exclusions).toContain(".mcp.json\r\n");
    expect(exclusions.replaceAll("\r\n", "")).not.toContain("\n");
    const synced = snapshot();
    for (const text of synced) expectWindowsText(text);
    for (const [path, format] of [
      [files.hermes, "hermes-yaml"],
      [files.claude, "claude"],
      [files.codex, "codex-toml"],
    ] as const) {
      expect(parseMcpFromNativeFile(path, format, "demo")).toMatchObject({
        command: program,
        args: ["D:\\Projects\\我的 文件"],
      });
      expect(parseMcpFromNativeFile(path, format, "mine")).toMatchObject({ command: "local" });
    }
    await host.nativeSync.syncNow("repeat");
    expect(snapshot()).toEqual(synced);
    await configure(false);
    for (const text of snapshot()) {
      expectWindowsText(text);
      expect(text).toContain("mine");
      expect(text).not.toContain("demo");
    }
  } finally {
    await host.close();
    rmSync(root, { force: true, recursive: true, maxRetries: 3 });
  }
});
