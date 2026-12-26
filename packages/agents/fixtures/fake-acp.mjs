#!/usr/bin/env node
// Fake ACP v1 Agent (raw JSON-RPC 2.0 over ndjson), modelled on Gemini CLI / OpenCode `acp` behavior.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { log, onFrames, send } from "./lib.mjs";

if (process.argv.includes("--version")) {
  process.stdout.write(`fake-acp ${process.env.FAKE_VERSION ?? "1.0.0"}\n`);
  process.exit(0);
}
if (process.env.FAKE_ACP_AUTH_MODE === "1") {
  const argv = process.argv.slice(2);
  const statePath = process.env.FAKE_ACP_AUTH_STATE_FILE || null;
  const readAuth = () => {
    if (!statePath || !existsSync(statePath)) return null;
    try {
      return JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      return null;
    }
  };
  const writeAuth = (next) => {
    if (statePath) writeFileSync(statePath, JSON.stringify(next), "utf8");
  };
  if (argv[0] === "auth" && argv[1] === "list") {
    const st = readAuth();
    process.stdout.write(JSON.stringify(st?.providers ?? []));
    process.exit(0);
  }
  if (argv[0] === "auth" && argv[1] === "switch") {
    log({ cmd: "acp-auth-switch", argv });
    const [, , provider, credId] = argv;
    const st = readAuth() ?? { providers: [] };
    for (const p of st.providers) {
      if (p.provider === provider || !credId) {
        for (const c of p.connections ?? []) {
          c.active = c.id === (credId ?? provider);
        }
      }
    }
    writeAuth(st);
    process.exit(0);
  }
  if (argv[0] === "auth" && argv[1] === "logout") {
    log({ cmd: "acp-auth-logout", argv });
    const [, , provider, credId] = argv;
    const st = readAuth() ?? { providers: [] };
    st.providers = st.providers
      .map((p) => {
        if (provider && p.provider !== provider) return p;
        if (!credId) return null;
        const nextConns = (p.connections ?? []).filter((c) => c.id !== credId);
        return nextConns.length ? { ...p, connections: nextConns } : null;
      })
      .filter(Boolean);
    writeAuth(st);
    process.exit(0);
  }
  if (argv[0] === "logout") {
    log({ cmd: "acp-logout", argv });
    writeAuth({ loggedIn: false, providers: [] });
    process.exit(0);
  }
  if (argv[0] === "status") {
    const st = readAuth();
    process.stdout.write(JSON.stringify({ authenticated: Boolean(st?.loggedIn), email: st?.email ?? null }));
    process.exit(0);
  }
  if (
    argv[0] === "login" ||
    (argv[0] === "auth" && argv[1] === "login") ||
    (argv[0] === "acp" && argv.includes("--login"))
  ) {
    log({ cmd: "acp-login", argv });
    if (argv.includes("--device-code")) {
      process.stdout.write("First copy your one-time code: GHCP-7788\nOpen https://github.com/login/device\n");
    } else if (argv.includes("--force-manual-token-flow")) {
      process.stdout.write("Manual token login: open https://app.devin.ai/auth/manual\n");
    } else {
      process.stdout.write("Open https://auth.agent.example/start\n");
    }
    writeAuth({ loggedIn: true, email: "acp-user@example.com", providers: readAuth()?.providers ?? [] });
    process.exit(0);
  }
}
if (process.argv[2] === "history" && process.argv.includes("update")) {
  log({ historyUpdate: process.argv.slice(2) });
  process.stdout.write(JSON.stringify({ updated: true }));
  process.exit(0);
}
if (process.argv.includes("auth") || process.argv.includes("status")) {
  process.exit(1);
}

const MODES = process.env.FAKE_ACP_MODES_JSON
  ? JSON.parse(process.env.FAKE_ACP_MODES_JSON)
  : process.env.FAKE_ACP_AGY_STYLE
    ? {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "accept-edits", name: "Accept edits" },
          { id: "auto", name: "Auto" },
          { id: "plan", name: "Plan" },
        ],
      }
    : {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "autoEdit", name: "Auto Edit" },
          { id: "yolo", name: "YOLO" },
        ],
      };
let copilotAllowAll = "off";
let clineAutoApprove = false;
let miniMaxPermission = "auto";
let miniMaxGoal = null;
const gatewayModel = process.env.FAKE_ACP_GATEWAY_MODEL;
let model = gatewayModel ?? (process.env.FAKE_ACP_AGY_STYLE ? "gemini-4-neon" : "m1");
const defaultEffort = gatewayModel
  ? "default"
  : process.env.FAKE_ACP_AGY_STYLE
    ? "high"
    : process.env.FAKE_ACP_EMPTY_EFFORT
      ? ""
      : "low";
let effort = defaultEffort;
const effortId = () =>
  process.env.FAKE_ACP_EFFORT_ID ??
  (process.env.FAKE_ACP_AGY_STYLE ? "thought_level" : model === "m1" ? "m1-effort" : "m2-effort");
const agyAvailableModels = [
  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
  { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
];
const modelOptions = () =>
  process.env.FAKE_ACP_AGY_STYLE
    ? [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: model,
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
            { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          ],
        },
        {
          id: "thought_level",
          name: "Thinking Level",
          category: "thought_level",
          type: "select",
          currentValue: effort,
          options:
            model === "gemini-4-neon"
              ? [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                  { value: "xhigh", name: "Extra" },
                ]
              : [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
        },
      ]
    : [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: model,
          options: [
            ...(gatewayModel ? [{ value: gatewayModel, name: "Gateway" }] : []),
            { value: "m1", name: "M1" },
            { value: "m2", name: "M2" },
          ],
        },
        {
          id: effortId(),
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: effort,
          options:
            gatewayModel && model === gatewayModel
              ? ["default", "high", "xhigh"].map((value) => ({ value, name: value }))
              : model === "m1"
                ? [...(defaultEffort === "" ? [{ value: "", name: "Default" }] : []), { value: "low", name: "Low" }]
                : [
                    {
                      group: "m2",
                      name: "M2",
                      options: [
                        ...(process.env.FAKE_ACP_EFFORT_ID ? [{ value: "low", name: "Low" }] : []),
                        { value: "medium", name: "Medium" },
                        { value: "high", name: "High" },
                      ],
                    },
                  ],
        },
        ...(process.env.FAKE_MINIMAX
          ? [
              {
                id: "permissionMode",
                type: "select",
                name: "Permissions",
                category: "_permission",
                currentValue: miniMaxPermission,
                options: ["default", "auto", "bypassPermissions"].map((value) => ({ name: value, value })),
              },
            ]
          : []),
        ...(process.env.FAKE_ACP_COPILOT_PERMS
          ? [
              {
                id: "allow_all",
                name: "Permissions",
                category: "permissions",
                type: "select",
                currentValue: copilotAllowAll,
                options: [
                  { value: "off", name: "Manual" },
                  { value: "auto", name: "Assisted" },
                  { value: "on", name: "Allow All" },
                ],
              },
            ]
          : []),
        ...(process.env.FAKE_ACP_CLINE_PERMS
          ? [
              {
                id: "auto_approve",
                name: "Auto-approve tools",
                type: "boolean",
                currentValue: clineAutoApprove,
              },
            ]
          : []),
      ];

