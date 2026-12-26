#!/usr/bin/env node
// Fake `claude --print --input-format stream-json --output-format stream-json`: stream-json frames
// and the control protocol (can_use_tool, control_cancel_request, interrupt) of Claude Code 2.1.x.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { log, onFrames, send } from "./lib.mjs";

const args = process.argv.slice(2);
const authStateFile = process.env.FAKE_CLAUDE_AUTH_STATE_FILE || null;
const readClaudeAuth = () => {
  if (!authStateFile || !existsSync(authStateFile)) return null;
  try {
    return JSON.parse(readFileSync(authStateFile, "utf8"));
  } catch {
    return null;
  }
};
const writeClaudeAuth = (next) => {
  if (authStateFile) writeFileSync(authStateFile, JSON.stringify(next), "utf8");
};

if (args[0] === "auth" && args[1] === "status") {
  const st = readClaudeAuth();
  const loggedIn = st ? Boolean(st.loggedIn) : !process.env.FAKE_LOGGED_OUT;
  process.stdout.write(
    JSON.stringify({
      loggedIn,
      authMethod: st?.authMethod ?? "oauth_token",
      ...(st?.email ? { email: st.email } : {}),
    }),
  );
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login") {
  log({ cmd: "claude-auth-login", argv: args });
  const emailIdx = args.indexOf("--email");
  const email = emailIdx >= 0 ? args[emailIdx + 1] : "claude@example.com";
  const authMethod = args.includes("--sso") ? "sso" : args.includes("--console") ? "console" : "claudeai";
  process.stdout.write(`Open https://claude.ai/oauth/authorize?mode=${authMethod}\n`);
  writeClaudeAuth({ loggedIn: true, authMethod, email });
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "logout") {
  log({ cmd: "claude-auth-logout", argv: args });
  writeClaudeAuth({ loggedIn: false });
  process.exit(0);
}
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const resumeId = flag("--resume");
const isFork = args.includes("--fork-session");
const targetSessionId = flag("--session-id");
if (resumeId === "missing") {
  log({ argv: args });
  process.stderr.write(`No conversation found with session ID: ${resumeId}\n`);
  process.exit(1);
}
const sessionId = isFork
  ? process.env.FAKE_CLAUDE_DUPLICATE_FORK_ID
    ? (resumeId ?? "no-session")
    : (targetSessionId ?? `${resumeId ?? "sess"}-fork`)
  : (resumeId ?? targetSessionId ?? "no-session");

let pending = null; // { requestId, onAnswer }
let interruptable = null;

function controlRequest(requestId, request, onAnswer) {
  pending = { requestId, onAnswer };
  send({ type: "control_request", request_id: requestId, request });
}

function result(subtype = "success", extra = {}) {
  send({
    type: "result",
    subtype,
    is_error: subtype !== "success",
    result: subtype === "success" ? "ok" : "",
    session_id: sessionId,
    usage: { input_tokens: 3, cache_read_input_tokens: 7, cache_creation_input_tokens: 0, output_tokens: 4 },
    modelUsage: { "claude-x": { contextWindow: 200000 } },
    ...extra,
  });
}

const ev = (event) => send({ type: "stream_event", event, parent_tool_use_id: null, session_id: sessionId });

