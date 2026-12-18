import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command, LibrarySettings, NativeSyncStatus } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { createHost } from "../../../host.ts";
import { createControlledAdapter } from "../../../testing/controlled-adapter.ts";
import { executeCommand } from "../../commands.ts";
import { extractMarkerBlock } from "./markers.ts";

const filename = "AGENTS.override.md";

async function setup(root: string) {
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  for (const dir of [workspace, join(home, ".codex"), join(home, ".pi", "agent")]) {
    mkdirSync(dir, { recursive: true });
  }
  const host = createHost(
    {
      home,
      personalDir: join(root, "personal"),
      dataDir: join(root, "data"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Project instructions",
    },
    {
      adapters: [createControlledAdapter("codex"), createControlledAdapter("pi")],
      probeOnStart: false,
      nativeSyncHome: home,
      env: { HOME: home, PATH: "" },
    },
  );
  try {
    const registered = await executeCommand(host, {
      type: "workspace.add",
      commandId: "register",
      projectId: null,
      path: workspace,
      name: "Library project",
    });
    const workspaceId = registered.result?.workspaceId;
    if (!workspaceId) throw new Error(registered.error?.message ?? "Missing workspace");

    // Await exactly the post-commit run. A second reapply could recreate a file
    // that the first pass wrongly removed when withdrawing one of its writers.
    const send = async (command: Command) => {
      let pending: Promise<NativeSyncStatus> | undefined;
      const receipt = await executeCommand(
        {
          ...host,
          onLibraryChanged: () => {
            pending = host.nativeSync.syncNow("library_command");
          },
        },
        command,
      );
      expect(receipt.status, receipt.error?.message).toBe("accepted");
      if (!pending) throw new Error("Library change did not trigger native sync");
      await pending;
      return receipt.result;
    };
    const add = async (name: string, ...executors: string[]) => {
      const result = await send({
        type: "library.add",
        commandId: `add-${name}`,
        resource: { kind: "instruction", name, text: name, order: 1 },
        targets: executors.map((executor) => ({ workspaceId, executor })),
      });
      if (!result?.entryId) throw new Error("Missing Library entry");
      return result.entryId;
    };
    const withdraw = (entryId: string, executor: string) =>
      send({
        type: "library.target",
        commandId: `withdraw-${entryId}-${executor}`,
        entryId,
        target: { workspaceId, executor },
        enabled: false,
        inherit: true,
      });
    let serial = 0;
    const configure = (patch: Partial<LibrarySettings["nativeSync"]>) => {
      const settings = host.repo.librarySettings();
      return send({
        type: "library.settings.update",
        commandId: `configure-${++serial}`,
        settings: { ...settings, nativeSync: { ...settings.nativeSync, ...patch } },
      });
    };
    const legacySave = () => {
      const settings = host.repo.librarySettings();
      const nativeSync = { ...settings.nativeSync };
      delete nativeSync.localInstructionFiles;
      delete nativeSync.followWorktrees;
      return send({ type: "library.settings.update", commandId: "legacy-save", settings: { ...settings, nativeSync } });
    };
    const file = join(workspace, filename);
    const recorded = (executor: string) =>
      host.nativeSync
        .status()
        .executors.find((e) => e.executor === executor)
        ?.appliedItems?.some((item) => item.kind === "instruction" && item.workspaceId === workspaceId) ?? false;
    const read = () => readFileSync(file, "utf8");
    const issue = (kind: "shared_path" | "modified") => {
      const conflict = host.nativeSync
        .status()
        .problems.find(
          (item) => item.workspaceId === workspaceId && item.instructionIssue === kind && item.path === file,
        );
      if (!conflict) throw new Error(`Missing ${kind} issue for ${file}`);
      return conflict;
    };
    return { host, workspace, workspaceId, file, read, add, withdraw, configure, recorded, issue, legacySave };
  } catch (error) {
    await host.close();
    throw error;
  }
}

async function withProject(run: (project: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "project-instructions-")));
  try {
    const project = await setup(root);
    try {
      await run(project);
    } finally {
      await project.host.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it("keeps a shared block until its last assignment is withdrawn", () =>
  withProject(async ({ file, read, add, withdraw, recorded }) => {
    writeFileSync(file, "Outside the managed block.\n");
    const id = await add("Shared policy", "codex", "pi");
    expect(extractMarkerBlock(read()).blockBody).toBe("Shared policy");
    expect(read().match(/ramulus:begin/g)).toHaveLength(1);
    expect(recorded("pi")).toBe(true);
    expect(recorded("codex")).toBe(true);
    await withdraw(id, "pi");
    expect(extractMarkerBlock(read()).blockBody).toBe("Shared policy");
    expect(recorded("pi")).toBe(false);
    expect(recorded("codex")).toBe(true);
    await withdraw(id, "codex");
    expect(read()).toBe("Outside the managed block.\n");
    expect(recorded("codex")).toBe(false);
  }));

it.each([
  ["codex", "pi"],
  ["pi", "codex"],
])("refuses to combine incompatible assignments for %s and %s and recovers on withdrawal", (first, second) =>
  withProject(async ({ host, file, read, add, withdraw, recorded, issue }) => {
    writeFileSync(file, "Keep my notes.\n");
    await add("First only", first);
    const secondId = await add("Second only", second);
    expect(issue("shared_path").affectedExecutors).toEqual(expect.arrayContaining([first, second]));
    expect(read()).toBe("Keep my notes.\n");
    expect(host.nativeSync.status().backups.some((b) => b.paths.includes(file))).toBe(true);
    expect(recorded(first)).toBe(false);
    expect(recorded(second)).toBe(false);
    await host.nativeSync.syncNow();
    expect(read()).toBe("Keep my notes.\n");
    await withdraw(secondId, second);
    expect(extractMarkerBlock(read()).blockBody).toBe("First only");
    expect(recorded(first)).toBe(true);
    expect(recorded(second)).toBe(false);
  }),
);

it("protects local edits during unrelated changes and backs them up before an explicit overwrite", () =>
  withProject(async ({ host, file, read, add, issue }) => {
    await add("Library text", "codex");
    const edited = `Personal preface\n${read().replace("Library text", "Edited locally")}`;
    writeFileSync(file, edited);
    await add("Unassigned");
    const conflict = issue("modified");
    expect(read()).toBe(edited);
    const resolved = await host.nativeSync.resolveConflict(conflict.id, "use_ramulus");
    expect(resolved.problems.some((p) => p.id === conflict.id)).toBe(false);
    expect(extractMarkerBlock(read()).blockBody).toBe("Library text");
    expect(read()).toContain("Personal preface");
    const backup = resolved.backups.find((b) => b.paths.includes(file));
    if (!backup) throw new Error("Missing backup of edited instructions");
    await host.nativeSync.restoreBackup(backup.id);
    expect(read()).toBe(edited);
    await host.nativeSync.syncNow();
    expect(read()).toBe(edited);
    expect(host.nativeSync.status().backups.some((b) => b.reason === "before-restore" && b.paths.includes(file))).toBe(
      true,
    );
  }));

it("keeps local edits without changing Library targets or suppressing global instructions", () =>
  withProject(async ({ host, workspaceId, file, read, add, issue, legacySave }) => {
    const id = await add("Original assignment", "codex");
    const edited = read().replace("Original assignment", "Personal edit");
    writeFileSync(file, edited);
    await host.nativeSync.syncNow();
    const conflict = issue("modified");
    await host.nativeSync.resolveConflict(conflict.id, "keep_mine");
    await legacySave();
    expect(host.repo.librarySettings().nativeSync.localInstructionFiles).toContainEqual({
      workspaceId,
      file: filename,
    });
    await add("New assignment", "codex");
    expect(read()).toBe(edited);
    expect(host.repo.libraryEntry(id)?.targets).toContainEqual(
      expect.objectContaining({ executor: "codex", workspaceId }),
    );
    const status = host.nativeSync.status();
    expect(status.problems.some((p) => p.path === file)).toBe(false);
    expect(status.executors.find((e) => e.executor === "codex")?.enabledKinds).toContain("instruction");
  }));

it("honors the disabled instruction kind in the workspace", () =>
  withProject(async ({ configure, file, recorded, add }) => {
    await configure({ executors: { codex: { enabled: true, kinds: ["skill"], skillDelivery: "inherit" } } });
    await add("Library only", "codex");
    expect(existsSync(file)).toBe(false);
    expect(recorded("codex")).toBe(false);
  }));

it("follows unregistered linked worktrees only after an explicit workspace opt-in", () =>
  withProject(async ({ host, workspace, workspaceId, file, configure, add }) => {
    const sibling = join(workspace, "..", "linked");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "commit.gpgSign=false", ...args], {
        cwd: workspace,
        stdio: "ignore",
        timeout: 10000,
      });
    git("init", "-b", "main");
    git("-c", "user.name=Ramulus Test", "-c", "user.email=test@ramulus.local", "commit", "--allow-empty", "-m", "base");
    git("worktree", "add", "--detach", sibling, "HEAD");
    await add("Main checkout", "codex");
    const siblingFile = join(sibling, filename);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(siblingFile)).toBe(false);
    await configure({ followWorktrees: [workspaceId] });
    expect(readFileSync(siblingFile, "utf8")).toBe(readFileSync(file, "utf8"));
    expect(host.nativeSync.status().instructionFiles).toContainEqual({
      path: siblingFile,
      workspaceId,
      executor: "codex",
      setId: "default",
    });
    await configure({ followWorktrees: [] });
    expect(host.nativeSync.status().withdrawnInstructionFiles).toContain(siblingFile);
    expect(existsSync(siblingFile)).toBe(false);
    expect(existsSync(file)).toBe(true);
  }));

