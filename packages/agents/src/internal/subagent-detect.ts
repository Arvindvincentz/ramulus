// Shared native subagent tool detection and metadata extraction across external Agent adapters.
import type { ExecutorId } from "@ramulus/core";
import { obj, str } from "./json.ts";

export interface DetectedSubagentTool {
  title: string;
  role: string | null;
  prompt: string | null;
  model: string | null;
  background: boolean;
}

const SUBAGENT_TOOL_NAMES = new Set([
  "agent",
  "task",
  "tasktoolcall",
  "invoke_subagent",
  "subagent",
  "spawn_agent",
  "spawn_subagent",
  "run_subagent",
  "delegate_to_agent",
  "delegate_task",
  "delegate",
  "use_subagent",
  "use_subagents",
  "new_task",
  "summon",
  "task_agent",
]);

const NON_SPAWN_TOOL_NAMES = new Set([
  "list_subagent_models",
  "list_agents",
  "listagents",
  "manage_subagents",
  "define_subagent",
  "wait_agent",
  "waitagent",
  "send_input",
  "sendinput",
  "send_message",
  "sendmessage",
  "followup_task",
  "followuptask",
  "resume_agent",
  "resumeagent",
  "close_agent",
  "closeagent",
  "interrupt_agent",
  "interruptagent",
  "kill_task",
  "get_task_output",
  "wait",
  "todo",
  "todowrite",
  "read",
  "read_file",
  "write",
  "write_file",
  "edit",
  "edit_file",
  "bash",
  "shell",
  "run_command",
  "grep",
  "glob",
  "search",
  "web_search",
  "fetch",
  "codemode",
  "code_mode",
  "run_code",
  "tool_search",
  "subagent_launch",
]);

const TOOL_NAMESPACE_PREFIX_RE =
  /^(?:default_api:|platform__|grok\/|x\.ai\/|cursor\/|kiro\/|kimi\/|hermes\/|codebuddy\/|tool:|functions\.|mcp__(?:[^_]|_(?!_))+__)+/i;

function normalizeToolName(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  // Strip namespace prefixes like `default_api:`, `platform__`, `grok/`, `kiro/`, `kimi/`, `hermes/`, `codebuddy/`, `mcp__<server>__`, `tool:`
  const stripped = trimmed.replace(TOOL_NAMESPACE_PREFIX_RE, "");
  return stripped.toLowerCase();
}

function toolTitleToken(title: string | null | undefined): string {
  const target = (title ?? "").trim().replace(/^run\s+/i, "");
  const token = target.replace(TOOL_NAMESPACE_PREFIX_RE, "").split(/[\s:(]/)[0];
  return normalizeToolName(token);
}

/** True when a tool name is explicitly known not to spawn a subagent (e.g. `codemode`, `run_code`, `bash`, `read`). */
export function isNonSpawnToolName(raw: string | null | undefined, title?: string | null): boolean {
  const norm = normalizeToolName(raw) || toolTitleToken(title);
  return norm !== "" && NON_SPAWN_TOOL_NAMES.has(norm);
}

function firstLine(text: string, maxLen = 80): string {
  const line =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  if (!line) return "";
  return line.length > maxLen ? `${line.slice(0, maxLen - 1).trimEnd()}…` : line;
}

/** Extracts a concise single-paragraph summary suitable for cards/headers while keeping full text separately. */
export function compactSubagentSummary(raw: string | null | undefined, maxLen = 280): string | null {
  if (!raw) return null;
  const clean = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ");
  if (!clean) return null;
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
}

/**
 * Recognizes a native subagent spawn tool call across Claude, Pi, and all 18 built-in ACP CLIs + Custom ACP
 * (OpenCode, Gemini, Copilot, Cline, Grok Build, Qoder, Goose, OMP, DeepSeek Harness, Devin, Antigravity, Kiro, Kimi, CodeBuddy, Hermes).
 * Returns null for ordinary tools or non-spawn subagent management tools.
 */
export function detectSubagentToolCall(
  executor: ExecutorId,
  tool: { name?: string | null; title?: string | null; kind?: string | null; input?: unknown },
): DetectedSubagentTool | null {
  const input = obj(tool.input);
  const normName = normalizeToolName(tool.name);
  const effectiveTitleToken = toolTitleToken(tool.title);

  if (NON_SPAWN_TOOL_NAMES.has(normName) || (!normName && NON_SPAWN_TOOL_NAMES.has(effectiveTitleToken))) {
    return null;
  }

  const hasSubagentInputMarker = Boolean(
    str(input.subagent_type) ||
      str(input.agent_type) ||
      (str(input.TypeName) && str(input.Role) && str(input.Prompt)) ||
      (str(input.subagent) && (str(input.prompt) || str(input.task))),
  );

  // For generic `task` titles in ACP where `name` is absent, require either explicit `name` match or task-like prompt input
  // so an unrelated tool titled "Task list" isn't misclassified.
  const matchedByName = normName !== "" && SUBAGENT_TOOL_NAMES.has(normName);
  const matchedByTitle =
    !normName &&
    effectiveTitleToken !== "" &&
    SUBAGENT_TOOL_NAMES.has(effectiveTitleToken) &&
    (effectiveTitleToken !== "task" ||
      Boolean(
        str(input.prompt) ||
          str(input.task) ||
          str(input.description) ||
          str(input.subagent_type) ||
          str(input.agent) ||
          Array.isArray(input.tasks),
      ));

  if (!matchedByName && !matchedByTitle && !hasSubagentInputMarker) {
    return null;
  }

  const role =
    str(input.subagent_type) ||
    str(input.agent_type) ||
    str(input.role) ||
    str(input.Role) ||
    str(input.TypeName) ||
    str(input.subagent) ||
    str(input.agent) ||
    str(input.agent_name) ||
    str(input.profile) ||
    str(input.recipe) ||
    null;

  const prompt =
    str(input.prompt) ||
    str(input.Prompt) ||
    str(input.task) ||
    str(input.instructions) ||
    str(input.objective) ||
    str(input.query) ||
    str(input.message) ||
    null;

  const explicitTitle =
    str(input.Role) ||
    str(input.description) ||
    str(input.title) ||
    str(input.name) ||
    str(input.agent_name) ||
    str(input.label) ||
    "";

  const model = str(input.model) || str(input.Model) || null;
  const agyAsyncInvoke =
    executor === "agy" &&
    (normName === "invoke_subagent" ||
      effectiveTitleToken === "invoke_subagent" ||
      Boolean(str(input.TypeName) && str(input.Prompt)));
  const background =
    input.run_in_background === true || input.background === true || (agyAsyncInvoke && input.background !== false);

  const title =
    firstLine(explicitTitle, 80) ||
    (prompt ? firstLine(prompt, 80) : "") ||
    (role && !SUBAGENT_TOOL_NAMES.has(role.toLowerCase()) ? role : "") ||
    (tool.title?.trim() ? firstLine(tool.title, 80) : "") ||
    tool.name?.trim() ||
    "Subagent";

  return {
    title,
    role,
    prompt,
    model,
    background,
  };
}
