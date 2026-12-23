import { describe, expect, it } from "vitest";
import { compactSubagentSummary, detectSubagentToolCall, isNonSpawnToolName } from "./subagent-detect.ts";

describe("subagent-detect", () => {
  it("recognizes subagent spawn tool shapes across all external CLI dialects", () => {
    expect(
      detectSubagentToolCall("claude", {
        name: "Agent",
        input: {
          subagent_type: "explore",
          description: "Find auth middleware",
          prompt: "Search src/ for JWT verification",
          model: "claude-sonnet-4-6",
          run_in_background: true,
        },
      }),
    ).toEqual({
      title: "Find auth middleware",
      role: "explore",
      prompt: "Search src/ for JWT verification",
      model: "claude-sonnet-4-6",
      background: true,
    });

    expect(
      detectSubagentToolCall("agy", {
        name: "invoke_subagent",
        input: {
          TypeName: "research",
          Role: "Codebase Researcher",
          Prompt: "Inspect SQLite schema",
        },
      }),
    ).toMatchObject({
      title: "Codebase Researcher",
      role: "Codebase Researcher",
      prompt: "Inspect SQLite schema",
      background: true,
    });

    // Real agy 1.5.x ACP emits `title: "Run invoke_subagent"` with no `name` field.
    expect(
      detectSubagentToolCall("agy", {
        title: "Run invoke_subagent",
        kind: "other",
        input: {
          TypeName: "research",
          Role: "UI Auditor",
          Prompt: "Inspect Sidebar",
        },
      }),
    ).toMatchObject({
      title: "UI Auditor",
      role: "UI Auditor",
      prompt: "Inspect Sidebar",
      background: true,
    });

    expect(
      detectSubagentToolCall("deepseek-harness", {
        name: "subagent",
        input: {
          agent: "reviewer",
          task: "Check error handling",
        },
      }),
    ).toMatchObject({
      title: "Check error handling",
      role: "reviewer",
      prompt: "Check error handling",
    });

    expect(
      detectSubagentToolCall("omp", {
        name: "task",
        input: {
          subagent_type: "explorer",
          description: "Map routes",
          prompt: "List all HTTP routes",
        },
      }),
    ).toMatchObject({
      title: "Map routes",
      role: "explorer",
      prompt: "List all HTTP routes",
    });

    expect(
      detectSubagentToolCall("goose", {
        name: "summon",
        input: {
          name: "security-auditor",
          instructions: "Audit command execution sandbox",
        },
      }),
    ).toMatchObject({
      title: "security-auditor",
      prompt: "Audit command execution sandbox",
    });

    expect(
      detectSubagentToolCall("gemini", {
        name: "delegate_to_agent",
        input: {
          agent_name: "docs-writer",
          query: "Update README table",
        },
      }),
    ).toMatchObject({
      title: "docs-writer",
      role: "docs-writer",
      prompt: "Update README table",
    });

    expect(
      detectSubagentToolCall("cline", {
        name: "new_task",
        input: {
          message: "Refactor parser tests",
        },
      }),
    ).toMatchObject({
      title: "Refactor parser tests",
      prompt: "Refactor parser tests",
    });

    // Hermes + prefixed tool dialects (`kiro/`, `kimi/`, `hermes/`, `codebuddy/`, `mcp__<server>__`).
    expect(
      detectSubagentToolCall("hermes", {
        name: "delegate_task",
        input: { role: "researcher", prompt: "Inspect Hermes config" },
      }),
    ).toMatchObject({
      title: "Inspect Hermes config",
      role: "researcher",
      prompt: "Inspect Hermes config",
    });

    expect(
      detectSubagentToolCall("hermes", {
        name: "hermes/use_subagent",
        input: { agent: "reviewer", task: "Check YAML output" },
      }),
    ).toMatchObject({
      title: "Check YAML output",
      role: "reviewer",
      prompt: "Check YAML output",
    });

    expect(
      detectSubagentToolCall("kiro", {
        name: "kiro/use_subagent",
        input: { agent_name: "spec-author", prompt: "Draft requirements" },
      }),
    ).toMatchObject({
      title: "spec-author",
      role: "spec-author",
      prompt: "Draft requirements",
    });

    expect(
      detectSubagentToolCall("kimi", {
        name: "kimi/task",
        input: { description: "Analyze bundle", prompt: "Check chunk sizes" },
      }),
    ).toMatchObject({
      title: "Analyze bundle",
      prompt: "Check chunk sizes",
    });

    expect(
      detectSubagentToolCall("codebuddy", {
        name: "codebuddy/agent",
        input: { description: "Run audit", prompt: "Scan routes" },
      }),
    ).toMatchObject({
      title: "Run audit",
      prompt: "Scan routes",
    });

    expect(
      detectSubagentToolCall("claude", {
        name: "mcp__ramulus_orch__delegate_task",
        input: { description: "Delegated worker", prompt: "Fix test suite" },
      }),
    ).toMatchObject({
      title: "Delegated worker",
      prompt: "Fix test suite",
    });
  });

  it("rejects non-spawn utility/management/todo tools via denylist", () => {
    expect(detectSubagentToolCall("claude", { name: "list_subagent_models", input: {} })).toBeNull();
    expect(detectSubagentToolCall("agy", { name: "manage_subagents", input: { action: "list" } })).toBeNull();
    expect(detectSubagentToolCall("agy", { title: "Run manage_subagents", input: { Action: "list" } })).toBeNull();
    expect(
      detectSubagentToolCall("agy", { title: "Run send_message", input: { Recipient: "x", Message: "hi" } }),
    ).toBeNull();
    expect(detectSubagentToolCall("codex", { name: "wait", input: { id: "a1" } })).toBeNull();
    expect(detectSubagentToolCall("claude", { name: "TodoWrite", input: { todos: [] } })).toBeNull();
    expect(detectSubagentToolCall("claude", { name: "read_file", input: { path: "README.md" } })).toBeNull();
    expect(
      detectSubagentToolCall("claude", { name: "mcp__fs-server__read_file", input: { path: "README.md" } }),
    ).toBeNull();
    expect(detectSubagentToolCall("gemini", { title: "Task list", input: { id: "123", status: "done" } })).toBeNull();
    expect(
      detectSubagentToolCall("pi", { name: "codemode", input: { code: "return await tools.read({ path: 'a.ts' });" } }),
    ).toBeNull();
    expect(
      detectSubagentToolCall("claude", {
        name: "mcp__ramulus_router__run_code",
        input: { code: "return await tools.echo({ msg: 'hi' });" },
      }),
    ).toBeNull();
    expect(detectSubagentToolCall("pi", { name: "subagent_launch", input: { key: "w1", task: "Check" } })).toBeNull();
    expect(isNonSpawnToolName("codemode")).toBe(true);
    expect(isNonSpawnToolName("mcp__ramulus_router__run_code")).toBe(true);
    expect(isNonSpawnToolName("tool_search")).toBe(true);
    expect(isNonSpawnToolName("subagent_launch")).toBe(true);
    expect(isNonSpawnToolName("subagent")).toBe(false);
  });

  it("rejects management calls even with agent-shaped inputs", () => {
    for (const name of [
      "wait_agent",
      "waitAgent",
      "send_input",
      "sendInput",
      "sendMessage",
      "resumeAgent",
      "followup_task",
      "interrupt_agent",
      "listAgents",
    ]) {
      const input = { agent_type: "reviewer", prompt: "Status?" };
      expect(detectSubagentToolCall("pi", { name, input })).toBeNull();
      expect(detectSubagentToolCall("agy", { title: `Run functions.${name}`, input })).toBeNull();
    }
  });

  it("compacts multiline output into a clean bounded summary line", () => {
    expect(compactSubagentSummary(null)).toBeNull();
    expect(compactSubagentSummary("   \n  ")).toBeNull();
    expect(compactSubagentSummary("Line 1\n\n  Line 2  \nLine 3")).toBe("Line 1 Line 2 Line 3");
    const long = "A".repeat(320);
    const compact = compactSubagentSummary(long, 160);
    expect(compact).toHaveLength(160);
    expect(compact?.endsWith("…")).toBe(true);
  });
});
