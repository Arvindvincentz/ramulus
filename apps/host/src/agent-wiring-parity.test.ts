import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentCapabilities,
  type Command,
  type CommandInput,
  type CommandType,
  DEFAULT_LIBRARY_SETTINGS,
  type ExecutorInfo,
  type ModelOption,
  type ReviewTarget,
} from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { resolveInstructionDelivery } from "./application/agents/context-detail.ts";
import { resolveExecutionWithRouting } from "./application/agents/execution-defaults.ts";
import type { Executors } from "./application/agents/executors.ts";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";
import { type ControlledAdapter, createControlledAdapter, fullCaps } from "./testing/controlled-adapter.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
});

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
};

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

async function setupHost(
  adapters: ControlledAdapter[],
  opts: { probeCapsById?: Record<string, AgentCapabilities>; port?: number } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-wiring-parity-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Demo\n", "utf8");

  for (const adapter of adapters) {
    const probedCaps = opts.probeCapsById?.[adapter.id];
    if (probedCaps) {
      const baseProbe = adapter.probe.bind(adapter);
      adapter.probe = async (...args) => ({
        ...(await baseProbe(...args)),
        capabilities: probedCaps,
      });
    }
  }

  const config: HostConfig = {
    home: dir,
    dataDir: join(dir, "host"),
    personalDir: join(dir, "personal"),
    companionsDir: join(dir, "companions"),
    host: "127.0.0.1",
    port: opts.port ?? 0,
    webDist: null,
    hostName: "WiringParityHost",
  };
  const host = createHost(config, {
    adapters,
    probeOnStart: false,
    runtime: { flushMs: 5, deltaCoalesceMs: 5, stopTimeoutMs: 50 },
  });
  cleanups.push(async () => {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await host.executors.refresh();

  let seq = 0;
  const cmd = <T extends CommandType>(type: T, input: CommandInput<T>) =>
    executeCommand(host, { ...input, type, commandId: `wp-${++seq}` } as unknown as Command);

  const project = await cmd("project.create", { name: "Demo" });
  const ws = await cmd("workspace.add", {
    projectId: project.result?.projectId ?? "",
    path: repoDir,
    name: "repo",
  });
  return { dir, repoDir, host, cmd, workspaceId: ws.result?.workspaceId ?? "" };
}

describe("Host agent wiring parity regressions", () => {
  it("handles duplicate tool.started toolKind, tool.updated toolKind/input stripping, and tool.done empty-title & spill-clear", async () => {
    const adapter = createControlledAdapter("codex", { ...fullCaps, review: true });
    const { host, cmd, workspaceId } = await setupHost([adapter]);

    const created = await cmd("agent.create", {
      workspaceId,
      parentId: null,
      executor: "codex",
      model: "gpt-6-luna",
      effort: "medium",
      permissionMode: "ask",
      text: "Run tools",
      mentions: [],
    });
    const agentId = created.result?.agentId ?? "";
    const session = await adapter.waitForSend(1, 1);

    // 1. Duplicate tool.started refines toolKind from "other" -> "read"
    session.emit({
      type: "tool.started",
      callId: "c-dup",
      toolKind: "other",
      title: "Initial",
      input: { path: "a.ts" },
      locations: [],
    });
    session.emit({
      type: "tool.started",
      callId: "c-dup",
      toolKind: "read",
      title: "Read a.ts",
      input: { path: "a.ts", lines: 20 },
      locations: [{ path: "a.ts", line: 1 }],
    });

    // 2. tool.updated applies toolKind & input, and strips redundant edit input when diffs arrive
    session.emit({
      type: "tool.started",
      callId: "c-edit",
      toolKind: "other",
      title: "Pending tool",
      input: null,
      locations: [],
    });
    session.emit({
      type: "tool.updated",
      callId: "c-edit",
      toolKind: "edit",
      title: "Edit a.ts",
      input: { file_path: "a.ts", old_string: "const x = 1;", new_string: "const x = 2;" },
      outputDelta: null,
      diffs: [{ path: "a.ts", changeKind: "edit", oldText: "const x = 1;", newText: "const x = 2;" }],
    });

    // 3. tool.done preserves non-empty cur.title when details.title is "" and clears stale spill truncation when final output is short
    session.emit({
      type: "tool.started",
      callId: "c-spill",
      toolKind: "execute",
      title: "pnpm test",
      input: { command: "pnpm test" },
      locations: [],
    });
    // Spill > 40 KiB during streaming
    session.emit({
      type: "tool.updated",
      callId: "c-spill",
      title: null,
      outputDelta: "L".repeat(50_000),
      diffs: null,
    });
    await until(() => {
      const it = host.runtime.items(agentId).find((i) => i.kind === "tool_call" && i.callId === "c-spill");
      return it?.kind === "tool_call" && it.outputTruncated === true;
    });
    // Settle with short non-null output and empty details.title
    session.emit({
      type: "tool.done",
      callId: "c-spill",
      status: "completed",
      details: { toolKind: "execute", title: "", input: { command: "pnpm test" } },
      output: "All green",
      exitCode: 0,
      diffs: null,
    });
    session.emit({ type: "turn.done", status: "completed", message: null });

    await until(() => host.repo.agent(agentId)?.state === "idle");

    const items = host.runtime.items(agentId);
    const dupItem = items.find((i) => i.kind === "tool_call" && i.callId === "c-dup");
    expect(dupItem).toMatchObject({ kind: "tool_call", toolKind: "read", title: "Read a.ts" });

    const editItem = items.find((i) => i.kind === "tool_call" && i.callId === "c-edit");
    expect(editItem).toMatchObject({ kind: "tool_call", toolKind: "edit", title: "Edit a.ts" });
    if (editItem?.kind === "tool_call") {
      // Redundant old_string/new_string stripped when diffs are present
      expect(editItem.input).toEqual({ file_path: "a.ts" });
    }

    const spillItem = items.find((i) => i.kind === "tool_call" && i.callId === "c-spill");
    expect(spillItem).toMatchObject({
      kind: "tool_call",
      title: "pnpm test",
      output: "All green",
      outputTruncated: false,
    });
    if (spillItem?.kind === "tool_call") {
      expect(spillItem.outputTotalBytes).toBeUndefined();
    }
  });

  it("keeps the Host read-only fence when an Agent tries to leave its native plan", async () => {
    const adapter = createControlledAdapter("acp-demo", { ...fullCaps, permissionModes: ["read-only", "auto", "ask"] });
    const { host, cmd, workspaceId } = await setupHost([adapter]);
    const created = await cmd("agent.create", {
      workspaceId,
      parentId: null,
      executor: "acp-demo",
      model: null,
      effort: null,
      permissionMode: "read-only",
      text: "Inspect only",
      mentions: [],
    });
    const agentId = created.result?.agentId ?? "";
    const session = await adapter.waitForSend(1, 1);
    session.emit({ type: "session.mode", mode: "auto" });
    await until(() => session.cancels === 1);
    session.emit({ type: "turn.done", status: "interrupted", message: null });
    await until(() => host.repo.agent(agentId)?.state === "interrupted");
    expect(host.repo.agent(agentId)?.permissionMode).toBe("read-only");
    await cmd("agent.send", { agentId, text: "Continue", mentions: [], mode: "queue" });
    const next = await adapter.waitForSend(2, 1);
    expect(session.closed).toBe(true);
    expect(next.options.permissionMode).toBe("read-only");
    next.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("syncs session.mode and session.model events onto the persisted Agent record while gating invalid modes", async () => {
    const adapter = createControlledAdapter("acp-demo", {
      ...fullCaps,
      permissionModes: ["read-only", "ask", "auto"],
    });
    const { host, cmd, workspaceId } = await setupHost([adapter]);

    const created = await cmd("agent.create", {
      workspaceId,
      parentId: null,
      executor: "acp-demo",
      model: "model-a",
      effort: "low",
      permissionMode: "ask",
      text: "Hello",
      mentions: [],
    });
    const agentId = created.result?.agentId ?? "";
    const session = await adapter.waitForSend(1, 1);

    // Unsupported mode ("full") must be ignored
    session.emit({ type: "session.mode", mode: "full" });
    // Supported mode ("auto") updates agent.permissionMode
    session.emit({ type: "session.mode", mode: "auto" });
    // session.model updates only defined fields (effort stays "low" when omitted)
    session.emit({ type: "session.model", model: "model-b", fast: true });
    session.emit({ type: "turn.done", status: "completed", message: null });

    await until(() => host.repo.agent(agentId)?.state === "idle");

    const updated = host.repo.agent(agentId);
    expect(updated).toMatchObject({
      permissionMode: "auto",
      model: "model-b",
      effort: "low",
      fast: true,
    });
  });

  it("routes background subagent permission.requested, question.requested, and request.cancelled after parent turn completes", async () => {
    const adapter = createControlledAdapter("claude", fullCaps);
    const { host, cmd, workspaceId } = await setupHost([adapter]);

    const created = await cmd("agent.create", {
      workspaceId,
      parentId: null,
      executor: "claude",
      model: null,
      effort: null,
      permissionMode: "ask",
      text: "Spawn background worker",
      mentions: [],
    });
    const parentId = created.result?.agentId ?? "";
    const session = await adapter.waitForSend(1, 1);

    session.emit({
      type: "subagent.started",
      subagentId: "bg-1",
      parentToolCallId: "tc-parent",
      title: "Background builder",
      background: true,
    });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(parentId)?.state === "idle");

    const child = host.repo.agents().find((a) => a.nativeSubagent?.nativeId === "bg-1");
    expect(child).toBeDefined();
    const childId = child?.id ?? "";

    // Background subagent starts an execute tool and requests permission AFTER parent turn ended
    session.emit({
      type: "tool.started",
      callId: "sub-call-1",
      toolKind: "execute",
      title: "rm -rf dist",
      input: { command: "rm -rf dist" },
      locations: [],
      subagentId: "bg-1",
    });
    session.emit({
      type: "permission.requested",
      requestId: "bg-perm-1",
      toolCallId: "sub-call-1",
      title: "Run shell command",
      detail: "rm -rf dist",
      options: [
        { id: "allow", label: "Allow once", kind: "allow_once" },
        { id: "deny", label: "Deny", kind: "reject_once" },
      ],
      subagentId: "bg-1",
    });

    await until(() =>
      host.runtime.items(childId).some((i) => i.kind === "permission_request" && i.requestId === "bg-perm-1"),
    );
    expect(host.repo.agent(childId)).toMatchObject({ state: "waiting", attention: "approval" });

    // User answers via the child Agent ID -> relays through parent session!
    await host.runtime.answer(childId, "bg-perm-1", { kind: "permission", optionId: "allow" });
    expect(session.answers).toEqual([{ requestId: "bg-perm-1", answer: { kind: "permission", optionId: "allow" } }]);
    expect(host.repo.agent(childId)).toMatchObject({ state: "running", attention: null });

    // Background subagent emits question.requested and then request.cancelled while parent turn is still null
    session.emit({
      type: "question.requested",
      requestId: "bg-q-1",
      questions: [
        {
          id: "q1",
          header: "Confirm",
          prompt: "Proceed with cleanup?",
          options: [{ label: "Yes", description: null }],
          multiSelect: false,
          allowOther: false,
        },
      ],
      subagentId: "bg-1",
    });
    await until(() => host.runtime.items(childId).some((i) => i.kind === "question" && i.requestId === "bg-q-1"));
    expect(host.repo.agent(childId)).toMatchObject({ state: "waiting", attention: "question" });

    session.emit({ type: "request.cancelled", requestId: "bg-q-1" });
    await until(() =>
      host.runtime
        .items(childId)
        .some((i) => i.kind === "question" && i.requestId === "bg-q-1" && i.status === "cancelled"),
    );
    expect(host.repo.agent(childId)).toMatchObject({ state: "running", attention: null });

    // Unknown subagentId after parent turn completed falls back onto parent's latest turn instead of dropping
    session.emit({
      type: "permission.requested",
      requestId: "bg-unknown-perm",
      toolCallId: null,
      title: "Fallback approval",
      detail: "echo hi",
      options: [{ id: "allow", label: "Allow once", kind: "allow_once" }],
      subagentId: "bg-unregistered",
    });
    await until(() =>
      host.runtime.items(parentId).some((i) => i.kind === "permission_request" && i.requestId === "bg-unknown-perm"),
    );
    await host.runtime.answer(parentId, "bg-unknown-perm", { kind: "permission", optionId: "allow" });
    expect(
      host.runtime
        .items(parentId)
        .some((i) => i.kind === "permission_request" && i.requestId === "bg-unknown-perm" && i.status === "answered"),
    ).toBe(true);
  });

  it("does not take ensureSession configureModel fast-path when sessionPermissionMode diverged, and records executor/model on startReview", async () => {
    const adapter = createControlledAdapter("codex", { ...fullCaps, review: true });
    let configureModelCalls = 0;
    const reviewCalls: ReviewTarget[] = [];
    const origStart = adapter.start.bind(adapter);
    const origResume = adapter.resume.bind(adapter);
    const wrapSession = async (p: ReturnType<typeof origStart>) => {
      const s = await p;
      s.configureModel = async () => {
        configureModelCalls += 1;
        return true;
      };
      s.review = async (target) => {
        reviewCalls.push(target);
      };
      return s;
    };
    adapter.start = (opts) => wrapSession(origStart(opts));
    adapter.resume = (ref, opts) => wrapSession(origResume(ref, opts));

    const { host, cmd, workspaceId } = await setupHost([adapter]);

    const created = await cmd("agent.create", {
      workspaceId,
      parentId: null,
      executor: "codex",
      model: "gpt-6-luna",
      effort: "medium",
      permissionMode: "ask",
      text: "Initial turn",
      mentions: [],
    });
    const agentId = created.result?.agentId ?? "";
    const s1 = await adapter.waitForSend(1, 1);
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(agentId)?.state === "idle");

    // Mutate persisted permissionMode directly (simulating out-of-band update where permissionModeDirty stays false)
    const curAgent = host.repo.agent(agentId);
    expect(curAgent).toBeDefined();
    if (curAgent) {
      host.repo.write(() => host.repo.saveAgent({ ...curAgent, permissionMode: "auto" }));
    }

    // Start native review: must record executor & model on Turn AND reopen session (NOT take configureModel fast-path!)
    const reviewTurn = host.runtime.startReview(agentId, { type: "uncommittedChanges" });
    expect(reviewTurn.executor).toBe("codex");
    expect(reviewTurn.model).toBe("gpt-6-luna");

    await until(() => reviewCalls.length === 1);
    expect(configureModelCalls).toBe(0);
    expect(adapter.sessions).toHaveLength(2);
    expect(adapter.sessions[1]?.options.permissionMode).toBe("auto");

    adapter.sessions[1]?.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(agentId)?.state === "idle");
  });

  it("honors probed mcpCapabilities.http === false in host.ts launch adoption", async () => {
    const noHttpAdapter = createControlledAdapter("custom-no-http", {
      ...fullCaps,
      mcpCapabilities: { http: false, sse: false },
    });
    const withHttpAdapter = createControlledAdapter("custom-with-http", {
      ...fullCaps,
      mcpCapabilities: { http: true, sse: true },
    });
    const { cmd, workspaceId } = await setupHost([noHttpAdapter, withHttpAdapter], {
      port: 4317,
      probeCapsById: {
        "custom-no-http": { ...fullCaps, mcpCapabilities: { http: false, sse: false } },
        "custom-with-http": { ...fullCaps, mcpCapabilities: { http: true, sse: true } },
      },
    });

    // Enable MCP router and add a shared stdio MCP server targeted at both executors
    await cmd("library.settings.update", {
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        mcpRouter: { ...DEFAULT_LIBRARY_SETTINGS.mcpRouter, enabled: true },
      },
    });
    await cmd("library.add", {
      resource: {
        kind: "mcp",
        name: "local-tools",
        server: {
          transport: "stdio",
          command: "node",
          args: ["-e", "process.exit(0)"],
          env: [],
        },
      },
      targets: [
        { executor: "custom-no-http", workspaceId },
        { executor: "custom-with-http", workspaceId },
      ],
    });

    await cmd("agent.create", {
      workspaceId,
      parentId: null,
      executor: "custom-no-http",
      model: null,
      effort: null,
      permissionMode: "ask",
      text: "Check MCP launch without HTTP",
      mentions: [],
    });
    const noHttpSession = await noHttpAdapter.waitForSend(1, 1);
    const noHttpServerNames = (noHttpSession.options.library?.servers ?? []).map((s) => s.name);
    // Because probed mcpCapabilities.http === false, HTTP router "ramulus" must NOT be injected; direct stdio server stays!
    expect(noHttpServerNames).not.toContain("ramulus");
    expect(noHttpServerNames).toContain("ramulus-local-tools");

    await cmd("agent.create", {
      workspaceId,
      parentId: null,
      executor: "custom-with-http",
      model: null,
      effort: null,
      permissionMode: "ask",
      text: "Check MCP launch with HTTP",
      mentions: [],
    });
    const withHttpSession = await withHttpAdapter.waitForSend(1, 1);
    const withHttpServerNames = (withHttpSession.options.library?.servers ?? []).map((s) => s.name);
    // Control check: executor with probed mcpCapabilities.http === true DOES receive the HTTP router!
    expect(withHttpServerNames).toContain("ramulus");
    expect(withHttpServerNames).not.toContain("ramulus-local-tools");
  });

  it("propagates remembered fast mode across executor switch in execution-defaults and derives instructionDelivery from skillInjectionMode", () => {
    const codexModels: ModelOption[] = [
      {
        id: "gpt-6.2-sol",
        label: "Sol",
        efforts: ["medium", "high"],
        defaultEffort: "high",
        supportsFast: true,
        isDefault: true,
      },
      {
        id: "gpt-6-luna",
        label: "Luna",
        efforts: ["medium"],
        defaultEffort: "medium",
        supportsFast: false,
        isDefault: false,
      },
    ];
    const claudeModels: ModelOption[] = [
      { id: "claude-opus-4-6", label: "Opus", efforts: ["high"], defaultEffort: "high", isDefault: true },
    ];
    const entries: ExecutorInfo[] = [
      {
        id: "codex",
        name: "Codex",
        kind: "external",
        protocol: "Mock",
        readiness: {
          status: "ready",
          version: "1",
          binary: "/bin/codex",
          message: null,
          loginCommand: null,
          models: codexModels,
        },
        capabilities: { ...fullCaps, modelCatalog: true, fastTier: true },
      },
      {
        id: "claude",
        name: "Claude",
        kind: "external",
        protocol: "Mock",
        readiness: {
          status: "ready",
          version: "1",
          binary: "/bin/claude",
          message: null,
          loginCommand: null,
          models: claudeModels,
        },
        capabilities: { ...fullCaps, modelCatalog: true, fastTier: false },
      },
    ];
    const map = new Map(entries.map((e) => [e.id, e]));
    const fakeExecs = { info: (id: string) => map.get(id), list: () => entries } as unknown as Executors;

    const switched = resolveExecutionWithRouting({
      parent: {
        executor: "claude",
        model: "claude-opus-4-6",
        effort: "high",
        fast: undefined,
        authBindingOverride: undefined,
        profile: "lead",
      },
      requestedExecutor: "codex",
      workspaceId: "w-1",
      composerMemory: {
        memoryMode: "workspace",
        byWorkspace: { "w-1": { byExecutor: { codex: { model: "gpt-6.2-sol", effort: "high", fast: true } } } },
      },
      executors: fakeExecs,
    });
    expect(switched).toMatchObject({ executor: "codex", model: "gpt-6.2-sol", effort: "high", fast: true });

    // Switching onto a model that explicitly sets supportsFast: false drops remembered fast
    const nonFastModel = resolveExecutionWithRouting({
      parent: {
        executor: "claude",
        model: "claude-opus-4-6",
        effort: "high",
        fast: undefined,
        authBindingOverride: undefined,
        profile: "lead",
      },
      requestedExecutor: "codex",
      requestedModel: "gpt-6-luna",
      workspaceId: "w-1",
      composerMemory: {
        memoryMode: "workspace",
        byWorkspace: { "w-1": { byExecutor: { codex: { model: "gpt-6.2-sol", effort: "high", fast: true } } } },
      },
      executors: fakeExecs,
    });
    expect(nonFastModel.fast).toBeUndefined();

    // instructionDelivery derives from capabilities.skillInjectionMode first, falling back to executor ID only when absent
    expect(resolveInstructionDelivery("custom-x", { skillInjectionMode: "builtin" })).toBe("builtin_system_prompt");
    expect(resolveInstructionDelivery("custom-x", { skillInjectionMode: "native-root" })).toBe("native_system_append");
    expect(resolveInstructionDelivery("custom-x", { skillInjectionMode: "native-flag" })).toBe("native_system_append");
    expect(resolveInstructionDelivery("custom-x", { skillInjectionMode: "native-config" })).toBe("native_config");
    expect(resolveInstructionDelivery("custom-x", { skillInjectionMode: "isolated-home" })).toBe("native_config");
    expect(resolveInstructionDelivery("custom-x", { skillInjectionMode: "acp-meta" })).toBe("acp_meta");
    expect(resolveInstructionDelivery("custom-x", { skillInjectionMode: "prompt-fallback" })).toBe("prompt_fallback");
    expect(resolveInstructionDelivery("custom-x", { skillInjectionMode: "env-only" })).toBe("prompt_fallback");
    expect(resolveInstructionDelivery("codex", undefined)).toBe("native_system_append");
    expect(resolveInstructionDelivery("agy", undefined)).toBe("acp_meta");
  });

  it("companion dispatcher uses probed dynamic resume capability, passes explicit fast: false, and forwards writableRoots for linked Git worktree delegations", async () => {
    // Adapter events arrive before the dispatcher commits the turn and releases its slot.
    // Wait for both before restarting the Host or tearing down its database.
    const waitForCompletion = (host: ReturnType<typeof createHost>, turnId: string) =>
      until(
        () =>
          host.repo.companionTurn(turnId)?.status === "completed" &&
          host.companion.dispatcher.getCapacityCounts().active === 0,
      );

    // Phase 1: run a main companion turn to persist nativeRef + nativeSessionConfigHash
    const adapter1 = createControlledAdapter("codex", { ...fullCaps, resume: true });
    const dir = mkdtempSync(join(tmpdir(), "ramulus-companion-wiring-"));
    const config: HostConfig = {
      home: dir,
      dataDir: join(dir, "host"),
      personalDir: join(dir, "personal"),
      companionsDir: join(dir, "companions"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "CompanionWiringHost",
    };
    const host1 = createHost(config, {
      adapters: [adapter1],
      probeOnStart: false,
      runtime: { flushMs: 5, deltaCoalesceMs: 5, stopTimeoutMs: 50 },
    });
    await host1.executors.refresh();
    const primaryCompanionId = host1.snapshot().primaryCompanionId ?? "";
    expect(primaryCompanionId).toBeTruthy();

    const { turnId: turn1 } = host1.companion.dispatcher.enqueueMainTurn({
      companionId: primaryCompanionId,
      priority: "P0",
      sourceKind: "chat",
      promptText: "First companion message",
      untrustedSource: false,
      grantCap: "standard",
    });
    const s1 = await adapter1.waitForSend(1, 1);
    expect(s1.options.fast).toBe(false);
    s1.emit({ type: "text.done", key: "m1", text: "Hi!" });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitForCompletion(host1, turn1);
    await until(
      () =>
        host1.repo.companion(primaryCompanionId)?.nativeRef != null &&
        host1.repo.companion(primaryCompanionId)?.nativeSessionConfigHash != null,
    );
    await host1.close();

    // Phase 2: reopen Host with static adapter.capabilities().resume === true,
    // BUT dynamic probed capabilities override resume: false!
    const adapter2 = createControlledAdapter("codex", { ...fullCaps, resume: true });
    let resumeCalls = 0;
    const origResume = adapter2.resume.bind(adapter2);
    adapter2.resume = (ref, opts) => {
      resumeCalls += 1;
      return origResume(ref, opts);
    };
    const baseProbe2 = adapter2.probe.bind(adapter2);
    adapter2.probe = async (...args) => ({
      ...(await baseProbe2(...args)),
      capabilities: { ...fullCaps, resume: false },
    });
    const host2 = createHost(config, {
      adapters: [adapter2],
      probeOnStart: false,
      runtime: { flushMs: 5, deltaCoalesceMs: 5, stopTimeoutMs: 50 },
    });
    cleanups.push(async () => {
      await host2.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await host2.executors.refresh();

    // Main turn must respect probed resume: false (never calling adapter.resume even with matching configHash)
    const { turnId: turn2 } = host2.companion.dispatcher.enqueueMainTurn({
      companionId: primaryCompanionId,
      priority: "P0",
      sourceKind: "chat",
      promptText: "Second companion message after restart",
      untrustedSource: false,
      grantCap: "standard",
    });
    const s2 = await adapter2.waitForSend(1, 1);
    expect(resumeCalls).toBe(0);
    expect(s2.resumedFrom).toBeNull();
    expect(s2.options.fast).toBe(false);
    s2.emit({ type: "text.done", key: "m2", text: "Fresh session!" });
    s2.emit({ type: "turn.done", status: "completed", message: null });
    await waitForCompletion(host2, turn2);

    // Phase 3: delegationDir pointing to a linked Git worktree must pass writableRoots: [gitCommonDir]
    const gitPrimary = join(dir, "git-primary");
    const gitWt = join(dir, "git-wt");
    mkdirSync(gitPrimary, { recursive: true });
    git(gitPrimary, ["init", "-b", "main"]);
    git(gitPrimary, ["config", "user.name", "Ramulus Test"]);
    git(gitPrimary, ["config", "user.email", "test@ramulus.local"]);
    git(gitPrimary, ["config", "commit.gpgsign", "false"]);
    writeFileSync(join(gitPrimary, "file.txt"), "hello\n", "utf8");
    git(gitPrimary, ["add", "."]);
    git(gitPrimary, ["commit", "-m", "init"]);
    git(gitPrimary, ["worktree", "add", "-b", "feat/companion-wt", gitWt]);
    const expectedCommonDir = realpathSync(join(gitPrimary, ".git"));

    const { turnId: turn3 } = host2.companion.dispatcher.enqueueDelegateTurn({
      companionId: primaryCompanionId,
      delegationId: "del-wt-1",
      promptText: "Inspect linked worktree",
      delegationDir: gitWt,
    });

    const s3 = await adapter2.waitForSend(2, 1);
    expect(s3.options.cwd).toBe(gitWt);
    expect(s3.options.fast).toBe(false);
    expect(s3.options.writableRoots).toEqual([expectedCommonDir]);
    s3.emit({ type: "text.done", key: "m3", text: "Delegation done." });
    s3.emit({ type: "turn.done", status: "completed", message: null });
    await waitForCompletion(host2, turn3);
  });
});