it("checks the actual file again before suppressing instructions or accepting an overwrite", () =>
  withProject(async ({ host, workspaceId, file, read, add, issue }) => {
    await add("Keep this", "codex");
    const injection = (instructions: string) =>
      host.nativeSync.deduplicateLaunchAdoption("codex", workspaceId, {
        instructions,
        skills: [],
        servers: [],
        hooks: [],
        guidanceScenario: "default",
      }).adoption.instructions;
    const preview = () =>
      host.libraryCatalog
        .previewEffective(workspaceId, "codex")
        .deduplicatedByNativeSync.filter((i) => i.kind === "instruction");
    expect(preview()).toHaveLength(1);
    expect(injection("Keep this\n\nOther guidance")).toBe("Other guidance");
    expect(injection("Keep this intact")).toBe("Keep this intact");
    writeFileSync(file, read().replace("Keep this", "My edit"));
    expect(preview()).toHaveLength(0);
    expect(injection("Keep this")).toBe("Keep this");
    await host.nativeSync.syncNow();
    const before = issue("modified");
    writeFileSync(file, read().replace("My edit", "Another edit"));
    await host.nativeSync.resolveConflict(before.id, "use_ramulus");
    expect(read()).toContain("Another edit");
    expect(issue("modified").id).not.toBe(before.id);
    rmSync(file);
    expect(injection("Keep this")).toBe("Keep this");
  }));