const configOptions = () => {
  if (process.env.FAKE_ACP_FAMILY_ONLY) return modelOptions().filter((entry) => entry.id === "model");
  if (process.env.FAKE_ACP_EFFORT_ONLY) {
    return [{ id: effortId(), name: "Thinking", type: "boolean", currentValue: effort === "on" }];
  }
  return modelOptions();
};

if (process.env.DSH_PERMISSION_MODE !== undefined || process.env.OPENCODE_CONFIG_CONTENT !== undefined) {
  log({
    env: {
      DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE ?? null,
      OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null,
    },
  });
}

let sessionId = process.env.FAKE_ACP_SESSION_ID || "sess-1";
let sessionTitle = process.env.FAKE_ACP_SESSION_TITLE || null;
let listCalls = 0;
let nextId = 1000;
const waiting = new Map();
let activePrompt = null;

const result = (id, value) => send({ jsonrpc: "2.0", id, result: value });
const error = (id, code, message, data) => send({ jsonrpc: "2.0", id, error: { code, message, data } });
const update = (u, owner = sessionId) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: owner, update: u } });
function request(method, params, callback) {
  const id = nextId++;
  waiting.set(id, callback);
  send({ jsonrpc: "2.0", id, method, params });
}

function scenario(text, promptId) {
  const end = (stopReason, extra = {}) => {
    activePrompt = null;
    result(promptId, { stopReason, ...extra });
  };
  if (process.env.FAKE_MINIMAX && text === "goal-run") {
    miniMaxGoal = {
      sessionId,
      status: "active",
      objective: "Test goal",
      tokensUsed: 42,
      tokenBudget: 500,
      turnsUsed: 1,
      timeUsedSeconds: 2,
      createdAt: 1796000000000,
      updatedAt: 1796000002000,
    };
    send({ jsonrpc: "2.0", method: "mcode/session/goal_update", params: { sessionId, goal: miniMaxGoal } });
    return;
  }
  if (text === "hello") {
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Let me think" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } });
    update({
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "Edit a.ts",
      kind: "edit",
      status: "pending",
      locations: [{ path: "/w/a.ts", line: 3 }],
      rawInput: { path: "/w/a.ts" },
    });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      content: [{ type: "diff", path: "/w/a.ts", oldText: "a", newText: "b" }],
    });
    update({
      sessionUpdate: "plan",
      entries: [
        { content: "Step one", priority: "high", status: "completed" },
        { content: "Step two", priority: "medium", status: "in_progress" },
      ],
    });
    update({ sessionUpdate: "usage_update", used: 1200, size: 100000 });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
    end("end_turn");
  } else if (text === "usage-agy") {
    // Emulates real Antigravity (agy 1.5.22) wire sequence: multi-step context `usage_update`s
    // followed by cumulative `PromptResponse.usage` where `inputTokens` is uncached input.
    update({ sessionUpdate: "usage_update", used: 9469, size: 1048576 });
    update({ sessionUpdate: "usage_update", used: 9597, size: 1048576 });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello world" } });
    end("end_turn", {
      usage: {
        inputTokens: 11620,
        outputTokens: 142,
        cachedReadTokens: 7304,
        cachedWriteTokens: 0,
        thoughtTokens: 92,
        totalTokens: 19066,
      },
    });
  } else if (text === "usage-inclusive") {
    // Emulates ACP server whose `PromptResponse.usage.inputTokens` already includes cached tokens.
    update({ sessionUpdate: "usage_update", used: 10500, size: 200000 });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
    end("end_turn", {
      usage: {
        inputTokens: 10000,
        outputTokens: 500,
        cachedReadTokens: 6000,
        cachedWriteTokens: 0,
        totalTokens: 10500,
      },
    });
  } else if (text === "approve") {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "call-2",
      title: "Run rm",
      kind: "execute",
      status: "pending",
      rawInput: { command: "rm x" },
    });
    request(
      "session/request_permission",
      {
        sessionId,
        toolCall: { toolCallId: "call-2", title: "Run rm", kind: "execute", rawInput: { command: "rm x" } },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "proceed_always", name: "Allow for this session", kind: "allow_always" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
      (res) => {
        const allowed = res.outcome?.outcome === "selected" && res.outcome.optionId.startsWith("proceed");
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-2",
          status: allowed ? "completed" : "failed",
          content: [],
        });
        end("end_turn");
      },
    );
  } else if (text === "approve-tiers") {
    const cases = [
      {
        toolCallId: "tier-read",
        title: "Read README.md",
        kind: "read",
        locations: [{ path: "/w/README.md", line: 1 }],
        rawInput: { path: "/w/README.md" },
      },
      {
        toolCallId: "tier-write",
        title: "Edit app.ts",
        kind: "edit",
        locations: [{ path: "/w/src/app.ts", line: 12 }],
        rawInput: { path: "/w/src/app.ts" },
      },
      {
        toolCallId: "tier-exec",
        title: "Run tests",
        kind: "execute",
        rawInput: { command: "pnpm test", cwd: "/w" },
      },
      {
        toolCallId: "tier-delete",
        title: "Delete legacy.ts",
        kind: "delete",
        locations: [{ path: "/w/legacy.ts" }],
        rawInput: { path: "/w/legacy.ts" },
      },
    ];
    const nextCase = (index) => {
      if (index >= cases.length) return end("end_turn");
      const tc = cases[index];
      request(
        "session/request_permission",
        {
          sessionId,
          toolCall: tc,
          options: [
            { optionId: "proceed_once", name: "", kind: "allow_once" },
            { optionId: "cancel", name: "", kind: "reject_once" },
          ],
        },
        () => nextCase(index + 1),
      );
    };
    nextCase(0);
  } else if (text === "hang") {
    request(
      "session/request_permission",
      {
        sessionId,
        toolCall: { toolCallId: "call-3", title: "Run sleep" },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
      () => {},
    );
  } else if (text === "crash") {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } });
    setTimeout(() => process.exit(3), 20);
  } else if (text === "disconnect") {
    request("session/request_permission", { sessionId, toolCall: { toolCallId: "call-4" }, options: [] }, () => {});
    // Break the protocol stream while the readline handler still holds stdin open.
    process.stdout.end();
  } else if (text === "refuse") {
    end("refusal");
  } else if (text === "parallel-clarify") {
    let pending = 4;
    const respond = () => {
      if (--pending === 0) end("end_turn");
    };
    const form = {
      sessionId,
      mode: "form",
      message: "Pick a color",
      requestedSchema: {
        type: "object",
        required: ["answer"],
        properties: { answer: { type: "array", items: { type: "string", enum: ["red", "blue"] } } },
      },
    };
    request("elicitation/create", { ...form, sessionId: "unrelated" }, respond);
    request("elicitation/create", form, respond);
    request(
      "session/request_permission",
      {
        sessionId,
        toolCall: {
          toolCallId: "clarify-41",
          title: "Pick a companion",
          rawInput: { question: "Pick a companion", choices: ["Cat"] },
        },
        options: [
          { optionId: "choice-0", name: "Cat", kind: "allow_once" },
          { optionId: "skip", name: "Skip", kind: "reject_once" },
        ],
      },
      respond,
    );
    request(
      "session/request_permission",
      {
        sessionId,
        toolCall: { toolCallId: "edit-42", title: "Edit a.ts", kind: "edit" },
        options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }],
      },
      respond,
    );
  } else if (text === "agy-interaction") {
    request(
      "session/request_permission",
      {
        sessionId,
        toolCall: { toolCallId: "interaction_1", title: "Pick target environment" },
        options: [
          { optionId: "opt_staging", name: "Staging", kind: "allow_once" },
          { optionId: "opt_prod", name: "Production", kind: "allow_once" },
        ],
      },
      (res) => {
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Picked ${res.outcome?.optionId ?? "none"}` },
        });
        end("end_turn");
      },
    );
  } else if (text === "agy-elicitation") {
    request(
      "elicitation/create",
      {
        sessionId,
        mode: "form",
        message: "Clarify preferences",
        requestedSchema: {
          type: "object",
          properties: {
            scope: {
              type: "string",
              title: "记忆作用域偏好?",
              oneOf: [
                { const: "workspace", title: "(Recommended) 按工作区记住" },
                { const: "global", title: "全局共享记忆" },
              ],
            },
            scope_other: {
              type: "string",
              title: "Other",
            },
            facets: {
              type: "array",
              title: "需要记住哪些字段?",
              items: {
                anyOf: [
                  { const: "model", title: "模型" },
                  { const: "effort", title: "思考档位" },
                ],
              },
            },
            facets_other: {
              type: "string",
              title: "Other",
            },
          },
          required: ["scope"],
        },
      },
      (res) => {
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Elicited ${JSON.stringify(res)}` },
        });
        end("end_turn");
      },
    );
  } else if (text === "agy-warn-approval") {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "call-agy-1",
      title: "Run command",
      kind: "execute",
      status: "pending",
      rawInput: { CommandLine: "echo hi", WorkingDirectory: "/w/sub" },
    });
    request(
      "session/request_permission",
      {
        sessionId,
        toolCall: {
          toolCallId: "call-agy-1",
          title: "Run command",
          kind: "execute",
          rawInput: { CommandLine: "echo hi", WorkingDirectory: "/w/sub" },
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          {
            optionId: "allow_always",
            name: "Allow always",
            kind: "allow_always",
            _meta: { "agy.security.warning": { message: "Allows arbitrary shell execution" } },
          },
        ],
      },
      () => {
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-agy-1",
          status: "completed",
          rawOutput: { combined_output: "hi\n", exit_code: 0 },
        });
        end("end_turn");
      },
    );
  } else if (process.env.FAKE_ACP_MESSAGE) {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: process.env.FAKE_ACP_MESSAGE } });
    end("end_turn");
  } else if (text === "agy-401-notice") {
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "⚠ UNAUTHENTICATED (code 401): OAuth token expired" },
    });
    end("end_turn");
  } else if (text === "agy-rebuild-notice") {
    update({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "Agent connection was lost and could not be re-established: Failed to rebuild agent: missing state",
      },
    });
    end("end_turn");
  } else if (text === "agy-retry-notice") {
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "⚠ Model produced invalid output." },
    });
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Recovered." },
    });
    end("end_turn");
  } else if (text === "agy-subagent-async" || text === "agy-subagent-bg-after-turn") {
    // Emulates real Antigravity (`agy 1.5.25`) ACP + disk transcript behavior:
    // `invoke_subagent` returns immediately with empty output on ACP while the real child runs
    // asynchronously and writes its execution steps to `<appDataDir>/brain/<childId>/.system_generated/logs/transcript_full.jsonl`.
    const appData = process.env.ANTIGRAVITY_APP_DATA_DIR;
    const childId = "agy-child-1111-2222-3333-444455556666";
    const appendJsonl = (convId, row) => {
      if (!appData) return;
      const dir = join(appData, "brain", convId, ".system_generated", "logs");
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, "transcript_full.jsonl"), `${JSON.stringify(row)}\n`, "utf8");
    };
    const promptText = "Audit project multi-folder import flow";
    update({
      sessionUpdate: "tool_call",
      toolCallId: "call_agy_sub_1",
      title: "Run invoke_subagent",
      kind: "other",
      status: "in_progress",
      rawInput: { TypeName: "research", Role: "Project Import Auditor", Prompt: promptText },
    });
    // Launch completes immediately on ACP with empty output (real agy 1.5.25 behavior).
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_agy_sub_1",
      status: "completed",
      content: [],
    });
    appendJsonl(sessionId, {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        { name: "invoke_subagent", args: { TypeName: "research", Role: "Project Import Auditor", Prompt: promptText } },
      ],
    });
    const childLogUri = appData
      ? pathToFileURL(join(appData, "brain", childId, ".system_generated", "logs", "transcript.jsonl")).href
      : "";
    appendJsonl(sessionId, {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: `Created At: 2026-12-06T19:00:00+08:00\nCompleted At: 2026-12-06T19:00:01+08:00\nCreated the following subagent:\n{\n  "conversationId": "${childId}",\n  "logAbsoluteUri": "${childLogUri}"\n}`,
    });
    appendJsonl(childId, {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T11:00:00Z sender=${sessionId} priority=MESSAGE_PRIORITY_HIGH content=${promptText}\n</SYSTEM_MESSAGE>`,
    });
    appendJsonl(childId, {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-4-neon-xhigh",
      thinking: "Inspecting workspace import dialog and host command validation.",
      tool_calls: [
        { name: "update_steps", args: { steps: [{ title: "Audit import flow", status: "in_progress" }] } },
        { name: "read_file", args: { Path: join(process.cwd(), "README.md"), StartLine: 1, EndLine: 20 } },
        { name: "run_command", args: { CommandLine: "echo audit-ok", toolSummary: "Verify workspace check" } },
      ],
    });
    appendJsonl(childId, {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: "Steps updated.",
    });
    appendJsonl(childId, {
      step_index: 3,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: "Created At: 2026-12-06T19:00:01+08:00\nShowing lines 1-20\n# Demo",
    });
    appendJsonl(childId, {
      step_index: 4,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: "Created At: 2026-12-06T19:00:01+08:00\nCommand exited with code 0.\n\nCommand output:\naudit-ok",
    });
    const finishChild = () => {
      appendJsonl(childId, {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          {
            name: "send_message",
            args: {
              Recipient: sessionId,
              Message: "# Import Flow Audit\n\nVerified multi-folder workspace registration and nested path guards.",
            },
          },
        ],
      });
      appendJsonl(childId, {
        step_index: 6,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: `Created At: 2026-12-06T19:00:03+08:00\nMessage sent to "${sessionId}".`,
      });
      appendJsonl(childId, {
        step_index: 7,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Sent the line-referenced audit report to the parent agent.",
      });
      appendJsonl(sessionId, {
        step_index: 3,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T11:00:03Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=# Import Flow Audit\n\nVerified multi-folder workspace registration and nested path guards.\n</SYSTEM_MESSAGE>`,
      });
    };
    if (text === "agy-subagent-bg-after-turn") {
      // Parent turn finishes first while background subagent is still bound and running;
      // child finishes asynchronously 250ms later after the parent turn ended.
      setTimeout(() => {
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Subagent launched in background." },
        });
        end("end_turn");
        setTimeout(finishChild, 250);
      }, 500);
    } else {
      setTimeout(() => {
        finishChild();
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Received subagent audit report." },
        });
        end("end_turn");
      }, 120);
    }
  } else if (text === "agy-subagent-launch-fail") {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "call_agy_fail_1",
      title: "Run invoke_subagent",
      kind: "other",
      status: "in_progress",
      rawInput: { TypeName: "missing", Role: "Broken Worker", Prompt: "Will fail" },
    });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_agy_fail_1",
      status: "failed",
      rawOutput: { output: "Unknown subagent type: missing" },
    });
    end("end_turn");
  } else if (text === "agy-subagent-nodisk") {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "call_agy_nodisk_1",
      title: "Run invoke_subagent",
      kind: "other",
      status: "in_progress",
      rawInput: { TypeName: "research", Role: "No Disk Worker", Prompt: "Check" },
    });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_agy_nodisk_1",
      status: "completed",
      content: [],
    });
    end("end_turn");
  } else if (text === "process-handles") {
    const result = (toolCallId, title, rawInput, rawOutput, status = "completed", extra = {}) => {
      update({ sessionUpdate: "tool_call", toolCallId, title, rawInput, status: "in_progress", ...extra });
      update({ sessionUpdate: "tool_call_update", toolCallId, rawOutput, status, ...extra });
    };
    const kilo = (id, action, status) =>
      result(id, "background_process", { action }, { metadata: { processID: "bgp_1", status } });
    result(
      "rejected",
      "background_process",
      { action: "start" },
      {
        error: "Launch failed",
        metadata: { processID: "bgp_failed", status: "starting" },
      },
    );
    kilo("foreign", "status", "ready");
    kilo("start", "start", "running");
    kilo("check", "status", "ready");
    kilo("stop", "stop", "stopped");
    kilo("next", "start", "ready");
    const shell = { metadata: { shellID: "sh_1", status: "running" } };
    result("failed", "shell", {}, shell, "failed");
    result("pending", "shell", {}, shell, "in_progress");
    result("shell-error", "shell", {}, { ...shell, error: "Launch failed" });
    result("child", "shell", {}, shell, "completed", { _meta: { "opencode/child-session": { id: "sub1" } } });
    result("interrupted", "shell", {}, { metadata: { shellID: "sh_2", interrupted: true } }, "failed");
    result("shell", "shell", {}, shell);
    result("notice", "shell", {}, { metadata: { shellID: "sh_1", source: "shell", state: "completed" } });
    result("late", "shell", {}, shell);
    result("failed-child", "shell", {}, { metadata: { shellID: "sh_2", status: "running" } });
    result("stale", "shell", {}, { metadata: { shellID: "sh_3", status: "running", exit: 0 } });
    result("another", "shell", {}, { metadata: { shellID: "sh_4", status: "running" } });
    const details = (status) => ({ details: { task_id: "bg_1", status } });
    result("delegate", "agent", {}, details("started"));
    result("foreground", "bash", {}, { details: { task_id: "fg", status: "started", execution_mode: "foreground" } });
    result("bash", "bash", {}, details("auto_promoted"));
    result("poll", "task_output", {}, details("running"));
    result(
      "query",
      "task_query",
      {},
      {
        details: {
          next_cursor: "more",
          tasks: [
            { task_id: "bg_agent", kind: "subagent", status: "running" },
            { task_id: "bg_child", parent_task_id: "bg_agent", kind: "bash", status: "running" },
            { task_id: "fg", kind: "bash", status: "running", execution_mode: "foreground" },
            { task_id: "ended", kind: "bash", status: "running", ended_at: 123 },
            { task_id: "bg_other", kind: "bash", status: "running" },
          ],
        },
      },
    );
    result(
      "query-one",
      "task_query",
      {},
      { details: { task: { task_id: "bg_other", kind: "bash", status: "failed" } } },
    );
    result("done", "task_output", {}, details("succeeded"));
    result("background", "bash", {}, details("started"));
    end("end_turn");
  } else if (text === "kimi-execute") {
    update({ sessionUpdate: "tool_call", toolCallId: "2:call-a", title: "Bash", status: "pending" });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "2:call-a",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "sleep 16" },
    });
    end("end_turn");
  } else if (text === "hermes-execute") {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "terminal",
      title: "Terminal",
      kind: "execute",
      status: "in_progress",
    });
    update({ sessionUpdate: "tool_call_update", toolCallId: "terminal", status: "completed" });
    end("end_turn");
  } else if (text === "native-jobs") {
    const job = (type, jobId, state) =>
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: `tool-${jobId}`,
        status: "completed",
        rawOutput: { details: { async: { type, jobId, state } } },
      });
    job("bash", "b", "running");
    job("task", "agent", "running");
    job("bash", "b", "running");
    job("eval", "e", "running");
    job("bash", "b", "completed");
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "shell",
      status: "completed",
      rawOutput: { details: { backgroundJobs: [{ id: "child", token: 1, label: "sleep" }] } },
    });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "jobs",
      status: "completed",
      rawOutput: {
        details: {
          op: "jobs",
          jobs: [
            { type: "bash", id: "child", status: "failed" },
            { type: "task", id: "agent", status: "running" },
          ],
        },
      },
    });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "wait-1",
      status: "completed",
      rawOutput: { details: { op: "wait", jobs: [{ type: "eval", id: "e", status: "cancelled" }] } },
    });
    end("end_turn");
  } else if (text === "agy-shell-job") {
    const dir = join(process.env.ANTIGRAVITY_APP_DATA_DIR, "brain", sessionId, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const write = (row) => appendFileSync(join(dir, "transcript_full.jsonl"), `${JSON.stringify(row)}\n`);
    const args = { CommandLine: "sleep 10" };
    const id = `${sessionId}/task-2`;
    update({
      sessionUpdate: "tool_call",
      toolCallId: "command",
      title: "Run run_command",
      kind: "execute",
      status: "in_progress",
      rawInput: args,
    });
    write({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "run_command", args }],
    });
    write({
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "RUNNING",
      content: `Tool is running as a background task with task id: ${id}`,
    });
    update({ sessionUpdate: "tool_call_update", toolCallId: "command", status: "completed" });
    end("end_turn");
    setTimeout(
      () =>
        write({
          step_index: 3,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] sender=" +
            id +
            ' content=Task id "' +
            id +
            '" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>',
        }),
      300,
    );
  } else if (text.startsWith("child-order-")) {
    const toolCallId = "spawn-1";
    const subagentSessionId = "native-1";
    const spawn = () =>
      update({
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Task",
        kind: "other",
        status: "in_progress",
        rawInput: { subagent_type: "review", prompt: "Review A" },
      });
    const announce = () =>
      update({
        sessionUpdate: "subagent_spawned",
        subagentSessionId,
        name: "Reviewer",
        task: "Review A",
        _meta: { cursor: { toolCallId } },
      });
    const chunk = () =>
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Child result" },
        _meta: { parentToolCallId: toolCallId },
      });
    if (text === "child-order-wait") {
      update({
        sessionUpdate: "tool_call",
        toolCallId,
        title: process.env.FAKE_WAIT_TITLE || "wait",
        kind: "other",
        status: "in_progress",
      });
      chunk();
    } else {
      if (text === "child-order-native") announce();
      spawn();
      if (text === "child-order-early-stream") chunk();
      if (text === "child-order-result") update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
      if (text !== "child-order-native") announce();
      if (text !== "child-order-early-stream") chunk();
      const finish = {
        sessionUpdate: "subagent_state_update",
        subagentSessionId,
        state: "completed",
        summary: "Child result",
      };
      update(finish);
      update(finish);
      update({ sessionUpdate: "subagent_update", sessionId: subagentSessionId, description: "A description" });
      update({ sessionUpdate: "subagent_update", sessionId: subagentSessionId, title: "Final review" });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: subagentSessionId,
          update: { sessionUpdate: "session_info_update", title: "Title after completion" },
        },
      });
    }
    if (text !== "child-order-result") update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done" } });
    end("end_turn");
  } else if (text === "subagent-acp-all") {
    // 1. Standard ACP subagent_update + child sessionId stream (Devin / ACP v2)
    update({
      sessionUpdate: "subagent_update",
      subagent: {
        sessionId: "acp-sub-1",
        title: "Verify API schema",
        description: "Check OpenAPI definitions",
        state: { state: "running" },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-sub-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Schema OK." } },
      },
    });
    update({
      sessionUpdate: "subagent_update",
      subagent: {
        sessionId: "acp-sub-1",
        title: "Verify API schema",
        state: { state: "idle" },
      },
    });

    // 2. Cursor subagent_spawned + subagent_state_update
    update({
      sessionUpdate: "subagent_spawned",
      subagentSessionId: "cursor-sub-1",
      name: "Cursor Explorer",
      task: "Find unused exports",
      _meta: { cursor: { toolCallId: "cur-tc-1", agentId: "explore", model: "cursor-fast" } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "cursor-sub-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "No unused exports." } },
      },
    });
    update({
      sessionUpdate: "subagent_state_update",
      subagentSessionId: "cursor-sub-1",
      state: "completed",
      summary: "No unused exports",
    });

    // 3. OpenCode _meta["opencode/child-session"] + child_update
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        _meta: {
          "opencode/child-session": { id: "oc-sub-1", parentID: sessionId, depth: 1, title: "OpenCode Worker" },
        },
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OpenCode child reply." } },
      },
    });

    // 4. Tool-call-based ACP subagent (Agy / DSH / Qoder / OMP / Goose / Gemini / Copilot / Cline)
    update({
      sessionUpdate: "tool_call",
      toolCallId: "tc-sub-1",
      title: "invoke_subagent",
      kind: "other",
      status: "in_progress",
      rawInput: { TypeName: "research", Role: "Docs Checker", Prompt: "Check docs parity" },
    });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-sub-1",
      status: "completed",
      rawOutput: { output: "Docs en/zh-CN match." },
    });

    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All subagents complete." } });
    end("end_turn");
  } else if (text === "title-updates") {
    // 1. OpenCode _meta-only session_info_update (no title field) — must be ignored.
    update({ sessionUpdate: "session_info_update", _meta: { opencode: { retry: 1 } } });
    // 2. Placeholder & injected prompt titles — must be ignored.
    update({ sessionUpdate: "session_info_update", title: "New session - 2026-12-04T02:00:00.000Z" });
    update({ sessionUpdate: "session_info_update", title: "<ramulus-library-context>\n## Ramulus Environment" });
    update({ sessionUpdate: "session_info_update", title: "## Ramulus Environment" });
    update({ sessionUpdate: "session_info_update", title: "New thread" });
    // 3. Real root title with quotes — must be sanitized and emitted once.
    update({ sessionUpdate: "session_info_update", title: '  "Fix Streaming Parser"  ' });
    // 4. Duplicate identical title — must be deduplicated.
    update({ sessionUpdate: "session_info_update", title: "Fix Streaming Parser" });
    // 5. Subagent session_info_update — must route to subagent.updated, NOT root session.title.
    update({
      sessionUpdate: "subagent_update",
      subagent: { sessionId: "acp-sub-title", title: "Initial Sub", state: { state: "running" } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-sub-title",
        update: { sessionUpdate: "session_info_update", title: "Inspect AST" },
      },
    });
    end("end_turn");
  } else if (text === "list-title-turn") {
    sessionTitle = process.env.FAKE_ACP_LIST_TITLE || "OpenCode Generated Title";
    end("end_turn");
  } else if (text === "grok-jobs") {
    const notify = (method, update, owner = sessionId) =>
      send({ jsonrpc: "2.0", method, params: { sessionId: owner, update } });
    const start = { sessionUpdate: "task_backgrounded", task_id: "a", tool_call_id: "call-a" };
    const snap = (tasks, truncated = false) =>
      notify("_x.ai/session_notification", { sessionUpdate: "background_tasks", tasks, truncated });
    const row = { kind: "bash", status: "running", task_id: "a" };
    const complete = { sessionUpdate: "task_completed", task_snapshot: { task_id: "a", completed: true } };
    notify("_x.ai/task_backgrounded", start, "child");
    notify("_x.ai/task_backgrounded", { ...start, task_id: "m", monitor_description: "watch" });
    notify("_x.ai/task_backgrounded", start);
    notify("_x.ai/task_backgrounded", start);
    snap([row, { ...row, task_id: "m", kind: "monitor" }]);
    snap([{ ...row, task_id: "b" }], true);
    snap([{}]);
    notify("_x.ai/task_completed", complete, "other");
    snap([row, { ...row, task_id: "b", status: "failed" }]);
    end("end_turn");
    setTimeout(() => {
      notify("_x.ai/task_completed", complete);
      snap([]);
    }, 80);
  } else if (text === "usage-grok") {
    // Emulates Grok Build `_x.ai/session/update` `turn_completed` usage when `PromptResponse` omits `usage`.
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "grok ok" } });
    send({
      jsonrpc: "2.0",
      method: "_x.ai/session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "turn_completed",
          stop_reason: "end_turn",
          usage: {
            inputTokens: 42000,
            outputTokens: 600,
            totalTokens: 42600,
            cachedReadTokens: 30000,
            cacheCreationTokens: 0,
            reasoningTokens: 200,
          },
        },
      },
    });
    end("end_turn");
  } else if (text === "goal-grok") {
    send({
      jsonrpc: "2.0",
      method: "_x.ai/session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "goal_updated",
          objective: "Ship Grok feature",
          phase: "active",
          finished_subagent_tokens: 210,
          live_turn_count: 1,
          elapsed_seconds: 5,
        },
      },
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working on Grok goal" } });
    end("end_turn");
  } else if (text === "goal-codebuddy") {
    update({
      sessionUpdate: "session_info_update",
      _meta: {
        "codebuddy.ai/goalStatus": {
          kind: "set",
          condition: "Verify CodeBuddy tests",
          createdAt: Date.now() - 4000,
        },
      },
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working on CodeBuddy goal" } });
    end("end_turn");
  } else if (text === "/goal pause" && process.env.FAKE_ACP_GOAL_ECHO === "grok") {
    send({
      jsonrpc: "2.0",
      method: "_x.ai/session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "goal_updated",
          objective: "Ship Grok feature",
          phase: "paused",
          finished_subagent_tokens: 210,
          elapsed_seconds: 5,
        },
      },
    });
    end("end_turn");
  } else if (text === "/goal pause" && process.env.FAKE_ACP_GOAL_ECHO === "codebuddy") {
    update({
      sessionUpdate: "session_info_update",
      _meta: {
        "codebuddy.ai/goalStatus": {
          kind: "paused",
          condition: "Verify CodeBuddy tests",
        },
      },
    });
    end("end_turn");
  } else if (text === "/goal resume" && process.env.FAKE_ACP_GOAL_ECHO === "grok") {
    send({
      jsonrpc: "2.0",
      method: "_x.ai/session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "goal_updated",
          objective: "Ship Grok feature",
          phase: "active",
          finished_subagent_tokens: 260,
          elapsed_seconds: 8,
        },
      },
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Resumed Grok goal" } });
    end("end_turn");
  } else if (text.startsWith("/compact ")) {
    const compactionId = text.slice(9);
    const frame = { sessionUpdate: "compaction_update", compactionId };
    update({ ...frame, status: "completed" }, "foreign");
    update({ ...frame, status: "in_progress", summary: [{ type: "text", text: "Draft" }] });
    update({ ...frame, status: "in_progress", summary: null });
    for (const chunk of ["Keep ", "tests"]) {
      update({ sessionUpdate: "compaction_summary_chunk", compactionId, content: { type: "text", text: chunk } });
    }
    if (compactionId !== "in_progress") {
      if (compactionId === "failed") update({ ...frame, status: "in_progress", error: "Compaction failed" });
      update({ ...frame, status: compactionId });
      update({ ...frame, status: compactionId });
    }
    end("end_turn");
  } else if (text === "compact-now" || text.endsWith("\ncompact-now")) {
    update({
      sessionUpdate: "compaction_update",
      summary: "Compacted earlier turns.",
      tokensBefore: 120000,
      tokensAfter: 18000,
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compacted." } });
    end("end_turn");
  } else {
    end("end_turn");
  }
}

onFrames((frame) => {
  if (!frame.method) {
    const callback = waiting.get(frame.id);
    waiting.delete(frame.id);
    callback?.(frame.result ?? {});
    return;
  }
  const { id, method, params } = frame;
  switch (method) {
    case "initialize":
      if (process.env.FAKE_ACP_CATALOG_DB && process.env.OPENCODE_DB) {
        writeFileSync(process.env.OPENCODE_DB, "isolated", { flag: "wx" });
        log({ catalogDb: process.env.OPENCODE_DB });
      }
      if (process.env.FAKE_ACP_LOG_ENV) {
        log({
          launchEnv: {
            disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
            apiKeyMarker: process.env.RAMULUS_AGY_USE_API_KEY ?? null,
            geminiApiKey: process.env.GEMINI_API_KEY ?? null,
            appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR ?? null,
          },
        });
      }
      return result(id, {
        protocolVersion: Number(process.env.FAKE_ACP_PROTOCOL_VERSION ?? 1),
        agentCapabilities: {
          ...(process.env.FAKE_DROID_AUTH ? { auth: { status: {} } } : {}),
          ...(process.env.FAKE_ACP_IMAGE ? { promptCapabilities: { image: true } } : {}),
          ...(process.env.FAKE_ACP_NO_SESSIONS
            ? {}
            : {
                loadSession: true,
                sessionCapabilities: {
                  ...(process.env.FAKE_ACP_RESUME ? { resume: {} } : {}),
                  ...(process.env.FAKE_ACP_CLOSE ? { close: {} } : {}),
                  ...(process.env.FAKE_ACP_DELETE ? { delete: {} } : {}),
                  ...(process.env.FAKE_ACP_FORK ? { fork: {} } : {}),
                  ...(process.env.FAKE_ACP_LIST ? { list: {} } : {}),
                },
              }),
          ...(process.env.FAKE_ACP_AGY_STYLE || process.env.FAKE_ACP_DEVIN_RENAME
            ? {
                _meta: {
                  ...(process.env.FAKE_ACP_AGY_STYLE
                    ? { antigravity: { tier: true, systemPrompt: { append: true } } }
                    : {}),
                  ...(process.env.FAKE_ACP_DEVIN_RENAME ? { "cognition.ai/sessionRename": true } : {}),
                },
              }
            : {}),
        },
        authMethods: [{ id: "login", name: "Login" }],
        agentInfo: {
          name: process.env.FAKE_ACP_NAME ?? (process.env.FAKE_ACP_AGY_STYLE ? "Antigravity ACP Server" : "fake-acp"),
          version: process.env.FAKE_VERSION ?? "1.5.22",
        },
        ...(process.env.FAKE_MINIMAX
          ? {
              _meta: {
                "minimax-code/extensions": {
                  version: 1,
                  methods: [
                    "mcode/session/steer",
                    "mcode/session/goal/get",
                    "mcode/session/goal/patch",
                    "mcode/session/goal/clear",
                  ],
                  notifications: ["mcode/session/goal_update"],
                },
              },
            }
          : {}),
        ...(process.env.FAKE_ACP_GROK_STYLE
          ? {
              _meta: {
                grokShell: true,
                agentVersion: "1.0.97",
                modelState: {
                  currentModelId: "grok-4.6",
                  availableModels: [
                    {
                      modelId: "grok-4.6",
                      name: "Grok 4.6",
                      _meta: {
                        totalContextTokens: 500000,
                        supportsReasoningEffort: true,
                        reasoningEffort: "high",
                        reasoningEfforts: [
                          { id: "low", value: "low", default: false },
                          { id: "medium", value: "medium", default: false },
                          { id: "high", value: "high", default: true },
                          { id: "xhigh", value: "xhigh", default: false },
                        ],
                      },
                    },
                    {
                      modelId: "grok-4.5",
                      name: "Grok 4.5",
                      _meta: {
                        totalContextTokens: 500000,
                        supportsReasoningEffort: true,
                        reasoningEffort: "medium",
                        reasoningEfforts: [
                          { id: "low", value: "low", default: false },
                          { id: "medium", value: "medium", default: true },
                          { id: "high", value: "high", default: false },
                        ],
                      },
                    },
                  ],
                },
              },
            }
          : {}),
      });
    case "auth/status":
      return result(id, { state: process.env.FAKE_DROID_AUTH });
    case "mcode/session/goal/get":
      return result(id, { goal: miniMaxGoal });
    case "mcode/session/goal/patch":
      miniMaxGoal = { ...miniMaxGoal, ...params };
      return result(id, { goal: miniMaxGoal });
    case "mcode/session/goal/clear":
      miniMaxGoal = null;
      return result(id, { cleared: true });
    case "mcode/session/steer":
      return result(id, { mode: "steered", turnId: "t1" });
    case "session/new": {
      if (process.env.FAKE_ACP_DISCOVERY) {
        const argv = process.argv.slice(2);
        const nativeHome =
          process.env.FAKE_ACP_DISCOVERY === "agy"
            ? join(argv[argv.lastIndexOf("--gemini-dir") + 1], argv[argv.lastIndexOf("--app-data-dir") + 1])
            : process.env.FAKE_ACP_DISCOVERY === "omp"
              ? argv[argv.lastIndexOf("--session-dir") + 1]
              : process.env.DSH_HOME;
        const input = process.env.FAKE_ACP_DISCOVERY === "agy" ? "antigravity-oauth-token" : ".credentials.yaml";
        log({ discovery: { nativeHome, copiedInput: existsSync(join(nativeHome, input)) } });
        writeFileSync(join(nativeHome, "discovery-artifact"), "");
        if (process.env.FAKE_ACP_DISCOVERY_STALL) return;
      }
      if (process.env.FAKE_AUTH_DNS)
        return error(id, -32000, "Authentication required", "dial tcp: lookup accounts.example: no such host");
      if (process.env.FAKE_AUTH_REQUIRED) return error(id, -32000, "Authentication required");
      if (process.env.FAKE_GOOSE_CONFIG_REQUIRED) {
        return error(
          id,
          -32603,
          "Internal error",
          "Failed to resolve provider and model: Configuration value not found: GOOSE_PROVIDER",
        );
      }
      const cmdPayload = {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "init", description: "Initialize project guide" },
          { name: "plan", description: "Create a plan", input: { hint: "<topic>" } },
        ],
      };
      if (process.env.FAKE_ACP_COMMANDS_JSON)
        cmdPayload.availableCommands = JSON.parse(process.env.FAKE_ACP_COMMANDS_JSON);
      if (process.env.FAKE_ACP_FOREIGN) {
        update(
          { ...cmdPayload, availableCommands: [{ name: "skill:goal", description: "Foreign skill" }] },
          "unrelated",
        );
        update({ sessionUpdate: "session_info_update", title: "Foreign title" }, "unrelated");
      }
      if (process.env.FAKE_ACP_EMPTY_FIRST) update({ ...cmdPayload, availableCommands: [] });
      // Copilot CLI emits available_commands_update BEFORE session/new replies!
      if (process.env.FAKE_ACP_PRE_TITLE) {
        update({ sessionUpdate: "session_info_update", title: process.env.FAKE_ACP_PRE_TITLE });
      }
      if (process.env.FAKE_ACP_PRE_COMMANDS) {
        update(cmdPayload);
      } else if (process.env.FAKE_ACP_POST_COMMANDS) {
        setTimeout(() => update(cmdPayload), 10);
      }
      if (process.env.FAKE_ACP_CURRENT_MODEL) {
        return result(id, {
          sessionId,
          modes: MODES,
          models: {
            currentModelId: process.env.FAKE_ACP_CURRENT_MODEL,
            availableModels: [
              { modelId: "m1", name: "M1" },
              ...(process.env.FAKE_ACP_EXTRA_MODEL
                ? [{ modelId: process.env.FAKE_ACP_EXTRA_MODEL, name: "Extra" }]
                : []),
            ],
          },
        });
      }
      if (process.env.FAKE_ACP_AGY_STYLE) {
        return result(id, {
          sessionId,
          modes: MODES,
          configOptions: configOptions(),
          models: { currentModelId: "gemini-4-neon-high", availableModels: agyAvailableModels },
          _meta: { antigravity: { tier: { name: "Google AI Ultra", id: "g1-ultra-tier" } } },
        });
      }
      return result(id, {
        sessionId,
        modes: MODES,
        configOptions: configOptions(),
        ...(process.env.FAKE_ACP_NEW_TITLE ? { title: process.env.FAKE_ACP_NEW_TITLE } : {}),
      });
    }
    case "_x.ai/task/list": {
      const row = {
        kind: "bash",
        task_id: "restored",
        is_backgrounded: true,
        completed: false,
        owner_session_id: sessionId,
      };
      return result(id, {
        result: {
          tasks: [
            row,
            { ...row, task_id: "other", owner_session_id: "other" },
            { ...row, task_id: "fg", is_backgrounded: false },
            { ...row, task_id: "done", completed: true },
          ],
        },
      });
    }
    case "session/load":
      if (params.sessionId === "missing") return error(id, -32002, "Resource not found: missing");
      sessionId = params.sessionId;
      // History replay that the adapter must not re-emit.
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old answer" } });
      if (process.env.FAKE_ACP_LOAD_TITLE) {
        update({ sessionUpdate: "session_info_update", title: process.env.FAKE_ACP_LOAD_TITLE });
      }
      return result(id, { modes: MODES, configOptions: configOptions() });
    case "session/resume":
      sessionId = params.sessionId;
      return result(id, { modes: MODES, configOptions: configOptions() });
    case "session/fork":
      if (params.sessionId === "missing") return error(id, -32002, "Resource not found: missing");
      sessionId = process.env.FAKE_ACP_DUPLICATE_FORK_ID ? params.sessionId : `${params.sessionId}-fork`;
      if (process.env.FAKE_ACP_AGY_STYLE) {
        return result(id, {
          sessionId,
          modes: MODES,
          configOptions: configOptions(),
          models: { currentModelId: "gemini-4-neon-high", availableModels: agyAvailableModels },
          _meta: { antigravity: { tier: { name: "Google AI Ultra", id: "g1-ultra-tier" } } },
        });
      }
      return result(id, { sessionId, modes: MODES, configOptions: configOptions() });
    case "session/delete":
      return result(id, {});
    case "session/list": {
      listCalls += 1;
      if (process.env.FAKE_ACP_LIST_REQUIRE_NO_CWD && params?.cwd) {
        return result(id, { sessions: [] });
      }
      const delayed = process.env.FAKE_ACP_LIST_DELAYED_TITLE;
      const firstTitle = process.env.FAKE_ACP_LIST_FIRST_TITLE || "New session - 2026-12-04T02:00:00.000Z";
      const title = delayed ? (listCalls === 1 ? firstTitle : delayed) : sessionTitle;
      return result(id, {
        sessions: [
          {
            sessionId,
            cwd: process.env.FAKE_ACP_LIST_CWD || (params?.cwd ?? "/w"),
            ...(title ? { title } : {}),
            updatedAt: "2026-12-04T02:00:00.000Z",
          },
        ],
      });
    }
    case "_cognition.ai/session/rename": {
      if (!process.env.FAKE_ACP_DEVIN_RENAME) return error(id, -32601, "Method not found");
      sessionTitle = params.title;
      update({ sessionUpdate: "session_info_update", title: params.title });
      return result(id, {});
    }
    case "session/close":
      if (process.env.FAKE_ACP_CLOSE_ERROR) return error(id, -32603, "Close failed");
      return result(id, {});
    case "session/set_model":
      if (!process.env.FAKE_ACP_FAMILY_ONLY || !agyAvailableModels.some((m) => m.modelId === params.modelId))
        return error(id, -32602, "Unknown variant");
      return result(id, {});
    case "session/set_mode":
      if (process.env.FAKE_ACP_MODE_ECHO) {
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `[MODE_UPDATE] ${params.modeId}` },
        });
      }
      return result(id, {});
    case "session/set_config_option":
      if (params.configId !== process.env.FAKE_ACP_IGNORE_CONFIG) {
        if (params.configId === "model") {
          model = params.value;
          effort = model === "m1" ? defaultEffort : "medium";
        } else if (params.configId === effortId()) {
          if (process.env.FAKE_ACP_EFFORT_ONLY) {
            if (params.type !== "boolean" || typeof params.value !== "boolean")
              return error(id, -32602, "Expected boolean");
            effort = params.value ? "on" : "off";
          } else {
            effort = params.value;
          }
        } else if (process.env.FAKE_MINIMAX && params.configId === "permissionMode") {
          miniMaxPermission = params.value;
        } else if (process.env.FAKE_ACP_COPILOT_PERMS && params.configId === "allow_all") {
          if (!["off", "auto", "on"].includes(params.value)) {
            return error(id, -32602, "Invalid allow_all value");
          }
          copilotAllowAll = params.value;
        } else if (process.env.FAKE_ACP_CLINE_PERMS && params.configId === "auto_approve") {
          if (params.type !== "boolean" || typeof params.value !== "boolean") {
            return error(id, -32602, "Invalid params: expected boolean type and value");
          }
          clineAutoApprove = params.value;
        } else {
          return error(id, -32602, "Unknown configuration option");
        }
      }
      return result(id, { configOptions: configOptions() });
    case "session/prompt":
      activePrompt = id;
      setTimeout(() => scenario(params.prompt?.[0]?.text ?? "", id), 5);
      return;
    case "session/cancel": {
      if (activePrompt !== null) {
        const promptId = activePrompt;
        activePrompt = null;
        setTimeout(() => result(promptId, { stopReason: "cancelled" }), 10);
      }
      return;
    }
    default:
      if (id !== undefined) return error(id, -32601, `Method not found: ${method}`);
  }
});
