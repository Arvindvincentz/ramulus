#!/usr/bin/env node
// Fake `pi --mode rpc`: RpcCommand/RpcResponse, session events and extension UI requests of Pi 1.6.0.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log, onFrames, send } from "./lib.mjs";

const args = process.argv.slice(2);
if (process.env.FAKE_PI_LOG_PROXY === "1") {
  log({ exclusions: [process.env.NO_PROXY, process.env.no_proxy], probe: args.includes("--no-session") });
}
const piStateFile = process.env.FAKE_PI_AUTH_STATE_FILE || null;
const readPiState = () => {
  if (!piStateFile || !existsSync(piStateFile)) return null;
  try {
    return JSON.parse(readFileSync(piStateFile, "utf8"));
  } catch {
    return null;
  }
};
const writePiState = (next) => {
  if (piStateFile) writeFileSync(piStateFile, JSON.stringify(next), "utf8");
};

if (args[0] === "auth" && args[1] === "check") {
  if (process.env.FAKE_PI_AUTH_FAILURE) process.exit(3);
  const pIdx = args.indexOf("--provider");
  const prov = pIdx >= 0 ? args[pIdx + 1] : null;
  const st = readPiState();
  if (st && prov) {
    const entry = st.providers?.[prov];
    if (entry === "__provider_not_found__") {
      process.stdout.write(`${JSON.stringify({ ok: false, reason: "provider_not_found" })}\n`);
      process.exit(1);
    }
    const ok = Boolean(entry);
    process.stdout.write(ok ? JSON.stringify({ authType: entry }) : "not_ready\n");
    process.exit(ok ? 0 : 1);
  }
  process.stdout.write(process.env.FAKE_LOGGED_OUT ? "not_ready\n" : "ready\n");
  process.exit(process.env.FAKE_LOGGED_OUT ? 1 : 0);
}
if (args[0] === "auth" && args[1] === "login") {
  log({ cmd: "pi-auth-login", argv: args });
  const prov = args[2] && !args[2].startsWith("-") ? args[2] : null;
  if (!prov) {
    process.stderr.write("Usage: pi auth login <provider> [--no-browser]\n");
    process.exit(2);
  }
  if (args.includes("--no-browser")) {
    process.stdout.write(`Visit https://auth.pi.example/device and enter code PIDE-4421\n`);
  }
  const st = readPiState() ?? { providers: {} };
  st.providers[prov] = "oauth";
  writePiState(st);
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "logout") {
  log({ cmd: "pi-auth-logout", argv: args });
  const prov = args[2];
  if (!prov) {
    process.stderr.write("Usage: pi auth logout <provider>\n");
    process.exit(2);
  }
  const st = readPiState() ?? { providers: {} };
  delete st.providers[prov];
  writePiState(st);
  process.exit(0);
}
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const resume = flag("--session");
if (resume === "missing") {
  process.stderr.write(`No session found matching 'missing'\n`);
  process.exit(1);
}
let sessionId = resume ?? "pi-sess-1";
const sessionFile = process.env.FAKE_PI_DELAYED_SESSION ? join(process.env.HOME, `${sessionId}.jsonl`) : null;
let sessionName = process.env.FAKE_PI_SESSION_NAME || undefined;
const forkMessages = [];
const goalExtension = process.env.FAKE_PI_GOAL;
const entries = [];
const appendGoal = (goal) => {
  entries.push({
    id: `s${entries.length}`,
    parentId: entries.at(-1)?.id ?? null,
    type: "custom",
    customType: "goal-state",
    data: { goal },
  });
  send({ type: "extension_ui_request", method: "setStatus", statusKey: "goal", statusText: "opaque" });
};
let entryN = 0;
let model = { id: "m1", provider: "prov", name: "M1", reasoning: true, contextWindow: 128000 };
let thinkingLevel = process.env.FAKE_PI_THINKING_LEVEL || "medium";
if (process.env.FAKE_PI_THINKING_MAP) model.thinkingLevelMap = JSON.parse(process.env.FAKE_PI_THINKING_MAP);
const uiWaiting = new Map();
let streaming = false;
let abortId = null;
let queuedPrompt = null;
let followUpBusyRemaining = Math.max(0, Number(process.env.FAKE_PI_BUSY_FOLLOW_UP_COUNT ?? 0) || 0);

const respond = (id, command, data) =>
  send({ id, type: "response", command, success: true, ...(data === undefined ? {} : { data }) });
const fail = (id, command, error) => send({ id, type: "response", command, success: false, error });
const assistant = (stopReason, extra = {}) => ({
  role: "assistant",
  content: [],
  stopReason,
  usage: { input: 5, output: 6, cacheRead: 1, cacheWrite: 0, totalTokens: 12, cost: {} },
  ...extra,
});

