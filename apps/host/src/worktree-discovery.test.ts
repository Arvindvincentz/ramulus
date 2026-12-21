import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
  type DeviceGrant,
  defaultPermissionPrefs,
  type WorktreeDiscoverySnapshot,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeCommand } from "./application/commands.ts";
import { worktreeAddInput } from "./application/worktree-links.ts";
import type { HostConfig } from "./config.ts";
import { allowsCommand, scopeSnapshot, visibleEvent } from "./connections/scope.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";
import { readGitWorktreesFast } from "./workspace/worktree.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createTempGitRepo(prefix = "ramulus-wt-disc-repo-"): {
  root: string;
  repoDir: string;
  gitCommonDir: string;
} {
  const rawRoot = mkdtempSync(join(tmpdir(), prefix));
  const root = realpathSync(rawRoot);
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "test@ramulus.dev"]);
  git(repoDir, ["config", "user.name", "Ramulus Test"]);
  writeFileSync(join(repoDir, "README.md"), "# test\n");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", "init"]);
  const gitCommonDir = realpathSync(join(repoDir, ".git"));
  return { root, repoDir, gitCommonDir };
}

function makeHostConfig(): HostConfig {
  const rawHome = mkdtempSync(join(tmpdir(), "ramulus-wt-disc-host-"));
  const home = realpathSync(rawHome);
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "WorktreeDiscovery Test Host",
  };
}

const LOOPBACK_ENV = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

function req(app: ReturnType<typeof createApp>, token: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
  return app.request(`http://127.0.0.1${path}`, { ...init, headers }, LOOPBACK_ENV);
}

async function openTestHost(cfg: HostConfig) {
  const adapter = createControlledAdapter();
  const host = createHost(cfg, { adapters: [adapter], probeOnStart: false });
  const close = async () => {
    if (host.repo.db.open) await host.close();
  };
  cleanup.push(close);
  await host.executors.refresh();
  const app = createApp(host);
  return { host, app, adapter, close };
}

describe("readGitWorktreesFast (zero-subprocess metadata reader)", () => {
  it("reads primary, linked branch, detached, locked, initializing, and prunable worktrees directly from .git", () => {
    const { root, repoDir, gitCommonDir } = createTempGitRepo();
    const featPath = join(root, "wt-feat");
    const detachedPath = join(root, "wt-detached");
    const lockedPath = join(root, "wt-locked");
    const prunablePath = join(root, "wt-prunable");

    git(repoDir, ["worktree", "add", "-b", "feat/fast-scan", featPath]);
    git(repoDir, ["worktree", "add", "--detach", detachedPath]);
    git(repoDir, ["worktree", "add", "-b", "feat/locked", lockedPath]);
    git(repoDir, ["worktree", "lock", lockedPath]);
    git(repoDir, ["worktree", "add", "-b", "feat/gone", prunablePath]);
    rmSync(prunablePath, { recursive: true, force: true });

    // Simulate a concurrent `git worktree add` still initializing (must be skipped & flagged hasInitializing)
    const initAdmin = join(gitCommonDir, "worktrees", "wt-init-pending");
    mkdirSync(initAdmin, { recursive: true });
    writeFileSync(join(initAdmin, "locked"), "initializing\n");
    writeFileSync(join(initAdmin, "gitdir"), join(root, "wt-init-pending", ".git"));
    writeFileSync(join(initAdmin, "HEAD"), "ref: refs/heads/feat/init\n");

    const started = performance.now();
    const res = readGitWorktreesFast(gitCommonDir, { primaryPath: repoDir });
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(100);
    expect(res.prunableCount).toBe(1);
    expect(res.initializingCount).toBe(1);
    expect(res.registeredPaths).toBeNull();
    rmSync(initAdmin, { recursive: true });
    expect(readGitWorktreesFast(gitCommonDir, { maxEntries: 1 }).registeredPaths).toBeNull();
    expect(readGitWorktreesFast(gitCommonDir).registeredPaths?.sort()).toEqual(
      [featPath, detachedPath, lockedPath, prunablePath].sort(),
    );

    const byPath = new Map(res.entries.map((e) => [e.path, e]));
    expect(byPath.get(repoDir)?.primary).toBe(true);
    expect(byPath.get(repoDir)?.branch).toBe("main");
    expect(byPath.get(featPath)?.branch).toBe("feat/fast-scan");
    expect(byPath.get(featPath)?.detached).toBe(false);
    expect(byPath.get(detachedPath)?.detached).toBe(true);
    expect(byPath.get(detachedPath)?.branch).toBeNull();
    expect(byPath.get(lockedPath)?.locked).toBe(true);
    expect(byPath.has(prunablePath)).toBe(false);
    expect(byPath.has(join(root, "wt-init-pending"))).toBe(false);
  });
});