function scenario(text) {
  send({ type: "system", subtype: "init", session_id: sessionId, model: "claude-x", permissionMode: "default" });
  if (text === "hello") {
    ev({ type: "message_start", message: { id: "msg_1" } });
    ev({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
    ev({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hmm" } });
    ev({ type: "content_block_stop", index: 0 });
    ev({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
    ev({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hi " } });
    ev({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "there" } });
    ev({ type: "content_block_stop", index: 1 });
    ev({
      type: "content_block_start",
      index: 2,
      content_block: { type: "tool_use", id: "tu_todo", name: "TodoWrite", input: {} },
    });
    ev({
      type: "content_block_delta",
      index: 2,
      delta: {
        type: "input_json_delta",
        partial_json: '{"todos":[{"content":"Plan","status":"completed","activeForm":"Planning"},',
      },
    });
    ev({
      type: "content_block_delta",
      index: 2,
      delta: {
        type: "input_json_delta",
        partial_json: '{"content":"Build","status":"in_progress","activeForm":"Building"}]}',
      },
    });
    ev({ type: "content_block_stop", index: 2 });
    send({
      type: "assistant",
      uuid: "asst-uuid-1",
      parent_tool_use_id: null,
      session_id: sessionId,
      message: { id: "msg_1", content: [{ type: "text", text: "Hi there" }] },
    });
    send({
      type: "user",
      parent_tool_use_id: null,
      session_id: sessionId,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_todo", content: "Todos updated" }] },
    });
    result();
  } else if (text === "shell-snapshots") {
    const root = { task_id: "s", task_type: "local_bash", run_id: "run1" };
    const system = (subtype, fields) => send({ type: "system", session_id: sessionId, subtype, ...fields });
    const snapshot = (...tasks) => system("background_tasks_changed", { tasks });
    const patch = (run_id, value) => system("task_updated", { task_id: "s", run_id, patch: value });
    snapshot(
      root,
      { ...root, task_id: "child", parent_task_id: "agent" },
      { ...root, task_id: "maint", ambient: true },
      { ...root, task_id: "wf", task_type: "local_workflow" },
    );
    system("task_started", { ...root, tool_use_id: "one", is_backgrounded: true });
    snapshot(root);
    system("background_tasks_changed", { tasks: [], session_id: "foreign" });
    snapshot({});
    patch("run1", { status: "completed" });
    system("task_started", { ...root, run_id: "run2", tool_use_id: "two", is_backgrounded: false });
    system("task_started", { ...root, task_id: "skip", ambient: true });
    snapshot();
    patch("run2", { is_backgrounded: true });
    system("task_notification", { ...root, status: "completed" });
    patch("run1", { status: "failed" });
    result();
    snapshot();
  } else if (text === "background-shell") {
    const start = {
      type: "system",
      session_id: sessionId,
      subtype: "task_started",
      task_type: "local_bash",
      tool_use_id: "bash1",
      task_id: "bg1",
      is_backgrounded: true,
    };
    send({ ...start, session_id: "foreign" });
    send({ ...start, skip_transcript: true });
    send(start);
    result();
    send({ type: "system", session_id: sessionId, subtype: "task_notification", task_id: "bg1", status: "failed" });
  } else if (text === "tasks") {
    let sequence = 0;
    function task(name, input, value, opts = {}) {
      const id = `toolu_${sequence++}`;
      const scope = { parent_tool_use_id: opts.parent ?? null, session_id: sessionId };
      send({
        type: "assistant",
        ...scope,
        message: { id: `msg_${id}`, content: [{ type: "tool_use", id, name, input }] },
      });
      send({
        type: "user",
        ...scope,
        session_id: opts.sessionId ?? sessionId,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: opts.failed ?? false }] },
        tool_use_result: value,
      });
    }
    task("TaskCreate", { subject: "A" }, { task: { id: "1", subject: "A", description: "D" } });
    task("TaskCreate", { subject: "Child" }, { task: { id: "1", subject: "Child" } }, { parent: "child" });
    const update = {
      success: true,
      taskId: "1",
      updatedFields: ["status"],
      statusChange: { from: "pending", to: "in_progress" },
    };
    task("TaskUpdate", { taskId: "1", status: "in_progress" }, update);
    task("TaskUpdate", { taskId: "1", subject: "B" }, { success: true, taskId: "1", updatedFields: ["subject"] });
    task("TaskList", {}, { tasks: [] }, { sessionId: "unrelated" });
    task("TaskList", {}, { tasks: [] }, { failed: true });
    task("TaskList", {}, { tasks: [{ id: "1", subject: "B", status: "completed", blockedBy: [] }] });
    task(
      "TaskUpdate",
      { taskId: "1", status: "deleted" },
      { success: true, taskId: "1", updatedFields: ["deleted"], statusChange: { from: "completed", to: "deleted" } },
    );
    result();
  } else if (text === "/goal clear") {
    send({
      type: "assistant",
      session_id: sessionId,
      parent_tool_use_id: null,
      message: {
        id: "local",
        role: "assistant",
        model: "<synthetic>",
        content: [{ type: "text", text: "No goal set" }],
      },
      local_command_run: { command: "goal", args: "clear" },
    });
    result("success", { local_command: "goal", result: "No goal set" });
  } else if (text === "approve") {
    send({
      type: "assistant",
      parent_tool_use_id: null,
      session_id: sessionId,
      message: {
        id: "msg_2",
        content: [
          {
            type: "tool_use",
            id: "tu_edit",
            name: "Edit",
            input: { file_path: "/w/a.ts", old_string: "a", new_string: "b" },
          },
        ],
      },
    });
    controlRequest(
      "perm-1",
      {
        subtype: "can_use_tool",
        tool_name: "Edit",
        display_name: "Edit",
        input: { file_path: "/w/a.ts", old_string: "a", new_string: "b" },
        tool_use_id: "tu_edit",
        description: "Edit a.ts",
        permission_suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
      },
      (response) => {
        const allowed = response.behavior === "allow";
        send({
          type: "user",
          parent_tool_use_id: null,
          session_id: sessionId,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tu_edit",
                is_error: !allowed,
                content: allowed ? "edited" : "denied",
              },
            ],
          },
        });
        result();
      },
    );
  } else if (text === "approve-tiers") {
    const cases = [
      {
        requestId: "perm-read",
        request: {
          subtype: "can_use_tool",
          tool_name: "Read",
          display_name: "Read",
          input: { file_path: "/w/README.md" },
          tool_use_id: "tu_read",
          permission_suggestions: [],
        },
      },
      {
        requestId: "perm-exec",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          display_name: "Bash",
          input: { command: "pnpm test", cwd: "/w" },
          tool_use_id: "tu_exec",
          permission_suggestions: [],
        },
      },
      {
        requestId: "perm-high",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          display_name: "Bash",
          input: { command: "rm -rf /tmp/out" },
          tool_use_id: "tu_high",
          permission_suggestions: [],
        },
      },
    ];
    const nextCase = (index) => {
      if (index >= cases.length) return result();
      const item = cases[index];
      controlRequest(item.requestId, item.request, () => nextCase(index + 1));
    };
    nextCase(0);
  } else if (text === "optional-form") {
    controlRequest(
      "form-1",
      {
        subtype: "elicitation",
        mode: "form",
        mcp_server_name: "fixture",
        message: "Configure label",
        requested_schema: { type: "object", properties: { label: { type: "string" } } },
      },
      () => result(),
    );
  } else if (text === "question" || text === "question with denial" || text === "question rejected") {
    send({
      type: "assistant",
      parent_tool_use_id: null,
      session_id: sessionId,
      message: { id: "msg_ask", content: [{ type: "tool_use", id: "tu_ask", name: "AskUserQuestion", input: {} }] },
    });
    controlRequest(
      "ask-1",
      {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        input: {
          questions: [
            {
              question: "Which DB?",
              header: "DB",
              multiSelect: false,
              options: [
                { label: "SQLite", description: "local" },
                { label: "Postgres", description: "server" },
              ],
            },
          ],
        },
        tool_use_id: "tu_ask",
      },
      (response) => {
        const denied = response.behavior === "deny" || text === "question rejected";
        send({
          type: "user",
          parent_tool_use_id: null,
          session_id: sessionId,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tu_ask",
                is_error: denied,
                content: denied ? (response.message ?? "Permission denied by policy") : "Answered",
              },
            ],
          },
        });
        const denials = denied ? [{ tool_name: "AskUserQuestion", tool_use_id: "tu_ask" }] : [];
        if (text === "question with denial") denials.push({ tool_name: "Edit", tool_use_id: "tu_edit" });
        result("success", { permission_denials: denials });
      },
    );
  } else if (text === "hang") {
    controlRequest(
      "perm-2",
      {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "sleep 100" },
        tool_use_id: "tu_bash",
        permission_suggestions: [],
      },
      () => {},
    );
    interruptable = true;
  } else if (text === "crash") {
    ev({ type: "message_start", message: { id: "msg_c" } });
    setTimeout(() => process.exit(3), 20);
  } else if (text === "subagent-anchor") {
    send({
      type: "assistant",
      uuid: "sub-uuid-ignored",
      parent_tool_use_id: "tu_sub",
      session_id: sessionId,
      message: { id: "msg_sub", content: [{ type: "text", text: "Subagent work" }] },
    });
    send({
      type: "assistant",
      uuid: "main-uuid-1",
      parent_tool_use_id: null,
      session_id: sessionId,
      message: { id: "msg_main_1", content: [{ type: "text", text: "Step 1" }] },
    });
    send({
      type: "assistant",
      uuid: "main-uuid-2",
      parent_tool_use_id: null,
      session_id: sessionId,
      message: { id: "msg_main_2", content: [{ type: "text", text: "Final answer" }] },
    });
    result();
  } else if (text === "parallel-agent-tasks") {
    const input = { subagent_type: "explore", description: "Same reviewer", prompt: "Identical task" };
    send({
      type: "assistant",
      session_id: sessionId,
      message: { id: "parallel", content: ["a", "b"].map((id) => ({ type: "tool_use", id, name: "Agent", input })) },
    });
    for (const task_id of ["one", "two"])
      send({ type: "system", subtype: "task_started", session_id: sessionId, task_id, ...input });
    for (const [task_id, tool_use_id] of [
      ["one", "b"],
      ["two", "a"],
    ]) {
      send({ type: "system", subtype: "task_progress", session_id: sessionId, task_id, tool_use_id, summary: task_id });
      send({
        type: "system",
        subtype: "task_notification",
        session_id: sessionId,
        task_id,
        status: "completed",
        summary: task_id,
      });
    }
    result();
  } else if (text === "subagent-flow") {
    send({
      type: "assistant",
      uuid: "main-parent-1",
      parent_tool_use_id: null,
      session_id: sessionId,
      message: {
        id: "msg_parent",
        content: [
          {
            type: "tool_use",
            id: "tu_agent_1",
            name: "Agent",
            input: {
              subagent_type: "explore",
              description: "Explore auth module",
              prompt: "Check auth token expiry",
              model: "claude-sonnet-4-6",
            },
          },
        ],
      },
    });
    send({
      type: "system",
      subtype: "task_started",
      task_id: "task-bg-1",
      ...(process.env.FAKE_LATE_TASK_LINK ? { subagent_type: "explore" } : { tool_use_id: "tu_agent_1" }),
      description: "Explore auth module",
      task_type: "explore",
      prompt: "Check auth token expiry",
      session_id: sessionId,
    });
    send({
      type: "stream_event",
      parent_tool_use_id: "tu_agent_1",
      session_id: sessionId,
      event: { type: "message_start", message: { id: "msg_child_1" } },
    });
    send({
      type: "stream_event",
      parent_tool_use_id: "tu_agent_1",
      session_id: sessionId,
      event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    });
    send({
      type: "stream_event",
      parent_tool_use_id: "tu_agent_1",
      session_id: sessionId,
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Found expiry in auth.ts" } },
    });
    send({
      type: "stream_event",
      parent_tool_use_id: "tu_agent_1",
      session_id: sessionId,
      event: { type: "content_block_stop", index: 0 },
    });
    send({
      type: "system",
      subtype: "task_progress",
      task_id: "task-bg-1",
      tool_use_id: "tu_agent_1",
      summary: "Verified token TTL",
      session_id: sessionId,
    });
    send({
      type: "user",
      parent_tool_use_id: null,
      session_id: sessionId,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_agent_1", content: "Found expiry in auth.ts (3600s)." }],
      },
    });
    send({
      type: "assistant",
      uuid: "main-parent-2",
      parent_tool_use_id: null,
      session_id: sessionId,
      message: { id: "msg_parent_2", content: [{ type: "text", text: "Subagent finished checking auth." }] },
    });
    result();
  } else if (text === "title-update") {
    send({
      type: "system",
      subtype: "session_title_changed",
      title: "Fix Memory Leak",
      given_by: "ai",
      session_id: sessionId,
    });
    // Duplicate identical frame must be deduplicated by the adapter.
    send({
      type: "system",
      subtype: "session_title_changed",
      title: "Fix Memory Leak",
      given_by: "ai",
      session_id: sessionId,
    });
    result();
  } else if (text === "fail-auth") {
    result("error_during_execution", { result: "Invalid API key · Please run /login" });
  } else {
    result();
  }
}

