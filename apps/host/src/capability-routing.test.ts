import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import { createHostClient, type HostClient } from "@ramulus/client";
import {
  type CapabilityRoutingRecommendResponse,
  type CapabilityRoutingSettings,
  DEFAULT_LIBRARY_SETTINGS,
  type ModelOption,
  type Readiness,
  type SuitePreview,
} from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { type ControlledAdapter, createControlledAdapter } from "./testing/controlled-adapter.ts";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve(new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname);

const ALL_BUILTIN_SUITES = [
  "goal-driven",
  "spec-driven",
  "parallel-fanout",
  "pipeline",
  "council",
  "bakeoff",
  "cross-host",
] as const;

const CODEX_MODELS: ModelOption[] = [
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2-Sol",
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
    supportsFast: true,
    isDefault: true,
  },
  {
    id: "gpt-6-luna",
    label: "GPT-6-Luna",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    supportsFast: false,
    isDefault: false,
  },
];

const CLAUDE_MODELS: ModelOption[] = [
  {
    id: "claude-opus-4-6",
    label: "Opus 4.6",
    efforts: ["low", "medium", "high"],
    defaultEffort: "high",
    isDefault: true,
  },
  {
    id: "claude-sonnet-4-6",
    label: "Sonnet 4.6",
    efforts: ["low", "medium"],
    defaultEffort: "medium",
    isDefault: false,
  },
];

const GEMINI_MODELS: ModelOption[] = [
  {
    id: "gemini-3-pro",
    label: "Gemini 3 Pro",
    efforts: ["low", "high"],
    defaultEffort: "high",
    isDefault: true,
  },
];

function makeAdapter(
  id: string,
  options: {
    status?: Readiness["status"];
    models?: ModelOption[];
    name?: string;
  } = {},
): ControlledAdapter {
  const base = createControlledAdapter(id);
  const status = options.status ?? "ready";
  const readiness: Readiness = {
    status,
    version: status === "not-installed" ? null : "1.0.0",
    binary: status === "not-installed" ? null : `/usr/bin/${id}`,
    message: null,
    loginCommand: status === "needs-login" ? `${id} login` : null,
    models: options.models ?? [],
  };
  return {
    ...base,
    name:
      options.name ?? (id === "codex" ? "Codex" : id === "claude" ? "Claude Code" : id === "gemini" ? "Gemini" : id),
    probe: async () => readiness,
  };
}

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