function settle(stopReason, aborted = false, extra = {}) {
  streaming = false;
  send({ type: "message_end", message: assistant(stopReason, extra) });
  send({ type: "agent_end", messages: [], willRetry: false });
  send({ type: "agent_settled", aborted });
  if (queuedPrompt) {
    const next = queuedPrompt;
    queuedPrompt = null;
    setTimeout(() => scenario(next), 0);
  }
}

function finishAbort() {
  if (abortId === null || uiWaiting.size > 0) return;
  const id = abortId;
  abortId = null;
  if (streaming) settle("aborted", true);
  respond(id, "abort");
}

function ui(request, onAnswer) {
  uiWaiting.set(request.id, onAnswer);
  send({ type: "extension_ui_request", ...request });
}

function scenario(text) {
  streaming = true;
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "message_start", message: { role: "assistant", content: [] } });
  const upd = (e) => send({ type: "message_update", usage: {}, assistantMessageEvent: e });
  if (text === "hello") {
    upd({ type: "thinking_start", contentIndex: 0 });
    upd({ type: "thinking_delta", contentIndex: 0, delta: "Pondering" });
    upd({ type: "thinking_end", contentIndex: 0, content: "Pondering" });
    upd({ type: "text_start", contentIndex: 1 });
    upd({ type: "text_delta", contentIndex: 1, delta: "Hi" });
    upd({ type: "text_delta", contentIndex: 1, delta: "!" });
    upd({ type: "text_end", contentIndex: 1, content: "Hi!" });
    send({
      type: "tool_execution_start",
      toolCallId: "tc1",
      toolName: "edit",
      args: { path: "/w/a.ts", oldText: "x", newText: "y" },
    });
    send({
      type: "tool_execution_end",
      toolCallId: "tc1",
      toolName: "edit",
      result: { content: [{ type: "text", text: "edited" }] },
      isError: false,
    });
    settle("stop");
  } else if (text === "approve") {
    ui({ id: "ui-1", method: "confirm", title: "Allow bash?", message: "rm -rf build" }, (r) => {
      send({ type: "tool_execution_start", toolCallId: "tc2", toolName: "bash", args: { command: "rm -rf build" } });
      send({
        type: "tool_execution_end",
        toolCallId: "tc2",
        toolName: "bash",
        result: { content: [{ type: "text", text: r.confirmed ? "ok" : "blocked" }] },
        isError: !r.confirmed,
      });
      settle("stop");
    });
  } else if (text === "approve-tiers") {
    const cases = [
      { id: "ui-r", method: "confirm", title: "Read README", toolName: "read", args: { path: "/w/README.md" } },
      { id: "ui-w", method: "confirm", title: "Edit app.ts", toolName: "edit", args: { path: "/w/src/app.ts" } },
      { id: "ui-x", method: "confirm", title: "Run tests", toolName: "bash", args: { command: "pnpm test" } },
    ];
    const nextCase = (index) => {
      if (index >= cases.length) return settle("stop");
      ui(cases[index], () => nextCase(index + 1));
    };
    nextCase(0);
  } else if (text === "question") {
    ui({ id: "ui-2", method: "select", title: "Pick one", options: ["A", "B"] }, () => settle("stop"));
  } else if (text === "hang") {
    ui({ id: "ui-3", method: "input", title: "Name?" }, () => {});
  } else if (text === "crash") {
    upd({ type: "text_delta", contentIndex: 0, delta: "par" });
    setTimeout(() => process.exit(3), 20);
  } else if (text === "subagent-flow") {
    send({
      type: "tool_execution_start",
      toolCallId: "pi-sub-1",
      toolName: "subagent",
      args: { role: "research", task: "Inspect config files", model: "prov/m2" },
    });
    send({
      type: "tool_execution_start",
      toolCallId: "pi-child-tool-1",
      parentToolCallId: "pi-sub-1",
      toolName: "read",
      args: { path: "/w/config.json" },
    });
    send({
      type: "tool_execution_end",
      toolCallId: "pi-child-tool-1",
      parentToolCallId: "pi-sub-1",
      toolName: "read",
      result: { content: [{ type: "text", text: '{"ok":true}' }] },
      isError: false,
    });
    send({
      type: "tool_execution_end",
      toolCallId: "pi-sub-1",
      toolName: "subagent",
      result: { content: [{ type: "text", text: "Config verified OK." }] },
      isError: false,
    });
    send({
      type: "message_end",
      parentToolCallId: "pi-sub-1",
      message: { role: "assistant", content: [{ type: "text", text: "Config verified OK." }], stopReason: "stop" },
    });
    upd({ type: "text_start", contentIndex: 0 });
    upd({ type: "text_delta", contentIndex: 0, delta: "Done." });
    upd({ type: "text_end", contentIndex: 0, content: "Done." });
    settle("stop");
  } else if (text === "title-turn") {
    sessionName = "Pi Refactor Plan";
    settle("stop");
  } else if (text === "live-stream-and-multistep") {
    send({ type: "session_info_changed", name: "Live Pi Title" });
    send({ type: "tool_execution_start", toolCallId: "tc-stream", toolName: "bash", args: { command: "echo hi" } });
    send({
      type: "tool_execution_update",
      toolCallId: "tc-stream",
      toolName: "bash",
      partialResult: { content: [{ type: "text", text: "line1\n" }] },
    });
    send({
      type: "tool_execution_update",
      toolCallId: "tc-stream",
      toolName: "bash",
      partialResult: { content: [{ type: "text", text: "line1\nline2\n" }] },
    });
    send({
      type: "tool_execution_end",
      toolCallId: "tc-stream",
      toolName: "bash",
      result: { content: [{ type: "text", text: "line1\nline2\n" }], details: { exitCode: 2 } },
      isError: true,
    });
    send({
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "toolUse",
        usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, reasoning: 8, cost: { total: 0.001 } },
      },
    });
    send({ type: "message_start", message: { role: "assistant", content: [] } });
    upd({ type: "text_start", contentIndex: 0 });
    upd({ type: "text_delta", contentIndex: 0, delta: "Done." });
    upd({ type: "text_end", contentIndex: 0, content: "Done." });
    streaming = false;
    send({
      type: "message_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "stop",
        usage: { input: 150, output: 30, cacheRead: 20, cacheWrite: 0, reasoning: 12, cost: { total: 0.002 } },
      },
    });
    send({ type: "agent_end", messages: [], willRetry: false });
    send({ type: "agent_settled", aborted: false });
  } else if (text === "fail") {
    settle("error", false, { errorMessage: "model exploded" });
  } else if (text === "delayed-run") {
    upd({ type: "text_delta", contentIndex: 0, delta: "still working" });
    setTimeout(() => settle("stop"), 100);
  } else {
    settle("stop");
  }
}

