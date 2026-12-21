// Regression tests for Section 2.4 (@ramulus/host):
// - Pure in-RAM `collectWorkspaceEnvContext`
// - Guidance-First adoption across default worker, executor switch, cross-executor fork, native import, spec, and orchestration
// - Full-capability default `worker` sessions + minimal hard-redline 403 boundaries + explicit `readonly` write denials
// - `/api/skills` non-Companion discovery (no capability hiding) & Companion role disjointness
// - `GET /api/companions` alignment with `context.read` while keeping `/api/companions/:companionId` protected
// - `ComputerCoordinator` repo-family visibility (`allowedRepoCommonDirs`)
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Command,
  type ComputerSession,
  ComputerSettings,
  defaultPermissionPrefs,
  type PeerHostSummary,
  type Schedule,
  type Spec,
  SpecRoutes,
  type Workspace,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";
import { collectWorkspaceEnvContext, type EnvContextStore } from "./env-context.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function git(cwd: string, args: string[]): string {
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

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-main",
    projectId: "p-1",
    hostId: "h-1",
    name: "app-main",
    path: "/tmp/app-main",
    branch: "main",
    primary: true,
    worktree: false,
    git: {
      gitCommonDir: "/tmp/app-main/.git",
      repoKey: "0123456789abcdef",
      primaryPath: "/tmp/app-main",
      headCommit: "abcdef1",
      detached: false,
    },
    role: null,
    unavailable: null,
    archived: false,
    createdAt: 1,
    ...overrides,
  };
}

describe("collectWorkspaceEnvContext", () => {
  it("computes live workspace, git, sibling worktree, spec, plan, and peer counts in RAM", () => {
    const mainWs = makeWorkspace();
    const siblingActive = makeWorkspace({
      id: "ws-wt-1",
      name: "app-feat",
      branch: "feat/a",
      primary: false,
      worktree: true,
    });
    const siblingArchived = makeWorkspace({
      id: "ws-wt-old",
      name: "app-old",
      branch: "feat/old",
      primary: false,
      worktree: true,
      archived: true,
    });
    const unrelatedWs = makeWorkspace({
      id: "ws-other",
      name: "other",
      git: {
        gitCommonDir: "/tmp/other/.git",
        repoKey: "fedcba9876543210",
        primaryPath: "/tmp/other",
        headCommit: "1234567",
        detached: false,
      },
    });

    const store: EnvContextStore = {
      workspaces: () => [mainWs, siblingActive, siblingArchived, unrelatedWs],
      specs: () =>
        [
          { id: "spc-1", workspaceId: mainWs.id, repoKey: null, status: "active" },
          { id: "spc-2", workspaceId: siblingActive.id, repoKey: mainWs.git!.repoKey, status: "active" },
          { id: "spc-arch", workspaceId: mainWs.id, repoKey: null, status: "archived" },
          { id: "spc-other", workspaceId: unrelatedWs.id, repoKey: unrelatedWs.git!.repoKey, status: "active" },
        ] as unknown as Spec[],
      peerHosts: () =>
        [
          { hostId: "peer-1", enabled: true },
          { hostId: "peer-2", enabled: false },
        ] as unknown as PeerHostSummary[],
    };

    const schedules = [
      { id: "sch-1", workspaceId: mainWs.id, enabled: true, deletedAt: null },
      { id: "sch-disabled", workspaceId: mainWs.id, enabled: false, deletedAt: null },
      { id: "sch-deleted", workspaceId: mainWs.id, enabled: true, deletedAt: 100 },
      { id: "sch-other", workspaceId: unrelatedWs.id, enabled: true, deletedAt: null },
    ] as unknown as Schedule[];

    const env = collectWorkspaceEnvContext(store, "My Mac Studio", mainWs, { schedules });
    expect(env).toEqual({
      hostName: "My Mac Studio",
      projectName: null,
      projectWorkspaceCount: 3,
      workspaceName: "app-main",
      isGit: true,
      gitBranch: "main",
      isWorktree: false,
      worktreeDepth: 0,
      originWorkspaceName: null,
      baseRef: null,
      siblingWorktreeCount: 1,
      activeSpecCount: 2,
      planCount: 1,
      peerHostCount: 1,
      activeTerminalCount: 0,
      activeBrowserCount: 0,
      activeComputerCount: 0,
    });
  });

  it("handles minimal mock stores and non-git workspaces gracefully", () => {
    const plainWs = makeWorkspace({ git: null, branch: null, worktree: false });
    const env = collectWorkspaceEnvContext({}, undefined, plainWs);
    expect(env).toEqual({
      hostName: null,
      projectName: null,
      projectWorkspaceCount: 0,
      workspaceName: "app-main",
      isGit: false,
      gitBranch: null,
      isWorktree: false,
      worktreeDepth: 0,
      originWorkspaceName: null,
      baseRef: null,
      siblingWorktreeCount: 0,
      activeSpecCount: 0,
      planCount: 0,
      peerHostCount: 0,
      activeTerminalCount: 0,
      activeBrowserCount: 0,
      activeComputerCount: 0,
    });
  });
});