async function runCliBinary(
  args: string[],
  env: Record<string, string | undefined>,
  cwd?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
      cwd,
      env: { PATH: process.execPath ? process.env.PATH : undefined, HOME: env.HOME ?? tmpdir(), ...env },
      timeout: 20_000,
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

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function setupIsolatedHost(
  options: {
    adapters?: ControlledAdapter[];
    withGitRepo?: boolean;
    withHttpServer?: boolean;
    existingRoot?: string;
  } = {},
) {
  const root = options.existingRoot ?? mkdtempSync(join(tmpdir(), "ramulus-cap-routing-"));
  const dataDir = join(root, "host");
  const home = root;
  const personalDir = join(root, "personal");
  const repoDir = join(root, "repo");

  if (!options.existingRoot) {
    // Cleanup runs in reverse order. The creator removes the root after every reopened Host has closed.
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(personalDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    if (options.withGitRepo) {
      git(repoDir, ["init", "-b", "main"]);
      git(repoDir, ["config", "user.name", "Ramulus Test"]);
      git(repoDir, ["config", "user.email", "test@ramulus.local"]);
      git(repoDir, ["config", "commit.gpgsign", "false"]);
      writeFileSync(join(repoDir, "README.md"), "# Routing Test Repo\n", "utf8");
      git(repoDir, ["add", "."]);
      git(repoDir, ["commit", "-m", "initial commit"]);
    } else {
      writeFileSync(join(repoDir, "README.md"), "# Routing Test Workspace\n", "utf8");
    }
  }

  const adapters = options.adapters ?? [
    makeAdapter("codex", { models: CODEX_MODELS }),
    makeAdapter("claude", { models: CLAUDE_MODELS }),
    makeAdapter("gemini", { models: GEMINI_MODELS }),
  ];

  const config: HostConfig = {
    host: "127.0.0.1",
    port: 0,
    hostName: "routing-e2e-host",
    dataDir,
    home,
    personalDir,
    webDist: null,
  };

  const host = createHost(config, {
    adapters,
    probeOnStart: false,
    env: { ...process.env, RAMULUS_VAULT_FILE_ONLY: "1" },
    runtime: { flushMs: 5, stopTimeoutMs: 50 },
  });
  await host.executors.refresh();

  const app = createApp(host);
  let baseUrl = "http://127.0.0.1:4317";
  let server: ReturnType<typeof serve> | null = null;

  if (options.withHttpServer) {
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((done) => server!.once("listening", done));
    const { port } = server.address() as AddressInfo;
    host.setBoundPort(port);
    baseUrl = `http://127.0.0.1:${port}`;
  }

  const client: HostClient = options.withHttpServer
    ? createHostClient({ baseUrl, token: host.token })
    : createHostClient({
        baseUrl,
        token: host.token,
        fetch: (input, init) => {
          const req = input instanceof Request ? input : new Request(input, init);
          return Promise.resolve(app.fetch(req, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }));
        },
      });

  let closed = false;
  const closeServerAndHost = async () => {
    if (closed) return;
    await host.close();
    if (server) {
      await new Promise<void>((done) => {
        server!.close(() => done());
        if ("closeAllConnections" in server!) server!.closeAllConnections();
      });
    }
    closed = true;
  };
  cleanups.push(closeServerAndHost);

  let workspaceId: string;
  if (!options.existingRoot) {
    const addWs = await client.command("workspace.add", {
      projectId: null,
      path: repoDir,
      name: "routing-repo",
    });
    expect(addWs.status).toBe("accepted");
    workspaceId = addWs.result!.workspaceId!;
  } else {
    workspaceId =
      host.snapshot().workspaces.find((w) => w.name === "routing-repo")?.id ?? host.snapshot().workspaces[0]!.id;
  }

  const req = (path: string, init: RequestInit = {}) =>
    app.fetch(new Request(`${baseUrl}${path}`, init), {
      incoming: { socket: { remoteAddress: "127.0.0.1" } },
    });

  return {
    root,
    config,
    repoDir,
    host,
    app,
    client,
    baseUrl,
    workspaceId,
    adapters,
    req,
    closeServerAndHost,
  };
}

describe("Capability Routing E2E (Isolated Host + SQLite + Real CLI)", () => {
  it("resolves all 6 deterministic routing levels including model/effort-only suite overrides, ComposerMemory, multi-instance DAG ordering, and single-agent inheritance", async () => {
    const env = await setupIsolatedHost({ withGitRepo: true });
    const { host, client, workspaceId, req } = env;
    const opHeaders = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" };

    // Add a custom Suite & Profile in Library to test Level 3 (profile.executor) end-to-end
    const addCustomSuite = await client.command("library.add", {
      resource: {
        kind: "suite",
        name: "custom-route-suite",
        description: "Custom suite for testing profile-level executor pinning",
        category: "delivery",
        text: "# Custom Route Suite",
        orchestration: {
          schemaVersion: 1,
          mode: "hub-spoke",
          entryProfile: "coord",
          worktreePolicy: "optional",
          delegationRules: [
            {
              fromProfile: "coord",
              toProfiles: ["pinned-scout", "slot-scout"],
              allowedScopes: ["same-workspace"],
              defaultGate: "auto",
              requireExplicitReport: true,
            },
          ],
          acceptanceGates: [],
        },
        profiles: [
          {
            kind: "profile",
            name: "coord",
            description: "Coordinator",
            text: "# Coord",
            access: "workspace",
            archetype: "planner",
            nativeSubagentEligible: false,
            bundledSkills: [],
            bundledMcp: [],
            optionalLibrarySkills: [],
            optionalLibraryMcp: [],
          },
          {
            kind: "profile",
            name: "pinned-scout",
            description: "Profile pinned to codex",
            text: "# Pinned Scout",
            access: "read-only",
            archetype: "scout",
            executor: "codex",
            nativeSubagentEligible: true,
            bundledSkills: [],
            bundledMcp: [],
            optionalLibrarySkills: [],
            optionalLibraryMcp: [],
          },
          {
            kind: "profile",
            name: "slot-scout",
            description: "Unpinned scout using capability slot",
            text: "# Slot Scout",
            access: "read-only",
            archetype: "scout",
            nativeSubagentEligible: true,
            bundledSkills: [],
            bundledMcp: [],
            optionalLibrarySkills: [],
            optionalLibraryMcp: [],
          },
        ],
        sharedSkills: [],
        references: {},
        templates: {},
      },
    });
    expect(addCustomSuite.status).toBe("accepted");

    // Configure capabilityRouting:
    // - slots.scout -> gemini (model: null, effort: null)
    // - slots.critic -> gemini (model: null, effort: null)
    // - suiteOverrides["parallel-fanout"].reviewer -> claude (claude-sonnet-4-6, medium)
    // - suiteOverrides["parallel-fanout"].builder -> executor: null, model: gpt-6-luna, effort: low (model/effort-only!)
    const initialRouting: CapabilityRoutingSettings = {
      enabled: true,
      preferHeterogeneousReview: true,
      slots: {
        scout: { executor: "gemini", model: null, effort: null, fallback: "inherit" },
        critic: { executor: "gemini", model: null, effort: null, fallback: "inherit" },
      },
      suiteOverrides: {
        "parallel-fanout": {
          reviewer: { executor: "claude", model: "claude-sonnet-4-6", effort: "medium", fallback: "inherit" },
          builder: { executor: null, model: "gpt-6-luna", effort: "low", fallback: "inherit" },
        },
      },
    };
    const updateRouting = await client.command("library.settings.update", {
      settings: { ...DEFAULT_LIBRARY_SETTINGS, capabilityRouting: initialRouting },
    });
    expect(updateRouting.status).toBe("accepted");

    // Create parent coordinator in parallel-fanout suite on codex
    const codingCoordRes = await client.command("agent.create", {
      workspaceId,
      executor: "codex",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      fast: true,
      permissionMode: "auto",
      parentId: null,
      text: "Coordinate parallel-fanout routing test",
      mentions: [],
      suite: "parallel-fanout",
      profile: "coordinator",
    });
    expect(codingCoordRes.status).toBe("accepted");
    const codingCoordId = codingCoordRes.result!.agentId!;

    const emptyContext = {
      objective: "Verify routing",
      background: "",
      decisions: [],
      constraints: [],
      acceptanceCriteria: [],
      refs: [],
    };

    // Level 1 (explicit): --executor overrides suite-override + capability-slot
    const l1Res = await client.command("agent.delegate", {
      fromAgentId: codingCoordId,
      targetWorkspaceId: workspaceId,
      title: "L1 Explicit",
      profile: "reviewer",
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: emptyContext,
      mentions: [],
    });
    expect(l1Res.status).toBe("accepted");
    const l1Asgn = host.repo.assignment(l1Res.result!.assignmentId!)!;
    expect(l1Asgn.executor).toBe("codex");
    expect(l1Asgn.routingSource).toBe("explicit");
    expect(l1Asgn.archetype).toBe("critic");

    // Level 2a (suite-override with executor): overrides capability-slot (gemini) -> claude + sonnet/medium
    const l2Res = await client.command("agent.delegate", {
      fromAgentId: codingCoordId,
      targetWorkspaceId: workspaceId,
      title: "L2 Suite Override",
      profile: "reviewer",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: emptyContext,
      mentions: [],
    });
    expect(l2Res.status).toBe("accepted");
    const l2Asgn = host.repo.assignment(l2Res.result!.assignmentId!)!;
    expect(l2Asgn.executor).toBe("claude");
    expect(l2Asgn.model).toBe("claude-sonnet-4-6");
    expect(l2Asgn.effort).toBe("medium");
    expect(l2Asgn.routingSource).toBe("suite-override");

    // Level 2b (model/effort-only suite-override with executor: null): inherits codex, overrides model/effort
    const l2ModelOnlyRes = await client.command("agent.delegate", {
      fromAgentId: codingCoordId,
      targetWorkspaceId: workspaceId,
      title: "L2 Model/Effort Only Override",
      profile: "builder",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: emptyContext,
      mentions: [],
    });
    expect(l2ModelOnlyRes.status).toBe("accepted");
    const l2ModelAsgn = host.repo.assignment(l2ModelOnlyRes.result!.assignmentId!)!;
    expect(l2ModelAsgn.executor).toBe("codex");
    expect(l2ModelAsgn.model).toBe("gpt-6-luna");
    expect(l2ModelAsgn.effort).toBe("low");
    expect(l2ModelAsgn.routingSource).toBe("suite-override");
    expect(l2ModelAsgn.routingReason).toContain("Suite override model/effort");

    // Level 3 (profile) & Level 4 (capability-slot with model: null, effort: null — no parent leak!)
    const customCoordRes = await client.command("agent.create", {
      workspaceId,
      executor: "claude",
      model: "claude-opus-4-6",
      effort: "high",
      permissionMode: "auto",
      parentId: null,
      text: "Coordinate custom suite",
      mentions: [],
      suite: "custom-route-suite",
      profile: "coord",
    });
    expect(customCoordRes.status).toBe("accepted");
    const customCoordId = customCoordRes.result!.agentId!;

    const l3Res = await client.command("agent.delegate", {
      fromAgentId: customCoordId,
      targetWorkspaceId: workspaceId,
      title: "L3 Profile Pin",
      profile: "pinned-scout",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: emptyContext,
      mentions: [],
    });
    expect(l3Res.status).toBe("accepted");
    const l3Asgn = host.repo.assignment(l3Res.result!.assignmentId!)!;
    expect(l3Asgn.executor).toBe("codex");
    expect(l3Asgn.routingSource).toBe("profile");
    expect(l3Asgn.model).toBeNull();
    expect(l3Asgn.effort).toBeNull();

    // Level 4 without ComposerMemory: capability-slot picks gemini with model: null, effort: null (no claude leak!)
    const l4CleanRes = await client.command("agent.delegate", {
      fromAgentId: customCoordId,
      targetWorkspaceId: workspaceId,
      title: "L4 Capability Slot Clean",
      profile: "slot-scout",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: emptyContext,
      mentions: [],
    });
    expect(l4CleanRes.status).toBe("accepted");
    const l4CleanAsgn = host.repo.assignment(l4CleanRes.result!.assignmentId!)!;
    expect(l4CleanAsgn.executor).toBe("gemini");
    expect(l4CleanAsgn.model).toBeNull();
    expect(l4CleanAsgn.effort).toBeNull();
    expect(l4CleanAsgn.routingSource).toBe("capability-slot");

    // Save ComposerMemory via HTTP PUT /api/preferences -> cross-executor switch consults ComposerMemory!
    const putPrefsRes = await req("/api/preferences", {
      method: "PUT",
      headers: opHeaders,
      body: JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        data: {
          composer: {
            memoryMode: "workspace",
            byWorkspace: {
              [workspaceId]: {
                byExecutor: {
                  claude: { model: "claude-sonnet-4-6", effort: "medium" },
                },
              },
            },
            executorDefaults: {
              gemini: { model: "gemini-3-pro", effort: "high" },
            },
          },
        },
      }),
    });
    expect(putPrefsRes.status).toBe(200);

    const l4MemRes = await client.command("agent.delegate", {
      fromAgentId: customCoordId,
      targetWorkspaceId: workspaceId,
      title: "L4 Capability Slot With ComposerMemory",
      profile: "slot-scout",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: emptyContext,
      mentions: [],
    });
    expect(l4MemRes.status).toBe("accepted");
    const l4MemAsgn = host.repo.assignment(l4MemRes.result!.assignmentId!)!;
    expect(l4MemAsgn.executor).toBe("gemini");
    expect(l4MemAsgn.model).toBe("gemini-3-pro");
    expect(l4MemAsgn.effort).toBe("high");
    expect(l4MemAsgn.routingSource).toBe("capability-slot");

    // Level 6 (inherited in single-Agent environment <= 1 ready executor):
    // Keeps all 6 paradigm Suites usable and preserves parent executor, model, effort, fast verbatim!
    const singleEnv = await setupIsolatedHost({
      adapters: [makeAdapter("codex", { models: CODEX_MODELS })],
    });
    for (const suiteName of ALL_BUILTIN_SUITES) {
      const prevRes = await singleEnv.req(`/api/suites/${encodeURIComponent(suiteName)}/preview?parentExecutor=codex`, {
        headers: { Authorization: `Bearer ${singleEnv.host.token}` },
      });
      expect(prevRes.status, `Single-agent preview failed for ${suiteName}`).toBe(200);
      const prev = (await prevRes.json()) as SuitePreview;
      expect(prev.readyExecutorCount).toBe(1);
      expect(prev.roles.length).toBeGreaterThan(0);
      expect(prev.roles.every((r) => r.resolvedExecutor === "codex" && r.ready)).toBe(true);
    }

    const singleCoordRes = await singleEnv.client.command("agent.create", {
      workspaceId: singleEnv.workspaceId,
      executor: "codex",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      fast: true,
      permissionMode: "auto",
      parentId: null,
      text: "Single-agent parallel-fanout",
      mentions: [],
      suite: "parallel-fanout",
      profile: "coordinator",
    });
    expect(singleCoordRes.status).toBe("accepted");
    const singleRevRes = await singleEnv.client.command("agent.delegate", {
      fromAgentId: singleCoordRes.result!.agentId!,
      targetWorkspaceId: singleEnv.workspaceId,
      title: "Single-agent reviewer",
      profile: "reviewer",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: emptyContext,
      mentions: [],
    });
    expect(singleRevRes.status).toBe("accepted");
    const singleRevAsgn = singleEnv.host.repo.assignment(singleRevRes.result!.assignmentId!)!;
    expect(singleRevAsgn.executor).toBe("codex");
    expect(singleRevAsgn.model).toBe("gpt-6.2-sol");
    expect(singleRevAsgn.effort).toBe("xhigh");
    expect(singleRevAsgn.fast).toBe(true);
    expect(singleRevAsgn.routingSource).toBe("inherited");

    // Level 5 (heterogeneous-review): clear critic slot & suite overrides, test multi-instance roles & DAG topological batch ordering in applyDag!
    const clearSlotsForHetero = await client.command("library.settings.update", {
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        capabilityRouting: {
          enabled: true,
          preferHeterogeneousReview: true,
          slots: {},
          suiteOverrides: {},
        },
      },
    });
    expect(clearSlotsForHetero.status).toBe("accepted");

    // Create two sibling worktrees for bakeoff builders
    const wt1 = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/bakeoff-1",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "bakeoff-1",
      projectId: null,
      grantToCaller: true,
    });
    const wt2 = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/bakeoff-2",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "bakeoff-2",
      projectId: null,
      grantToCaller: true,
    });
    expect(wt1.status, JSON.stringify(wt1.error)).toBe("accepted");
    expect(wt2.status, JSON.stringify(wt2.error)).toBe("accepted");

    const bakeoffCoordRes = await client.command("agent.create", {
      workspaceId,
      executor: "codex",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      permissionMode: "auto",
      parentId: null,
      text: "Run bakeoff",
      mentions: [],
      suite: "bakeoff",
      profile: "coordinator",
    });
    expect(bakeoffCoordRes.status).toBe("accepted");
    const bakeoffCoordId = bakeoffCoordRes.result!.agentId!;

    // Reverse-ordered DAG: `judge` listed BEFORE `c1` (inherited codex) & `c2` (explicit claude)
    // Topological sort resolves c1 + c2 first, so reviewer sees BOTH codex & claude and selects gemini!
    const bakeoffDagRes = await client.command("assignment.apply", {
      fromAgentId: bakeoffCoordId,
      suite: "bakeoff",
      nodes: [
        {
          key: "judge",
          title: "Judge contenders",
          targetWorkspaceId: workspaceId,
          profile: "reviewer",
          permissionMode: "auto",
          dependsOnKeys: ["c1", "c2"],
          gate: "auto",
          model: null,
          effort: null,
          mentions: [],
          context: emptyContext,
        },
        {
          key: "c1",
          title: "Contender 1 (codex)",
          targetWorkspaceId: wt1.result!.workspaceId!,
          profile: "builder",
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          model: null,
          effort: null,
          mentions: [],
          context: emptyContext,
        },
        {
          key: "c2",
          title: "Contender 2 (claude)",
          targetWorkspaceId: wt2.result!.workspaceId!,
          profile: "builder",
          executor: "claude",
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          model: null,
          effort: null,
          mentions: [],
          context: emptyContext,
        },
      ],
    });
    expect(bakeoffDagRes.status, JSON.stringify(bakeoffDagRes.error)).toBe("accepted");
    const [judgeId, c1Id, c2Id] = bakeoffDagRes.result!.assignmentIds!.split(",") as [string, string, string];
    expect(host.repo.assignment(c1Id)?.executor).toBe("codex");
    expect(host.repo.assignment(c1Id)?.routingSource).toBe("inherited");
    expect(host.repo.assignment(c2Id)?.executor).toBe("claude");
    expect(host.repo.assignment(c2Id)?.routingSource).toBe("explicit");

    const judgeAsgn = host.repo.assignment(judgeId)!;
    expect(judgeAsgn.executor).toBe("gemini");
    expect(judgeAsgn.routingSource).toBe("heterogeneous-review");
    expect(judgeAsgn.heterogeneousWith).toBe("builder");
    // Consulted ComposerMemory (executorDefaults.gemini) on cross-executor switch
    expect(judgeAsgn.model).toBe("gemini-3-pro");
    expect(judgeAsgn.effort).toBe("high");
  }, 30_000);

  it("degrades cleanly without crashing when bound executor is needs-login or not-installed and records degradedReason + routingSource on Assignment, Item, and GraphNodeSummary", async () => {
    const env = await setupIsolatedHost({
      adapters: [
        makeAdapter("codex", { models: CODEX_MODELS }),
        makeAdapter("claude", { models: CLAUDE_MODELS }),
        makeAdapter("gemini", { status: "needs-login", models: GEMINI_MODELS }),
        makeAdapter("opencode", { status: "not-installed", name: "OpenCode" }),
      ],
    });
    const { host, client, workspaceId } = env;

    const routingUpdate = await client.command("library.settings.update", {
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        capabilityRouting: {
          enabled: true,
          preferHeterogeneousReview: false,
          slots: {
            scout: { executor: "gemini", model: "gemini-3-pro", effort: "high", fallback: "inherit" },
            builder: { executor: "opencode", model: "oc-1", effort: "medium", fallback: "any-ready" },
          },
          suiteOverrides: {},
        },
      },
    });
    expect(routingUpdate.status).toBe("accepted");

    const coordRes = await client.command("agent.create", {
      workspaceId,
      executor: "claude",
      model: "claude-opus-4-6",
      effort: "high",
      permissionMode: "auto",
      parentId: null,
      text: "Degradation test",
      mentions: [],
      suite: "parallel-fanout",
      profile: "coordinator",
    });
    expect(coordRes.status).toBe("accepted");
    const coordId = coordRes.result!.agentId!;

    const emptyContext = {
      objective: "Degrade cleanly",
      background: "",
      decisions: [],
      constraints: [],
      acceptanceCriteria: [],
      refs: [],
    };

    const dagRes = await client.command("assignment.apply", {
      fromAgentId: coordId,
      suite: "parallel-fanout",
      nodes: [
        {
          key: "scout",
          title: "Scout (needs-login -> inherit)",
          targetWorkspaceId: workspaceId,
          profile: "researcher",
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          model: null,
          effort: null,
          mentions: [],
          context: emptyContext,
        },
        {
          key: "build",
          title: "Build (not-installed -> any-ready)",
          targetWorkspaceId: workspaceId,
          profile: "builder",
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          model: null,
          effort: null,
          mentions: [],
          context: emptyContext,
        },
      ],
    });
    expect(dagRes.status).toBe("accepted");
    const [scoutAsgnId, buildAsgnId] = dagRes.result!.assignmentIds!.split(",") as [string, string];
    const coordIdCord = dagRes.result!.coordinationId!;

    // 1. needs-login + fallback: "inherit" -> inherits claude from parent, records degradedReason
    const scoutAsgn = host.repo.assignment(scoutAsgnId)!;
    expect(scoutAsgn.executor).toBe("claude");
    expect(scoutAsgn.routingSource).toBe("degraded-fallback");
    expect(scoutAsgn.degradedReason).toBe("Gemini needs sign-in");

    // 2. not-installed + fallback: "any-ready" -> picks codex (first ready in display order), clears stale slot model/effort
    const buildAsgn = host.repo.assignment(buildAsgnId)!;
    expect(buildAsgn.executor).toBe("codex");
    expect(buildAsgn.model).toBeNull();
    expect(buildAsgn.effort).toBeNull();
    expect(buildAsgn.routingSource).toBe("degraded-fallback");
    expect(buildAsgn.degradedReason).toBe("OpenCode is not installed");

    // 3. Verify recorded on delegation Items
    const scoutItem = host.repo.delegationItem(coordId, scoutAsgnId);
    expect(scoutItem?.routingSource).toBe("degraded-fallback");
    expect(scoutItem?.degradedReason).toBe("Gemini needs sign-in");

    const buildItem = host.repo.delegationItem(coordId, buildAsgnId);
    expect(buildItem?.routingSource).toBe("degraded-fallback");
    expect(buildItem?.degradedReason).toBe("OpenCode is not installed");

    // 4. Verify recorded on GraphNodeSummary
    const dag = host.orchestration.graphDag(coordIdCord);
    const scoutNode = dag.nodes.find((n) => n.assignmentId === scoutAsgnId);
    const buildNode = dag.nodes.find((n) => n.assignmentId === buildAsgnId);
    expect(scoutNode?.routingSource).toBe("degraded-fallback");
    expect(scoutNode?.degradedReason).toBe("Gemini needs sign-in");
    expect(buildNode?.routingSource).toBe("degraded-fallback");
    expect(buildNode?.degradedReason).toBe("OpenCode is not installed");
  }, 30_000);

  it("serves GET /api/suites/:name/preview for all 11 built-in suites & zero-ready state, POST /api/library/routing/recommend read-only, and persists capabilityRouting across SQLite restart with idempotency & 403 agent boundary", async () => {
    const env = await setupIsolatedHost({
      adapters: [
        makeAdapter("codex", { models: CODEX_MODELS }),
        makeAdapter("claude", { models: CLAUDE_MODELS }),
        makeAdapter("gemini", { models: GEMINI_MODELS }),
      ],
    });
    const { root, host, client, workspaceId, req } = env;
    const opHeaders = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" };

    // 1. All 6 built-in suites load cleanly via GET /api/suites/:name/preview
    for (const suiteName of ALL_BUILTIN_SUITES) {
      const res = await req(
        `/api/suites/${encodeURIComponent(suiteName)}/preview?workspaceId=${encodeURIComponent(workspaceId)}&parentExecutor=codex`,
        { headers: opHeaders },
      );
      expect(res.status, `Expected 200 preview for ${suiteName}`).toBe(200);
      const preview = (await res.json()) as SuitePreview;
      expect(preview.suite).toBe(suiteName);
      expect(preview.readyExecutorCount).toBe(3);
      expect(preview.roles.length).toBeGreaterThanOrEqual(2);
      expect(preview.roles[0]?.isEntry).toBe(true);
      // Zero hardcoded model/effort on built-in suites/profiles when slots are empty and no ComposerMemory exists
      for (const role of preview.roles) {
        expect(role.resolvedModel).toBeNull();
        expect(role.resolvedEffort).toBeNull();
        expect(role.ready).toBe(true);
      }
      // At least one critic role in suites that have both builder + critic should route heterogeneously
      const builders = preview.roles.filter((r) => r.archetype === "builder");
      const critics = preview.roles.filter((r) => r.archetype === "critic");
      if (builders.length > 0 && critics.length > 0) {
        for (const critic of critics) {
          expect(critic.resolvedExecutor).not.toBe(builders[0]?.resolvedExecutor);
        }
      }
    }

    // 2. Zero ready executors returns HTTP 200 with ready: false, resolvedExecutor: null
    const zeroEnv = await setupIsolatedHost({
      adapters: [makeAdapter("codex", { status: "not-installed" })],
    });
    const zeroRes = await zeroEnv.req("/api/suites/parallel-fanout/preview", {
      headers: { Authorization: `Bearer ${zeroEnv.host.token}` },
    });
    expect(zeroRes.status).toBe(200);
    const zeroPreview = (await zeroRes.json()) as SuitePreview;
    expect(zeroPreview.readyExecutorCount).toBe(0);
    expect(zeroPreview.roles.every((r) => r.ready === false && r.resolvedExecutor === null)).toBe(true);
    expect(zeroPreview.roles.every((r) => r.routingSource === "degraded-fallback")).toBe(true);

    // 3. POST /api/library/routing/recommend: read-only, model: null, effort: null, critic !== builder, preserves manual slots unless overwriteExisting: true
    const manualSettings: CapabilityRoutingSettings = {
      enabled: true,
      preferHeterogeneousReview: true,
      slots: {
        builder: { executor: "claude", model: "claude-opus-4-6", effort: "high", fallback: "any-ready" },
      },
      suiteOverrides: {
        "parallel-fanout": {
          builder: { executor: null, model: "gpt-6-luna", effort: "low", fallback: "inherit" },
        },
      },
    };
    const seedRes = await client.command("library.settings.update", {
      settings: { ...DEFAULT_LIBRARY_SETTINGS, capabilityRouting: manualSettings },
    });
    expect(seedRes.status).toBe("accepted");

    const beforeRec = host.repo.librarySettings();
    const recPreserveRes = await req("/api/library/routing/recommend", {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ overwriteExisting: false }),
    });
    expect(recPreserveRes.status).toBe(200);
    const recPreserve = (await recPreserveRes.json()) as CapabilityRoutingRecommendResponse;
    expect(recPreserve.recommended.slots.builder).toEqual(manualSettings.slots.builder);
    expect(recPreserve.recommended.slots.critic?.executor).not.toBe("claude");
    expect(recPreserve.recommended.slots.critic?.model).toBeNull();
    expect(recPreserve.recommended.slots.critic?.effort).toBeNull();
    expect(recPreserve.recommended.suiteOverrides).toEqual(manualSettings.suiteOverrides);
    // Read-only check: SQLite untouched
    expect(host.repo.librarySettings()).toEqual(beforeRec);

    const recOverwriteRes = await req("/api/library/routing/recommend", {
      method: "POST",
      headers: opHeaders,
      body: JSON.stringify({ overwriteExisting: true }),
    });
    expect(recOverwriteRes.status).toBe(200);
    const recOverwrite = (await recOverwriteRes.json()) as CapabilityRoutingRecommendResponse;
    expect(recOverwrite.recommended.slots.builder).toEqual({
      executor: "codex",
      model: null,
      effort: null,
      fallback: "inherit",
    });
    expect(recOverwrite.recommended.slots.critic?.executor).not.toBe(recOverwrite.recommended.slots.builder?.executor);
    expect(recOverwrite.recommended.slots.critic?.model).toBeNull();
    expect(recOverwrite.recommended.slots.critic?.effort).toBeNull();

    // 4. Rejects Ramulus-Agent token with 403 for library.settings.update & recommend
    const agentCreateRes = await client.command("agent.create", {
      workspaceId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Check agent auth boundary",
      mentions: [],
    });
    expect(agentCreateRes.status).toBe("accepted");
    const agentToken = host.agentAccess.issueSessionToken(agentCreateRes.result!.agentId!)!;
    const agentHeaders = { Authorization: `Ramulus-Agent ${agentToken}`, "Content-Type": "application/json" };

    const agentUpdateRes = await req("/api/commands", {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        type: "library.settings.update",
        commandId: "cmd-agent-forbidden-settings",
        settings: DEFAULT_LIBRARY_SETTINGS,
      }),
    });
    expect(agentUpdateRes.status).toBe(403);
    const agentUpdateJson = (await agentUpdateRes.json()) as { error?: { code?: string } };
    expect(agentUpdateJson.error?.code).toBe("human_only");

    // 5. Idempotent commandId receipt recovery + SQLite persistence across Host restart
    const persistedRouting: CapabilityRoutingSettings = {
      enabled: true,
      preferHeterogeneousReview: true,
      slots: {
        planner: { executor: "claude", model: null, effort: null, fallback: "inherit" },
        scout: { executor: "gemini", model: null, effort: null, fallback: "any-ready" },
      },
      suiteOverrides: {
        coding: {
          reviewer: { executor: "claude", model: "claude-sonnet-4-6", effort: "medium", fallback: "inherit" },
        },
      },
    };
    const firstReceipt = await executeCommand(host, {
      type: "library.settings.update",
      commandId: "cmd-routing-persist-idempotent-1",
      settings: { ...DEFAULT_LIBRARY_SETTINGS, capabilityRouting: persistedRouting },
    });
    expect(firstReceipt.status).toBe("accepted");

    const replayReceipt = await executeCommand(host, {
      type: "library.settings.update",
      commandId: "cmd-routing-persist-idempotent-1",
      settings: { ...DEFAULT_LIBRARY_SETTINGS, capabilityRouting: persistedRouting },
    });
    expect(replayReceipt).toEqual(firstReceipt);
    const conflictReceipt = await executeCommand(host, {
      type: "library.settings.update",
      commandId: "cmd-routing-persist-idempotent-1",
      settings: { ...DEFAULT_LIBRARY_SETTINGS, capabilityRouting: DEFAULT_LIBRARY_SETTINGS.capabilityRouting },
    });
    expect(conflictReceipt.status).toBe("rejected");
    expect(conflictReceipt.error?.code).toBe("command_conflict");
    expect(host.repo.librarySettings().capabilityRouting).toEqual(persistedRouting);

    // Close Host & reopen SQLite on the same root
    await env.closeServerAndHost();
    const reopened = await setupIsolatedHost({
      existingRoot: root,
      adapters: [
        makeAdapter("codex", { models: CODEX_MODELS }),
        makeAdapter("claude", { models: CLAUDE_MODELS }),
        makeAdapter("gemini", { models: GEMINI_MODELS }),
      ],
    });
    expect(reopened.host.repo.librarySettings().capabilityRouting).toEqual(persistedRouting);
  }, 30_000);

  it("executes real ramulus CLI commands (suite preview, library routing get/set/recommend --apply) over TCP loopback and rejects Pinned Agent Mode with exit code 3", async () => {
    const env = await setupIsolatedHost({
      withHttpServer: true,
      adapters: [
        makeAdapter("codex", { models: CODEX_MODELS }),
        makeAdapter("claude", { models: CLAUDE_MODELS }),
        makeAdapter("gemini", { models: GEMINI_MODELS }),
      ],
    });
    const { root, host, client, baseUrl, workspaceId } = env;
    const opEnv = { RAMULUS_HOST_URL: baseUrl, RAMULUS_HOME: root, HOME: root };

    // 1. ramulus suite preview parallel-fanout --json
    const previewRes = await runCliBinary(
      ["suite", "preview", "parallel-fanout", "--workspace", workspaceId, "--parent-executor", "codex", "--json"],
      opEnv,
    );
    expect(previewRes.exitCode, `${previewRes.stdout}\n${previewRes.stderr}`).toBe(0);
    const previewJson = JSON.parse(previewRes.stdout) as { ok: boolean; data: SuitePreview };
    expect(previewJson.ok).toBe(true);
    expect(previewJson.data.suite).toBe("parallel-fanout");
    expect(previewJson.data.readyExecutorCount).toBe(3);
    const reviewerPreview = previewJson.data.roles.find((r) => r.role === "reviewer");
    expect(reviewerPreview?.resolvedExecutor).toBe("claude");
    expect(reviewerPreview?.routingSource).toBe("heterogeneous-review");

    // 2. ramulus library routing get --json
    const getRes = await runCliBinary(["library", "routing", "get", "--json"], opEnv);
    expect(getRes.exitCode, `${getRes.stdout}\n${getRes.stderr}`).toBe(0);
    const getJson = JSON.parse(getRes.stdout) as { ok: boolean; data: CapabilityRoutingSettings };
    expect(getJson.ok).toBe(true);
    expect(getJson.data.enabled).toBe(true);

    // 3. ramulus library routing set --slot scout --executor gemini --json
    const setRes = await runCliBinary(
      ["library", "routing", "set", "--slot", "scout", "--executor", "gemini", "--json"],
      opEnv,
    );
    expect(setRes.exitCode, `${setRes.stdout}\n${setRes.stderr}`).toBe(0);
    const setJson = JSON.parse(setRes.stdout) as { ok: boolean; data: CapabilityRoutingSettings };
    expect(setJson.ok).toBe(true);
    expect(setJson.data.slots.scout).toEqual({
      executor: "gemini",
      model: null,
      effort: null,
      fallback: "inherit",
    });

    // 4. Pinned Agent Mode rejects library routing set with exit code 3
    const agentCreate = await client.command("agent.create", {
      workspaceId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Agent for CLI pin check",
      mentions: [],
    });
    expect(agentCreate.status).toBe("accepted");
    const agentToken = host.agentAccess.issueSessionToken(agentCreate.result!.agentId!)!;
    const agentEnv = { ...opEnv, RAMULUS_AGENT_TOKEN: agentToken };

    const agentSetRes = await runCliBinary(
      ["library", "routing", "set", "--slot", "scout", "--executor", "codex", "--json"],
      agentEnv,
    );
    expect(agentSetRes.exitCode).toBe(3);
    const agentSetJson = JSON.parse(agentSetRes.stdout) as { ok: boolean; error: { code: string } };
    expect(agentSetJson.ok).toBe(false);
    expect(agentSetJson.error.code).toBe("operator_required");

    // 5. ramulus library routing recommend --apply --json
    const recApplyRes = await runCliBinary(["library", "routing", "recommend", "--apply", "--json"], opEnv);
    expect(recApplyRes.exitCode, `${recApplyRes.stdout}\n${recApplyRes.stderr}`).toBe(0);
    const recApplyJson = JSON.parse(recApplyRes.stdout) as {
      ok: boolean;
      data: CapabilityRoutingRecommendResponse & { applied?: boolean };
    };
    expect(recApplyJson.ok).toBe(true);
    expect(recApplyJson.data.applied).toBe(true);
    // Existing manual scout slot (gemini) was preserved since --overwrite was omitted
    expect(recApplyJson.data.recommended.slots.scout?.executor).toBe("gemini");
    expect(recApplyJson.data.recommended.slots.builder?.model).toBeNull();
    expect(recApplyJson.data.recommended.slots.critic?.executor).not.toBe(
      recApplyJson.data.recommended.slots.builder?.executor,
    );

    // Confirm persisted on live Host via routing get
    const getAfterRes = await runCliBinary(["library", "routing", "get", "--json"], opEnv);
    expect(getAfterRes.exitCode).toBe(0);
    const getAfterJson = JSON.parse(getAfterRes.stdout) as { ok: boolean; data: CapabilityRoutingSettings };
    expect(getAfterJson.data.slots.critic?.executor).toBe(recApplyJson.data.recommended.slots.critic?.executor);
    expect(host.repo.librarySettings().capabilityRouting.slots.scout?.executor).toBe("gemini");
  }, 30_000);

  it("preserves coordinator preset capabilities and child computer.*/spec.* capabilities across attenuateChildGrant in goal-driven and spec-driven", async () => {
    const env = await setupIsolatedHost({
      withGitRepo: true,
      adapters: [makeAdapter("codex", { models: CODEX_MODELS }), makeAdapter("claude", { models: CLAUDE_MODELS })],
    });
    const { host, client, baseUrl, workspaceId } = env;

    const emptyContext = {
      objective: "Verify merged grant attenuation",
      background: "",
      decisions: [],
      constraints: [],
      acceptanceCriteria: [],
      refs: [],
    };

    // 1. goal-driven: coordinator -> builder
    const uxCreate = await client.command("agent.create", {
      workspaceId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Run goal-driven convergence loop",
      mentions: [],
      suite: "goal-driven",
      profile: "coordinator",
    });
    expect(uxCreate.status).toBe("accepted");
    const uxId = uxCreate.result!.agentId!;
    const uxPrincipal = host.agentAccess.principalForAgent(uxId)!;
    // Preserves workspace/orchestration + computer access
    expect(host.agentAccess.canMutateWorkspace(uxPrincipal)).toBe(true);
    expect(host.agentAccess.canObserveComputer(uxPrincipal)).toBe(true);
    expect(host.agentAccess.canActComputer(uxPrincipal)).toBe(true);

    const uxAgentToken = host.agentAccess.issueSessionToken(uxId)!;
    const uxAgentClient = createHostClient({
      baseUrl,
      agentToken: uxAgentToken,
      fetch: (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return Promise.resolve(env.app.fetch(req, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }));
      },
    });

    const guiDel = await uxAgentClient.command("agent.delegate", {
      fromAgentId: uxId,
      targetWorkspaceId: workspaceId,
      title: "Verify UI screenshots",
      profile: "builder",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: emptyContext,
      mentions: [],
    });
    expect(guiDel.status, JSON.stringify(guiDel.error)).toBe("accepted");
    const guiPrincipal = host.agentAccess.principalForAgent(guiDel.result!.agentId!)!;
    // Preserves workspace and Computer access without peer dispatch.
    expect(guiPrincipal.depth).toBe(1);
    expect(guiPrincipal.parentAgentId).toBe(uxId);
    expect(host.agentAccess.canMutateWorkspace(guiPrincipal)).toBe(true);
    expect(host.agentAccess.canObserveComputer(guiPrincipal)).toBe(true);
    expect(host.agentAccess.canActComputer(guiPrincipal)).toBe(true);
    expect(guiPrincipal.allowedPeerHostIds).toEqual([]);

    // Finish builder's active turn before reusing the same workspace under spec-driven's parallel-writes-require-worktree policy
    for (const adapter of env.adapters) {
      for (const s of adapter.sessions) {
        s.emit({ type: "turn.done", status: "completed", message: null });
      }
    }
    await expect.poll(() => host.runtime.isActive(guiDel.result!.agentId!)).toBe(false);

    // 2. spec-driven: coordinator -> researcher
    const archCreate = await client.command("agent.create", {
      workspaceId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Run spec-driven review",
      mentions: [],
      suite: "spec-driven",
      profile: "coordinator",
    });
    expect(archCreate.status).toBe("accepted");
    const archId = archCreate.result!.agentId!;
    const archPrincipal = host.agentAccess.principalForAgent(archId)!;
    expect(host.agentAccess.canMutateWorkspace(archPrincipal)).toBe(true);
    expect(host.agentAccess.canObserveComputer(archPrincipal)).toBe(true);

    const archAgentToken = host.agentAccess.issueSessionToken(archId)!;
    const archAgentClient = createHostClient({
      baseUrl,
      agentToken: archAgentToken,
      fetch: (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return Promise.resolve(env.app.fetch(req, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }));
      },
    });

    const specDel = await archAgentClient.command("agent.delegate", {
      fromAgentId: archId,
      targetWorkspaceId: workspaceId,
      title: "Draft and review Spec",
      profile: "researcher",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: emptyContext,
      mentions: [],
    });
    expect(specDel.status, JSON.stringify(specDel.error)).toBe("accepted");
    const specPrincipal = host.agentAccess.principalForAgent(specDel.result!.agentId!)!;
    // researcher profile has access: read-only -> delegated child runs in read-only mode without spawn/worktree writes
    expect(specPrincipal.permissionMode).toBe("read-only");
    expect(specPrincipal.readOnly).toBe(true);
    expect(host.agentAccess.canMutateWorkspace(specPrincipal)).toBe(false);
  }, 30_000);
});