onFrames((frame) => {
  if (frame.type === "control_request") {
    const req = frame.request;
    const ok = (response = {}) =>
      send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response } });
    if (req.subtype === "initialize") {
      ok({
        models: [
          {
            value: "default",
            displayName: "Default (recommended)",
            description: "",
            supportsEffort: true,
            supportedEffortLevels: process.env.FAKE_CLAUDE_XHIGH ? ["low", "high", "xhigh", "max"] : ["low", "high"],
          },
          { value: "haiku", displayName: "Haiku", description: "", supportsEffort: false },
          ...(process.env.FAKE_CLAUDE_GATEWAY
            ? [{ value: "remote/auto/route", supportedEffortLevels: ["high", "xhigh"] }]
            : []),
        ],
        current_permission_mode: "default",
      });
      if (process.env.FAKE_CLAUDE_INITIAL_TITLE) {
        send({
          type: "system",
          subtype: "session_title_changed",
          title: process.env.FAKE_CLAUDE_INITIAL_TITLE,
          given_by: "user",
          session_id: sessionId,
        });
      }
      return;
    }
    if (req.subtype === "rename_session") {
      ok({});
      send({
        type: "system",
        subtype: "session_title_changed",
        title: req.title,
        given_by: "user",
        session_id: sessionId,
      });
      return;
    }
    if (req.subtype === "generate_session_title") {
      if (process.env.FAKE_CLAUDE_TITLE_ERROR) {
        return send({
          type: "control_response",
          response: { subtype: "error", request_id: frame.request_id, error: "title generation failed" },
        });
      }
      return ok({ title: process.env.FAKE_CLAUDE_GENERATED_TITLE ?? "Optimize OAuth Token Refresh" });
    }
    if (req.subtype === "set_permission_mode") return ok({ mode: req.mode });
    if (req.subtype === "apply_flag_settings" || req.subtype === "set_model") return ok({});
    if (req.subtype === "interrupt") {
      ok({});
      if (pending) send({ type: "control_cancel_request", request_id: pending.requestId });
      pending = null;
      if (interruptable) {
        interruptable = null;
        result("error_during_execution");
      }
      return;
    }
    return send({
      type: "control_response",
      response: { subtype: "error", request_id: frame.request_id, error: "unknown" },
    });
  }
  if (frame.type === "control_response") {
    const response = frame.response;
    if (pending && response.request_id === pending.requestId) {
      const { onAnswer } = pending;
      pending = null;
      onAnswer(response.response);
    }
    return;
  }
  if (frame.type === "user") {
    const text = frame.message?.content?.[0]?.text ?? "";
    setTimeout(() => scenario(text), 5);
  }
});