describe("Guidance-First Environment Injection & Minimal Hard-Redline Interception in @ramulus/host", () => {
  async function bootFixture() {
    const root = mkdtempSync(join(tmpdir(), "ramulus-env-inj-"));
    const home = join(root, "home");
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.name", "Ramulus Test"]);
    git(repoDir, ["config", "user.email", "test@ramulus.local"]);
    git(repoDir, ["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repoDir, "README.md"), "# Env Injection Fixture\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    const codex = createControlledAdapter("codex");
    const claude = createControlledAdapter("claude");
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home,
        dataDir: join(home, "host"),
        personalDir: join(home, "personal"),
        hostName: "Studio Host",
        webDist: null,
      },
      { adapters: [codex, claude], probeOnStart: false },
    );
    await host.executors.refresh();
    const app = createApp(host);

    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    const send = (input: z.input<typeof Command>) => executeCommand(host, Command.parse(input));
    const added = await send({
      type: "workspace.add",
      commandId: "env-ws-add",
      path: repoDir,
      name: "demo-repo",
      projectId: null,
    });
    expect(added.status).toBe("accepted");
    const workspaceId = added.result!.workspaceId!;

    const appFetch = (path: string, init: RequestInit = {}) =>
      Promise.resolve(
        app.fetch(new Request(`http://127.0.0.1:4317${path}`, init), {
          incoming: { socket: { remoteAddress: "127.0.0.1" } },
        }),
      );

    return { root, repoDir, host, appFetch, codex, claude, send, workspaceId };
  }

  it("allows schedule forecasts for visible workspaces, including read-only agents", async () => {
    const { host, appFetch, send, workspaceId } = await bootFixture();
    const other = host.repo.workspaces().find((w) => w.role === "home")!;
    for (const permissionMode of ["read-only", "ask", "auto", "full"] as const) {
      const result = await send({
        type: "agent.create",
        commandId: `forecast-${permissionMode}`,
        workspaceId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode,
        parentId: null,
        text: "Preview schedule",
        mentions: [],
      });
      const token = host.agentAccess.issueSessionToken(result.result!.agentId!);
      const forecast = (id: string, method = "POST") =>
        appFetch(`/api/workspaces/${id}/schedule-forecast`, {
          method,
          headers: { Authorization: `Ramulus-Agent ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ timeZone: "UTC", cadence: { kind: "hourly", minute: 15 } }),
        });
      const response = await forecast(workspaceId);
      expect(response.status).toBe(200);
      expect(((await response.json()) as { upcoming: number[] }).upcoming).toHaveLength(3);
      expect((await forecast(other.id)).status).toBe(404);
      expect((await forecast(workspaceId, "PUT")).status).toBe(403);
    }
    expect(host.scheduler.schedules()).toHaveLength(0);
  });

  it("mounts default guidanceScenario, live envContext & ramulus-env builtins on plain workers, allows everyday APIs, and enforces hard redlines + readonly writes", async () => {
    const { root, host, appFetch, codex, send, workspaceId } = await bootFixture();

    // Seed sibling worktree, spec source+change, and enabled plan so envContext reflects live assets.
    const wtPath = join(root, "repo-wt");
    const wtRes = await send({
      type: "worktree.create",
      commandId: "env-wt-create",
      sourceWorkspaceId: workspaceId,
      branch: "feat/env",
      path: wtPath,
    });
    expect(wtRes.status).toBe("accepted");
    const wtId = wtRes.result!.workspaceId!;

    const specRes = await send({
      type: "spec.create",
      commandId: "env-spec-create",
      scope: "project",
      workspaceId,
      storageKind: "managed",
      title: "Add Env Context",
      template: "single",
    });
    expect(specRes.status).toBe("accepted");
    const specId = specRes.result!.specId!;

    const planRes = await send({
      type: "schedule.create",
      commandId: "env-plan-create",
      workspaceId,
      enabled: true,
      spec: {
        title: "Nightly check",
        cadence: { kind: "daily", hour: 9, minute: 0 },
        timeZone: "UTC",
        missedPolicy: "skip",
        target: {
          kind: "new",
          executor: "codex",
          model: null,
          effort: null,
          permissionMode: "ask",
          text: "Check status",
        },
      },
    });
    expect(planRes.status).toBe("accepted");

    // 1. Create a plain default worker Agent (no suite, no profile, no grantPreset override).
    const created = await send({
      type: "agent.create",
      commandId: "env-worker-create",
      workspaceId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Inspect environment",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const workerId = created.result!.agentId!;
    await codex.waitForSend(1);

    // Adoption persisted with guidanceScenario: "default", live envContext facts, and builtin skills (no Companion role skills)
    const adoption = host.repo.libraryAdoption(workerId);
    expect(adoption).not.toBeNull();
    expect(adoption?.guidanceScenario).toBe("default");
    expect(adoption?.l0Bootstrap).toContain("Host Studio Host");
    expect(adoption?.l0Bootstrap).toContain("Workspace demo-repo");
    expect(adoption?.l0Bootstrap).toContain("Git main (+1 sibling worktree)");
    expect(adoption?.l0Bootstrap).toContain("1 active spec");
    expect(adoption?.l0Bootstrap).toContain("1 plan");
    expect(adoption?.skills.some((s) => s.name === "ramulus-core" && s.source === "builtin")).toBe(true);
    expect(adoption?.skills.some((s) => s.name === "ramulus-computer" && s.source === "builtin")).toBe(true);
    expect(adoption?.skills.some((s) => s.name.startsWith("ramulus-companion-"))).toBe(false);

    // orchestration.agentContext exposes guidanceScenario & systemRouter cleanly
    const ctxView = host.orchestration.agentContext(workerId);
    expect(ctxView.adoption?.guidanceScenario).toBe("default");
    expect(ctxView.adoption?.systemRouter).toBe(true);

    // Issue real Ramulus-Agent session token for the default worker
    const workerToken = host.agentAccess.issueSessionToken(workerId);
    expect(workerToken).toBeTruthy();
    const workerHeaders = {
      Authorization: `Ramulus-Agent ${workerToken}`,
      "Content-Type": "application/json",
    };

    // 2. Default worker succeeds on everyday Ramulus APIs:
    // - GET /api/skills returns all non-Companion built-in skills (no capability hiding)
    const skillsRes = await appFetch("/api/skills", { headers: workerHeaders });
    expect(skillsRes.status).toBe(200);
    const skillsJson = (await skillsRes.json()) as Array<{ name: string }>;
    expect(skillsJson.some((s) => s.name === "ramulus-core")).toBe(true);
    expect(skillsJson.some((s) => s.name === "ramulus-worktree")).toBe(true);
    expect(skillsJson.some((s) => s.name === "ramulus-computer")).toBe(true);
    expect(skillsJson.some((s) => s.name.startsWith("ramulus-companion-"))).toBe(false);

    // - workspace.write (PUT file inside workspace)
    const writeFileRes = await appFetch(`/api/workspaces/${workspaceId}/file`, {
      method: "PUT",
      headers: workerHeaders,
      body: JSON.stringify({ path: "notes.txt", text: "hello worker\n" }),
    });
    expect(writeFileRes.status).toBe(200);

    // - worktree read & conflict check
    const wtListRes = await appFetch(`/api/workspaces/${workspaceId}/worktrees`, { headers: workerHeaders });
    expect(wtListRes.status).toBe(200);

    // - spec.read endpoint
    const specListRes = await appFetch(SpecRoutes.specFiles(specId), { headers: workerHeaders });
    expect(specListRes.status, await specListRes.clone().text()).toBe(200);

    // - computer read endpoints (status / sessions)
    const compStatusRes = await appFetch("/api/computer/status", { headers: workerHeaders });
    expect(compStatusRes.status).toBe(200);
    const compSessionsRes = await appFetch("/api/computer/sessions", { headers: workerHeaders });
    expect(compSessionsRes.status).toBe(200);

    // - GET /api/companions succeeds (aligned with context.read), while per-Companion route GET /api/companions/:id stays 403!
    const companionsListRes = await appFetch("/api/companions", { headers: workerHeaders });
    expect(companionsListRes.status).toBe(200);
    const companions = (await companionsListRes.json()) as Array<{ companionId: string }>;
    expect(companions.length).toBeGreaterThanOrEqual(1);
    const companionDetailRes = await appFetch(`/api/companions/${companions[0]!.companionId}`, {
      headers: workerHeaders,
    });
    expect(companionDetailRes.status).toBe(403);

    // 3. Hard human-only redlines MUST STILL return 403 for default worker!
    const projectId = host.repo.workspace(workspaceId)!.projectId;
    const redlineCommands: Array<Record<string, unknown>> = [
      {
        type: "agent.answer",
        commandId: "red-answer",
        agentId: workerId,
        requestId: "req-1",
        answer: { kind: "permission", optionId: "allow" },
      },
      {
        type: "library.add",
        commandId: "red-hook",
        resource: {
          kind: "hook",
          name: "bad-hook",
          event: "before-tool",
          command: "echo nope",
          matcher: "",
          timeout: 10,
        },
      },
      {
        type: "library.settings.update",
        commandId: "red-lib-settings",
        settings: host.repo.librarySettings(),
      },
      {
        type: "schedule.setExecution",
        commandId: "red-sched-exec",
        scheduleId: planRes.result!.scheduleId!,
        revision: 1,
        allowed: true,
      },
      {
        type: "project.delete",
        commandId: "red-proj-del",
        projectId,
      },
      {
        type: "computer.emergencyStop",
        commandId: "red-comp-estop",
      },
      {
        type: "computer.handoff.resume",
        commandId: "red-comp-resume",
        sessionId: "cs-none",
      },
      {
        type: "spec.update",
        commandId: "red-spec-archive",
        specId,
        status: "archived",
      },
    ];
    for (const body of redlineCommands) {
      const resp = await appFetch("/api/commands", {
        method: "POST",
        headers: workerHeaders,
        body: JSON.stringify(body),
      });
      expect(resp.status, `Expected 403 for ${String(body.type)}`).toBe(403);
    }

    // 4. Unified `read-only` permissionMode still gets all non-Companion skills & read-only L0 cue, while writes return 403!
    const roRes = await send({
      type: "agent.create",
      commandId: "env-ro-create",
      workspaceId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "read-only",
      parentId: null,
      text: "Audit only",
      mentions: [],
    });
    expect(roRes.status).toBe("accepted");
    const roId = roRes.result!.agentId!;
    const roAdoption = host.repo.libraryAdoption(roId);
    expect(roAdoption?.guidanceScenario).toBe("default");
    expect(roAdoption?.l0Bootstrap).toContain("Read-only role:");
    const roToken = host.agentAccess.issueSessionToken(roId)!;
    const roHeaders = { Authorization: `Ramulus-Agent ${roToken}`, "Content-Type": "application/json" };

    // Readonly agent STILL sees all non-Companion skills via /api/skills (guidance-first, no capability hiding)
    const roSkillsRes = await appFetch("/api/skills", { headers: roHeaders });
    expect(roSkillsRes.status).toBe(200);
    const roSkills = (await roSkillsRes.json()) as Array<{ name: string }>;
    expect(roSkills.some((s) => s.name === "ramulus-worktree")).toBe(true);
    expect(roSkills.some((s) => s.name.startsWith("ramulus-companion-"))).toBe(false);

    // Readonly agent is blocked from workspace writes and worktree mutations
    const roWriteRes = await appFetch(`/api/workspaces/${workspaceId}/file`, {
      method: "PUT",
      headers: roHeaders,
      body: JSON.stringify({ path: "forbidden.txt", text: "nope" }),
    });
    expect(roWriteRes.status).toBe(403);
    const roWtCreate = await appFetch("/api/commands", {
      method: "POST",
      headers: roHeaders,
      body: JSON.stringify({
        type: "worktree.create",
        commandId: "ro-wt-denied",
        sourceWorkspaceId: workspaceId,
        branch: "feat/ro-denied",
      }),
    });
    expect(roWtCreate.status).toBe(403);

    // 5. ComputerCoordinator repo-family visibility (`allowedRepoCommonDirs`):
    //    A Computer session bound to sibling worktree `wtId` is visible to workerId (same repo family),
    //    and invisible (403) to an Agent in the unrelated Personal Space workspace!
    const now = Date.now();
    const siblingSession: ComputerSession = {
      id: "cs-sibling-wt",
      workspaceId: wtId,
      agentId: null,
      targetId: "window:100",
      target: {
        id: "window:100",
        kind: "window",
        label: "Sibling App",
        detail: null,
        appName: "Demo",
        pid: 1234,
        windowId: 100,
        displayId: null,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        spaceId: null,
        onCurrentSpace: true,
        backgroundCapable: true,
        geometryEpoch: 1,
      },
      state: "observing",
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      transport: "none",
      qualityPreset: "auto",
      recordingPath: null,
      handoff: null,
      createdAt: now,
      updatedAt: now,
    };
    host.repo.write(() => host.repo.saveComputerSession(siblingSession));

    const workerPrincipal = host.agentAccess.principalForAgent(workerId)!;
    expect(workerPrincipal.workspaceId).not.toBe(wtId);
    expect(host.agentAccess.workspaceVisible(workerPrincipal, wtId)).toBe(true);

    const visibleSessions = host.computer.listSessions({
      kind: "agent",
      actorId: `agent:${workerId}`,
      agentPrincipal: workerPrincipal,
    });
    expect(visibleSessions.some((s) => s.id === siblingSession.id)).toBe(true);
    expect(
      host.computer.getSession(siblingSession.id, {
        kind: "agent",
        actorId: `agent:${workerId}`,
        agentPrincipal: workerPrincipal,
      }).id,
    ).toBe(siblingSession.id);

    const personalWs = host.repo.workspaces().find((w) => w.role === "home")!;
    const otherRes = await send({
      type: "agent.create",
      commandId: "env-personal-agent",
      workspaceId: personalWs.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Personal agent",
      mentions: [],
    });
    expect(otherRes.status).toBe("accepted");
    const otherPrincipal = host.agentAccess.principalForAgent(otherRes.result!.agentId!)!;
    // Under current_project scope, the Personal agent cannot see the project's Computer session.
    host.repo.write(() =>
      host.repo.savePermissionSettings({ ...defaultPermissionPrefs(), agentProjectScope: "current_project" }),
    );
    expect(
      host.computer.listSessions({
        kind: "agent",
        actorId: `agent:${otherPrincipal.agentId}`,
        agentPrincipal: otherPrincipal,
      }),
    ).toHaveLength(0);
    expect(() =>
      host.computer.getSession(siblingSession.id, {
        kind: "agent",
        actorId: `agent:${otherPrincipal.agentId}`,
        agentPrincipal: otherPrincipal,
      }),
    ).toThrow(/outside Agent scope/i);
  }, 30_000);

  it("persists full preset capabilities on spec.task.dispatch and Guidance-First adoption across fork, executor switch, and native import", async () => {
    const { host, codex, send, workspaceId } = await bootFixture();

    // 1. Spec dispatch (`single_agent` -> worktree-worker, `suite_dag` -> coordinator) preserves workspace access.
    const spRes = await send({
      type: "spec.create",
      commandId: "disp-spec-create",
      scope: "project",
      workspaceId,
      storageKind: "in_repo",
      inRepoSubPath: "specs",
      title: "Dispatch Capabilities",
      template: "single",
    });
    expect(spRes.status).toBe("accepted");
    const specId = spRes.result!.specId!;

    const singleDisp = await send({
      type: "spec.dispatch",
      commandId: "disp-single",
      specId,
      mode: "implement",
      target: "single_agent",
      executor: "codex",
    });
    expect(singleDisp.status).toBe("accepted");
    const singleAgentId = singleDisp.result!.agentId!;
    const singlePrincipal = host.agentAccess.principalForAgent(singleAgentId)!;
    expect(host.agentAccess.canMutateWorkspace(singlePrincipal)).toBe(true);
    expect(singlePrincipal.scopeFence?.kind === "spec" && singlePrincipal.scopeFence.allowCodeWrite).toBe(true);
    expect(
      host.agentAccess.allowsRoute(singlePrincipal, "POST", `/api/workspaces/${workspaceId}/schedule-forecast`),
    ).toBe(false);
    const singleAdoption = host.repo.libraryAdoption(singleAgentId);
    expect(singleAdoption?.guidanceScenario).toBe("orchestration");
    expect(singleAdoption?.l0Bootstrap).toContain("Host Studio Host");

    const suiteDisp = await send({
      type: "spec.dispatch",
      commandId: "disp-suite",
      specId,
      mode: "implement",
      target: "suite_dag",
      suiteName: "parallel-fanout",
      executor: "codex",
    });
    expect(suiteDisp.status).toBe("accepted");
    const suiteAgentId = suiteDisp.result!.agentId!;
    const suitePrincipal = host.agentAccess.principalForAgent(suiteAgentId)!;
    expect(host.agentAccess.canMutateWorkspace(suitePrincipal)).toBe(true);
    expect(host.repo.libraryAdoption(suiteAgentId)?.guidanceScenario).toBe("orchestration");

    // 2. Cross-executor fork + pre-send executor switch (`agent.configure`) re-resolve Guidance-First adoption with live envContext
    const srcCreate = await send({
      type: "agent.create",
      commandId: "fork-src-create",
      workspaceId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Original turn",
      mentions: [],
    });
    const srcId = srcCreate.result!.agentId!;
    const srcSession = await codex.waitForSend(3);
    srcSession.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(srcId)).toBe(false);

    const crossFork = await send({
      type: "agent.fork",
      commandId: "fork-cross-exec",
      agentId: srcId,
      mode: "context_carry",
      targetExecutor: "claude",
    });
    expect(crossFork.status).toBe("accepted");
    const forkedId = crossFork.result!.agentId!;
    const forkedAdoption = host.repo.libraryAdoption(forkedId);
    expect(forkedAdoption?.guidanceScenario).toBe("default");
    expect(forkedAdoption?.l0Bootstrap).toContain("Host Studio Host");
    expect(forkedAdoption?.skills.some((s) => s.name === "ramulus-core" && s.source === "builtin")).toBe(true);

    // Switch executor on the newly forked agent (before its first turn) back to codex
    const switched = await send({
      type: "agent.configure",
      commandId: "fork-switch-exec",
      agentId: forkedId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
    });
    expect(switched.status).toBe("accepted");
    const switchedAdoption = host.repo.libraryAdoption(forkedId);
    expect(switchedAdoption?.guidanceScenario).toBe("default");
    expect(switchedAdoption?.l0Bootstrap).toContain("Workspace demo-repo");

    // 3. Native session import receives default worker grant and Guidance-First adoption immediately
    codex.readNativeHistory = async () => [
      {
        turnIndex: 1,
        userText: "Imported prompt",
        assistantText: "Imported reply",
        status: "completed",
        timestamp: 1_750_000_000_000,
      },
    ];
    const imported = await send({
      type: "agent.importNativeSession",
      commandId: "import-native-1",
      workspaceId,
      nativeRef: { executor: "codex", nativeId: "native-env-1" },
      permissionMode: "auto",
    });
    expect(imported.status).toBe("accepted");
    const importedId = imported.result!.agentId!;
    const importedPrincipal = host.agentAccess.principalForAgent(importedId)!;
    expect(host.agentAccess.canMutateWorkspace(importedPrincipal)).toBe(true);
    const importedAdoption = host.repo.libraryAdoption(importedId);
    expect(importedAdoption?.guidanceScenario).toBe("default");
    expect(importedAdoption?.l0Bootstrap).toContain("Host Studio Host");
    expect(importedAdoption?.skills.some((s) => s.name === "ramulus-core" && s.source === "builtin")).toBe(true);
  }, 30_000);

  it("supports mid-conversation Suite/Profile switching via agent.configure across idle, busy, and read-only guardrails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-orch-switch-"));
    const dataDir = join(dir, "data");
    const repoDir = join(dir, "demo-repo");
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    writeFileSync(join(repoDir, "README.md"), "# demo\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    const codex = createControlledAdapter("codex");
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home: dir,
        dataDir,
        personalDir: join(dir, "personal"),
        hostName: "Studio Host",
        webDist: null,
      },
      { adapters: [codex], probeOnStart: false },
    );
    cleanups.push(async () => {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await host.executors.refresh();

    const send = (raw: z.input<typeof Command>) => executeCommand(host, Command.parse(raw));

    const wsReceipt = await send({
      type: "workspace.add",
      commandId: "orch-reg-ws",
      path: repoDir,
      name: "demo-repo",
      projectId: null,
    });
    expect(wsReceipt.status).toBe("accepted");
    const workspaceId = wsReceipt.result!.workspaceId!;

    // 1. Start conversation in Default mode (no Suite / no Profile)
    const created = await send({
      type: "agent.create",
      commandId: "orch-create-default",
      workspaceId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Turn 1 in default mode",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result!.agentId!;
    const s1 = await codex.waitForSend(1);
    expect(s1.options.library?.guidanceScenario).toBe("default");
    expect(s1.options.library?.suite).toBeNull();
    expect(s1.options.library?.profile).toBeNull();
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(agentId)).toBe(false);

    // 2. While idle, switch to "parallel-fanout" Suite -> resolves entryProfile "coordinator",
    //    re-resolves adoption, closes idle session, and sets promptContextRefreshPending.
    const toSuite = await send({
      type: "agent.configure",
      commandId: "orch-to-suite",
      agentId,
      model: null,
      effort: null,
      permissionMode: "auto",
      suite: "parallel-fanout",
      profile: null,
    });
    expect(toSuite.status).toBe("accepted");
    expect(toSuite.result).toEqual({ orchestrationEffect: "applied" });
    expect(host.repo.agent(agentId)?.suite).toBe("parallel-fanout");
    expect(host.repo.agent(agentId)?.profile).toBe("coordinator");
    expect(s1.closed).toBe(true);
    const suiteAdoption = host.repo.libraryAdoption(agentId);
    expect(suiteAdoption?.guidanceScenario).toBe("orchestration");
    expect(suiteAdoption?.suite?.name).toBe("parallel-fanout");
    expect(suiteAdoption?.profile?.name).toBe("coordinator");
    expect(suiteAdoption?.instructions).toContain("## Active Suite: parallel-fanout");
    expect(suiteAdoption?.promptContextRefreshPending).toBe(true);

    // Turn 2 resumes the SAME native session with the updated Suite/Profile adoption and clears promptContextRefreshPending
    const turn2 = await send({
      type: "agent.send",
      commandId: "orch-turn-2",
      agentId,
      text: "Turn 2 with suite",
      mentions: [],
      mode: "queue",
    });
    expect(turn2.status).toBe("accepted");
    const s2 = await codex.waitForSend(2);
    expect(s2.resumedFrom?.nativeId).toBe(s1.nativeRef()?.nativeId);
    expect(s2.options.library?.suite?.name).toBe("parallel-fanout");
    expect(s2.options.library?.profile?.name).toBe("coordinator");
    expect(s2.options.library?.promptContextRefreshPending).toBe(true);
    await expect.poll(() => host.repo.libraryAdoption(agentId)?.promptContextRefreshPending).toBeUndefined();

    // 3. While Turn 2 is STILL RUNNING, switch to standalone read-only Profile "reviewer" -> deferred_to_next_turn
    const toProfile = await send({
      type: "agent.configure",
      commandId: "orch-busy-profile",
      agentId,
      model: null,
      effort: null,
      permissionMode: "read-only",
      suite: null,
      profile: "reviewer",
    });
    expect(toProfile.status).toBe("accepted");
    expect(toProfile.result?.orchestrationEffect).toBe("deferred_to_next_turn");
    expect(host.repo.agent(agentId)?.suite).toBeNull();
    expect(host.repo.agent(agentId)?.profile).toBe("reviewer");
    expect(s2.closed).toBe(false);

    // Negative security boundary: read-only Agent token MUST NOT rewrite its own suite/profile
    const roPrincipal = host.agentAccess.principalForAgent(agentId)!;
    const deniedSelf = host.agentAccess.checkCommand(
      roPrincipal,
      Command.parse({
        type: "agent.configure",
        commandId: "orch-agent-self-escape",
        agentId,
        model: null,
        effort: null,
        permissionMode: "read-only",
        suite: "parallel-fanout",
        profile: null,
      }),
    );
    expect(deniedSelf?.code).toBe("agent_scope_forbidden");
    expect(
      host.agentAccess.checkCommand(
        roPrincipal,
        Command.parse({
          type: "agent.configure",
          commandId: "builtins-agent-self-change",
          agentId,
          model: null,
          effort: null,
          permissionMode: "read-only",
          builtinSkills: { enabled: false, disabled: [] },
        }),
      )?.code,
    ).toBe("agent_scope_forbidden");

    // Finish Turn 2, then send Turn 3 -> runtime detects changed sessionAdoptionFingerprint and resumes with reviewer
    s2.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(agentId)).toBe(false);

    const turn3 = await send({
      type: "agent.send",
      commandId: "orch-turn-3",
      agentId,
      text: "Turn 3 as reviewer",
      mentions: [],
      mode: "queue",
    });
    expect(turn3.status).toBe("accepted");
    const s3 = await codex.waitForSend(3);
    expect(s2.closed).toBe(true);
    expect(s3.resumedFrom?.nativeId).toBe(s1.nativeRef()?.nativeId);
    expect(s3.options.library?.suite).toBeNull();
    expect(s3.options.library?.profile?.name).toBe("reviewer");
    expect(s3.options.library?.instructions).toContain("## Active Role Profile: reviewer");
    s3.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(agentId)).toBe(false);

    // 4. Reset back to Default -> clears suite, profile, and restores guidanceScenario = "default"
    const toDefault = await send({
      type: "agent.configure",
      commandId: "orch-reset-default",
      agentId,
      model: null,
      effort: null,
      permissionMode: "auto",
      suite: null,
      profile: null,
    });
    expect(toDefault.status).toBe("accepted");
    expect(toDefault.result?.orchestrationEffect).toBe("applied");
    expect(host.repo.agent(agentId)?.suite).toBeNull();
    expect(host.repo.agent(agentId)?.profile).toBeNull();
    const defaultAdoption = host.repo.libraryAdoption(agentId);
    expect(defaultAdoption?.guidanceScenario).toBe("default");
    expect(defaultAdoption?.suite).toBeNull();
    expect(defaultAdoption?.profile).toBeNull();
    expect(defaultAdoption?.instructions).not.toContain("## Active Suite:");
    expect(defaultAdoption?.instructions).not.toContain("## Active Role Profile:");
  }, 30_000);

  it("supports global LibrarySettings.builtinSkills defaults, per-session overrides on agent.create, and mid-conversation agent.configure toggles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-builtins-host-"));
    const dataDir = join(dir, "host-data");
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "# Builtins\n", "utf8");

    const codex = createControlledAdapter("codex");
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home: dir,
        dataDir,
        personalDir: join(dir, "personal"),
        hostName: "Builtins Host",
        webDist: null,
      },
      { adapters: [codex], probeOnStart: false },
    );
    cleanups.push(async () => {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await host.executors.refresh();

    const send = (raw: z.input<typeof Command>) => executeCommand(host, Command.parse(raw));

    const ws = await send({
      type: "workspace.add",
      commandId: "builtins-ws-1",
      projectId: null,
      name: "main",
      path: repoDir,
    });
    const wsId = ws.result!.workspaceId!;

    // 1. Update global default to disable ramulus-genui and ramulus-computer
    const curSettings = host.repo.librarySettings();
    const upd = await send({
      type: "library.settings.update",
      commandId: "builtins-settings-1",
      settings: {
        ...curSettings,
        builtinSkills: { enabled: true, disabled: ["ramulus-genui", "ramulus-computer"] },
      },
    });
    expect(upd.status).toBe("accepted");
    expect(host.repo.librarySettings().builtinSkills).toEqual({
      enabled: true,
      disabled: ["ramulus-computer", "ramulus-genui"],
    });

    // 2. New Agent without explicit override inherits global default
    const a1 = await send({
      type: "agent.create",
      commandId: "builtins-agent-1",
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Inherit global builtins",
      mentions: [],
    });
    const s1 = await codex.waitForSend(1);
    const a1Id = a1.result!.agentId!;
    const a1Builtins = host.repo
      .libraryAdoption(a1Id)!
      .skills.filter((s) => s.source === "builtin")
      .map((s) => s.name);
    expect(a1Builtins).not.toContain("ramulus-genui");
    expect(a1Builtins).not.toContain("ramulus-computer");
    expect(a1Builtins).toContain("ramulus-worktree");
    expect(host.repo.libraryAdoption(a1Id)!.l0Bootstrap).not.toContain("ramulus-genui");
    expect(host.repo.agent(a1Id)?.builtinSkills).toEqual({
      enabled: true,
      disabled: ["ramulus-computer", "ramulus-genui"],
    });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(a1Id)).toBe(false);

    // 3. Per-session override on agent.create turns ALL built-in skills off
    const a2 = await send({
      type: "agent.create",
      commandId: "builtins-agent-2",
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Disable all builtins",
      mentions: [],
      builtinSkills: { enabled: false, disabled: [] },
    });
    const s2 = await codex.waitForSend(2);
    const a2Id = a2.result!.agentId!;
    expect(host.repo.libraryAdoption(a2Id)!.skills.filter((s) => s.source === "builtin")).toEqual([]);
    expect(host.repo.libraryAdoption(a2Id)!.l0Bootstrap).not.toContain("ramulus-env");
    expect(host.repo.agent(a2Id)?.builtinSkills).toEqual({ enabled: false, disabled: [] });
    s2.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(a2Id)).toBe(false);

    // 4. Mid-conversation agent.configure re-enables all built-ins and marks promptContextRefreshPending
    const cfgOn = await send({
      type: "agent.configure",
      commandId: "builtins-cfg-on-1",
      agentId: a2Id,
      model: null,
      effort: null,
      permissionMode: "auto",
      builtinSkills: { enabled: true, disabled: [] },
    });
    expect(cfgOn.status).toBe("accepted");
    expect(cfgOn.result?.builtinSkillsEffect).toBe("applied");
    expect(host.repo.agent(a2Id)?.builtinSkills).toBeNull();
    const a2AfterOn = host.repo.libraryAdoption(a2Id)!;
    expect(a2AfterOn.skills.filter((s) => s.source === "builtin").map((s) => s.name)).toContain("ramulus-genui");
    expect(a2AfterOn.promptContextRefreshPending).toBe(true);

    // 5. Mid-conversation agent.configure with builtinSkills: null resets to current global default
    const cfgReset = await send({
      type: "agent.configure",
      commandId: "builtins-cfg-reset-1",
      agentId: a2Id,
      model: null,
      effort: null,
      permissionMode: "auto",
      builtinSkills: null,
    });
    expect(cfgReset.status).toBe("accepted");
    expect(cfgReset.result?.builtinSkillsEffect).toBe("applied");
    expect(host.repo.agent(a2Id)?.builtinSkills).toEqual({
      enabled: true,
      disabled: ["ramulus-computer", "ramulus-genui"],
    });
    const a2AfterReset = host.repo.libraryAdoption(a2Id)!;
    expect(a2AfterReset.skills.filter((s) => s.source === "builtin").map((s) => s.name)).not.toContain("ramulus-genui");

    const turn = await send({
      type: "agent.send",
      commandId: "builtins-turn-after-reset",
      agentId: a2Id,
      text: "Use the restored defaults",
      mentions: [],
      mode: "queue",
    });
    expect(turn.status).toBe("accepted");
    const resumed = await codex.waitForSend(3);
    expect(resumed.resumedFrom?.nativeId).toBe(s2.nativeRef()?.nativeId);
    const builtinNames = resumed.options.library?.skills.filter((s) => s.source === "builtin").map((s) => s.name);
    expect(builtinNames).toContain("ramulus-worktree");
    expect(builtinNames).not.toContain("ramulus-genui");
    resumed.emit({ type: "turn.done", status: "completed", message: null });
  }, 30_000);

  it("gates ramulus-computer-live by live.enabled and verifies the 4-combination toggle matrix across global, per-session, mid-conversation agent.configure, and subagent inheritance", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-live-matrix-"));
    const dataDir = join(dir, "host-data");
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "# Live Matrix\n", "utf8");

    const codex = createControlledAdapter("codex");
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home: dir,
        dataDir,
        personalDir: join(dir, "personal"),
        hostName: "Live Matrix Host",
        webDist: null,
      },
      { adapters: [codex], probeOnStart: false },
    );
    cleanups.push(async () => {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await host.executors.refresh();

    // Simulate connected computer daemon via capacityTags() driven by live ComputerSettings
    vi.spyOn(host.computer, "capacityTags").mockImplementation(() => {
      const settings = host.computer.getSettings();
      if (settings.safety.scopeMode === "disabled") return [];
      return settings.live.enabled ? ["computer:ready", "computer:live"] : ["computer:ready"];
    });

    const send = (raw: z.input<typeof Command>) => executeCommand(host, Command.parse(raw));
    const ws = await send({
      type: "workspace.add",
      commandId: "live-ws-1",
      projectId: null,
      name: "live-main",
      path: repoDir,
    });
    const wsId = ws.result!.workspaceId!;
    const operator = { kind: "local-operator" as const, actorId: "local-operator" };

    // 1. Default live.enabled === false -> computerLiveReady === false -> ramulus-computer-live excluded from staged skills & L0
    expect(host.computer.capacityTags()).toEqual(["computer:ready"]);
    const offAgent = await send({
      type: "agent.create",
      commandId: "live-off-a1",
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Check default when live is off",
      mentions: [],
    });
    const offSession = await codex.waitForSend(1);
    const offId = offAgent.result!.agentId!;
    const offAdoption = host.repo.libraryAdoption(offId)!;
    const offBuiltins = offAdoption.skills.filter((s) => s.source === "builtin").map((s) => s.name);
    expect(offBuiltins).toContain("ramulus-computer");
    expect(offBuiltins).not.toContain("ramulus-computer-live");
    expect(offAdoption.l0Bootstrap).toMatch(/Ready: .*computer\b/);
    expect(offAdoption.l0Bootstrap).not.toContain("computer-live");
    offSession.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(offId)).toBe(false);

    // 2. Enable Host ComputerSettings.live.enabled === true -> capacityTags includes "computer:live"
    host.computer.updateSettings(ComputerSettings.parse({ live: { enabled: true } }), operator);
    expect(host.computer.capacityTags()).toEqual(["computer:ready", "computer:live"]);

    // 3. Global LibrarySettings.builtinSkills 4-combination matrix
    const baseLibSettings = host.repo.librarySettings();
    const combinations = [
      { id: "both-on", disabled: [] as string[], expectBg: true, expectLive: true },
      { id: "bg-only", disabled: ["ramulus-computer-live"], expectBg: true, expectLive: false },
      { id: "live-only", disabled: ["ramulus-computer"], expectBg: false, expectLive: true },
      { id: "both-off", disabled: ["ramulus-computer", "ramulus-computer-live"], expectBg: false, expectLive: false },
    ];
    let sendIdx = 1;
    for (const combo of combinations) {
      await send({
        type: "library.settings.update",
        commandId: `live-glob-${combo.id}`,
        settings: {
          ...baseLibSettings,
          builtinSkills: { enabled: true, disabled: combo.disabled },
        },
      });
      const res = await send({
        type: "agent.create",
        commandId: `live-create-${combo.id}`,
        workspaceId: wsId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: `Test ${combo.id}`,
        mentions: [],
      });
      sendIdx += 1;
      const s = await codex.waitForSend(sendIdx);
      const adoption = host.repo.libraryAdoption(res.result!.agentId!)!;
      const names = adoption.skills.filter((sk) => sk.source === "builtin").map((sk) => sk.name);
      expect(names.includes("ramulus-computer"), combo.id).toBe(combo.expectBg);
      expect(names.includes("ramulus-computer-live"), combo.id).toBe(combo.expectLive);
      expect(adoption.l0Bootstrap?.includes("computer-live") ?? false, combo.id).toBe(combo.expectLive);
      expect(adoption.l0Bootstrap?.includes("Go Live") ?? false, combo.id).toBe(combo.expectLive);
      s.emit({ type: "turn.done", status: "completed", message: null });
      await expect.poll(() => host.runtime.isActive(res.result!.agentId!)).toBe(false);
    }

    // Reset global to all enabled
    await send({
      type: "library.settings.update",
      commandId: "live-glob-reset",
      settings: { ...baseLibSettings, builtinSkills: { enabled: true, disabled: [] } },
    });

    // 4. Per-session override disabling ramulus-computer-live, mid-conversation agent.configure re-enabling it,
    //    and subagent delegation inheriting the parent's effective builtinSkills policy!
    const parentRes = await send({
      type: "agent.create",
      commandId: "live-parent-override",
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Parent without live skill",
      mentions: [],
      builtinSkills: { enabled: true, disabled: ["ramulus-computer-live"] },
    });
    sendIdx += 1;
    const parentSess = await codex.waitForSend(sendIdx);
    const parentId = parentRes.result!.agentId!;
    expect(host.repo.libraryAdoption(parentId)!.skills.map((s) => s.name)).not.toContain("ramulus-computer-live");
    parentSess.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(parentId)).toBe(false);

    // Subagent delegated from parent inherits parent's disabled ramulus-computer-live!
    const childRes = await send({
      type: "agent.delegate",
      commandId: "live-child-inherit",
      fromAgentId: parentId,
      targetWorkspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      profile: "builder",
      title: "Child task",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Check inherited builtin skills",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    expect(childRes.status).toBe("accepted");
    sendIdx += 1;
    const childSess = await codex.waitForSend(sendIdx);
    const childId = childRes.result!.agentId!;
    expect(host.repo.libraryAdoption(childId)!.skills.map((s) => s.name)).not.toContain("ramulus-computer-live");
    expect(host.repo.libraryAdoption(childId)!.skills.map((s) => s.name)).toContain("ramulus-computer");
    childSess.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(childId)).toBe(false);

    // Mid-conversation agent.configure re-enables ramulus-computer-live on parent
    const cfgLiveOn = await send({
      type: "agent.configure",
      commandId: "live-parent-cfg-on",
      agentId: parentId,
      model: null,
      effort: null,
      permissionMode: "auto",
      builtinSkills: { enabled: true, disabled: [] },
    });
    expect(cfgLiveOn.status).toBe("accepted");
    expect(host.repo.libraryAdoption(parentId)!.skills.map((s) => s.name)).toContain("ramulus-computer-live");
    expect(host.repo.libraryAdoption(parentId)!.l0Bootstrap).toMatch(/Ready: .*computer, computer-live/);

    // 5. Bound live computer session sets guidanceScenario: "computer_live" and renders [live] tag in L0
    const liveComputerSess: ComputerSession = {
      id: "cs-bound-live",
      targetId: "win:10:20",
      target: {
        id: "win:10:20",
        kind: "window",
        label: "Figma",
        detail: null,
        appName: "Figma",
        pid: 10,
        windowId: 20,
        displayId: 1,
        bounds: { x: 0, y: 0, width: 1280, height: 800 },
        spaceId: null,
        onCurrentSpace: true,
        backgroundCapable: true,
        geometryEpoch: 1,
      },
      workspaceId: wsId,
      agentId: null,
      state: "observing",
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      transport: "none",
      qualityPreset: "auto",
      mode: "live",
      liveSubMode: "guide",
      recordingPath: null,
      handoff: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    for (const state of ["stopped", "closed"] as const) {
      const context = collectWorkspaceEnvContext(
        { computerSessions: () => [{ ...liveComputerSess, state }] },
        "Test Host",
        makeWorkspace({ id: wsId }),
        { computerLiveReady: true, boundComputerSessionId: liveComputerSess.id },
      );
      expect(context.boundComputerSession).toBeUndefined();
    }
    host.repo.write(() => host.repo.saveComputerSession(liveComputerSess));

    const boundAgent = await send({
      type: "agent.create",
      commandId: "live-bound-agent",
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      computerSessionId: liveComputerSess.id,
      text: "Guide me through this Figma canvas",
      mentions: [],
    });
    sendIdx += 1;
    const boundSess = await codex.waitForSend(sendIdx);
    const boundAdoption = host.repo.libraryAdoption(boundAgent.result!.agentId!)!;
    expect(boundAdoption.guidanceScenario).toBe("computer_live");
    expect(boundAdoption.l0Bootstrap).toContain("Bound computer cs-bound-live [live] (Figma)");
    expect(boundAdoption.l0Bootstrap).toContain("ramulus-computer-live");
    boundSess.emit({ type: "turn.done", status: "completed", message: null });
  }, 30_000);
});
