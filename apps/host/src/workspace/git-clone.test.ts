import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { GitCloneProgressEvent } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { LibraryPluginService } from "../application/library/plugins.ts";
import { SkillStoreService } from "../application/library/skill-store.ts";
import { WorktreeService } from "../application/worktree.ts";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";
import { expandHomePath } from "../util/paths.ts";
import { readWorkspaceDetails, resolveWorkspaceDirectory } from "./directory.ts";
import {
  classifyGitCloneFailure,
  GitCloneError,
  GitCloneTracker,
  parseGitCloneProgressLine,
  runGitClone,
  summarizeGitCloneStderr,
} from "./git-clone.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_AUTHOR_NAME: "Ramulus Test",
      GIT_AUTHOR_EMAIL: "test@ramulus.local",
      GIT_COMMITTER_NAME: "Ramulus Test",
      GIT_COMMITTER_EMAIL: "test@ramulus.local",
    },
    encoding: "utf8",
  });
}

function createLocalBareRepo(root: string, files: Record<string, string>, branch = "main"): string {
  const work = join(root, `seed-${Math.random().toString(36).slice(2, 8)}`);
  const bare = join(root, `bare-${Math.random().toString(36).slice(2, 8)}.git`);
  mkdirSync(work, { recursive: true });
  git(work, ["init", "-b", branch]);
  git(work, ["config", "user.name", "Ramulus Test"]);
  git(work, ["config", "user.email", "test@ramulus.local"]);
  git(work, ["config", "commit.gpgsign", "false"]);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(work, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  git(work, ["add", "."]);
  git(work, ["commit", "-m", "initial commit"]);
  git(root, ["clone", "--bare", work, bare]);
  rmSync(work, { recursive: true, force: true });
  return bare;
}

describe("git-clone engine unit tests", () => {
  it("expands tilde home paths safely", () => {
    expect(expandHomePath("~")).toBe(homedir());
    expect(expandHomePath("~/dev/ramulus")).toBe(join(homedir(), "dev/ramulus"));
    expect(expandHomePath("/tmp/plain")).toBe("/tmp/plain");
  });

  it("parses canonical git clone stderr progress lines across phases and redacts credentials", () => {
    expect(parseGitCloneProgressLine("Cloning into '/tmp/repo'...")).toMatchObject({
      phase: "connecting",
    });

    expect(parseGitCloneProgressLine("remote: Enumerating objects: 142, done.")).toMatchObject({
      phase: "counting",
      current: 142,
      total: 142,
    });

    expect(parseGitCloneProgressLine("remote: Counting objects:  50% (71/142)")).toMatchObject({
      phase: "counting",
      stagePercent: 50,
      current: 71,
      total: 142,
      overallPercent: 11,
    });

    expect(parseGitCloneProgressLine("remote: Compressing objects: 100% (80/80), done.")).toMatchObject({
      phase: "compressing",
      stagePercent: 100,
      current: 80,
      total: 80,
      overallPercent: 22,
    });

    expect(parseGitCloneProgressLine("Receiving objects:  50% (500/1000), 12.40 MiB | 3.10 MiB/s")).toMatchObject({
      phase: "receiving",
      stagePercent: 50,
      current: 500,
      total: 1000,
      transferred: "12.40 MiB",
      speed: "3.10 MiB/s",
      overallPercent: 50,
    });

    expect(parseGitCloneProgressLine("Resolving deltas:  80% (160/200)")).toMatchObject({
      phase: "resolving",
      stagePercent: 80,
      current: 160,
      total: 200,
      overallPercent: 88,
    });

    expect(parseGitCloneProgressLine("Updating files:  50% (25/50)")).toMatchObject({
      phase: "checking_out",
      stagePercent: 50,
      current: 25,
      total: 50,
      overallPercent: 94,
    });

    const redacted = parseGitCloneProgressLine(
      "\u001b[32mCloning into 'https://user:secret_token@github.com/acme/repo.git'...\u001b[0m",
    );
    expect(redacted?.detail).not.toContain("secret_token");
    expect(redacted?.detail).toContain("https://github.com/acme/repo.git");
  });

  it("filters progress spam out of stderr summaries and classifies failure codes accurately", () => {
    const rawLines = [
      "Cloning into '/tmp/repo'...",
      "remote: Enumerating objects: 10, done.",
      "Receiving objects:  50% (5/10), 1.00 MiB | 500 KiB/s",
      "fatal: Remote branch nope not found in upstream origin",
    ];
    const summary = summarizeGitCloneStderr(rawLines);
    expect(summary).toBe("fatal: Remote branch nope not found in upstream origin");
    expect(classifyGitCloneFailure(rawLines, "error")).toMatchObject({
      code: "git_clone_branch_not_found",
      isBranchNotFound: true,
    });

    const authFailure = classifyGitCloneFailure(
      ["fatal: Authentication failed for 'https://user:pw@github.com/a/b.git'"],
      "error",
    );
    expect(authFailure).toMatchObject({
      code: "git_clone_auth_failed",
      isAuthFailure: true,
    });
    expect(authFailure.message).not.toContain("pw");

    expect(
      classifyGitCloneFailure(["fatal: repository 'https://github.com/a/missing.git/' not found"], "error"),
    ).toMatchObject({
      code: "git_clone_repo_not_found",
    });
    expect(
      classifyGitCloneFailure(["fatal: unable to access '...': Could not resolve host: github.com"], "error"),
    ).toMatchObject({
      code: "git_clone_network_failed",
    });
    expect(classifyGitCloneFailure([], "cancelled")).toMatchObject({ code: "git_clone_cancelled" });
    expect(classifyGitCloneFailure([], "stall_timeout")).toMatchObject({ code: "git_clone_timeout" });
    expect(classifyGitCloneFailure([], "total_timeout")).toMatchObject({ code: "git_clone_timeout" });
  });

  it("clones a real bare repo with streaming progress, falls back on missing ref only when enabled, and cleans partial dir on failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-git-clone-unit-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const bare = createLocalBareRepo(root, {
      "README.md": "# Demo\n",
      "src/index.ts": "export const ok = true;\n",
    });

    const events: GitCloneProgressEvent[] = [];
    const tracker = new GitCloneTracker({ emit: (ev) => events.push(ev) });

    // 1. Happy path with tracker progress emission.
    const dest1 = join(root, "cloned-ok");
    const handle = tracker.begin({
      operationId: "op-ok",
      commandId: "cmd-ok",
      scope: "workspace",
      label: "demo",
      targetPath: dest1,
    });
    await runGitClone({
      url: `file://${bare}`,
      targetPath: dest1,
      signal: handle.signal,
      onProgress: (p) => handle.fromParsed(p),
    });
    handle.complete({ workspaceId: "w-1" });

    expect(readFileSync(join(dest1, "README.md"), "utf8")).toBe("# Demo\n");
    expect(events[0]?.phase).toBe("preparing");
    expect(events.at(-1)?.phase).toBe("completed");
    expect(events.at(-1)?.percent).toBe(100);
    expect(events.at(-1)?.workspaceId).toBe("w-1");

    // 2. Missing branch fails cleanly with git_clone_branch_not_found and leaves NO partial directory.
    const destBad = join(root, "cloned-bad-branch");
    await expect(
      runGitClone({
        url: `file://${bare}`,
        targetPath: destBad,
        branch: "nonexistent-branch",
      }),
    ).rejects.toMatchObject({ code: "git_clone_branch_not_found" });
    expect(existsSync(destBad)).toBe(false);

    // 3. Fallback to default branch succeeds when explicitly requested (Library probe semantics).
    const destFallback = join(root, "cloned-fallback");
    await runGitClone({
      url: `file://${bare}`,
      targetPath: destFallback,
      branch: "nonexistent-branch",
      fallbackToDefaultBranchOnMissingRef: true,
    });
    expect(readFileSync(join(destFallback, "src/index.ts"), "utf8")).toBe("export const ok = true;\n");

    // 4. Pre-aborted signal rejects with git_clone_cancelled and leaves no target directory.
    const ac = new AbortController();
    ac.abort();
    const destAborted = join(root, "cloned-aborted");
    await expect(
      runGitClone({
        url: `file://${bare}`,
        targetPath: destAborted,
        signal: ac.signal,
      }),
    ).rejects.toBeInstanceOf(GitCloneError);
    expect(existsSync(destAborted)).toBe(false);
  });
});

