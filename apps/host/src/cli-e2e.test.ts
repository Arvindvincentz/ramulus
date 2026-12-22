// Live CLI-to-Host E2E & anti-abuse integration test:
// Boots a real @ramulus/host HTTP server on 127.0.0.1:0 and executes the actual
// `apps/cli/src/main.ts` binary as a child process over real TCP loopback.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import {
  createHostClient,
  defaultRouteFetch,
  inspectHostInvitation,
  prepareDeviceRedemption,
  redeemHostInvitation,
} from "@ramulus/client";
import { ContextBundle, Routes } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter, fullCaps } from "./testing/controlled-adapter.ts";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve(new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname);

const cleanups: (() => Promise<void> | void)[] = [];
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
      GIT_AUTHOR_NAME: "Ramulus E2E",
      GIT_AUTHOR_EMAIL: "e2e@ramulus.local",
      GIT_COMMITTER_NAME: "Ramulus E2E",
      GIT_COMMITTER_EMAIL: "e2e@ramulus.local",
    },
    encoding: "utf8",
  });
}

async function runCliBinary(
  args: string[],
  env: Record<string, string | undefined>,
  cwd?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: env.HOME ?? tmpdir(), ...env },
      timeout: 15_000,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

describe("Live CLI-to-Host E2E & anti-abuse invariants", () => {
  it("resolves omitted CLI modes on the target Host for parallel peers, delegation and graph nodes", async () => {
    const home = mkdtempSync(join(tmpdir(), "permission-defaults-"));
    const work = join(home, "source");
    mkdirSync(work);
    git(work, ["init", "-b", "main"]);
    git(work, ["commit", "--allow-empty", "-m", "Initial"]);
    const adapter = createControlledAdapter("codex");
    let restricted = false;
    const checked: string[] = [];
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home,
        dataDir: join(home, "host"),
        personalDir: join(home, "personal"),
        hostName: "Permissions",
        webDist: null,
      },
      {
        adapters: [adapter],
        probeOnStart: false,
        env: { RAMULUS_VAULT_FILE_ONLY: "1", PATH: process.env.PATH, HOME: home },
        policyProvider: {
          getBaseline: () => (restricted ? { maxPermissionMode: "auto" } : null),
          checkAction(ctx) {
            if (ctx.action === "assignment.apply")
              checked.push([ctx.workspaceId, ctx.executor, ctx.permissionMode].join("/"));
            return { allowed: true };
          },
        },
      },
    );
    await host.executors.refresh();
    const server = serve({ fetch: createApp(host).fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((done) => server.once("listening", done));
    cleanups.push(async () => {
      await new Promise<void>((done) => server.close(() => done()));
      await host.close();
      rmSync(home, { recursive: true, force: true });
    });
    const { port } = server.address() as AddressInfo;
    host.setBoundPort(port);
    const baseUrl = `http://127.0.0.1:${port}`;
    const operator = createHostClient({ baseUrl, token: host.token });
    const source = await operator.command("workspace.add", { path: work, name: "Source", projectId: null });
    const workspaceId = source.result!.workspaceId!;
    const targets: string[] = [];
    for (const branch of ["one", "two", "three"]) {
      const tree = await operator.command("worktree.create", {
        sourceWorkspaceId: workspaceId,
        branch,
        baseRef: "main",
        createBranch: true,
        path: join(home, branch),
        name: null,
        projectId: null,
        grantToCaller: true,
        runBootstrap: false,
      });
      expect(tree.status, tree.error?.message).toBe("accepted");
      targets.push(tree.result!.workspaceId!);
    }
    const input = {
      workspaceId,
      executor: adapter.id,
      model: null,
      effort: null,
      parentId: null,
      mentions: [],
      text: "Coordinate",
    };
    const root = await operator.command("agent.create", { ...input, permissionMode: "full" });
    const agentId = root.result!.agentId!;
    await adapter.waitForSend(1);
    const env = {
      HOME: home,
      TMPDIR: home,
      RAMULUS_HOST_URL: baseUrl,
      RAMULUS_AGENT_ID: agentId,
      RAMULUS_AGENT_TOKEN: host.agentAccess.issueSessionToken(agentId)!,
    };
    const headers = { Authorization: `Ramulus-Agent ${env.RAMULUS_AGENT_TOKEN}` };
    expect((await fetch(baseUrl + Routes.hostPermissionSettings, { headers })).status).toBe(403);
    const snapshot = await fetch(baseUrl + Routes.snapshot, { headers });
    expect(snapshot.status).toBe(200);
    expect(await snapshot.json()).not.toHaveProperty("permissionSettings");
    const run = async (...args: string[]) => {
      const result = await runCliBinary([...args, "--json"], env);
      expect(result.exitCode, result.stderr).toBe(0);
      return JSON.parse(result.stdout).data as Record<string, string>;
    };
    let ids: string[] = [];
    for (const [preset, expected] of [
      ["safe", "ask"],
      ["smooth", "auto"],
      ["unrestricted", "full"],
    ] as const) {
      await operator.updatePermissionSettings!({ ...host.repo.permissionSettings(), preset });
      const offset = adapter.sessions.length;
      await Promise.all(
        targets.map(async (id) => {
          const peer = await run("agent", "create", "--executor", adapter.id, "--workspace", id, "Inspect");
          expect(host.repo.agent(peer.agentId!)).toMatchObject({
            workspaceId: id,
            spawnedByAgentId: agentId,
            parentId: null,
            permissionMode: expected,
          });
        }),
      );
      await adapter.waitForSend(offset + 3);
      expect(adapter.sessions.slice(offset).map((s) => s.options.permissionMode)).toEqual([
        expected,
        expected,
        expected,
      ]);
      expect(host.repo.agent(agentId)?.permissionMode).toBe("full");
      const delegated = await run("agent", "delegate", "--workspace", targets[0]!, "Review");
      expect(host.repo.agent(delegated.agentId!)?.permissionMode).toBe(expected);
      expect((await adapter.waitForSend(offset + 4)).options.permissionMode).toBe(expected);
      checked.length = 0;
      const nodes = targets.map((id, i) => ({
        key: String(i),
        targetWorkspaceId: id,
        objective: "Inspect",
        gate: "human",
        ...(i === 1 ? { permission: "auto" } : i === 2 ? { permissionMode: "read-only" } : {}),
      }));
      const batch = await run("assignment", "apply", "--input", JSON.stringify(nodes));
      ids = batch.assignmentIds!.split(",");
      const modes = [expected, "auto", "read-only"];
      expect(ids.map((id) => host.repo.assignment(id)?.permissionMode)).toEqual(modes);
      expect(checked).toEqual(targets.map((target, i) => [target, adapter.id, modes[i]].join("/")));
    }
    const explicit = await run(
      "agent",
      "create",
      "--executor",
      adapter.id,
      "--workspace",
      targets[0]!,
      "--permission-mode",
      "auto",
      "Inspect",
    );
    expect(host.repo.agent(explicit.agentId!)?.permissionMode).toBe("auto");

    const reviewer = await run(
      "agent",
      "create",
      "--executor",
      adapter.id,
      "--workspace",
      targets[1]!,
      "--profile",
      "reviewer",
      "Inspect",
    );
    expect(host.repo.agent(reviewer.agentId!)?.permissionMode).toBe("read-only");
    const capped = await runCliBinary(
      ["agent", "create", "--workspace", targets[2]!, "--executor", adapter.id, "Inspect", "--json"],
      {
        ...env,
        RAMULUS_AGENT_ID: explicit.agentId!,
        RAMULUS_AGENT_TOKEN: host.agentAccess.issueSessionToken(explicit.agentId!)!,
      },
    );
    expect(capped.exitCode, capped.stderr).toBe(0);
    expect(host.repo.agent(JSON.parse(capped.stdout).data.agentId)?.permissionMode).toBe("auto");

    const initial = await operator.command("agent.create", input, "permission-replay");
    expect(initial.status).toBe("accepted");
    restricted = true;
    expect((await operator.command("agent.create", input)).error?.code).toBe("policy_permission_exceeded");
    await operator.updatePermissionSettings!({ ...host.repo.permissionSettings(), preset: "safe" });
    expect(await operator.command("agent.create", input, "permission-replay")).toEqual(initial);
    expect(
      (await operator.command("agent.create", { ...input, permissionMode: "auto" }, "permission-replay")).error?.code,
    ).toBe("command_conflict");
    expect(host.repo.assignment(ids[0]!)?.permissionMode).toBe("full");
  }, 45_000);

  it("uses live device permissions for headless pairing, gated delegation, and revocation", async () => {
    const launch = async (name: string) => {
      const home = mkdtempSync(join(tmpdir(), "paired-cli-"));
      const work = join(home, "work");
      mkdirSync(work);
      const adapter = createControlledAdapter();
      const host = createHost(
        {
          host: "127.0.0.1",
          port: 0,
          home,
          dataDir: join(home, "host"),
          personalDir: join(home, "personal"),
          hostName: name,
          webDist: null,
        },
        { adapters: [adapter], probeOnStart: false, env: { RAMULUS_VAULT_FILE_ONLY: "1" } },
      );
      await host.executors.refresh();
      const server = serve({ fetch: createApp(host).fetch, hostname: "127.0.0.1", port: 0 });
      await new Promise<void>((done) => server.once("listening", done));
      const { port } = server.address() as AddressInfo;
      host.setBoundPort(port);
      const baseUrl = `http://127.0.0.1:${port}`;
      cleanups.push(async () => {
        await host.close();
        await new Promise<void>((done) => {
          server.close(() => done());
          if ("closeAllConnections" in server) server.closeAllConnections();
        });
        rmSync(home, { recursive: true, force: true });
      });
      const operator = createHostClient({ baseUrl, token: host.token });
      const workspace = await operator.command("workspace.add", { path: work, name, projectId: null });
      return {
        host,
        operator,
        workspaceId: workspace.result!.workspaceId!,
        env: { RAMULUS_HOST_URL: baseUrl, RAMULUS_HOME: home },
        adapter,
      };
    };
    const source = await launch("Source");
    const target = await launch("Target");
    const invite = await target.operator.deviceAccess!.invite({
      scope: "selected_workspaces",
      workspaceIds: [target.workspaceId],
      capabilities: ["operate"],
      lanOrigin: target.env.RAMULUS_HOST_URL,
    });
    const reviewed = await inspectHostInvitation(invite, defaultRouteFetch);
    const input = await prepareDeviceRedemption(reviewed, "Source device");
    const binding = await redeemHostInvitation(invite, input, defaultRouteFetch, undefined, "Target");
    await source.operator.hostConnections!.update((current) => ({
      ...current,
      hosts: [{ binding: { ...binding, alias: "target" }, enabled: true }],
    }));
    const remoteRead = await runCliBinary(["--host", "target", "status", "--json"], source.env);
    expect(remoteRead.exitCode, remoteRead.stdout).toBe(0);
    expect(JSON.parse(remoteRead.stdout).data.host.name).toBe("Target");
    const created = await runCliBinary(
      [
        "agent",
        "create",
        "--workspace",
        source.workspaceId,
        "--executor",
        source.adapter.id,
        "--allow-peer",
        target.host.hostId,
        "Coordinate",
        "--json",
      ],
      source.env,
    );
    expect(created.exitCode, created.stdout).toBe(0);
    const agent = await source.adapter.waitForSend(1);
    const agentEnv = { ...source.env, ...agent.options.env };
    const delegate = (title: string, gate = "auto") =>
      runCliBinary(
        [
          "agent",
          "delegate",
          "--target-host",
          target.host.hostId,
          "--workspace",
          target.workspaceId,
          "--title",
          title,
          "--objective",
          "Verify dispatch",
          "--gate",
          gate,
          "--json",
        ],
        agentEnv,
      );
    const initiallyDenied = await delegate("Initially denied");
    expect(JSON.parse(initiallyDenied.stdout).error.code).toBe("peer_dispatch_forbidden");
    await target.operator.deviceAccess!.update!(binding.grant.id, {
      capabilities: ["operate", "dispatch"],
      agentDispatchWorkspaceIds: [target.workspaceId],
    });
    const gated = await delegate("Needs human review", "human");
    expect(gated.exitCode, gated.stdout).toBe(0);
    const pending = JSON.parse(gated.stdout).data;
    expect(pending.status).toBe("pending_gate");
    expect(target.adapter.sessions).toHaveLength(0);
    const approval = { assignmentId: pending.assignmentId };
    const agentToken = agent.options.env?.RAMULUS_AGENT_TOKEN;
    if (!agentToken) throw new Error("Coordinator Agent did not receive a CLI token");
    const agentClient = createHostClient({
      baseUrl: source.env.RAMULUS_HOST_URL,
      agentToken,
    });
    expect(await agentClient.command("assignment.approve", approval)).toMatchObject({
      status: "rejected",
      error: { code: "forbidden" },
    });
    const accepted = await source.operator.command("assignment.approve", approval, "gated-approval");
    expect(accepted).toMatchObject({ status: "accepted", result: { status: "running" } });
    expect(await source.operator.command("assignment.approve", approval, "gated-approval")).toEqual(accepted);
    const child = await target.adapter.waitForSend(1);
    expect(child.sent[0]?.text).toContain("Verify dispatch");
    const targetAgentId = accepted.result?.agentId;
    expect((await target.operator.snapshot()).agents.find((item) => item.id === targetAgentId)?.workspaceId).toBe(
      target.workspaceId,
    );
    child.emit({ type: "turn.done", status: "completed", message: null });
    const remoteNode = {
      targetHostId: target.host.hostId,
      targetWorkspaceId: target.workspaceId,
      model: null,
      effort: null,
      permissionMode: "auto" as const,
      gate: "auto" as const,
      mentions: [],
      dependsOnKeys: [],
    };
    const dag = await agentClient.command("assignment.apply", {
      nodes: [
        { ...remoteNode, key: "first", title: "First", context: ContextBundle.parse({ objective: "Run first" }) },
        {
          ...remoteNode,
          key: "second",
          title: "Second",
          dependsOnKeys: ["first"],
          context: ContextBundle.parse({ objective: "Run second" }),
        },
      ],
    });
    expect(dag.status).toBe("accepted");
    const upstream = await target.adapter.waitForSend(2);
    expect(upstream.sent[0]?.text).toContain("Run first");
    expect(target.adapter.sessions).toHaveLength(2);
    upstream.emit({ type: "turn.done", status: "completed", message: null });
    const downstream = await target.adapter.waitForSend(3);
    expect(downstream.sent[0]?.text).toContain("Run second");

    await target.operator.deviceAccess!.update!(binding.grant.id, {
      capabilities: ["operate"],
      agentDispatchWorkspaceIds: [],
    });
    const denied = await delegate("Denied");
    expect(denied.exitCode, denied.stdout).not.toBe(0);
    expect(JSON.parse(denied.stdout).error.code).toBe("peer_dispatch_forbidden");
    expect(
      (await target.operator.snapshot()).agents.filter((item) => item.workspaceId === target.workspaceId),
    ).toHaveLength(3);
    expect((await runCliBinary(["--host", "target", "status", "--json"], source.env)).exitCode).toBe(0);
  }, 75_000);

  it("runs real ramulus CLI over HTTP for workspace/worktree/conflict-check/delegation/graph and blocks Pinned Agent escapes", async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-cli-e2e-"));
    const home = join(root, "home");
    const dataDir = join(home, "host");
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.name", "Ramulus E2E"]);
    git(repoDir, ["config", "user.email", "e2e@ramulus.local"]);
    git(repoDir, ["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repoDir, "README.md"), "# E2E Repo\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    const adapter = createControlledAdapter();
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        hostName: "e2e-host",
        dataDir,
        home,
        personalDir: join(home, "personal"),
        webDist: null,
      },
      { adapters: [adapter], probeOnStart: false },
    );
    await host.executors.refresh();
    const app = createApp(host);
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((res) => server.once("listening", () => res()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    cleanups.push(async () => {
      await new Promise<void>((res) => server.close(() => res()));
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    const opEnv = { RAMULUS_HOST_URL: baseUrl, RAMULUS_HOME: home, HOME: home };

    // 1. Context & Skill introspection
    const ctxRes = await runCliBinary(["context", "--json"], opEnv);
    expect(ctxRes.exitCode, `${ctxRes.stdout}\n${ctxRes.stderr}`).toBe(0);
    const ctxJson = JSON.parse(ctxRes.stdout) as { ok: boolean; data: { actor: { kind: string } } };
    expect(ctxJson.ok).toBe(true);
    expect(ctxJson.data.actor.kind).toBe("local-operator");

    const skillsRes = await runCliBinary(["skills", "list", "--json"], opEnv);
    expect(skillsRes.exitCode, `${skillsRes.stdout}\n${skillsRes.stderr}`).toBe(0);
    const skillsJson = JSON.parse(skillsRes.stdout) as { ok: boolean; data: { name: string }[] };
    expect(skillsJson.data.some((s) => s.name === "ramulus-orchestration")).toBe(true);

    // 2. Register repo, create real sibling Worktree, check conflicts
    const addWs = await runCliBinary(["workspace", "add", repoDir, "--name", "e2e-main", "--json"], opEnv);
    expect(addWs.exitCode, `${addWs.stdout}\n${addWs.stderr}`).toBe(0);
    const wsId = (JSON.parse(addWs.stdout) as { data: { workspaceId: string } }).data.workspaceId;

    const wtPath = join(root, "repo-feat");
    const wtCreate = await runCliBinary(
      ["worktree", "create", "--workspace", wsId, "--branch", "feat/e2e", "--path", wtPath, "--json"],
      opEnv,
    );
    expect(wtCreate.exitCode, `${wtCreate.stdout}\n${wtCreate.stderr}`).toBe(0);
    const wtId = (JSON.parse(wtCreate.stdout) as { data: { workspaceId: string } }).data.workspaceId;

    const conflictCheck = await runCliBinary(["worktree", "check-conflicts", wtId, wsId, "--json"], opEnv);
    expect(conflictCheck.exitCode, `${conflictCheck.stdout}\n${conflictCheck.stderr}`).toBe(0);
    expect((JSON.parse(conflictCheck.stdout) as { data: { clean: boolean } }).data.clean).toBe(true);

    // 3. Zero-mutation invariant: original Git repo must remain 100% clean (no untracked files)
    expect(git(repoDir, ["status", "--porcelain"]).trim()).toBe("");

    // 4. Create coordinator Agent via CLI and verify Pinned Agent Mode security via its real Agent token
    const createAgent = await runCliBinary(
      [
        "agent",
        "create",
        "--workspace",
        wsId,
        "--executor",
        adapter.id,
        "--suite",
        "parallel-fanout",
        "--profile",
        "coordinator",
        "--text",
        "Coordinate e2e verification",
        "--json",
      ],
      opEnv,
    );
    expect(createAgent.exitCode, `${createAgent.stdout}\n${createAgent.stderr}`).toBe(0);
    const coordId = (JSON.parse(createAgent.stdout) as { data: { agentId: string } }).data.agentId;

    const session = await adapter.waitForSend(1);
    session.emit({ type: "subagent.started", subagentId: "wait-child", parentToolCallId: "call-wait", title: "Child" });
    session.emit({ type: "subagent.done", subagentId: "wait-child", status: "completed", summary: "Complete" });
    await vi.waitFor(() =>
      expect(host.repo.agents().some((a) => a.nativeSubagent?.nativeId === "wait-child" && a.state === "done")).toBe(
        true,
      ),
    );
    const childId = host.repo.agents().find((a) => a.nativeSubagent?.nativeId === "wait-child")!.id;
    const settled = await runCliBinary(
      ["agent", "wait", coordId, childId, "--mode", "any", "--timeout", "1s", "--json"],
      opEnv,
    );
    expect(settled.exitCode, settled.stdout).toBe(0);
    expect(JSON.parse(settled.stdout).data.agents[childId].state).toBe("done");

    // Obtain the live session token for the coordinator Agent
    const agentToken = host.agentAccess.issueSessionToken(coordId);
    expect(agentToken).toBeTruthy();
    const agentEnv = {
      RAMULUS_HOST_URL: baseUrl,
      RAMULUS_AGENT_TOKEN: agentToken!,
      RAMULUS_AGENT_ID: coordId,
      HOME: home,
    };

    // Agent can introspect its own scoped context
    const agentCtx = await runCliBinary(["context", "--json"], agentEnv);
    expect(agentCtx.exitCode, `${agentCtx.stdout}\n${agentCtx.stderr}`).toBe(0);
    const parsedAgentCtx = JSON.parse(agentCtx.stdout) as { data: { actor: { kind: string; agentId: string } } };
    expect(parsedAgentCtx.data.actor.kind).toBe("agent");
    expect(parsedAgentCtx.data.actor.agentId).toBe(coordId);

    // Anti-abuse 1: Pinned Agent Mode rejects --host override immediately with exit code 3
    const escapeHost = await runCliBinary(["context", "--host", "evil-host", "--json"], agentEnv);
    expect(escapeHost.exitCode).toBe(3);

    // Anti-abuse 2: Pinned Agent Mode rejects operator-only commands (peers / devices) with exit code 3
    const escapePeers = await runCliBinary(["host", "peer", "list", "--json"], agentEnv);
    expect(escapePeers.exitCode).toBe(3);

    // Anti-abuse 3: Agent can delegate into sibling worktree via CLI, then inspect Graph DAG via CLI
    const deleg = await runCliBinary(
      [
        "agent",
        "delegate",
        "--workspace",
        wtId,
        "--executor",
        adapter.id,
        "--profile",
        "builder",
        "--title",
        "Worktree builder",
        "--objective",
        "Inspect README in sibling worktree",
        "--json",
      ],
      agentEnv,
    );
    expect(deleg.exitCode, `${deleg.stdout}\n${deleg.stderr}`).toBe(0);
    const delegData = (JSON.parse(deleg.stdout) as { data: { coordinationId: string; assignmentId: string } }).data;
    expect(delegData.coordinationId).toBeTruthy();

    const graphDag = await runCliBinary(["graph", "dag", delegData.coordinationId, "--json"], agentEnv);
    expect(graphDag.exitCode, `${graphDag.stdout}\n${graphDag.stderr}`).toBe(0);
    const parsedDag = JSON.parse(graphDag.stdout) as {
      hostId: string | null;
      dataEpoch: string | null;
      data: { nodes: { id: string }[] };
    };
    expect(parsedDag.hostId).toBeTruthy();
    expect(parsedDag.dataEpoch).toBeTruthy();
    expect(parsedDag.data.nodes.some((n) => n.id === delegData.assignmentId)).toBe(true);
  }, 30_000);

  it("enforces cross-workspace Agent access isolation, permission caps, operator fork, strict DAG schema, plans, questions & graph impact", async () => {
    const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-cli-sec-"));
    const home = join(root, "home");
    const dataDir = join(home, "host");
    const personalDir = join(home, "personal");
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(personalDir, { recursive: true });
    writeFileSync(join(personalDir, "top-secret.txt"), "TOP-SECRET-PERSONAL-DATA\n", "utf8");
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.name", "Ramulus E2E"]);
    git(repoDir, ["config", "user.email", "e2e@ramulus.local"]);
    git(repoDir, ["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repoDir, "README.md"), "# Sec Repo\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    const adapter = createControlledAdapter();
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        hostName: "sec-host",
        dataDir,
        home,
        personalDir,
        webDist: null,
      },
      {
        adapters: [
          adapter,
          createControlledAdapter("cline", { ...fullCaps, permissionModes: ["read-only", "ask", "full"] }),
        ],
        probeOnStart: false,
      },
    );
    await host.executors.refresh();
    const app = createApp(host);
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((res) => server.once("listening", () => res()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    cleanups.push(async () => {
      await new Promise<void>((res) => server.close(() => res()));
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    const opEnv = { RAMULUS_HOST_URL: baseUrl, RAMULUS_HOME: home, HOME: home };

    // Identify the Personal workspace (outside the repo family)
    const wsListRes = await runCliBinary(["workspace", "list", "--json"], opEnv);
    expect(wsListRes.exitCode).toBe(0);
    const personalWs = (JSON.parse(wsListRes.stdout) as { data: { id: string; role: string }[] }).data.find(
      (w) => w.role === "home",
    )!;
    expect(personalWs).toBeTruthy();

    const addWs = await runCliBinary(["workspace", "add", repoDir, "--name", "sec-main", "--json"], opEnv);
    expect(addWs.exitCode).toBe(0);
    const wsId = (JSON.parse(addWs.stdout) as { data: { workspaceId: string } }).data.workspaceId;

    const wtPath = join(root, "repo-wt");
    const wtCreate = await runCliBinary(
      ["worktree", "create", "--workspace", wsId, "--branch", "feat/sec", "--path", wtPath, "--json"],
      opEnv,
    );
    expect(wtCreate.exitCode).toBe(0);
    const wtId = (JSON.parse(wtCreate.stdout) as { data: { workspaceId: string } }).data.workspaceId;

    // P0-1: Create a readonly agent in repo workspace and attempt to read/list/write Personal workspace
    const roRes = await runCliBinary(
      [
        "agent",
        "create",
        "--workspace",
        wsId,
        "--executor",
        adapter.id,
        "--profile",
        "reviewer",
        "--permission-mode",
        "read-only",
        "--text",
        "Readonly audit",
        "--json",
      ],
      opEnv,
    );
    expect(roRes.exitCode).toBe(0);
    const roId = (JSON.parse(roRes.stdout) as { data: { agentId: string } }).data.agentId;
    const roToken = host.agentAccess.issueSessionToken(roId)!;
    const roEnv = { RAMULUS_HOST_URL: baseUrl, RAMULUS_AGENT_TOKEN: roToken, RAMULUS_AGENT_ID: roId, HOME: home };

    const [foreignFiles, foreignRead, foreignChanges, ownWrite, forkRes] = await Promise.all([
      runCliBinary(["workspace", "files", personalWs.id, "--json"], roEnv),
      runCliBinary(["workspace", "read", personalWs.id, "top-secret.txt", "--json"], roEnv),
      runCliBinary(["workspace", "changes", personalWs.id, "--json"], roEnv),
      fetch(`${baseUrl}/api/workspaces/${wsId}/file?path=pwn.txt`, {
        method: "PUT",
        headers: { Authorization: `Ramulus-Agent ${roToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "should fail" }),
      }),
      // P1-3: Operator can fork a readonly reviewer agent (no agent_spawn_forbidden)
      runCliBinary(["agent", "fork", roId, "--title", "Forked Reviewer", "--json"], opEnv),
    ]);
    expect(foreignFiles.exitCode).not.toBe(0);
    expect(foreignFiles.stdout).not.toContain("top-secret.txt");
    expect(foreignRead.exitCode).not.toBe(0);
    expect(foreignRead.stdout).not.toContain("TOP-SECRET-PERSONAL-DATA");
    expect(foreignChanges.exitCode).not.toBe(0);
    expect(ownWrite.status).toBe(403);
    expect(forkRes.exitCode, `${forkRes.stdout}\n${forkRes.stderr}`).toBe(0);
    expect((JSON.parse(forkRes.stdout) as { data: { agentId: string } }).data.agentId).toBeTruthy();

    // P1-1 & P1-4: Coordinator (auto) delegates sibling worktree with --permission full -> capped to auto;
    // operator delegates with --permission full -> preserved as full; agentContext reports accurate child/tree counts & parentTitle
    const coordRes = await runCliBinary(
      [
        "agent",
        "create",
        "--workspace",
        wsId,
        "--executor",
        adapter.id,
        "--model",
        "gpt-6.2-sol",
        "--effort",
        "xhigh",
        "--suite",
        "parallel-fanout",
        "--profile",
        "coordinator",
        "--permission-mode",
        "auto",
        "--text",
        "Coordinate tree",
        "--json",
      ],
      opEnv,
    );
    expect(coordRes.exitCode).toBe(0);
    const coordId = (JSON.parse(coordRes.stdout) as { data: { agentId: string } }).data.agentId;
    const coordToken = host.agentAccess.issueSessionToken(coordId)!;
    const coordEnv = {
      RAMULUS_HOST_URL: baseUrl,
      RAMULUS_AGENT_TOKEN: coordToken,
      RAMULUS_AGENT_ID: coordId,
      HOME: home,
    };

    // Context exposes caller's active runtime identity (executor/model/effort/profile/suite)
    const coordContextRes = await runCliBinary(["context", "--json"], coordEnv);
    expect(coordContextRes.exitCode, `${coordContextRes.stdout}\n${coordContextRes.stderr}`).toBe(0);
    const coordContext = (
      JSON.parse(coordContextRes.stdout) as {
        data: {
          actor: {
            executor?: string;
            model?: string | null;
            effort?: string | null;
            profile?: string | null;
            suite?: string | null;
          };
        };
      }
    ).data;
    expect(coordContext.actor.executor).toBe(adapter.id);
    expect(coordContext.actor.model).toBe("gpt-6.2-sol");
    expect(coordContext.actor.effort).toBe("xhigh");
    expect(coordContext.actor.profile).toBe("coordinator");
    expect(coordContext.actor.suite).toBe("parallel-fanout");

    // Delegate omitting --executor, --model, and --effort -> inherits parent's executor/model/effort automatically
    const cappedDeleg = await runCliBinary(
      [
        "agent",
        "delegate",
        "--workspace",
        wtId,
        "--profile",
        "builder",
        "--permission",
        "full",
        "--title",
        "Capped Child",
        "--objective",
        "Check permission cap",
        "--json",
      ],
      coordEnv,
    );
    expect(cappedDeleg.exitCode, `${cappedDeleg.stdout}\n${cappedDeleg.stderr}`).toBe(0);
    const cappedData = (JSON.parse(cappedDeleg.stdout) as { data: { agentId: string; coordinationId: string } }).data;
    const cappedAgent = host.snapshot().agents.find((a) => a.id === cappedData.agentId);
    expect(cappedAgent?.permissionMode).toBe("auto");
    expect(cappedAgent?.executor).toBe(adapter.id);
    expect(cappedAgent?.model).toBe("gpt-6.2-sol");
    expect(cappedAgent?.effort).toBe("xhigh");

    // The cross-worktree assignment links the child to the original coordinator.
    const childCtx = host.orchestration.agentContext(cappedData.agentId);
    expect(childCtx?.parentAgentTitle).toBeTruthy();

    // The operator starts a second writer in the primary workspace while the capped worker uses its sibling.
    const fullDeleg = await runCliBinary(
      [
        "agent",
        "delegate",
        "--workspace",
        wsId,
        "--executor",
        adapter.id,
        "--profile",
        "worker",
        "--permission",
        "full",
        "--title",
        "Operator Full Worker",
        "--objective",
        "Run with full permission",
        "--json",
      ],
      opEnv,
    );
    expect(fullDeleg.exitCode, `${fullDeleg.stdout}\n${fullDeleg.stderr}`).toBe(0);
    const fullAgentId = (JSON.parse(fullDeleg.stdout) as { data: { agentId: string } }).data.agentId;
    expect(host.snapshot().agents.find((a) => a.id === fullAgentId)?.permissionMode).toBe("full");

    // P1-6: Cross-agent question -> `agent questions` -> `agent reply --answer`
    const askRes = await runCliBinary(
      [
        "agent",
        "ask",
        "--from",
        cappedData.agentId,
        "--to",
        coordId,
        "--coordination",
        cappedData.coordinationId,
        "--question",
        "Ship v1?",
        "--json",
      ],
      opEnv,
    );
    expect(askRes.exitCode, `${askRes.stdout}\n${askRes.stderr}`).toBe(0);
    const qId = (JSON.parse(askRes.stdout) as { data: { questionId: string } }).data.questionId;

    const qList = await runCliBinary(
      ["agent", "questions", "--coordination", cappedData.coordinationId, "--status", "open", "--json"],
      coordEnv,
    );
    expect(qList.exitCode, `${qList.stdout}\n${qList.stderr}`).toBe(0);
    expect((JSON.parse(qList.stdout) as { data: { id: string }[] }).data.some((q) => q.id === qId)).toBe(true);

    const replyRes = await runCliBinary(["agent", "reply", qId, "--answer", "Yes, ship it", "--json"], coordEnv);
    expect(replyRes.exitCode, `${replyRes.stdout}\n${replyRes.stderr}`).toBe(0);

    // P1-7: Strict DAG schema rejects misspelled `dependsOn`, and cyclic `dependsOnKeys` returns exit code 2
    const badDagFile = join(root, "bad-dag.json");
    writeFileSync(
      badDagFile,
      JSON.stringify({
        nodes: [
          {
            key: "a",
            title: "A",
            targetWorkspaceId: wsId,
            executor: adapter.id,
            dependsOn: ["b"],
            context: { objective: "Bad key" },
          },
        ],
      }),
    );
    const cycleDagFile = join(root, "cycle-dag.json");
    writeFileSync(
      cycleDagFile,
      JSON.stringify({
        nodes: [
          {
            key: "a",
            title: "A",
            targetWorkspaceId: wsId,
            executor: adapter.id,
            dependsOnKeys: ["b"],
            context: { objective: "Cycle A" },
          },
          {
            key: "b",
            title: "B",
            targetWorkspaceId: wsId,
            executor: adapter.id,
            dependsOnKeys: ["a"],
            context: { objective: "Cycle B" },
          },
        ],
      }),
    );

    const [badDagRes, cycleRes, planCreate, forecast, impactRes, extRes] = await Promise.all([
      runCliBinary(["assignment", "apply", "--input", badDagFile, "--json"], opEnv),
      runCliBinary(["assignment", "apply", "--input", cycleDagFile, "--json"], opEnv),
      runCliBinary(
        [
          "plan",
          "create",
          "--workspace",
          wsId,
          "--title",
          "Daily check",
          "--prompt",
          "Run health check",
          "--cadence",
          "daily",
          "--hour",
          "10",
          "--minute",
          "30",
          "--executor",
          "cline",
          "--json",
        ],
        opEnv,
      ),
      runCliBinary(["plan", "forecast", "--workspace", wsId, "--cadence", "daily", "--json"], roEnv),
      runCliBinary(["graph", "impact", "--workspace", wtId, "--json"], opEnv),
      runCliBinary(["extensions", "--json"], opEnv),
    ]);
    expect(badDagRes.exitCode).not.toBe(0);
    expect(cycleRes.exitCode).toBe(2);
    expect(JSON.parse(cycleRes.stdout).error.code).toBe("dag_cycle_detected");

    expect(planCreate.exitCode, `${planCreate.stdout}\n${planCreate.stderr}`).toBe(0);
    const planId = (JSON.parse(planCreate.stdout) as { data: { scheduleId: string } }).data.scheduleId;
    expect(planId).toBeTruthy();
    expect(host.scheduler.schedule(planId)?.target).toMatchObject({ executor: "cline", permissionMode: "ask" });

    expect(forecast.exitCode, `${forecast.stdout}\n${forecast.stderr}`).toBe(0);
    expect((JSON.parse(forecast.stdout) as { data: { upcoming: number[] } }).data.upcoming).toHaveLength(3);

    const planRm = await runCliBinary(["plan", "remove", planId, "--json"], opEnv);
    expect(planRm.exitCode, `${planRm.stdout}\n${planRm.stderr}`).toBe(0);

    // P2-5 & P2-6: `graph impact --workspace <wsId>` infers workspace kind & `extensions --json` has top-level `.id`
    expect(impactRes.exitCode, `${impactRes.stdout}\n${impactRes.stderr}`).toBe(0);
    expect((JSON.parse(impactRes.stdout) as { data: { targetKind: string } }).data.targetKind).toBe("workspace");

    expect(extRes.exitCode, `${extRes.stdout}\n${extRes.stderr}`).toBe(0);
    const exts = (JSON.parse(extRes.stdout) as { data: { id: string }[] }).data;
    expect(exts.length).toBeGreaterThan(0);
    expect(typeof exts[0]?.id).toBe("string");
  }, 60_000);
});
