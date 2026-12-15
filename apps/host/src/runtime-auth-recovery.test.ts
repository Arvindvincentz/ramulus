import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentAdapter,
  type AgentEvent,
  AgentFailure,
  type AgentSession,
  type ExecutorId,
  type NativeRef,
  type Readiness,
  type StartOptions,
  type TurnInput,
} from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { shouldRecycleSessionOnError } from "./application/agents/auth-fingerprint.ts";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";

type TestHost = ReturnType<typeof createHost>;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    await fn?.();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitUntil(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

interface ControlledSessionHandle {
  ref: NativeRef;
  kind: "start" | "resume";
  closed: boolean;
  sentTexts: string[];
}

function createScriptedAdapter(
  id: ExecutorId,
  script: (ctx: {
    sessionIndex: number;
    kind: "start" | "resume";
    resumeRef: NativeRef | null;
    sendIndex: number;
    input: TurnInput;
    emit: (ev: AgentEvent) => void;
    endStream: () => void;
  }) => Promise<void> | void,
  options?: {
    onStart?: (opts: StartOptions) => Promise<void> | void;
    onResume?: (ref: NativeRef, opts: StartOptions) => void;
  },
): { adapter: AgentAdapter; sessions: ControlledSessionHandle[] } {
  const sessions: ControlledSessionHandle[] = [];
  let counter = 0;

  const openSession = (kind: "start" | "resume", resumeRef: NativeRef | null): AgentSession => {
    const sessionIndex = counter++;
    const ref: NativeRef = resumeRef ?? { executor: id, nativeId: `${id}-sess-${sessionIndex + 1}` };
    const handle: ControlledSessionHandle = { ref, kind, closed: false, sentTexts: [] };
    sessions.push(handle);

    const queue: AgentEvent[] = [];
    let ended = false;
    let wake: (() => void) | null = null;
    const emit = (ev: AgentEvent) => {
      if (ended) return;
      queue.push(ev);
      wake?.();
      wake = null;
    };
    const endStream = () => {
      if (ended) return;
      ended = true;
      wake?.();
      wake = null;
    };

    let sendCount = 0;
    return {
      executor: id,
      nativeRef: () => ref,
      send: async (input: TurnInput) => {
        const sendIndex = sendCount++;
        handle.sentTexts.push(input.text);
        await script({ sessionIndex, kind, resumeRef, sendIndex, input, emit, endStream });
      },
      answer: async () => {},
      cancel: async () => {},
      close: async () => {
        handle.closed = true;
        endStream();
      },
      async *events() {
        while (true) {
          while (queue.length > 0) {
            yield queue.shift() as AgentEvent;
          }
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    };
  };

  const readiness: Readiness = {
    status: "ready",
    version: "1.0.0",
    binary: `/mock/${id}`,
    message: null,
    loginCommand: null,
    models: [{ id: "m-1", label: "Model 1", efforts: [], defaultEffort: null, isDefault: true }],
  };

  const adapter: AgentAdapter = {
    id,
    name: id,
    protocol: "mock",
    capabilities: () => ({
      permissionRequests: false,
      permissionModes: ["read-only", "ask", "auto", "full"],
      questions: false,
      plans: false,
      cancel: true,
      steer: false,
      resume: true,
      fork: false,
      modelCatalog: false,
      subagents: false,
      imageInput: false,
      fileAttachment: false,
    }),
    probe: async () => readiness,
    start: async (opts) => {
      await options?.onStart?.(opts);
      return openSession("start", null);
    },
    resume: async (ref, opts) => {
      options?.onResume?.(ref, opts);
      return openSession("resume", ref);
    },
  };

  return { adapter, sessions };
}

async function bootHost(adapters: AgentAdapter[], env?: NodeJS.ProcessEnv): Promise<{ host: TestHost; wsId: string }> {
  const home = makeTempDir("ramulus-auth-rec-home-");
  const cfg: HostConfig = {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Auth recovery fixture",
  };
  const host = createHost(cfg, {
    adapters,
    probeOnStart: false,
    ...(env ? { env } : {}),
  });
  cleanups.push(async () => {
    if (host.repo.db.open) await host.close();
  });
  await host.executors.refresh();
  const ws = host.repo.workspaces().find((w) => w.role === "home");
  if (!ws) throw new Error("Missing personal Workspace");
  return { host, wsId: ws.id };
}

async function createAgentWithTurn(
  host: TestHost,
  wsId: string,
  executor: ExecutorId,
  text: string,
): Promise<{ agentId: string; turnId: string }> {
  const receipt = await executeCommand(host, {
    type: "agent.create",
    commandId: `cmd-${Math.random().toString(36).slice(2, 10)}`,
    workspaceId: wsId,
    executor,
    model: "m-1",
    effort: null,
    permissionMode: "auto",
    parentId: null,
    text,
    mentions: [],
  });
  const agentId = receipt.result?.agentId;
  const turnId = receipt.result?.turnId;
  if (!agentId || !turnId) throw new Error(`Failed to admit agent: ${JSON.stringify(receipt)}`);
  return { agentId, turnId };
}

async function sendTurn(host: TestHost, agentId: string, text: string): Promise<string> {
  const receipt = await executeCommand(host, {
    type: "agent.send",
    commandId: `cmd-${Math.random().toString(36).slice(2, 10)}`,
    agentId,
    text,
    mentions: [],
    mode: "queue",
  });
  const turnId = receipt.result?.turnId;
  if (!turnId) throw new Error(`Failed to admit turn: ${JSON.stringify(receipt)}`);
  return turnId;
}

describe("AgentRuntime auth recycling and cross-account recovery", () => {
  it("recycles sessions on model_unavailable", () => {
    expect(shouldRecycleSessionOnError("model_unavailable")).toBe(true);
  });

  it.each(["error", "turn.done", "throw"])("resumes after model_unavailable on a warm session via %s", async (path) => {
    const message = "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found";
    const { adapter, sessions } = createScriptedAdapter("agy", ({ sendIndex, emit }) => {
      if (sendIndex === 1) {
        if (path === "throw") throw new AgentFailure("model_unavailable", message);
        if (path === "error") emit({ type: "error", code: "model_unavailable", message, retryable: false });
        else emit({ type: "turn.done", status: "failed", message });
        return;
      }
      emit({ type: "text.done", key: "reply", text: "ok" });
      emit({ type: "turn.done", status: "completed", message: null });
    });

    const { host, wsId } = await bootHost([adapter]);
    const { agentId, turnId } = await createAgentWithTurn(host, wsId, "agy", "hello");
    await waitUntil(() => host.repo.turn(turnId)?.status === "completed");
    const ref = host.repo.agent(agentId)?.nativeRef;
    expect(ref?.nativeId).toBe("agy-sess-1");

    const failed = await sendTurn(host, agentId, "next");
    await waitUntil(() => host.repo.turn(failed)?.status === "failed");
    expect(sessions).toMatchObject([{ closed: true, sentTexts: ["hello", "next"] }]);
    expect(host.repo.agent(agentId)?.nativeRef).toEqual(ref);
    expect(host.repo.items(agentId).filter((item) => item.kind === "error")).toMatchObject([
      { code: "model_unavailable", message, recoveryAction: "switch_model" },
    ]);

    const retry = await sendTurn(host, agentId, "continue");
    await waitUntil(() => host.repo.turn(retry)?.status === "completed");
    expect(sessions).toHaveLength(2);
    // A rejected send also carries the interrupted input into the resumed turn.
    const retryText = path === "throw" ? expect.stringMatching(/next[\s\S]*continue$/) : "continue";
    expect(sessions[1]).toMatchObject({ kind: "resume", ref, sentTexts: [retryText] });
  });

  it("immediately recycles the live session on rate_limited errors and turn.done 429 failures", async () => {
    let phase = 0;
    const { adapter, sessions } = createScriptedAdapter("codex", ({ emit }) => {
      phase++;
      if (phase === 1) {
        emit({ type: "text.done", key: "t1", text: "ok 1" });
        emit({ type: "turn.done", status: "completed", message: null });
      } else if (phase === 2) {
        emit({ type: "error", code: "rate_limited", message: "HTTP 429 rate limit exceeded", retryable: true });
      } else if (phase === 3) {
        emit({ type: "text.done", key: "t3", text: "ok after rate_limited recycle" });
        emit({ type: "turn.done", status: "completed", message: null });
      } else if (phase === 4) {
        emit({ type: "turn.done", status: "failed", message: "HTTP 429 Too Many Requests: quota exceeded" });
      } else {
        emit({ type: "text.done", key: "t5", text: "ok after turn.done 429 recycle" });
        emit({ type: "turn.done", status: "completed", message: null });
      }
    });

    const { host, wsId } = await bootHost([adapter]);
    const { agentId, turnId: t1Id } = await createAgentWithTurn(host, wsId, "codex", "turn 1");
    await waitUntil(() => host.repo.turn(t1Id)?.status === "completed");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.closed).toBe(false);

    // Turn 2 fails with rate_limited error event -> session 1 must be closed immediately!
    const t2Id = await sendTurn(host, agentId, "turn 2");
    await waitUntil(() => host.repo.turn(t2Id)?.status === "failed");
    await waitUntil(() => sessions[0]?.closed === true);
    expect(sessions[0]?.closed).toBe(true);

    // Turn 3 opens a fresh process (session 2) and succeeds.
    const t3Id = await sendTurn(host, agentId, "turn 3");
    await waitUntil(() => host.repo.turn(t3Id)?.status === "completed");
    expect(sessions).toHaveLength(2);
    expect(sessions[1]?.closed).toBe(false);

    // Turn 4 fails via turn.done status=failed with 429 text -> session 2 must also be closed!
    const t4Id = await sendTurn(host, agentId, "turn 4");
    await waitUntil(() => host.repo.turn(t4Id)?.status === "failed");
    await waitUntil(() => sessions[1]?.closed === true);
    expect(sessions[1]?.closed).toBe(true);

    // Turn 5 spawns session 3 and completes cleanly.
    const t5Id = await sendTurn(host, agentId, "turn 5");
    await waitUntil(() => host.repo.turn(t5Id)?.status === "completed");
    expect(sessions).toHaveLength(3);
  });

  it("detects external native auth file modifications and recycles a warm idle session before the next turn", async () => {
    const codexHome = makeTempDir("ramulus-codex-home-");
    const authFile = join(codexHome, "auth.json");
    writeFileSync(authFile, JSON.stringify({ account: "acct-A" }), "utf8");

    const { adapter, sessions } = createScriptedAdapter("codex", ({ emit, sessionIndex }) => {
      emit({ type: "text.done", key: `k-${sessionIndex}`, text: `reply from session ${sessionIndex + 1}` });
      emit({ type: "turn.done", status: "completed", message: null });
    });

    const { host, wsId } = await bootHost([adapter], { ...process.env, CODEX_HOME: codexHome });
    const { agentId, turnId: t1Id } = await createAgentWithTurn(host, wsId, "codex", "hello on A");
    await waitUntil(() => host.repo.turn(t1Id)?.status === "completed");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.closed).toBe(false);

    // Same auth file -> warm session 1 is reused!
    const t2Id = await sendTurn(host, agentId, "second turn on A");
    await waitUntil(() => host.repo.turn(t2Id)?.status === "completed");
    expect(sessions).toHaveLength(1);

    // External tool swaps `~/.codex/auth.json` to Account B (new size + bumped mtime).
    writeFileSync(authFile, JSON.stringify({ account: "acct-B-switched-externally", token: "tok-b" }), "utf8");
    const future = new Date(Date.now() + 5_000);
    utimesSync(authFile, future, future);

    // Next turn detects fingerprint change, recycles stale session 1, and spawns session 2!
    const t3Id = await sendTurn(host, agentId, "continue on B");
    await waitUntil(() => host.repo.turn(t3Id)?.status === "completed");
    expect(sessions[0]?.closed).toBe(true);
    expect(sessions).toHaveLength(2);
  });

  it("recycles idle sessions selectively on invalidateIdleSessionsForExecutor and globally on invalidateAllIdleSessions", async () => {
    const codex = createScriptedAdapter("codex", ({ emit }) => {
      emit({ type: "text.done", key: "k", text: "ok" });
      emit({ type: "turn.done", status: "completed", message: null });
    });
    const claude = createScriptedAdapter("claude", ({ emit }) => {
      emit({ type: "text.done", key: "k", text: "ok" });
      emit({ type: "turn.done", status: "completed", message: null });
    });

    const { host, wsId } = await bootHost([codex.adapter, claude.adapter]);
    const c1 = await createAgentWithTurn(host, wsId, "codex", "hi codex");
    const c2 = await createAgentWithTurn(host, wsId, "claude", "hi claude");
    await waitUntil(
      () => host.repo.turn(c1.turnId)?.status === "completed" && host.repo.turn(c2.turnId)?.status === "completed",
    );
    expect(codex.sessions[0]?.closed).toBe(false);
    expect(claude.sessions[0]?.closed).toBe(false);

    host.runtime.invalidateIdleSessionsForExecutor("codex");
    await waitUntil(() => codex.sessions[0]?.closed === true);
    expect(claude.sessions[0]?.closed).toBe(false);

    host.runtime.invalidateAllIdleSessions();
    await waitUntil(() => claude.sessions[0]?.closed === true);
  });

  it("seamlessly falls back once to a fresh native session with carried context when resuming an old account's thread fails with zero side effects", async () => {
    const codexHome = makeTempDir("ramulus-codex-fallback-");
    const authFile = join(codexHome, "auth.json");
    writeFileSync(authFile, JSON.stringify({ account: "acct-A" }), "utf8");

    const { adapter, sessions } = createScriptedAdapter("codex", ({ kind, emit }) => {
      if (kind === "start" && sessions.length === 1) {
        emit({ type: "text.done", key: "t1", text: "Initial reply on Account A" });
        emit({ type: "turn.done", status: "completed", message: null });
        return;
      }
      if (kind === "resume") {
        // Resuming Account A's thread under Account B fails before any side effects (e.g. invalid thinking signature / 429 on old thread).
        emit({
          type: "error",
          code: "invalid_request",
          message: "Invalid signature in thinking block from previous account session",
          retryable: false,
        });
        return;
      }
      // Speculative fresh session under Account B succeeds!
      emit({ type: "text.done", key: "t2-fresh", text: "Continued seamlessly on Account B" });
      emit({ type: "turn.done", status: "completed", message: null });
    });

    const { host, wsId } = await bootHost([adapter], { ...process.env, CODEX_HOME: codexHome });
    const { agentId, turnId: t1Id } = await createAgentWithTurn(host, wsId, "codex", "Remember secret code 42");
    await waitUntil(() => host.repo.turn(t1Id)?.status === "completed");
    const oldRef = host.repo.agent(agentId)?.nativeRef;
    expect(oldRef?.nativeId).toBe("codex-sess-1");

    // External account switch modifies auth.json
    writeFileSync(authFile, JSON.stringify({ account: "acct-B", token: "tok-b" }), "utf8");
    const future = new Date(Date.now() + 5_000);
    utimesSync(authFile, future, future);

    // Send next turn in the SAME conversation tab -> resume fails with zero side effects -> auto-recovers in fresh session with carried context!
    const t2Id = await sendTurn(host, agentId, "What was the code?");
    await waitUntil(() => host.repo.turn(t2Id)?.status === "completed");

    expect(sessions).toHaveLength(3);
    expect(sessions[1]?.kind).toBe("resume");
    expect(sessions[2]?.kind).toBe("start");
    expect(sessions[2]?.sentTexts[0]).toContain("Remember secret code 42");
    expect(sessions[2]?.sentTexts[0]).toContain("What was the code?");

    const updatedAgent = host.repo.agent(agentId);
    expect(updatedAgent?.nativeRef?.nativeId).toBe("codex-sess-3");
    const items = host.repo.items(agentId);
    expect(items.some((i) => i.kind === "carried_context" && i.deliveryStatus === "injected")).toBe(true);
    expect(items.some((i) => i.kind === "agent_message" && i.text.includes("Continued seamlessly on Account B"))).toBe(
      true,
    );
    // No error card emitted because recovery succeeded transparently!
    expect(items.filter((i) => i.kind === "error")).toHaveLength(0);
  });

  it("preserves original nativeRef untouched when speculative fresh fallback also hits rate_limited", async () => {
    let callCount = 0;
    const { adapter, sessions } = createScriptedAdapter("codex", ({ emit }) => {
      callCount++;
      if (callCount === 1) {
        emit({ type: "text.done", key: "t1", text: "First turn ok" });
        emit({ type: "turn.done", status: "completed", message: null });
        return;
      }
      // Every subsequent attempt still hits rate_limited (user didn't actually switch accounts yet).
      emit({ type: "error", code: "rate_limited", message: "HTTP 429 still rate limited", retryable: true });
    });

    const { host, wsId } = await bootHost([adapter]);
    const { agentId, turnId: t1Id } = await createAgentWithTurn(host, wsId, "codex", "hello");
    await waitUntil(() => host.repo.turn(t1Id)?.status === "completed");
    expect(host.repo.agent(agentId)?.nativeRef?.nativeId).toBe("codex-sess-1");

    // Turn 2: first rate limit (no speculative fallback on first failure)
    const t2Id = await sendTurn(host, agentId, "second");
    await waitUntil(() => host.repo.turn(t2Id)?.status === "failed");

    // Turn 3: retry without actually switching accounts -> resume fails, speculative fresh ALSO hits 429.
    const t3Id = await sendTurn(host, agentId, "third");
    await waitUntil(() => host.repo.turn(t3Id)?.status === "failed");

    // Original nativeRef MUST remain intact and no bogus carried_context should be persisted!
    expect(host.repo.agent(agentId)?.nativeRef?.nativeId).toBe("codex-sess-1");
    expect(host.repo.items(agentId).some((i) => i.kind === "carried_context")).toBe(false);
    expect(sessions.length).toBeGreaterThanOrEqual(3);
  });

  it("also handles adapter.resume() throwing auth_required after account switch via speculative fresh session", async () => {
    const codexHome = makeTempDir("ramulus-codex-resume-throw-");
    const authFile = join(codexHome, "auth.json");
    writeFileSync(authFile, JSON.stringify({ account: "acct-A" }), "utf8");

    const { adapter, sessions } = createScriptedAdapter(
      "codex",
      ({ emit, sessionIndex }) => {
        emit({ type: "text.done", key: `k-${sessionIndex}`, text: `ok-${sessionIndex + 1}` });
        emit({ type: "turn.done", status: "completed", message: null });
      },
      {
        onResume: () => {
          throw new AgentFailure("auth_required", "Thread belongs to a different organization");
        },
      },
    );

    const { host, wsId } = await bootHost([adapter], { ...process.env, CODEX_HOME: codexHome });
    const { agentId, turnId: t1Id } = await createAgentWithTurn(host, wsId, "codex", "initial task");
    await waitUntil(() => host.repo.turn(t1Id)?.status === "completed");
    expect(host.repo.agent(agentId)?.nativeRef?.nativeId).toBe("codex-sess-1");

    // Switch account externally
    writeFileSync(authFile, JSON.stringify({ account: "acct-B-org2" }), "utf8");
    const future = new Date(Date.now() + 5_000);
    utimesSync(authFile, future, future);

    const t2Id = await sendTurn(host, agentId, "next step");
    await waitUntil(() => host.repo.turn(t2Id)?.status === "completed");
    expect(sessions).toHaveLength(2);
    expect(sessions[1]?.kind).toBe("start");
    expect(sessions[1]?.sentTexts[0]).toContain("initial task");
    expect(host.repo.agent(agentId)?.nativeRef?.nativeId).toBe("codex-sess-2");
  });

  it("does not trigger a spurious close+resume before Turn 1 when adapter.start() writes its own config.toml", async () => {
    const codexHome = makeTempDir("ramulus-codex-startup-write-");
    const configFile = join(codexHome, "config.toml");
    writeFileSync(configFile, 'model = "gpt-5"\n', "utf8");

    let resumeCalled = false;
    const { adapter, sessions } = createScriptedAdapter(
      "codex",
      ({ emit, sessionIndex }) => {
        emit({ type: "text.done", key: `k-${sessionIndex}`, text: "first turn succeeded" });
        emit({ type: "turn.done", status: "completed", message: null });
      },
      {
        onResume: () => {
          resumeCalled = true;
          throw new AgentFailure("session_expired", "no rollout found for thread id");
        },
      },
    );
    const origStart = adapter.start.bind(adapter);
    adapter.start = async (opts) => {
      const session = await origStart(opts);
      // Simulate `codex app-server` recording the new workspace project trust in config.toml during thread/start.
      writeFileSync(configFile, `model = "gpt-5"\n[projects."${opts.cwd}"]\ntrust_level = "trusted"\n`, "utf8");
      const bumped = new Date(Date.now() + 2_000);
      utimesSync(configFile, bumped, bumped);
      return session;
    };

    const { host, wsId } = await bootHost([adapter], { ...process.env, CODEX_HOME: codexHome });
    const { turnId } = await createAgentWithTurn(host, wsId, "codex", "first turn in fresh workspace");
    await waitUntil(() => host.repo.turn(turnId)?.status === "completed");
    expect(resumeCalled).toBe(false);
    expect(sessions).toHaveLength(1);
  });

  it("falls back losslessly to start() when resuming an undelivered turn-1 empty thread fails with session_expired", async () => {
    let startCalls = 0;
    let resumeCalls = 0;
    let triggerEpochBump: (() => void) | null = null;
    const { adapter, sessions } = createScriptedAdapter(
      "codex",
      ({ emit, sessionIndex }) => {
        emit({ type: "text.done", key: `k-${sessionIndex}`, text: `ok-${sessionIndex + 1}` });
        emit({ type: "turn.done", status: "completed", message: null });
      },
      {
        onStart: () => {
          startCalls += 1;
          // Simulate a legitimate Host auth epoch invalidation racing while turn-1 start() is in flight.
          if (startCalls === 1) {
            triggerEpochBump?.();
          }
        },
        onResume: (ref) => {
          resumeCalls += 1;
          throw new AgentFailure(
            "session_expired",
            `Codex could not find native thread ${ref.nativeId}: no rollout found for thread id ${ref.nativeId}`,
          );
        },
      },
    );

    const { host, wsId } = await bootHost([adapter]);
    triggerEpochBump = () => host.runtime.invalidateIdleSessionsForExecutor("codex");

    const { agentId, turnId: t1Id } = await createAgentWithTurn(host, wsId, "codex", "first turn");
    await waitUntil(() => host.repo.turn(t1Id)?.status === "completed");

    expect(resumeCalls).toBe(1);
    expect(startCalls).toBe(2);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]?.closed).toBe(true);
    expect(sessions[0]?.sentTexts).toEqual([]);
    expect(sessions[1]?.kind).toBe("start");
    expect(sessions[1]?.sentTexts).toEqual(["first turn"]);
    expect(host.repo.agent(agentId)?.nativeRef?.nativeId).toBe("codex-sess-2");
    expect(
      host.repo.agent(agentId)?.nativeSessions?.find((s) => s.nativeId === "codex-sess-1")?.resumable ?? false,
    ).toBe(false);
    expect(host.repo.items(agentId).some((i) => i.kind === "carried_context")).toBe(false);
  });
});