onFrames((frame) => {
  if (frame.type === "extension_ui_response") {
    const callback = uiWaiting.get(frame.id);
    uiWaiting.delete(frame.id);
    callback?.(frame);
    finishAbort();
    return;
  }
  const { id, type } = frame;
  switch (type) {
    case "get_commands":
      if (!goalExtension) return fail(id, type, "Unknown command: get_commands");
      return respond(id, type, {
        commands: [
          {
            name: "goal",
            source: "extension",
            sourceInfo: { path: `/npm/node_modules/${goalExtension}/pi-goal/src/index.ts` },
          },
        ],
      });
    case "get_entries": {
      const offset = frame.since ? entries.findIndex((entry) => entry.id === frame.since) + 1 : 0;
      if (frame.since && !offset) return fail(id, type, "Unknown cursor");
      return respond(id, type, { entries: entries.slice(offset), leafId: entries.at(-1)?.id ?? null });
    }
    case "get_state":
      if (process.env.FAKE_PI_STATE_FAILURE) return fail(id, type, "get_state timed out");
      return respond(id, type, {
        model,
        thinkingLevel,
        isStreaming: streaming,
        isCompacting: false,
        steeringMode: "one-at-a-time",
        followUpMode: "one-at-a-time",
        sessionId,
        ...(sessionFile ? { sessionFile } : {}),
        ...(sessionName ? { sessionName } : {}),
        autoCompactionEnabled: true,
        messageCount: 0,
        pendingMessageCount: 0,
      });
    case "set_session_name":
      sessionName = frame.name;
      return respond(id, type);
    case "get_available_models": {
      const extraModels = process.env.FAKE_PI_EXTRA_MODELS_JSON
        ? JSON.parse(process.env.FAKE_PI_EXTRA_MODELS_JSON)
        : [];
      return respond(id, type, {
        models: [
          model,
          { id: "m2", provider: "prov", name: "M2", reasoning: false, contextWindow: 8000 },
          ...extraModels,
        ],
      });
    }
    case "set_model":
      if (frame.modelId !== "m1" && frame.modelId !== "m2")
        return fail(id, type, `Model not found: ${frame.provider}/${frame.modelId}`);
      model = { ...model, id: frame.modelId, provider: frame.provider };
      thinkingLevel = process.env.FAKE_PI_M2_DEFAULT && model.id === "m2" ? process.env.FAKE_PI_M2_DEFAULT : "medium";
      return respond(id, type, model);
    case "set_thinking_level":
      thinkingLevel = frame.level;
      send({ type: "thinking_level_changed", level: thinkingLevel });
      return respond(id, type);
    case "prompt":
      if (frame.streamingBehavior === "followUp" && followUpBusyRemaining > 0) {
        followUpBusyRemaining -= 1;
        return fail(
          id,
          type,
          "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
        );
      }
      if (streaming && frame.streamingBehavior === "followUp") {
        queuedPrompt = frame.message;
        return respond(id, type, { disposition: "queued" });
      }
      if (streaming && !frame.streamingBehavior) {
        return fail(
          id,
          type,
          "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
        );
      }
      if (goalExtension && frame.message.startsWith("/goal ")) {
        if (frame.message === "/goal status") {
          send({ type: "extension_ui_request", method: "notify", notifyType: "info", message: "Goal status" });
        } else if (frame.message === "/goal clear") {
          appendGoal(null);
        } else if (frame.message === "/goal pause") {
          appendGoal({ ...entries.at(-1).data.goal, status: "paused", updatedAt: 3 });
          if (streaming) settle("stop");
        } else if (frame.message === "/goal resume") {
          const prev = entries.at(-1)?.data?.goal;
          if (prev) appendGoal({ ...prev, status: "active", updatedAt: 4 });
          streaming = true;
          send({ type: "agent_start" });
          setTimeout(() => {
            send({ type: "message_start", message: { role: "assistant", content: [] } });
            send({ type: "message_update", usage: {}, assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
            send({
              type: "message_update",
              usage: {},
              assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Resumed." },
            });
            send({
              type: "message_update",
              usage: {},
              assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Resumed." },
            });
            settle("stop");
          }, 10);
        } else if (frame.message.startsWith("/goal edit ")) {
          const prev = entries.at(-1)?.data?.goal;
          const rest = frame.message.slice("/goal edit ".length).trim();
          const tokMatch = /^--tokens\s+(\d+)\s*([\s\S]*)$/.exec(rest);
          const nextBudget = tokMatch ? Number(tokMatch[1]) : (prev?.tokenBudget ?? null);
          const nextText = (tokMatch ? tokMatch[2] : rest).trim() || prev?.text || "Fix Case";
          if (prev) {
            appendGoal({
              ...prev,
              text: nextText,
              tokenBudget: nextBudget,
              updatedAt: 5,
            });
          }
        } else {
          appendGoal({
            id: "g",
            text: "Fix Case",
            status: "active",
            startedAt: 1,
            updatedAt: 2,
            iteration: 0,
            tokensUsed: 40,
            tokenBudget: 100000,
            baselineTokens: 0,
            timeUsedSeconds: 2.4,
          });
          streaming = true;
          send({ type: "agent_start" });
          if (sessionFile) {
            send({ type: "message_end", message: { role: "user", content: [] } });
            writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sessionId }));
          }
        }
        return respond(id, type, { disposition: "handled" });
      }
      if (frame.message === "/handled") return respond(id, type, { disposition: "handled" });
      if (process.env.FAKE_PI_DELAYED_HANDLED_RUN && frame.message === "/handled-delayed") {
        respond(id, type, { disposition: "handled" });
        setTimeout(() => scenario("delayed-run"), 25);
        return;
      }
      if (typeof frame.message === "string" && frame.message.startsWith("/name ")) {
        sessionName = frame.message.slice(6).trim();
        return respond(id, type, { disposition: "handled" });
      }
      if (!process.env.FAKE_PI_NO_NEW_ENTRY) {
        forkMessages.push({ entryId: `entry-${++entryN}`, text: frame.message });
      }
      respond(id, type, { disposition: "started" });
      setTimeout(() => scenario(frame.message), 5);
      return;
    case "get_fork_messages":
      if (process.env.FAKE_PI_FAIL_FORK_MESSAGES) return fail(id, type, "get_fork_messages failed");
      return respond(id, type, { messages: forkMessages });
    case "clone":
      if (process.env.FAKE_PI_CANCEL_CLONE) return respond(id, type, { cancelled: true });
      if (!process.env.FAKE_PI_DUPLICATE_FORK_ID) sessionId = `${sessionId}-clone`;
      return respond(id, type, { cancelled: false });
    case "fork":
      if (process.env.FAKE_PI_CANCEL_FORK) return respond(id, type, { text: "", cancelled: true });
      if (!process.env.FAKE_PI_DUPLICATE_FORK_ID) sessionId = `${sessionId}-fork-${frame.entryId}`;
      return respond(id, type, { text: "forked user prompt", cancelled: false });
    case "steer":
      if (frame.message.startsWith("[Live observation") && frame.message.endsWith("echo")) {
        send({ type: "message_start", message: { role: "user", content: [{ type: "text", text: frame.message }] } });
      }
      return respond(id, type, { disposition: "queued" });
    case "clear_queue":
      return respond(id, type, { steering: [], followUp: [] });
    case "abort":
      abortId = id;
      finishAbort();
      return;
    default:
      return fail(id, type, `Unknown command: ${type}`);
  }
});