it("does not overwrite when a snapshot fails", () =>
  withProject(async ({ host, file, read, add }) => {
    writeFileSync(file, "Original text");
    const spy = vi.spyOn(host.nativeSync.backups, "snapshot").mockReturnValue(null);
    try {
      await add("Additional instructions", "codex");
      expect(read()).toBe("Original text");
      expect(
        host.nativeSync.status().problems.some((p) => p.path === file && p.instructionIssue === "backup_failed"),
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  }));

it("refuses symbolic links and ambiguous markers without writing through either", () =>
  withProject(async ({ host, workspace, file, read, add, recorded }) => {
    const notes = join(workspace, "notes.md");
    writeFileSync(notes, "Leave this alone");
    symlinkSync(notes, file);
    await add("Rule", "codex");
    const unreadable = () =>
      host.nativeSync.status().problems.some((p) => p.path === file && p.instructionIssue === "unreadable");
    expect(unreadable()).toBe(true);
    expect(readFileSync(notes, "utf8")).toBe("Leave this alone");
    rmSync(file);
    const broken = "<!-- ramulus:begin · managed by Ramulus Library -->\nunfinished";
    writeFileSync(file, broken);
    await host.nativeSync.syncNow();
    expect(unreadable()).toBe(true);
    expect(recorded("codex")).toBe(false);
    expect(read()).toBe(broken);
  }));