describe("WorktreeDiscoveryService, HTTP ETag 304, live fs.watch, rules, persistence & access boundaries", () => {
  it("recognizes explicit Git creation inputs and skips unresolved destinations", () => {
    expect(
      worktreeAddInput({
        command: `/bin/zsh -lc 'export V=/tmp P="$V/demo";git worktree add --no-track --quiet -b feat/demo "$P/source" origin/main'`,
      }),
    ).toEqual({ branch: "feat/demo", path: "/tmp/demo/source" });
    expect(worktreeAddInput({ command: "echo git worktree add -b feat/demo /tmp/demo" })).toBeNull();
    expect(worktreeAddInput({ command: 'git worktree add -b feat/demo "$UNKNOWN/path"' })).toBeNull();
    expect(worktreeAddInput({ command: "cat <<EOF\ngit worktree add -b feat/demo /tmp/demo\nEOF" })).toBeNull();
    expect(worktreeAddInput({ command: 'echo "sample;\ngit worktree add -b feat/demo /tmp/demo\n"' })).toBeNull();
    expect(worktreeAddInput({ command: `P=/dir;${'P="$P$P";'.repeat(40)}git worktree add -b demo "$P"` })).toBeNull();
    expect(
      worktreeAddInput({
        command: `/bin/zsh -lc 'set -o pipefail;umask 077\nexport PATH="/bin:$PATH" V=/tmp\nexport P="$V/example"; git worktree add -b feat/demo "$P/source" origin/main; git status'`,
      }),
    ).toEqual({ branch: "feat/demo", path: "/tmp/example/source" });
  });

  it("links verified Git creations across adoption and restart and respects manual unlink", async () => {
    const { root, repoDir } = createTempGitRepo();
    const config = makeHostConfig();
    const { host, close } = await openTestHost(config);
    host.worktreeDiscovery.updateSettings({ ...DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS, mode: "suggest" });
    const added = await executeCommand(host, {
      type: "workspace.add",
      commandId: "add-base",
      projectId: null,
      path: repoDir,
      name: "base",
    });
    const workspaceId = added.result!.workspaceId!;
    const created = await executeCommand(host, {
      type: "agent.create",
      commandId: "start-agent",
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "full",
      parentId: null,
      text: "Start",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    const turnId = host.repo.turns(agentId)[0]!.id;
    const path = join(root, "linked checkout");
    const createdAt = Date.now();
    git(repoDir, ["worktree", "add", "-b", "feat/link", path]);
    const item = {
      kind: "tool_call" as const,
      id: "tool-link",
      callId: "call-link",
      agentId,
      turnId,
      order: 20,
      createdAt,
      toolKind: "execute" as const,
      status: "completed" as const,
      exitCode: 0,
      completedAt: Date.now(),
      input: { command: `git worktree add -b feat/link "${path}"` },
      output: "",
      title: "Git",
      locations: [],
      diffs: [],
    };
    host.repo.write(() => host.repo.saveItem(item));
    const adopted = await executeCommand(host, {
      type: "worktree.adopt",
      commandId: "adopt",
      sourceWorkspaceId: workspaceId,
      projectId: null,
      path,
      name: null,
    });
    const target = adopted.result!.workspaceId!;
    expect(host.repo.workspace(target)).toMatchObject({ linkedAgentId: agentId, createdByAgentId: null });
    expect(host.repo.agent(agentId)?.workspaceId).toBe(workspaceId);
    await close();
    const { host: reopened } = await openTestHost(config);
    expect(reopened.repo.workspace(target)?.linkedAgentId).toBe(agentId);
    const link = (commandId: string, id: string | null, tree = target) =>
      executeCommand(reopened, { type: "worktree.linkAgent", commandId, workspaceId: tree, agentId: id });
    expect((await link("unlink", null)).status).toBe("accepted");
    reopened.repo.write(() => reopened.repo.saveItem(item));
    expect(reopened.repo.workspace(target)?.linkedAgentId).toBeNull();
    expect((await link("bad", agentId, workspaceId)).status).toBe("rejected");
    expect((await link("relink", agentId)).status).toBe("accepted");
    expect(reopened.repo.workspace(target)?.linkedAgentId).toBe(agentId);
    const second = join(root, "late");
    const started = Date.now();
    git(repoDir, ["worktree", "add", "-b", "feat/late", second]);
    const late = await executeCommand(reopened, {
      type: "worktree.adopt",
      commandId: "adopt-late",
      sourceWorkspaceId: workspaceId,
      projectId: null,
      path: second,
      name: null,
    });
    const lateId = late.result!.workspaceId!;
    const report = (id: string, destination: string, exitCode: number) =>
      reopened.repo.write(() =>
        reopened.repo.saveItem({
          ...item,
          id,
          callId: id,
          createdAt: started,
          completedAt: Date.now(),
          input: { command: `git worktree add -b feat/late "${destination}"` },
          exitCode,
        }),
      );
    report("failed", second, 1);
    report("different-path", `${second}-other`, 0);
    expect(reopened.repo.workspace(lateId)?.linkedAgentId).toBeNull();
    report("late-command", second, 0);
    expect(reopened.repo.workspace(lateId)?.linkedAgentId).toBe(agentId);
    const ambiguous = join(root, "ambiguous");
    const another = await executeCommand(reopened, {
      type: "agent.create",
      commandId: "another-agent",
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "full",
      parentId: null,
      text: "Review",
      mentions: [],
    });
    const before = Date.now();
    git(repoDir, ["worktree", "add", "-b", "feat/ambiguous", ambiguous]);
    for (const claimant of [agentId, another.result!.agentId!]) {
      reopened.repo.write(() =>
        reopened.repo.saveItem({
          ...item,
          id: `claim-${claimant}`,
          callId: `claim-${claimant}`,
          agentId: claimant,
          turnId: reopened.repo.turns(claimant)[0]!.id,
          createdAt: before,
          completedAt: Date.now(),
          input: { command: `git worktree add -b feat/ambiguous "${ambiguous}"` },
        }),
      );
    }
    const conflict = await executeCommand(reopened, {
      type: "worktree.adopt",
      commandId: "adopt-ambiguous",
      sourceWorkspaceId: workspaceId,
      projectId: null,
      path: ambiguous,
      name: null,
    });
    expect(reopened.repo.workspace(conflict.result!.workspaceId!)?.linkedAgentId).toBeNull();
    reopened.repo.write(() => reopened.repo.deleteWorkspace(workspaceId));
    expect(reopened.repo.workspace(lateId)?.linkedAgentId).toBeNull();
    expect(reopened.repo.workspace(target)?.linkedAgentId).toBeNull();
  });

  it("automatically adds external branch and detached worktrees with no saved settings", async () => {
    const { root, repoDir } = createTempGitRepo();
    const { host } = await openTestHost(makeHostConfig());
    const added = await executeCommand(host, {
      type: "workspace.add",
      commandId: "ws-add-defaults",
      projectId: null,
      path: repoDir,
      name: "repo",
    });
    expect(added.status).toBe("accepted");
    const branch = join(root, "wt-feature");
    const detached = join(root, "wt-detached");
    git(repoDir, ["worktree", "add", "-b", "feat/defaults", branch]);
    git(repoDir, ["worktree", "add", "--detach", detached]);
    const headCommit = git(detached, ["rev-parse", "HEAD"]);

    await vi.waitFor(
      () => {
        const workspaces = host.repo.workspaces().filter((w) => w.originWorkspaceId === added.result?.workspaceId);
        expect(workspaces).toHaveLength(2);
        expect(workspaces.find((w) => w.path === branch)?.branch).toBe("feat/defaults");
        expect(workspaces.find((w) => w.path === detached)).toMatchObject({
          name: "wt-detached",
          git: { detached: true, headCommit },
        });
      },
      { timeout: 4_000 },
    );
  });

  it("archives external removals live and on restart without losing branches or the workspace identity", async () => {
    const { root, repoDir } = createTempGitRepo();
    const cfg = makeHostConfig();
    const { host, close } = await openTestHost(cfg);
    const added = await executeCommand(host, {
      type: "workspace.add",
      commandId: "add-repo",
      projectId: null,
      path: repoDir,
      name: "repo",
    });
    const branch = join(root, "feature");
    const detached = join(root, "baseline");
    git(repoDir, ["worktree", "add", "-b", "feat/remove", branch]);
    git(repoDir, ["worktree", "add", "--detach", detached]);
    host.worktreeDiscovery.scanAll({ refresh: true, runAutoAdopt: true });
    const first = host.repo.workspaceByPath(host.hostId, branch)!;
    const last = host.repo.workspaceByPath(host.hostId, detached)!;
    expect(first.originWorkspaceId).toBe(added.result!.workspaceId);
    const archived: string[] = [];
    host.repo.subscribe((event) => {
      if (event.type === "workspace.upserted" && event.workspace.archived) archived.push(event.workspace.id);
    });

    // The cached workspace metadata can still say "available" when the watcher fires.
    git(repoDir, ["worktree", "remove", branch]);
    await vi.waitFor(() => expect(archived).toEqual([first.id]), { timeout: 4_000 });
    expect(host.repo.workspace(last.id)?.archived).toBe(false);
    expect(git(repoDir, ["branch", "--list", "feat/remove"])).toContain("feat/remove");
    await close();
    git(repoDir, ["worktree", "remove", detached]);
    const { host: reopened } = await openTestHost(cfg);
    expect(reopened.repo.workspace(first.id)?.archived).toBe(true);
    expect(reopened.repo.workspace(last.id)?.archived).toBe(true);
    expect(reopened.repo.workspace(added.result!.workspaceId!)?.archived).toBe(false);
  });

  it("requires a fresh automatic scan, an accessible parent and a confirmed Git removal", async () => {
    const { root, repoDir } = createTempGitRepo();
    const { host } = await openTestHost(makeHostConfig());
    host.worktreeDiscovery.updateSettings({ ...DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS, watchLive: false });
    await executeCommand(host, {
      type: "workspace.add",
      commandId: "add-repo",
      projectId: null,
      path: repoDir,
      name: "repo",
    });
    const gone = join(root, "feature");
    const prunable = join(root, "prunable");
    const parent = join(root, "volume");
    const offline = join(parent, "baseline");
    for (const path of [gone, prunable, offline]) git(repoDir, ["worktree", "add", "--detach", path]);
    const refresh = () => host.worktreeDiscovery.scanAll({ refresh: true, runAutoAdopt: true, reconcileRemoved: true });
    refresh();
    git(repoDir, ["worktree", "remove", gone]);
    git(repoDir, ["worktree", "remove", offline]);
    rmSync(parent, { recursive: true, force: true });
    rmSync(prunable, { recursive: true });
    const archived = (path: string) => host.repo.workspaceByPath(host.hostId, path)?.archived;
    host.worktreeDiscovery.scanAll({ refresh: true, runAutoAdopt: true });
    expect(archived(gone)).toBe(false);
    refresh();
    expect(archived(gone)).toBe(true);
    expect(archived(offline)).toBe(false);
    expect(archived(prunable)).toBe(false);
    mkdirSync(parent);
    refresh();
    expect(archived(offline)).toBe(true);
  });

  it("leaves conversations and unresolved worktree destinations available for recovery", async () => {
    const { root, repoDir } = createTempGitRepo();
    const { host } = await openTestHost(makeHostConfig());
    host.worktreeDiscovery.updateSettings({ ...DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS, watchLive: false });
    await executeCommand(host, {
      type: "workspace.add",
      commandId: "add-repo",
      projectId: null,
      path: repoDir,
      name: "repo",
    });
    const busy = join(root, "conversation");
    const fenced = join(root, "pending");
    for (const path of [busy, fenced]) git(repoDir, ["worktree", "add", "--detach", path]);
    const refresh = () => host.worktreeDiscovery.scanAll({ refresh: true, runAutoAdopt: true, reconcileRemoved: true });
    refresh();
    const workspace = host.repo.workspaceByPath(host.hostId, busy)!;
    const pending = host.repo.workspaceByPath(host.hostId, fenced)!;
    const agent = await executeCommand(host, {
      type: "agent.create",
      commandId: "start",
      workspaceId: workspace.id,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "read-only",
      parentId: null,
      text: "Keep this session",
      mentions: [],
    });
    expect(agent.status).toBe("accepted");
    host.repo.write(() =>
      host.repo.saveWorktreeOp({
        id: "op",
        commandId: "remove",
        kind: "remove",
        repoKey: pending.git!.repoKey,
        gitCommonDir: pending.git!.gitCommonDir,
        sourceWorkspaceId: pending.originWorkspaceId ?? null,
        workspaceId: pending.id,
        projectId: pending.projectId,
        targetPath: pending.path,
        branch: null,
        status: "unknown",
        error: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );
    for (const path of [busy, fenced]) git(repoDir, ["worktree", "remove", path]);
    refresh();
    expect(host.repo.workspace(workspace.id)?.archived).toBe(false);
    expect(host.repo.workspace(pending.id)?.archived).toBe(false);
    expect(host.repo.agent(agent.result!.agentId!)?.archived).toBe(false);
    expect(host.repo.worktreeOp("op")?.status).toBe("unknown");
  });

  it("detects external git worktree add via fs.watch, returns ETag 304, supports rules/ignore/adoptBatch, and persists across Host restart", async () => {
    const { root, repoDir } = createTempGitRepo();
    const cfg = makeHostConfig();
    const first = await openTestHost(cfg);
    first.host.worktreeDiscovery.updateSettings({
      ...DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
      mode: "suggest",
      includeDetached: false,
    });

    const added = await executeCommand(first.host, {
      type: "workspace.add",
      commandId: "ws-add-primary",
      projectId: null,
      path: repoDir,
      name: "demo-repo",
    });
    expect(added.status).toBe("accepted");
    const projectId = added.result?.projectId ?? "";
    const primaryWsId = added.result?.workspaceId ?? "";
    expect(projectId).toBeTruthy();

    // Listen for live ephemeral `worktree.discovery.updated` notification
    const liveEvents: Array<{ projectIds: string[] }> = [];
    const unsub = first.host.repo.subscribe((ev) => {
      if (ev.type === "worktree.discovery.updated") {
        liveEvents.push({ projectIds: ev.projectIds });
      }
    });

    // External git worktree creation outside Ramulus
    const wtA = join(root, "wt-alpha");
    const wtVerify = join(root, "verification", "task-9", "wt");
    const wtDetached = join(root, "wt-detached");
    mkdirSync(join(root, "verification", "task-9"), { recursive: true });
    git(repoDir, ["worktree", "add", "-b", "feat/alpha", wtA]);
    git(repoDir, ["worktree", "add", "-b", "verify/task-9", wtVerify]);
    git(repoDir, ["worktree", "add", "--detach", wtDetached]);

    // Real-time watcher should emit an ephemeral update without polling
    await vi.waitFor(
      () => {
        expect(liveEvents.some((e) => e.projectIds.includes(projectId))).toBe(true);
      },
      { timeout: 4_000 },
    );
    unsub();

    // GET /api/worktrees/discovery returns candidates + filtered detached + weak ETag
    const res1 = await req(first.app, first.host.token, "/api/worktrees/discovery");
    expect(res1.status).toBe(200);
    const etag = res1.headers.get("etag");
    expect(etag).toMatch(/^W\/"/);
    const snap1 = (await res1.json()) as WorktreeDiscoverySnapshot;
    const proj1 = snap1.projects.find((p) => p.projectId === projectId);
    expect(proj1).toBeTruthy();
    expect(snap1.settings.mode).toBe("suggest");
    expect(proj1?.candidates.map((c) => c.path).sort()).toEqual([wtA, wtVerify].sort());
    expect(proj1?.candidates.some((c) => c.path === wtDetached)).toBe(false);

    // Second request with matching If-None-Match returns 304 Not Modified!
    const res304 = await req(first.app, first.host.token, "/api/worktrees/discovery", {
      headers: { "if-none-match": etag ?? "" },
    });
    expect(res304.status).toBe(304);

    // Enable includeDetached via unified PUT /api/host/worktree-discovery -> surfaces wtDetached
    const detRes = await req(first.app, first.host.token, "/api/host/worktree-discovery", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...snap1.settings,
        includeDetached: true,
      }),
    });
    expect(detRes.status).toBe(200);

    const resAfterDet = await req(
      first.app,
      first.host.token,
      `/api/worktrees/discovery?projectId=${encodeURIComponent(projectId)}`,
    );
    const snapAfterDet = (await resAfterDet.json()) as WorktreeDiscoverySnapshot;
    const projAfterDet = snapAfterDet.projects[0];
    expect(projAfterDet?.candidates.map((c) => c.path).sort()).toEqual([wtA, wtDetached, wtVerify].sort());

    // Ignore wtA via unified Host settings, verify it moves to ignored, then restore it
    const ignRes = await req(first.app, first.host.token, "/api/host/worktree-discovery", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...snapAfterDet.settings,
        includeDetached: false,
        ignoredPaths: [wtA],
      }),
    });
    expect(ignRes.status).toBe(200);
    let afterIgn = first.host.worktreeDiscovery.scanProject(projectId);
    expect(afterIgn.candidates.map((c) => c.path)).toEqual([wtVerify]);
    expect(afterIgn.ignored.map((i) => i.path)).toEqual([wtA]);

    const restoreRes = await req(first.app, first.host.token, "/api/host/worktree-discovery", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...snapAfterDet.settings,
        includeDetached: false,
        ignoredPaths: [],
      }),
    });
    expect(restoreRes.status).toBe(200);
    afterIgn = first.host.worktreeDiscovery.scanProject(projectId);
    expect(afterIgn.candidates.map((c) => c.path).sort()).toEqual([wtA, wtVerify].sort());

    // Batch adopt wtA + wtVerify explicitly
    const batchRes = await executeCommand(first.host, {
      type: "worktree.adoptBatch",
      commandId: "wt-adopt-batch-1",
      projectId,
      items: [
        { sourceWorkspaceId: primaryWsId, path: wtA, name: "feat/alpha" },
        { sourceWorkspaceId: primaryWsId, path: wtVerify, name: "verify/task-9" },
      ],
    });
    expect(batchRes.status).toBe("accepted");
    const adoptedIds = (batchRes.result?.adoptedWorkspaceIds ?? "").split(",").filter(Boolean);
    expect(adoptedIds).toHaveLength(2);
    const adoptedAlpha = first.host.repo.workspaces().find((w) => w.path === wtA);
    expect(adoptedAlpha?.originWorkspaceId).toBe(primaryWsId);
    expect(adoptedAlpha?.branch).toBe("feat/alpha");

    // Update unified Host settings via PUT /api/host/worktree-discovery and verify persistence across Host restart
    const putSettings = await req(first.app, first.host.token, "/api/host/worktree-discovery", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: "suggest",
        watchLive: false,
        includeDetached: false,
        ignoredPaths: [wtDetached],
      }),
    });
    expect(putSettings.status).toBe(200);
    await first.close();

    // Restart Host on the same SQLite database and verify everything survived
    const second = await openTestHost(cfg);
    const reloadedSnap = second.host.snapshot();
    expect(reloadedSnap.worktreeDiscoverySettings?.watchLive).toBe(false);
    expect(reloadedSnap.worktreeDiscoverySettings?.mode).toBe("suggest");
    expect(reloadedSnap.worktreeDiscoverySettings?.includeDetached).toBe(false);
    expect(reloadedSnap.worktreeDiscoverySettings?.ignoredPaths).toEqual([wtDetached]);
  });

  it("supports auto mode with adoptExisting: false backlog safety and never auto-re-adopts archived workspaces", async () => {
    const { root, repoDir } = createTempGitRepo();
    const cfg = makeHostConfig();
    const { host, app } = await openTestHost(cfg);
    host.worktreeDiscovery.updateSettings({ ...DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS, mode: "suggest" });

    const added = await executeCommand(host, {
      type: "workspace.add",
      commandId: "ws-add-auto",
      projectId: null,
      path: repoDir,
      name: "auto-repo",
    });
    const projectId = added.result?.projectId ?? "";
    const primaryWsId = added.result?.workspaceId ?? "";

    // Pre-existing worktree before switching to auto
    const wtExisting = join(root, "wt-existing");
    git(repoDir, ["worktree", "add", "-b", "feat/existing", wtExisting]);

    // Switch to `auto` with `adoptExisting: false` -> existing worktree goes to ignoredPaths, NOT auto-adopted!
    const switchRes = await req(app, host.token, "/api/host/worktree-discovery", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: "auto",
        watchLive: true,
        includeDetached: false,
        ignoredPaths: [],
        adoptExisting: false,
      }),
    });
    expect(switchRes.status).toBe(200);
    expect(host.repo.workspaces().some((w) => w.path === wtExisting)).toBe(false);
    expect(host.worktreeDiscovery.scanProject(projectId).ignored.map((i) => i.path)).toEqual([wtExisting]);

    // Newly created future worktree IS automatically adopted!
    const wtFuture = join(root, "wt-future");
    git(repoDir, ["worktree", "add", "-b", "feat/future", wtFuture]);

    await vi.waitFor(
      () => {
        expect(host.repo.workspaces().some((w) => w.path === wtFuture && !w.archived)).toBe(true);
      },
      { timeout: 4_000 },
    );

    const futureWs = host.repo.workspaces().find((w) => w.path === wtFuture);
    expect(futureWs?.originWorkspaceId).toBe(primaryWsId);

    // Archiving `futureWs` must NOT cause auto mode to re-adopt it on refresh!
    const archRes = await executeCommand(host, {
      type: "workspace.archive",
      commandId: "archive-future-wt",
      workspaceId: futureWs!.id,
      archived: true,
    });
    expect(archRes.status).toBe("accepted");

    const refreshed = host.worktreeDiscovery.scanAll({
      projectIds: [projectId],
      refresh: true,
      runAutoAdopt: true,
    });
    expect(refreshed.projects[0]?.candidates.some((c) => c.path === wtFuture)).toBe(false);
    expect(host.repo.workspaces().filter((w) => w.path === wtFuture)).toHaveLength(1);
    expect(host.repo.workspaces().find((w) => w.path === wtFuture)?.archived).toBe(true);
  });

  it("enforces DeviceGrant scope/capabilities and blocks Ramulus-Agent tokens from mutating discovery settings", async () => {
    const { root, repoDir } = createTempGitRepo();
    const { repoDir: otherRepoDir } = createTempGitRepo("ramulus-wt-disc-other-");
    const cfg = makeHostConfig();
    const { host, app } = await openTestHost(cfg);

    const added1 = await executeCommand(host, {
      type: "workspace.add",
      commandId: "ws-add-scope-1",
      projectId: null,
      path: repoDir,
      name: "repo-one",
    });
    const project1 = added1.result?.projectId ?? "";
    const ws1 = added1.result?.workspaceId ?? "";

    const added2 = await executeCommand(host, {
      type: "workspace.add",
      commandId: "ws-add-scope-2",
      projectId: null,
      path: otherRepoDir,
      name: "repo-two",
    });
    const project2 = added2.result?.projectId ?? "";

    const wtOne = join(root, "wt-scope-one");
    git(repoDir, ["worktree", "add", "-b", "feat/scope-one", wtOne]);

    const readOnlyGrant: DeviceGrant = {
      id: "dg-ro",
      name: "Read-only Tablet",
      expiresAt: Date.now() + 86_400_000,
      scope: "selected_workspaces",
      workspaceIds: [ws1],
      capabilities: ["read"],
      devicePublicKey: "pk-ro",
      paths: ["tailscale"],
      revokedAt: null,
    };
    const operateGrant: DeviceGrant = {
      ...readOnlyGrant,
      id: "dg-op",
      capabilities: ["read", "operate"],
    };

    const batchCmd = {
      type: "worktree.adoptBatch" as const,
      commandId: "cmd-scope-batch",
      projectId: project1,
      items: [{ sourceWorkspaceId: ws1, path: wtOne, name: "feat/scope-one" }],
    };

    expect(allowsCommand(host, readOnlyGrant, batchCmd)).toBe(false);
    expect(allowsCommand(host, operateGrant, batchCmd)).toBe(true);
    const unlink = { type: "worktree.linkAgent" as const, commandId: "unlink", workspaceId: ws1, agentId: null };
    expect(allowsCommand(host, readOnlyGrant, unlink)).toBe(false);
    expect(allowsCommand(host, operateGrant, unlink)).toBe(true);
    expect(allowsCommand(host, operateGrant, { ...unlink, agentId: "unknown-agent" })).toBe(false);
    // Out-of-scope project2 is blocked even with operate capability
    expect(allowsCommand(host, operateGrant, { ...batchCmd, projectId: project2 })).toBe(false);

    // Snapshot preserves unified Host settings; ephemeral discovery events respect workspace grant scope
    const scopedSnap = scopeSnapshot(host, readOnlyGrant, host.snapshot());
    expect(scopedSnap.worktreeDiscoverySettings).toEqual(DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS);
    expect(
      visibleEvent(host, readOnlyGrant, {
        type: "worktree.discovery.updated",
        projectIds: [project2],
        at: Date.now(),
      }),
    ).toBe(false);
    expect(
      visibleEvent(host, readOnlyGrant, {
        type: "worktree.discovery.updated",
        projectIds: [project1],
        at: Date.now(),
      }),
    ).toBe(true);

    // Ramulus-Agent token is blocked from human-only Host discovery settings PUT
    const agRes = await executeCommand(host, {
      type: "agent.create",
      commandId: "ag-disc-auth",
      workspaceId: ws1,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "full",
      parentId: null,
      text: "Check worktrees",
      mentions: [],
    });
    const agentId = agRes.result?.agentId ?? "";
    const agentToken = host.agentAccess.issueSessionToken(agentId);
    expect(agentToken).toBeTruthy();

    const loopbackEnv = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
    const agentPutSettings = await app.request(
      "http://127.0.0.1/api/host/worktree-discovery",
      {
        method: "PUT",
        headers: {
          authorization: `Ramulus-Agent ${agentToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          mode: "off",
          watchLive: false,
          includeDetached: false,
          ignoredPaths: [],
        }),
      },
      loopbackEnv,
    );
    expect(agentPutSettings.status).toBe(403);
    const agentPutBody = (await agentPutSettings.json()) as { error?: { code?: string } };
    expect(agentPutBody.error?.code).toBe("agent_scope_forbidden");

    // Under current_project, Agent sees only project1; under all_projects (default), it sees both non-personal projects.
    host.repo.write(() =>
      host.repo.savePermissionSettings({ ...defaultPermissionPrefs(), agentProjectScope: "current_project" }),
    );
    const agentGet = await app.request(
      "http://127.0.0.1/api/worktrees/discovery",
      {
        headers: { authorization: `Ramulus-Agent ${agentToken}` },
      },
      loopbackEnv,
    );
    expect(agentGet.status).toBe(200);
    const agentSnap = (await agentGet.json()) as WorktreeDiscoverySnapshot;
    expect(agentSnap.projects.map((p) => p.projectId)).toEqual([project1]);

    host.repo.write(() =>
      host.repo.savePermissionSettings({ ...defaultPermissionPrefs(), agentProjectScope: "all_projects" }),
    );
    const agentGetAll = await app.request(
      "http://127.0.0.1/api/worktrees/discovery",
      {
        headers: { authorization: `Ramulus-Agent ${agentToken}` },
      },
      loopbackEnv,
    );
    expect(agentGetAll.status).toBe(200);
    const agentSnapAll = (await agentGetAll.json()) as WorktreeDiscoverySnapshot;
    expect(new Set(agentSnapAll.projects.map((p) => p.projectId))).toEqual(new Set([project1, project2]));
  });
});