describe("WorktreeService workspace.create clone & LibraryPluginService probe cache integration", () => {
  it("streams git.clone.progress via Repo, clears fence on failed clone so immediate retry succeeds, and caches plugin probe -> install", async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-git-clone-svc-"));
    const dataDir = join(root, "data");
    const home = join(root, "home");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });

    const db = openDb(join(dataDir, "host.db"));
    const repo = new Repo(db, readWorkspaceDetails);
    const gitClones = new GitCloneTracker({ emit: (ev) => repo.delta(ev) });
    const skillStore = new SkillStoreService(dataDir);
    const worktrees = new WorktreeService({
      repo,
      hostId: "h-test",
      worktreesRoot: join(dataDir, "worktrees"),
      resolveWorkspaceDirectory,
      isAgentActive: () => false,
      closeIdleAgent: () => {},
      gitClones,
    });
    const plugins = new LibraryPluginService({
      repo,
      skillStore,
      dataDir,
      home,
      gitClones,
      cloneRepo: runGitClone,
    });

    cleanups.push(() => {
      plugins.stop();
      gitClones.cancelAll();
      db.close();
      rmSync(root, { recursive: true, force: true });
    });

    const bare = createLocalBareRepo(root, {
      "README.md": "# Hello Clone\n",
      ".claude-plugin/plugin.json": JSON.stringify({
        name: "demo-plugin",
        description: "Demo plugin for cache test",
        version: "1.0.0",
      }),
      "skills/hello/SKILL.md": "---\nname: hello\ndescription: Say hello\n---\n# Hello\n",
    });

    const progressSeen: GitCloneProgressEvent[] = [];
    const unsub = repo.subscribe((ev) => {
      if ("type" in ev && ev.type === "git.clone.progress") progressSeen.push(ev);
    });
    cleanups.push(unsub);

    const dest = join(root, "workspaces", "demo-clone");

    // 1. Failing clone (bad branch) must reject with git_clone_branch_not_found, leave no dir, AND clear fence.
    const runFail = repo.write(() =>
      worktrees.prepareWorkspaceCreate({
        type: "workspace.create",
        commandId: "cmd-clone-fail",
        projectId: null,
        path: dest,
        name: "demo-clone",
        mode: { kind: "clone", url: `file://${bare}`, branch: "does-not-exist" },
      }),
    );
    await expect(runFail()).rejects.toMatchObject({ code: "git_clone_branch_not_found" });
    expect(existsSync(dest)).toBe(false);

    // 2. Immediate retry to the exact same path succeeds (proves fence was cleared on failure!).
    const runOk = repo.write(() =>
      worktrees.prepareWorkspaceCreate({
        type: "workspace.create",
        commandId: "cmd-clone-ok",
        projectId: null,
        path: dest,
        name: "demo-clone",
        mode: { kind: "clone", url: `file://${bare}` },
      }),
    );
    const created = await runOk();
    expect(created.workspaceId).toBeTruthy();
    expect(readFileSync(join(dest, "README.md"), "utf8")).toBe("# Hello Clone\n");

    const okEvents = progressSeen.filter((e) => e.commandId === "cmd-clone-ok");
    expect(okEvents.length).toBeGreaterThanOrEqual(2);
    expect(okEvents[0]?.phase).toBe("preparing");
    expect(okEvents.at(-1)?.phase).toBe("completed");
    expect(okEvents.at(-1)?.workspaceId).toBe(created.workspaceId);
    expect(gitClones.list().some((op) => op.commandId === "cmd-clone-ok" && op.phase === "completed")).toBe(true);

    // 3. Library plugin probe -> install reuses probe cache (even after deleting the bare source!).
    const probe = await plugins.probe(`file://${bare}`, { operationId: "op-plugin-probe" });
    expect(probe.candidates.map((c) => c.name)).toContain("demo-plugin");
    expect(probe.label).not.toMatch(/^ramulus-plugin-clone-/);
    expect(progressSeen.some((e) => e.operationId === "op-plugin-probe" && e.phase === "completed")).toBe(true);

    // Delete the bare repo so install ONLY succeeds if #probeCache hits without a second clone!
    rmSync(bare, { recursive: true, force: true });
    const installed = await plugins.install({
      source: `file://${bare}`,
      operationId: "op-plugin-install",
    });
    expect(installed.installed.map((p) => p.name)).toContain("demo-plugin");
    expect(progressSeen.some((e) => e.operationId === "op-plugin-install" && e.phase === "completed")).toBe(true);
  });
});
