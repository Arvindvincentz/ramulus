// Built-in workspace, web, Python, image, attachment, and MCP tools for @ramulus/engine.
import { execFile, spawn } from "node:child_process";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import {
  compactFileDiff,
  type FileDiff,
  GenuiPublishInput,
  type GenuiSurfaceMeta,
  GenuiSurfaceMeta as GenuiSurfaceMetaSchema,
  type Location,
  lintGenuiHtml,
  type PermissionMode,
  type PlanEntry,
  type ResolvedAttachment,
  Routes,
  type ToolKind,
} from "@ramulus/core";
import type { McpClientPool, McpContentBlock } from "@ramulus/mcp-client";
import { COMPUTER_ACTION_TOOL_NAME, executeComputerAction, isComputerActionReadOnlyArgs } from "./computer-tool.ts";
import { type GeneratedImageSize, generateProviderImage } from "./providers.ts";
import { runPythonScript } from "./python-tool.ts";
import { executeRamulusTool, RAMULUS_ORCHESTRATION_TOOL_NAMES, RAMULUS_READ_ONLY_TOOL_NAMES } from "./ramulus-tools.ts";
import {
  canonicalizePathSync,
  isCanonicalPathInsideRootSync,
  isSensitiveHostPath,
  resolveBinaryOnPath,
  wrapSandboxedCommand,
} from "./sandbox.ts";
import type {
  DirectComputerTransport,
  EngineBeforeMutateContext,
  EngineImagePart,
  EngineProviderConfig,
  EnginePublishGenuiContext,
  EngineToolDefinition,
} from "./types.ts";
import { type DnsLookupFn, fetchUrlSafely, formatWebSearchOutput, runWebSearch } from "./web-tools.ts";

const MAX_READ_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_READ_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_TOOL_OUTPUT_CHARS = 32_000;
const MAX_CMD_CAPTURE_BYTES = 4 * 1024 * 1024;
const DEFAULT_CMD_TIMEOUT_SEC = 60;
const MAX_CMD_TIMEOUT_SEC = 600;
const MAX_MCP_IMAGES_PER_CALL = 4;

const IGNORED_SEARCH_DIRS = new Set([".git", "node_modules", "dist", "out", ".turbo", ".next", "__pycache__", ".venv"]);

const HIGH_RISK_CMD_RE =
  /\b(rm\s+-[a-zA-Z]*[rf]|sudo|chmod\s+777|mkfs|dd\s+if=|git\s+push\s+.*--force|git\s+reset\s+--hard|drop\s+(table|database))\b|(?:curl|wget)\b.*\|\s*(?:sh|bash|zsh)\b/i;

const SHELL_CHAIN_RE = /[;&|`\n\r]|\$\(|>\s*\/|<\(/;

export interface BuiltinToolResult {
  output: string;
  isError: boolean;
  exitCode: number | null;
  diffs: FileDiff[] | null;
  locations: Location[];
  planEntries?: PlanEntry[] | undefined;
  /** Optional visual images returned by read_image or multimodal MCP tools. */
  images?: EngineImagePart[] | undefined;
}

export interface ExecuteEngineToolOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  mcpPool: McpClientPool;
  signal: AbortSignal;
  sessionId?: string | undefined;
  computerSessionId?: string | undefined;
  permissionMode?: PermissionMode | undefined;
  readOnly?: boolean | undefined;
  writableRoots?: string[] | undefined;
  providers?: EngineProviderConfig[] | undefined;
  activeProvider?: EngineProviderConfig | null | undefined;
  attachments?: readonly ResolvedAttachment[] | undefined;
  onBeforeMutateFile?: ((absPath: string, ctx: EngineBeforeMutateContext) => Promise<void> | void) | undefined;
  onPublishGenui?:
    | ((input: GenuiPublishInput, ctx: EnginePublishGenuiContext) => Promise<GenuiSurfaceMeta>)
    | undefined;
  onOutputDelta?: ((delta: string) => void) | ((delta: string) => Promise<void>) | undefined;
  directComputerTransport?: DirectComputerTransport | undefined;
  postTelemetry?: boolean | undefined;
  fetch?: typeof globalThis.fetch | undefined;
  lookup?: DnsLookupFn | undefined;
}

export { COMPUTER_ACTION_TOOL_NAME };

export const BUILTIN_TOOL_DEFINITIONS: EngineToolDefinition[] = [
  {
    name: "read_file",
    description:
      "Read text contents of a file in the workspace with 1-based line numbers. Reports total lines and truncation.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute path to the file" },
        start_line: { type: "integer", description: "Optional 1-based start line (default 1)" },
        end_line: { type: "integer", description: "Optional 1-based end line (default start_line + 399)" },
      },
      required: ["path"],
    },
  },
  {
    name: "read_image",
    description:
      "Visually inspect a PNG, JPEG, WebP, or GIF image file inside the workspace (such as charts, diagrams, screenshots, or generated images).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute path to the image file" },
      },
      required: ["path"],
    },
  },
  {
    name: "read_attachment_section",
    description:
      "Read a paginated slice or search within the full extracted text of a document attached in this conversation (no workspace-escape needed).",
    inputSchema: {
      type: "object",
      properties: {
        attachment_id: { type: "string", description: "Attachment ID from the [Attached Document: ...] header" },
        name: { type: "string", description: "Attachment filename (used if attachment_id is omitted)" },
        offset: { type: "integer", description: "0-based character offset to start reading (default 0)" },
        limit: { type: "integer", description: "Maximum characters to return (default 12000, max 24000)" },
        query: { type: "string", description: "Optional case-insensitive substring to locate matching sections" },
      },
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a file with the given text content.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to write" },
        content: { type: "string", description: "Full text content" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace exact text inside a file. Rejects ambiguous matches unless replace_all is true, and supports an atomic edits array.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to edit" },
        old_text: { type: "string", description: "Exact existing text to replace (for single edit)" },
        new_text: { type: "string", description: "Replacement text (for single edit)" },
        replace_all: {
          type: "boolean",
          description: "Replace every occurrence of old_text instead of requiring uniqueness",
        },
        edits: {
          type: "array",
          description: "Optional list of { old_text, new_text, replace_all? } edits applied atomically in order",
          items: {
            type: "object",
            properties: {
              old_text: { type: "string" },
              new_text: { type: "string" },
              replace_all: { type: "boolean" },
            },
            required: ["old_text", "new_text"],
          },
        },
      },
      required: ["path"],
    },
  },
  {
    name: "delete_file",
    description: "Delete a single file inside the workspace (recorded in turn undo checkpoints).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute path of the file to delete" },
      },
      required: ["path"],
    },
  },
  {
    name: "move_file",
    description: "Rename or move a file inside the workspace (recorded in turn undo checkpoints).",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Current file path" },
        destination: { type: "string", description: "New file path" },
      },
      required: ["source", "destination"],
    },
  },
  {
    name: "list_files",
    description: "List files and directories under a directory.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (defaults to workspace root)" },
        recursive: { type: "boolean", description: "When true, list files recursively up to max_entries" },
        max_entries: { type: "integer", description: "Maximum entries to return (default 200, max 500)" },
      },
    },
  },
  {
    name: "glob_files",
    description: "Find files matching a glob pattern (e.g. '**/*.ts', 'src/**/*.css') inside the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern (supports *, **, ?)" },
        path: { type: "string", description: "Optional base subdirectory relative to workspace" },
        max_results: { type: "integer", description: "Maximum matching file paths to return (default 100, max 300)" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "grep_search",
    description:
      "Search across files in a directory for a literal string or regular expression (powered by ripgrep when available).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Literal text or regex pattern to search for" },
        path: { type: "string", description: "Optional subdirectory relative to workspace" },
        regex: { type: "boolean", description: "Interpret query as a regular expression (default false)" },
        case_sensitive: { type: "boolean", description: "Case-sensitive search (default true)" },
        glob: { type: "string", description: "Optional file glob filter (e.g. '*.ts', '!*.test.ts')" },
        context_lines: { type: "integer", description: "Optional surrounding context lines per match (0-3)" },
        max_results: { type: "integer", description: "Optional max matches (default 80, max 200)" },
      },
      required: ["query"],
    },
  },
  {
    name: "run_command",
    description:
      "Run a shell command inside the workspace directory with live streaming output and process-group cleanup.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Command string to execute" },
        cwd: { type: "string", description: "Optional working subdirectory inside the workspace" },
        timeout_sec: { type: "integer", description: "Optional timeout in seconds (default 60, max 600)" },
        allow_network: {
          type: "boolean",
          description: "Allow network access inside OS sandbox (default true; set false for strict offline commands)",
        },
      },
      required: ["command"],
    },
  },
  {
    name: "run_python",
    description:
      "Execute a Python script inside the workspace (sandboxed via OS sandbox and managed uv) for data analysis, charts, spreadsheets, PDFs, Word, or PowerPoint files.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Python script source code to run" },
        packages: {
          type: "array",
          items: { type: "string" },
          description: "Optional PyPI packages (e.g. ['pandas', 'matplotlib', 'openpyxl', 'python-docx'])",
        },
        timeout_sec: {
          type: "integer",
          description: "Optional timeout in seconds (default 60, max 300)",
        },
        allow_network: {
          type: "boolean",
          description: "Optional network override (defaults to false when no packages are requested)",
        },
      },
      required: ["code"],
    },
  },
  {
    name: "web_search",
    description: "Search the web for up-to-date information and return titles, URLs, and snippets.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Web search query" },
        max_results: { type: "integer", description: "Optional maximum number of results (1-8, default 6)" },
      },
      required: ["query"],
    },
  },
  {
    name: "fetch_url",
    description: "Fetch a public HTTP/HTTPS web page and extract readable Markdown/plain text.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http:// or https:// URL to fetch" },
      },
      required: ["url"],
    },
  },
  {
    name: "generate_image",
    description: "Generate a PNG image from a text prompt and save it inside the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Detailed visual prompt describing the desired image" },
        output_path: {
          type: "string",
          description: "Optional workspace-relative path (default generated-images/image-<timestamp>.png)",
        },
        size: {
          type: "string",
          enum: ["1024x1024", "1536x1024", "1024x1536"],
          description: "Optional image size (default 1024x1024)",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "ask_user",
    description:
      "Ask the user one or more structured clarifying questions with optional choices and wait for their answer.",
    inputSchema: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          description: "List of structured questions to present to the user",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Optional stable question identifier" },
              header: { type: "string", description: "Short topic label" },
              prompt: { type: "string", description: "Clear question text" },
              options: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string" },
                    description: { type: "string" },
                  },
                  required: ["label"],
                },
              },
              multi_select: { type: "boolean", description: "Allow selecting multiple options (default false)" },
              allow_other: { type: "boolean", description: "Allow free-text custom answer (default true)" },
            },
            required: ["prompt"],
          },
        },
      },
      required: ["questions"],
    },
  },
  {
    name: "create_genui",
    description:
      'Publish a persisted, interactive, Ramulus-themed HTML visual surface (ramulus-genui: chart, architecture/flow diagram, trade-off matrix, timeline, calculator, report, screenshot/video showcase, or interactive decision card) directly inside the conversation. Read-only and zero-approval; auto-archives local images/videos so history & mobile never break. Use when a visual gives clear clarity (>=3-option trade-off, metrics/trends, flows, short video replays for animations or complex interactive flows, screenshots/comparisons for frontend or style changes, supporting images when visuals aid understanding, or clickable decision); skip for brief prose, 1-3 simple bullets, or plain edits, and avoid repeating card contents in prose. Place the returned `ref` line (`::genui{id="..." title="..."}`) on its own line outside code fences.',
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Concise human-readable title (<= 120 chars)" },
        html: {
          type: "string",
          description:
            'Self-contained HTML fragment or document (<= 512 KiB). Use Ramulus CSS tokens (--surface, --raised, --text, --secondary, --border, --brand-accent, --chart-1..6, --radius-card, etc.) and .rm-* native classes; never use 100vh or external CDN URLs. For icons, prefer <i data-rm-ic="check" data-size="14"></i> (auto-hydrates on static and JS-inserted DOM); window.ramulus.icon() returns an SVG HTML string (use inside HTML/innerHTML/outerHTML, NEVER replaceWith/appendChild/textContent). For local images/videos/audio, ALWAYS pass exact absolute filesystem paths in data-rm-img / data-src / data-before / data-rm-video / data-rm-audio (NEVER raw <img src>, <video src>, file://, ./, ../, or bare filenames). For workspace files/data, use data-rm-code / data-rm-diff / ramulus.readFile / ramulus.readJson with workspace-root-relative or absolute paths (NEVER fetch("./...") or raw <a href="./...">).',
        },
        summary: {
          type: "string",
          description: "Concise 1-2 sentence plain-text summary for history search, accessibility, and export fallback",
        },
        kind: {
          type: "string",
          enum: ["chart", "diagram", "report", "interactive", "mockup", "card", "custom"],
          description: "Visual surface category (default custom)",
        },
        libs: {
          type: "array",
          items: { type: "string", enum: ["chart", "d3", "katex", "marked", "react", "three"] },
          description:
            "Optional offline bundled libraries to inject on demand: chart (Chart.js v4 + Ramulus annotations), d3 (D3 v7), katex (offline MathML), marked (sanitized Markdown), react (micro-React hooks), three (Three.js 3D WebGL). Mermaid diagrams work without libs via window.ramulus.mermaid().",
        },
        height_hint: {
          type: "integer",
          description: "Optional initial height hint in CSS pixels (80-1200) before auto-measurement settles",
        },
        op_id: {
          type: "string",
          description: "Optional idempotency key for safe retries",
        },
        bundle_assets: {
          type: "boolean",
          description:
            "Archive referenced local image/video paths into durable Host GenUI asset storage (default true; pass false to leave paths live)",
        },
      },
      required: ["title", "html"],
    },
  },
  {
    name: "update_plan",
    description: "Update the visible task plan for the user.",
    inputSchema: {
      type: "object",
      properties: {
        entries: {
          type: "array",
          items: {
            type: "object",
            properties: {
              text: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            },
            required: ["text", "status"],
          },
        },
      },
      required: ["entries"],
    },
  },
];

export const SPAWN_SUBAGENT_TOOL_DEFINITION: EngineToolDefinition = {
  name: "spawn_subagent",
  description:
    "Delegate a focused subtask to an isolated native subagent (multiple calls in the same step execute in parallel) and return its findings.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "Short human-readable title for the subagent task" },
      role: {
        type: "string",
        description: "Optional role name (e.g. researcher, reviewer, or an adopted subagent role)",
      },
      prompt: { type: "string", description: "Complete, self-contained task brief for the subagent" },
      model: { type: "string", description: "Optional model override in provider/model format" },
      read_only: {
        type: "boolean",
        description: "When true, restrict the subagent to read-only exploration and search tools",
      },
      timeout_sec: {
        type: "number",
        description: "Optional wall-clock timeout in seconds (10-600, default 300)",
      },
    },
    required: ["prompt"],
  },
};

BUILTIN_TOOL_DEFINITIONS.push(SPAWN_SUBAGENT_TOOL_DEFINITION);

export const LOAD_SKILL_TOOL_DEFINITION: EngineToolDefinition = {
  name: "load_skill",
  description: "Load the full instructions or a reference markdown file for an adopted Library Skill on demand.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Exact skill slug name from the Available Skills catalog" },
      reference: {
        type: "string",
        description: "Optional relative markdown path inside the skill's references/ directory",
      },
    },
    required: ["name"],
  },
};

export const MCP_RESOURCE_TOOL_DEFINITIONS: EngineToolDefinition[] = [
  {
    name: "mcp_list_resources",
    description: "List available resources exposed by connected MCP servers.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Optional MCP server name to filter by" },
      },
    },
  },
  {
    name: "mcp_read_resource",
    description: "Read the contents of a specific MCP resource URI from a connected MCP server.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Connected MCP server name" },
        uri: { type: "string", description: "Resource URI returned by mcp_list_resources" },
      },
      required: ["server", "uri"],
    },
  },
];

const PARALLEL_SAFE_TOOLS = new Set([
  "read_file",
  "read_image",
  "read_attachment_section",
  "list_files",
  "glob_files",
  "grep_search",
  "web_search",
  "fetch_url",
  "load_skill",
  "create_genui",
  "spawn_subagent",
  "mcp_list_resources",
  "mcp_read_resource",
]);

const READ_ONLY_TOOLS = new Set([
  "read_file",
  "read_image",
  "read_attachment_section",
  "list_files",
  "glob_files",
  "grep_search",
  "web_search",
  "fetch_url",
  "load_skill",
  "create_genui",
  "update_plan",
  "mcp_list_resources",
  "mcp_read_resource",
]);

export function isToolParallelSafe(name: string): boolean {
  return PARALLEL_SAFE_TOOLS.has(name);
}

export function isToolReadOnly(name: string): boolean {
  return READ_ONLY_TOOLS.has(name);
}

export function isInsideWorkspace(cwd: string, targetPath: string): boolean {
  return isCanonicalPathInsideRootSync(cwd, targetPath);
}

export function engineToolKind(name: string): ToolKind {
  if (name.startsWith("mcp__") || name === "mcp_list_resources" || name === "mcp_read_resource") return "mcp";
  switch (name) {
    case "read_file":
    case "read_image":
    case "read_attachment_section":
    case "load_skill":
    case "ramulus_context":
    case "ramulus_wait":
      return "read";
    case "write_file":
    case "delete_file":
    case "generate_image":
      return "write";
    case "edit_file":
    case "move_file":
      return "edit";
    case "list_files":
    case "glob_files":
    case "grep_search":
    case "web_search":
      return "search";
    case "fetch_url":
      return "fetch";
    case "run_command":
    case "run_python":
    case COMPUTER_ACTION_TOOL_NAME:
      return "execute";
    case "spawn_subagent":
    case "ramulus_delegate":
    case "ramulus_apply_dag":
      return "agent";
    default:
      return "other";
  }
}

export function engineToolTitle(name: string, args: Record<string, unknown>): string {
  if (name === COMPUTER_ACTION_TOOL_NAME) {
    const action = typeof args.action === "string" && args.action.trim() ? args.action.trim() : "";
    const nx = typeof args.nx === "number" ? args.nx : null;
    const ny = typeof args.ny === "number" ? args.ny : null;
    const coords = nx !== null && ny !== null ? ` (${nx.toFixed(2)}, ${ny.toFixed(2)})` : "";
    return action ? `${name}: ${action}${coords}` : name;
  }
  const detail =
    name === "ramulus_delegate" && typeof args.title === "string" && args.title.trim()
      ? args.title.trim().slice(0, 80)
      : name === "ramulus_report" && typeof args.status === "string" && args.status.trim()
        ? args.status.trim()
        : name === "ramulus_context" && typeof args.view === "string" && args.view.trim()
          ? args.view.trim()
          : name === "create_genui" && typeof args.title === "string" && args.title.trim()
            ? args.title.trim().slice(0, 80)
            : name === "spawn_subagent" && typeof args.title === "string" && args.title.trim()
              ? args.title.trim().slice(0, 80)
              : name === "spawn_subagent" && typeof args.role === "string" && args.role.trim()
                ? args.role.trim().slice(0, 80)
                : name === "move_file" && typeof args.source === "string" && typeof args.destination === "string"
                  ? `${args.source} -> ${args.destination}`
                  : name === "glob_files" && typeof args.pattern === "string"
                    ? args.pattern
                    : name === "load_skill" && typeof args.name === "string"
                      ? args.reference
                        ? `${args.name}/${String(args.reference)}`
                        : args.name
                      : name === "read_attachment_section" &&
                          (typeof args.name === "string" || typeof args.attachment_id === "string")
                        ? String(args.name ?? args.attachment_id)
                        : typeof args.command === "string"
                          ? args.command
                          : typeof args.path === "string"
                            ? args.path
                            : typeof args.output_path === "string"
                              ? args.output_path
                              : typeof args.url === "string"
                                ? args.url
                                : typeof args.uri === "string"
                                  ? args.uri
                                  : typeof args.query === "string"
                                    ? args.query
                                    : typeof args.prompt === "string"
                                      ? args.prompt.slice(0, 80)
                                      : name === "run_python" && typeof args.code === "string"
                                        ? (args.code
                                            .split(/\r?\n/)
                                            .map((l) => l.trim())
                                            .find(Boolean)
                                            ?.slice(0, 60) ?? "")
                                        : "";
  return detail ? `${name}: ${detail}` : name;
}

function extractPathArgs(name: string, args: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof args.path === "string" && args.path.trim()) out.push(args.path.trim());
  if (name === "generate_image" && typeof args.output_path === "string" && args.output_path.trim()) {
    out.push(args.output_path.trim());
  }
  if (name === "move_file") {
    if (typeof args.source === "string" && args.source.trim()) out.push(args.source.trim());
    if (typeof args.destination === "string" && args.destination.trim()) out.push(args.destination.trim());
  }
  if (name === "run_command" && typeof args.cwd === "string" && args.cwd.trim()) {
    out.push(args.cwd.trim());
  }
  return out;
}

const READ_ONLY_ALLOWED_TOOLS = new Set([
  "read_file",
  "read_image",
  "list_files",
  "glob_files",
  "grep_search",
  "web_search",
  "fetch_url",
  "update_plan",
  "spawn_subagent",
  "ask_user",
  "load_skill",
  "read_attachment_section",
  "create_genui",
  ...RAMULUS_READ_ONLY_TOOL_NAMES,
]);

/** Returns true when a built-in/MCP tool mutates files or executes code and must be blocked in `read-only` mode. */
export function toolBlockedInReadOnly(name: string, args?: Record<string, unknown>): boolean {
  if (name === COMPUTER_ACTION_TOOL_NAME) {
    return !isComputerActionReadOnlyArgs(args);
  }
  return !READ_ONLY_ALLOWED_TOOLS.has(name);
}

export function toolRequiresPermission(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  mode: PermissionMode,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (mode === "full") return false;
  if (name === COMPUTER_ACTION_TOOL_NAME) {
    if (isComputerActionReadOnlyArgs(args)) return false;
    return mode === "read-only" || mode === "ask";
  }
  if (
    name === "update_plan" ||
    name === "spawn_subagent" ||
    name === "ask_user" ||
    name === "load_skill" ||
    name === "read_attachment_section" ||
    RAMULUS_ORCHESTRATION_TOOL_NAMES.has(name)
  ) {
    return false;
  }
  if (name === "web_search" || name === "fetch_url") {
    return mode === "ask" || mode === "read-only";
  }

  const paths = extractPathArgs(name, args);
  const outside = paths.some((p) => !isInsideWorkspace(cwd, p));
  const sensitive = paths.some((p) => isSensitiveHostPath(resolve(cwd, p), env));

  if (
    name === "read_file" ||
    name === "read_image" ||
    name === "list_files" ||
    name === "glob_files" ||
    name === "grep_search"
  ) {
    return outside || sensitive;
  }
  if (
    name === "write_file" ||
    name === "edit_file" ||
    name === "delete_file" ||
    name === "move_file" ||
    name === "generate_image"
  ) {
    return mode === "read-only" || mode === "ask" || outside || sensitive;
  }
  // run_command, run_python, and MCP tool calls require permission in ask/auto unless covered by a session grant
  return true;
}

export interface ScopedPermissionGrant {
  key: string;
  label: string;
}

/**
 * Compute a granular session-grant key for "Allow for session" approvals so granting one safe
 * command or inside-workspace edit never blanket-approves arbitrary shell chains, high-risk
 * commands, or outside-workspace paths. Returns `null` when session-wide approval should be withheld.
 */
export function computePermissionGrant(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): ScopedPermissionGrant | null {
  const paths = extractPathArgs(name, args);
  if (paths.some((p) => isSensitiveHostPath(resolve(cwd, p), env))) {
    return null;
  }

  if (name === "run_command") {
    const cmd = typeof args.command === "string" ? args.command.trim() : "";
    if (!cmd || HIGH_RISK_CMD_RE.test(cmd) || SHELL_CHAIN_RE.test(cmd)) {
      return null;
    }
    const tokens = cmd.split(/\s+/).filter(Boolean);
    const first = tokens[0];
    if (!first || first.startsWith("/") || first.includes("..")) return null;
    const sub =
      (first === "git" || first === "pnpm" || first === "npm" || first === "cargo" || first === "uv") &&
      tokens[1] &&
      /^[a-zA-Z0-9_-]+$/.test(tokens[1])
        ? `${first} ${tokens[1]}`
        : first;
    return {
      key: `cmd:${sub}`,
      label: `Allow "${sub}" commands for session`,
    };
  }

  if (
    name === "read_file" ||
    name === "read_image" ||
    name === "write_file" ||
    name === "edit_file" ||
    name === "delete_file" ||
    name === "move_file" ||
    name === "list_files" ||
    name === "glob_files" ||
    name === "grep_search" ||
    name === "generate_image"
  ) {
    const outside = paths.some((p) => !isInsideWorkspace(cwd, p));
    if (!outside) {
      return {
        key: `tool:${name}:workspace`,
        label: `Allow workspace ${name} for session`,
      };
    }
    if (paths.length === 1 && paths[0]) {
      const parentDir = dirname(canonicalizePathSync(resolve(cwd, paths[0])));
      return {
        key: `tool:${name}:dir:${parentDir}`,
        label: `Allow ${name} in ${parentDir} for session`,
      };
    }
    return null;
  }

  if (name === "run_python") {
    return { key: "tool:run_python:workspace", label: "Allow run_python for session" };
  }
  if (name === COMPUTER_ACTION_TOOL_NAME) {
    return { key: "tool:computer_action", label: "Allow direct computer actions for session" };
  }
  if (name === "web_search" || name === "fetch_url") {
    return { key: `tool:${name}`, label: `Allow ${name} for session` };
  }
  if (name.startsWith("mcp__") || name === "mcp_list_resources" || name === "mcp_read_resource") {
    return { key: `mcp:${name}`, label: `Allow ${name} for session` };
  }
  return { key: `tool:${name}`, label: `Allow ${name} for session` };
}

function resolveDisplayTarget(cwd: string, rawTarget: string): { displayTarget: string; canonicalTarget: string } {
  const canonicalCwd = canonicalizePathSync(cwd);
  const canonicalTarget = canonicalizePathSync(rawTarget);
  const rel = relative(canonicalCwd, canonicalTarget);
  const inside = rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
  return {
    displayTarget: inside ? resolve(cwd, rel) : canonicalTarget,
    canonicalTarget,
  };
}

function checkSensitiveGuard(
  rawTarget: string,
  canonicalTarget: string,
  mode: PermissionMode,
  env: NodeJS.ProcessEnv,
): BuiltinToolResult | null {
  if (mode === "full") return null;
  if (isSensitiveHostPath(rawTarget, env) || isSensitiveHostPath(canonicalTarget, env)) {
    return {
      output: `Access denied: "${rawTarget}" is a protected sensitive host path and cannot be accessed unless permission mode is "full".`,
      isError: true,
      exitCode: null,
      diffs: null,
      locations: [],
    };
  }
  return null;
}

function truncateToolText(text: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[... output truncated: showing ${maxChars} of ${text.length} chars]`;
}

function extractMcpImages(content: readonly McpContentBlock[]): EngineImagePart[] {
  const images: EngineImagePart[] = [];
  for (const block of content) {
    if (images.length >= MAX_MCP_IMAGES_PER_CALL) break;
    if (block.type !== "image" || typeof block.data !== "string" || !block.data) continue;
    const mime =
      block.mimeType === "image/png" ||
      block.mimeType === "image/jpeg" ||
      block.mimeType === "image/webp" ||
      block.mimeType === "image/gif"
        ? block.mimeType
        : null;
    if (!mime) continue;
    // Cap decoded image size to ~5 MB (~6.8M base64 chars)
    if (block.data.length > 7 * 1024 * 1024) continue;
    images.push({ mimeType: mime, base64: block.data });
  }
  return images;
}

function detectImageMime(filePath: string): EngineImagePart["mimeType"] | null {
  switch (extname(filePath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return null;
  }
}

function globToRegex(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let out = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm.charAt(i);
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

function compileSingleGlob(globPattern: string): (relPosix: string) => boolean {
  const trimmed = globPattern.trim();
  if (!trimmed) return () => true;
  const negated = trimmed.startsWith("!");
  const raw = negated ? trimmed.slice(1) : trimmed;
  const matchPath = raw.includes("/");
  const re = globToRegex(raw);
  return (relPosix: string) => {
    const target = matchPath ? relPosix : (relPosix.split("/").at(-1) ?? relPosix);
    const matched = re.test(target);
    return negated ? !matched : matched;
  };
}

async function runShell(opts: {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  permissionMode: PermissionMode;
  writableRoots: string[] | undefined;
  timeoutSec?: number | undefined;
  allowNetwork?: boolean | undefined;
  signal: AbortSignal;
  onOutputDelta?: ((delta: string) => void) | ((delta: string) => Promise<void>) | undefined;
}): Promise<{ ok: boolean; code: number | null; output: string; sandboxWarning?: string | undefined }> {
  const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
  const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", opts.command] : ["-c", opts.command];
  const rawTimeout =
    typeof opts.timeoutSec === "number" && Number.isFinite(opts.timeoutSec)
      ? Math.trunc(opts.timeoutSec)
      : DEFAULT_CMD_TIMEOUT_SEC;
  const timeoutMs = Math.max(1, Math.min(MAX_CMD_TIMEOUT_SEC, rawTimeout)) * 1000;

  const wrapped = await wrapSandboxedCommand({
    command: shell,
    args: shellArgs,
    cwd: opts.cwd,
    env: opts.env,
    permissionMode: opts.permissionMode,
    writableRoots: opts.writableRoots,
    allowNetwork: opts.allowNetwork,
  });

  try {
    const res = await new Promise<{ ok: boolean; code: number | null; output: string }>((done) => {
      if (opts.signal.aborted) {
        done({ ok: false, code: null, output: "Command aborted." });
        return;
      }

      const child = spawn(wrapped.command, wrapped.args, {
        cwd: opts.cwd,
        env: wrapped.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      let totalBytes = 0;
      let captureTruncated = false;
      let timedOut = false;
      let settled = false;
      let pendingDelta = "";
      let deltaTimer: ReturnType<typeof setTimeout> | null = null;
      let outputDrain: Promise<void> | undefined;
      let deliveryFailed = false;

      const flushDelta = () => {
        if (deltaTimer) {
          clearTimeout(deltaTimer);
          deltaTimer = null;
        }
        if (pendingDelta && opts.onOutputDelta) {
          const chunk = pendingDelta;
          pendingDelta = "";
          const drain = opts.onOutputDelta(chunk);
          if (drain && typeof drain.then === "function") {
            child.stdout.pause();
            child.stderr.pause();
            const resume = () => {
              child.stdout.resume();
              child.stderr.resume();
            };
            outputDrain = drain.then(resume, () => {
              deliveryFailed = true;
              killGroup("SIGKILL");
              resume();
            });
          }
        }
      };

      const scheduleDelta = (text: string) => {
        if (!opts.onOutputDelta || !text) return;
        pendingDelta += text;
        if (pendingDelta.length >= 2048) {
          flushDelta();
        } else if (!deltaTimer) {
          deltaTimer = setTimeout(flushDelta, 100);
          deltaTimer.unref?.();
        }
      };

      const appendChunk = (target: "stdout" | "stderr", text: string) => {
        scheduleDelta(text);
        if (totalBytes >= MAX_CMD_CAPTURE_BYTES) {
          captureTruncated = true;
          return;
        }
        const remaining = MAX_CMD_CAPTURE_BYTES - totalBytes;
        const size = Buffer.byteLength(text);
        const slice = size > remaining ? Buffer.from(text).subarray(0, remaining).toString("utf8") : text;
        totalBytes += Math.min(size, remaining);
        if (size > remaining) captureTruncated = true;
        if (target === "stdout") stdout += slice;
        else stderr += slice;
      };

      child.stdout.setEncoding("utf8").on("data", (text: string) => appendChunk("stdout", text));
      child.stderr.setEncoding("utf8").on("data", (text: string) => appendChunk("stderr", text));

      const killGroup = (sig: NodeJS.Signals) => {
        if (child.pid === undefined) return;
        try {
          if (process.platform === "win32") child.kill(sig);
          else process.kill(-child.pid, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            // already gone
          }
        }
      };

      const onAbort = () => {
        killGroup("SIGTERM");
        setTimeout(() => killGroup("SIGKILL"), 800).unref();
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        killGroup("SIGTERM");
        setTimeout(() => killGroup("SIGKILL"), 1_000).unref();
      }, timeoutMs);
      timer.unref();

      const finish = (ok: boolean, code: number | null, errMsg?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal.removeEventListener("abort", onAbort);
        flushDelta();
        let combined = [stdout, stderr].filter(Boolean).join("\n").trim();
        if (timedOut) {
          combined = `${combined ? `${combined}\n` : ""}[Command timed out after ${Math.round(timeoutMs / 1000)}s]`;
        } else if (errMsg && !combined) {
          combined = errMsg;
        }
        if (captureTruncated) {
          combined = `${combined}\n[... output exceeded capture buffer limit]`;
        }
        const complete = () =>
          done({
            ok: ok && !deliveryFailed,
            code,
            output: deliveryFailed ? "Tool output delivery failed." : combined || "(no output)",
          });
        if (outputDrain) void outputDrain.then(complete);
        else complete();
      };

      child.once("error", (err) => finish(false, null, err.message));
      child.once("close", (code, sig) => {
        const ok = !timedOut && !opts.signal.aborted && code === 0;
        finish(ok, code, sig ? `Terminated by signal ${sig}` : undefined);
      });
    });

    return {
      ...res,
      ...(wrapped.sandboxWarning ? { sandboxWarning: wrapped.sandboxWarning } : {}),
    };
  } finally {
    await wrapped.cleanup();
  }
}

interface GrepOptions {
  query: string;
  base: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  regex: boolean;
  caseSensitive: boolean;
  glob?: string | undefined;
  contextLines: number;
  maxResults: number;
}

async function searchWithRipgrep(opts: GrepOptions): Promise<{ matches: string[]; truncated: boolean } | null> {
  const rgPath = resolveBinaryOnPath("rg", opts.env);
  if (!rgPath) return null;

  const rgArgs: string[] = [
    "--json",
    "--max-count",
    String(opts.maxResults + 1),
    "--max-filesize",
    "512K",
    "--glob",
    "!.git",
    "--glob",
    "!node_modules",
    "--glob",
    "!dist",
  ];
  if (!opts.regex) rgArgs.push("--fixed-strings");
  if (!opts.caseSensitive) rgArgs.push("--ignore-case");
  if (opts.glob?.trim()) rgArgs.push("--glob", opts.glob.trim());
  if (opts.contextLines > 0) rgArgs.push("-C", String(Math.min(3, opts.contextLines)));
  rgArgs.push("--", opts.query, opts.base);

  opts.signal.throwIfAborted();
  const child = spawn(rgPath, rgArgs, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["ignore", "pipe", "ignore"],
    signal: opts.signal,
    timeout: 15_000,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  // Always reap the child, including when we stop reading after the first surplus match.
  const closed = new Promise<number | null>((resolve) => {
    child.on("error", () => {
      /* "close" follows spawn and abort errors */
    });
    child.once("close", resolve);
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const matches: string[] = [];
  let matchCount = 0;
  let truncated = false;
  let status: number | null;
  try {
    for await (const line of lines) {
      let event: {
        type?: string;
        data?: { path?: { text?: string }; lines?: { text?: string }; line_number?: number };
      };
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event?.type !== "match" && event?.type !== "context") continue;
      const data = event.data;
      if (!data?.path?.text || typeof data.line_number !== "number") continue;
      if (event.type === "match" && ++matchCount > opts.maxResults) {
        truncated = true;
        break;
      }
      const rel = relative(opts.cwd, resolve(opts.cwd, data.path.text));
      const sep = event.type === "match" ? ":" : "-";
      matches.push(`${rel}${sep}${data.line_number}${sep} ${(data.lines?.text ?? "").trim().slice(0, 200)}`);
    }
  } finally {
    lines.close();
    if (truncated) child.kill("SIGKILL");
    status = await closed;
  }
  opts.signal.throwIfAborted();
  if (!truncated && child.signalCode) throw new Error(`File search was interrupted (${child.signalCode})`);
  return truncated || status === 0 || status === 1 ? { matches, truncated } : null;
}

async function recursiveSearchFallback(
  dir: string,
  root: string,
  matcher: (line: string) => boolean,
  globMatcher: ((relPosix: string) => boolean) | undefined,
  contextLines: number,
  maxResults: number,
  state: { matches: string[]; matchCount: number; truncated: boolean },
  signal: AbortSignal,
  depth = 0,
): Promise<void> {
  signal.throwIfAborted();
  if (depth > 12 || state.truncated) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    signal.throwIfAborted();
    if (state.truncated) break;
    if (IGNORED_SEARCH_DIRS.has(entry.name)) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      await recursiveSearchFallback(
        full,
        root,
        matcher,
        globMatcher,
        contextLines,
        maxResults,
        state,
        signal,
        depth + 1,
      );
    } else if (entry.isFile()) {
      const rel = relative(root, full).split(sep).join("/");
      if (globMatcher && !globMatcher(rel)) continue;
      const info = await stat(full).catch(() => null);
      if (!info || info.size > 512 * 1024) continue;
      const buf = await readFile(full).catch(() => null);
      if (!buf || buf.subarray(0, 4096).includes(0)) continue;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!matcher(lines[i] ?? "")) continue;
        if (state.matchCount >= maxResults) {
          state.truncated = true;
          return;
        }
        state.matchCount += 1;
        const startCtx = Math.max(0, i - contextLines);
        const endCtx = Math.min(lines.length - 1, i + contextLines);
        for (let j = startCtx; j <= endCtx; j++) {
          const sepChar = j === i ? ":" : "-";
          state.matches.push(`${rel}${sepChar}${j + 1}${sepChar} ${(lines[j] ?? "").trim().slice(0, 200)}`);
        }
      }
    }
  }
}

async function globFilesWithRipgrep(
  pattern: string,
  base: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  maxResults: number,
  signal: AbortSignal,
): Promise<{ files: string[]; truncated: boolean } | null> {
  const rgPath = resolveBinaryOnPath("rg", env);
  if (!rgPath) return null;

  return new Promise((done) => {
    const child = execFile(
      rgPath,
      ["--files", "--glob", "!.git", "--glob", "!node_modules", "--glob", "!dist", "--glob", pattern, base],
      { cwd, env, timeout: 15_000, maxBuffer: 4 * 1024 * 1024, signal, killSignal: "SIGKILL", windowsHide: true },
      (err, stdout) => {
        if (err && err.code !== 1) return done(null);
        const all = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .map((p) => relative(cwd, resolve(cwd, p)).split(sep).join("/"))
          .sort();
        const truncated = all.length > maxResults;
        done({ files: all.slice(0, maxResults), truncated });
      },
    );
    child.stdin?.end();
  });
}

async function walkFilesRecursive(
  dir: string,
  root: string,
  regex: RegExp | null,
  maxResults: number,
  out: string[],
  depth = 0,
): Promise<{ truncated: boolean }> {
  if (depth > 14) return { truncated: false };
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_SEARCH_DIRS.has(entry.name)) continue;
    const full = resolve(dir, entry.name);
    const rel = relative(root, full).split(sep).join("/");
    if (entry.isDirectory()) {
      const sub = await walkFilesRecursive(full, root, regex, maxResults, out, depth + 1);
      if (sub.truncated) return sub;
    } else if (entry.isFile()) {
      if (regex && !regex.test(rel)) continue;
      if (out.length >= maxResults) return { truncated: true };
      out.push(rel);
    }
  }
  return { truncated: false };
}

function applySingleEdit(
  content: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
  displayTarget: string,
): { ok: true; updated: string; replacements: number } | { ok: false; error: string } {
  if (!oldText) {
    return { ok: false, error: `old_text must not be empty when editing ${displayTarget}.` };
  }
  const first = content.indexOf(oldText);
  if (first === -1) {
    return { ok: false, error: `Target text not found in ${displayTarget}` };
  }
  if (replaceAll) {
    let replacements = 0;
    const updated = content.replaceAll(oldText, () => {
      replacements++;
      return newText;
    });
    return { ok: true, updated, replacements };
  }
  const second = content.indexOf(oldText, first + oldText.length);
  if (second !== -1) {
    const lines: number[] = [];
    let count = 0;
    let line = 1;
    let newline = content.indexOf("\n");
    for (let pos = first; pos !== -1; pos = content.indexOf(oldText, pos + oldText.length)) {
      count++;
      if (lines.length >= 8) continue;
      while (newline !== -1 && newline < pos) {
        line++;
        newline = content.indexOf("\n", newline + 1);
      }
      lines.push(line);
    }
    return {
      ok: false,
      error: `Ambiguous edit in ${displayTarget}: old_text matched ${count} locations (lines ${lines.join(", ")}). Provide more surrounding lines for uniqueness or pass replace_all: true.`,
    };
  }
  return {
    ok: true,
    updated: content.slice(0, first) + newText + content.slice(first + oldText.length),
    replacements: 1,
  };
}

async function publishGenuiOverHostEnv(
  input: GenuiPublishInput,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  customFetch?: typeof globalThis.fetch,
): Promise<GenuiSurfaceMeta> {
  const token = env.RAMULUS_AGENT_TOKEN?.trim();
  const agentId = env.RAMULUS_AGENT_ID?.trim();
  const companionId = env.RAMULUS_COMPANION_ID?.trim();
  const route = agentId ? Routes.agentGenui(agentId) : companionId ? Routes.companionGenui(companionId) : null;
  if (!token || !route) {
    throw new Error("create_genui requires an active Ramulus-managed session (RAMULUS_AGENT_TOKEN + session ID)");
  }
  const body = JSON.stringify(input);
  const socketPath = env.RAMULUS_HOST_SOCKET?.trim();

  if (socketPath && !customFetch) {
    const raw = await new Promise<{ status: number; text: string }>((resolveReq, rejectReq) => {
      const req = httpRequest(
        {
          socketPath,
          path: route,
          method: "POST",
          headers: {
            authorization: `Ramulus-Agent ${token}`,
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(body, "utf8")),
          },
          signal,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            resolveReq({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
          });
        },
      );
      req.on("error", rejectReq);
      req.write(body);
      req.end();
    });
    if (raw.status < 200 || raw.status >= 300) {
      throw new Error(`Host rejected create_genui (${raw.status}): ${raw.text.slice(0, 240)}`);
    }
    return GenuiSurfaceMetaSchema.parse(JSON.parse(raw.text));
  }

  const baseUrl = (env.RAMULUS_HOST_URL?.trim() || "http://127.0.0.1:4317").replace(/\/+$/, "");
  const fetchImpl = customFetch ?? globalThis.fetch;
  const res = await fetchImpl(`${baseUrl}${route}`, {
    method: "POST",
    headers: {
      authorization: `Ramulus-Agent ${token}`,
      "content-type": "application/json",
    },
    body,
    signal,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Host rejected create_genui (${res.status}): ${text.slice(0, 240)}`);
  }
  return GenuiSurfaceMetaSchema.parse(JSON.parse(text));
}

export async function executeEngineTool(
  name: string,
  args: Record<string, unknown>,
  options: ExecuteEngineToolOptions,
): Promise<BuiltinToolResult> {
  if (RAMULUS_ORCHESTRATION_TOOL_NAMES.has(name)) {
    const res = await executeRamulusTool(name, args, options.env, options.signal, options.fetch);
    return {
      output: truncateToolText(res.output),
      isError: res.isError,
      exitCode: res.isError ? 1 : 0,
      diffs: null,
      locations: [],
    };
  }
  if (name === "mcp_list_resources") {
    const serverFilter = typeof args.server === "string" && args.server.trim() ? args.server.trim() : undefined;
    const resources = await options.mcpPool.listResources(serverFilter, options.signal);
    if (resources.length === 0) {
      return {
        output: serverFilter
          ? `No MCP resources found on server "${serverFilter}".`
          : "No MCP resources exposed by connected servers.",
        isError: false,
        exitCode: null,
        diffs: null,
        locations: [],
      };
    }
    const lines = resources.slice(0, 100).map((r) => {
      const meta = [r.mimeType, r.description].filter(Boolean).join(" — ");
      return `- [${r.serverName}] ${r.uri}${meta ? ` (${meta})` : ""}`;
    });
    return {
      output: truncateToolText(lines.join("\n")),
      isError: false,
      exitCode: null,
      diffs: null,
      locations: [],
    };
  }

  if (name === "mcp_read_resource") {
    const server = typeof args.server === "string" ? args.server.trim() : "";
    const uri = typeof args.uri === "string" ? args.uri.trim() : "";
    if (!server || !uri) {
      return {
        output: "mcp_read_resource requires both server and uri.",
        isError: true,
        exitCode: null,
        diffs: null,
        locations: [],
      };
    }
    try {
      const content = await options.mcpPool.readResource(server, uri, options.signal);
      return {
        output: truncateToolText(content || "(empty resource)"),
        isError: false,
        exitCode: null,
        diffs: null,
        locations: [],
      };
    } catch (error) {
      return {
        output: error instanceof Error ? error.message : String(error),
        isError: true,
        exitCode: null,
        diffs: null,
        locations: [],
      };
    }
  }

  if (options.mcpPool.hasTool(name)) {
    const res = await options.mcpPool.callTool(name, args, options.signal);
    const images = extractMcpImages(res.content);
    const rawText =
      res.text ||
      (res.structuredContent !== undefined ? JSON.stringify(res.structuredContent, null, 2) : "") ||
      (images.length > 0 ? `[Returned ${images.length} image(s)]` : "(empty response)");
    return {
      output: truncateToolText(rawText),
      isError: res.isError,
      exitCode: null,
      diffs: null,
      locations: [],
      ...(images.length > 0 ? { images } : {}),
    };
  }

  const mode: PermissionMode = options.permissionMode ?? "auto";
  const sessionId = options.sessionId ?? "";

  try {
    switch (name) {
      case "read_file": {
        const rawTarget = resolve(options.cwd, String(args.path ?? ""));
        const { displayTarget, canonicalTarget } = resolveDisplayTarget(options.cwd, rawTarget);
        const denied = checkSensitiveGuard(rawTarget, canonicalTarget, mode, options.env);
        if (denied) return denied;

        const info = await stat(canonicalTarget);
        if (!info.isFile()) {
          return {
            output: `Cannot read "${displayTarget}": target is not a regular file.`,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [{ path: displayTarget, line: null }],
          };
        }
        if (info.size > MAX_READ_FILE_BYTES) {
          return {
            output: `File "${displayTarget}" is too large for read_file (${info.size} bytes > ${MAX_READ_FILE_BYTES} bytes limit). Use grep_search or run_python to inspect specific sections.`,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [{ path: displayTarget, line: null }],
          };
        }

        const buf = await readFile(canonicalTarget);
        const probeSlice = buf.subarray(0, 8192);
        if (probeSlice.includes(0)) {
          const imgMime = detectImageMime(canonicalTarget);
          const hint = imgMime
            ? `Use read_image on "${displayTarget}" to inspect this image visually.`
            : `Use run_python or read_attachment_section to inspect binary files.`;
          return {
            output: `Cannot read "${displayTarget}" as UTF-8 text: file appears to be binary (${info.size} bytes). ${hint}`,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [{ path: displayTarget, line: null }],
          };
        }

        const text = buf.toString("utf8");
        const lines = text.split(/\r?\n/);
        const totalLines = lines.length;
        const start = typeof args.start_line === "number" ? Math.max(1, Math.trunc(args.start_line)) : 1;
        const end =
          typeof args.end_line === "number"
            ? Math.min(totalLines, Math.trunc(args.end_line))
            : Math.min(totalLines, start + 399);
        const numbered = lines
          .slice(start - 1, end)
          .map((l, idx) => `${start + idx}: ${l}`)
          .join("\n");
        const charTruncated = numbered.length > MAX_TOOL_OUTPUT_CHARS;
        const lineTruncated = end < totalLines;
        let output = charTruncated ? numbered.slice(0, MAX_TOOL_OUTPUT_CHARS) : numbered;
        if (charTruncated || lineTruncated) {
          output += `\n[Showing lines ${start}–${end} of ${totalLines} total lines${charTruncated ? " (char-truncated at 32000 chars)" : ""}. Pass start_line/end_line to read further.]`;
        }
        return {
          output,
          isError: false,
          exitCode: null,
          diffs: null,
          locations: [{ path: displayTarget, line: start }],
        };
      }
      case "read_image": {
        const rawTarget = resolve(options.cwd, String(args.path ?? ""));
        const { displayTarget, canonicalTarget } = resolveDisplayTarget(options.cwd, rawTarget);
        const denied = checkSensitiveGuard(rawTarget, canonicalTarget, mode, options.env);
        if (denied) return denied;

        const mimeType = detectImageMime(canonicalTarget);
        if (!mimeType) {
          return {
            output: `Unsupported image format for "${displayTarget}". Supported extensions: .png, .jpg, .jpeg, .webp, .gif.`,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [{ path: displayTarget, line: null }],
          };
        }
        const info = await stat(canonicalTarget);
        if (!info.isFile()) {
          return {
            output: `Cannot read image "${displayTarget}": target is not a regular file.`,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [{ path: displayTarget, line: null }],
          };
        }
        if (info.size > MAX_READ_IMAGE_BYTES) {
          return {
            output: `Image "${displayTarget}" exceeds 5 MB limit (${info.size} bytes).`,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [{ path: displayTarget, line: null }],
          };
        }
        const buf = await readFile(canonicalTarget);
        return {
          output: `Loaded image ${displayTarget} (${mimeType}, ${buf.byteLength} bytes).`,
          isError: false,
          exitCode: null,
          diffs: null,
          locations: [{ path: displayTarget, line: null }],
          images: [{ mimeType, base64: buf.toString("base64"), filePath: canonicalTarget }],
        };
      }
      case "read_attachment_section": {
        const all = options.attachments ?? [];
        const targetId = typeof args.attachment_id === "string" ? args.attachment_id.trim() : "";
        const targetName = typeof args.name === "string" ? args.name.trim() : "";
        const matched = targetId
          ? all.find((a) => a.id === targetId)
          : targetName
            ? all.find((a) => a.name === targetName || a.name.toLowerCase() === targetName.toLowerCase())
            : all.length === 1
              ? all[0]
              : undefined;
        if (!matched) {
          const available = all.map((a) => `${a.name} (id: ${a.id})`).join(", ");
          return {
            output: available
              ? `Attachment not found. Available session attachments: ${available}`
              : "No document attachments are present in this session.",
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [],
          };
        }
        const fullText = matched.extractedText ?? matched.inlineText ?? "";
        if (!fullText) {
          return {
            output: `Attachment "${matched.name}" has no extracted text available.`,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [],
          };
        }
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const limit = Math.max(500, Math.min(24_000, typeof args.limit === "number" ? Math.trunc(args.limit) : 12_000));
        if (query) {
          const lowerFull = fullText.toLowerCase();
          const lowerQ = query.toLowerCase();
          const hits: string[] = [];
          let pos = lowerFull.indexOf(lowerQ);
          while (pos !== -1 && hits.length < 12) {
            const start = Math.max(0, pos - 240);
            const end = Math.min(fullText.length, pos + lowerQ.length + 360);
            hits.push(`[offset ${start}–${end}]\n${fullText.slice(start, end)}`);
            pos = lowerFull.indexOf(lowerQ, end);
          }
          return {
            output:
              hits.length > 0
                ? `Matches for "${query}" in ${matched.name} (${fullText.length} total chars):\n\n${hits.join("\n\n---\n\n")}`.slice(
                    0,
                    MAX_TOOL_OUTPUT_CHARS,
                  )
                : `No matches found for "${query}" in ${matched.name} (${fullText.length} total chars).`,
            isError: false,
            exitCode: null,
            diffs: null,
            locations: [],
          };
        }
        const offset = Math.max(0, typeof args.offset === "number" ? Math.trunc(args.offset) : 0);
        if (offset >= fullText.length) {
          return {
            output: `Offset ${offset} is past end of "${matched.name}" (${fullText.length} total chars).`,
            isError: false,
            exitCode: null,
            diffs: null,
            locations: [],
          };
        }
        const end = Math.min(fullText.length, offset + limit);
        const slice = fullText.slice(offset, end);
        const footer =
          end < fullText.length
            ? `\n\n[Showing chars ${offset}–${end} of ${fullText.length}. Call read_attachment_section with offset=${end} for more.]`
            : `\n\n[Showing chars ${offset}–${end} of ${fullText.length} (end of extracted text).]`;
        return {
          output: `${slice}${footer}`,
          isError: false,
          exitCode: null,
          diffs: null,
          locations: [],
        };
      }
      case "write_file": {
        const rawTarget = resolve(options.cwd, String(args.path ?? ""));
        const { displayTarget, canonicalTarget } = resolveDisplayTarget(options.cwd, rawTarget);
        const denied = checkSensitiveGuard(rawTarget, canonicalTarget, mode, options.env);
        if (denied) return denied;

        const content = String(args.content ?? "");
        const prev = await readFile(canonicalTarget, "utf8").catch(() => null);
        await mkdir(dirname(canonicalTarget), { recursive: true });
        await options.onBeforeMutateFile?.(displayTarget, { cwd: options.cwd, sessionId });
        await writeFile(canonicalTarget, content, "utf8");
        return {
          output: `Wrote ${content.length} chars to ${displayTarget}`,
          isError: false,
          exitCode: null,
          diffs: [
            compactFileDiff({
              path: displayTarget,
              changeKind: prev === null ? "create" : "edit",
              oldText: prev,
              newText: content,
            }),
          ],
          locations: [{ path: displayTarget, line: 1 }],
        };
      }
      case "edit_file": {
        const rawTarget = resolve(options.cwd, String(args.path ?? ""));
        const { displayTarget, canonicalTarget } = resolveDisplayTarget(options.cwd, rawTarget);
        const denied = checkSensitiveGuard(rawTarget, canonicalTarget, mode, options.env);
        if (denied) return denied;

        const current = await readFile(canonicalTarget, "utf8");
        const batchRaw = Array.isArray(args.edits) ? args.edits : null;
        let working = current;
        let totalReplacements = 0;
        const diffs: FileDiff[] = [];

        if (batchRaw && batchRaw.length > 0) {
          for (const rawItem of batchRaw) {
            if (!rawItem || typeof rawItem !== "object") continue;
            const item = rawItem as Record<string, unknown>;
            const oldText = String(item.old_text ?? "");
            const newText = String(item.new_text ?? "");
            const replaceAll = item.replace_all === true;
            const step = applySingleEdit(working, oldText, newText, replaceAll, displayTarget);
            if (!step.ok) {
              return {
                output: step.error,
                isError: true,
                exitCode: null,
                diffs: null,
                locations: [{ path: displayTarget, line: null }],
              };
            }
            working = step.updated;
            totalReplacements += step.replacements;
            diffs.push({ path: displayTarget, changeKind: "edit", oldText, newText });
          }
        } else {
          const oldText = String(args.old_text ?? "");
          const newText = String(args.new_text ?? "");
          const replaceAll = args.replace_all === true;
          const step = applySingleEdit(working, oldText, newText, replaceAll, displayTarget);
          if (!step.ok) {
            return {
              output: step.error,
              isError: true,
              exitCode: null,
              diffs: null,
              locations: [{ path: displayTarget, line: null }],
            };
          }
          working = step.updated;
          totalReplacements = step.replacements;
          diffs.push({ path: displayTarget, changeKind: "edit", oldText, newText });
        }

        await options.onBeforeMutateFile?.(displayTarget, { cwd: options.cwd, sessionId });
        await writeFile(canonicalTarget, working, "utf8");
        return {
          output: `Edited ${displayTarget} (${totalReplacements} replacement${totalReplacements === 1 ? "" : "s"})`,
          isError: false,
          exitCode: null,
          diffs,
          locations: [{ path: displayTarget, line: null }],
        };
      }
      case "delete_file": {
        const rawTarget = resolve(options.cwd, String(args.path ?? ""));
        const { displayTarget, canonicalTarget } = resolveDisplayTarget(options.cwd, rawTarget);
        const denied = checkSensitiveGuard(rawTarget, canonicalTarget, mode, options.env);
        if (denied) return denied;

        const info = await stat(canonicalTarget);
        if (!info.isFile()) {
          return {
            output: `Refusing to delete "${displayTarget}": delete_file only removes regular files.`,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [{ path: displayTarget, line: null }],
          };
        }
        const prev = info.size <= 512 * 1024 ? await readFile(canonicalTarget, "utf8").catch(() => null) : null;
        await options.onBeforeMutateFile?.(displayTarget, { cwd: options.cwd, sessionId });
        await unlink(canonicalTarget);
        return {
          output: `Deleted ${displayTarget}`,
          isError: false,
          exitCode: null,
          diffs: [compactFileDiff({ path: displayTarget, changeKind: "delete", oldText: prev, newText: "" })],
          locations: [{ path: displayTarget, line: null }],
        };
      }
      case "move_file": {
        const rawSrc = resolve(options.cwd, String(args.source ?? ""));
        const rawDst = resolve(options.cwd, String(args.destination ?? ""));
        const src = resolveDisplayTarget(options.cwd, rawSrc);
        const dst = resolveDisplayTarget(options.cwd, rawDst);
        const deniedSrc = checkSensitiveGuard(rawSrc, src.canonicalTarget, mode, options.env);
        if (deniedSrc) return deniedSrc;
        const deniedDst = checkSensitiveGuard(rawDst, dst.canonicalTarget, mode, options.env);
        if (deniedDst) return deniedDst;

        const info = await stat(src.canonicalTarget);
        if (!info.isFile()) {
          return {
            output: `Cannot move "${src.displayTarget}": source is not a regular file.`,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [{ path: src.displayTarget, line: null }],
          };
        }
        await mkdir(dirname(dst.canonicalTarget), { recursive: true });
        await options.onBeforeMutateFile?.(src.displayTarget, { cwd: options.cwd, sessionId });
        await options.onBeforeMutateFile?.(dst.displayTarget, { cwd: options.cwd, sessionId });
        await rename(src.canonicalTarget, dst.canonicalTarget);
        return {
          output: `Moved ${src.displayTarget} -> ${dst.displayTarget}`,
          isError: false,
          exitCode: null,
          diffs: [{ path: dst.displayTarget, changeKind: "rename", oldText: null, newText: "" }],
          locations: [{ path: dst.displayTarget, line: null }],
        };
      }
      case "list_files": {
        const rawTarget = resolve(options.cwd, typeof args.path === "string" && args.path ? args.path : ".");
        const { displayTarget, canonicalTarget } = resolveDisplayTarget(options.cwd, rawTarget);
        const denied = checkSensitiveGuard(rawTarget, canonicalTarget, mode, options.env);
        if (denied) return denied;

        const maxEntries = Math.max(
          10,
          Math.min(500, typeof args.max_entries === "number" ? Math.trunc(args.max_entries) : 200),
        );
        if (args.recursive === true) {
          const out: string[] = [];
          const { truncated } = await walkFilesRecursive(canonicalTarget, canonicalTarget, null, maxEntries, out);
          const body = out.join("\n") || "(empty directory)";
          return {
            output: truncated ? `${body}\n[... truncated at ${maxEntries} files]` : body,
            isError: false,
            exitCode: null,
            diffs: null,
            locations: [{ path: displayTarget, line: null }],
          };
        }

        const entries = await readdir(canonicalTarget, { withFileTypes: true });
        const allLines = entries
          .filter((e) => e.name !== ".git" && e.name !== "node_modules")
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .sort();
        const truncated = allLines.length > maxEntries;
        const lines = allLines.slice(0, maxEntries);
        return {
          output:
            (lines.join("\n") || "(empty directory)") +
            (truncated ? `\n[... truncated: showing ${maxEntries} of ${allLines.length} entries]` : ""),
          isError: false,
          exitCode: null,
          diffs: null,
          locations: [{ path: displayTarget, line: null }],
        };
      }
      case "glob_files": {
        const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
        if (!pattern) {
          return {
            output: "Glob pattern must not be empty.",
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [],
          };
        }
        const rawBase = resolve(options.cwd, typeof args.path === "string" && args.path ? args.path : ".");
        const { displayTarget, canonicalTarget } = resolveDisplayTarget(options.cwd, rawBase);
        const denied = checkSensitiveGuard(rawBase, canonicalTarget, mode, options.env);
        if (denied) return denied;

        const maxResults = Math.max(
          1,
          Math.min(300, typeof args.max_results === "number" ? Math.trunc(args.max_results) : 100),
        );
        const rgRes = await globFilesWithRipgrep(
          pattern,
          displayTarget,
          options.cwd,
          options.env,
          maxResults,
          options.signal,
        );
        let files: string[];
        let truncated: boolean;
        if (rgRes) {
          files = rgRes.files;
          truncated = rgRes.truncated;
        } else {
          files = [];
          const regex = globToRegex(pattern.includes("/") ? pattern : `**/${pattern}`);
          const walkRes = await walkFilesRecursive(
            canonicalTarget,
            canonicalizePathSync(options.cwd),
            regex,
            maxResults,
            files,
          );
          truncated = walkRes.truncated;
        }
        const text = files.join("\n") || "No matching files found.";
        return {
          output: truncated
            ? `${text}\n[... truncated at ${maxResults} files; narrow your glob pattern or path]`
            : text,
          isError: false,
          exitCode: null,
          diffs: null,
          locations: [{ path: displayTarget, line: null }],
        };
      }
      case "grep_search": {
        const query = String(args.query ?? "");
        if (!query) {
          return {
            output: "Search query must not be empty.",
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [],
          };
        }
        const rawBase = resolve(options.cwd, typeof args.path === "string" && args.path ? args.path : ".");
        const { displayTarget, canonicalTarget } = resolveDisplayTarget(options.cwd, rawBase);
        const denied = checkSensitiveGuard(rawBase, canonicalTarget, mode, options.env);
        if (denied) return denied;

        const regex = args.regex === true;
        const caseSensitive = args.case_sensitive !== false;
        const globFilter = typeof args.glob === "string" && args.glob.trim() ? args.glob.trim() : undefined;
        const contextLines =
          typeof args.context_lines === "number" ? Math.max(0, Math.min(3, Math.trunc(args.context_lines))) : 0;
        const maxResults =
          typeof args.max_results === "number" ? Math.max(1, Math.min(200, Math.trunc(args.max_results))) : 80;

        let compiledRegex: RegExp | null = null;
        if (regex) {
          try {
            compiledRegex = new RegExp(query, caseSensitive ? "" : "i");
          } catch (err) {
            return {
              output: `Invalid regex pattern "${query}": ${err instanceof Error ? err.message : String(err)}`,
              isError: true,
              exitCode: null,
              diffs: null,
              locations: [],
            };
          }
        }

        const rgRes = await searchWithRipgrep({
          query,
          base: displayTarget,
          cwd: options.cwd,
          env: options.env,
          signal: options.signal,
          regex,
          caseSensitive,
          glob: globFilter,
          contextLines,
          maxResults,
        });
        let matches: string[];
        let truncated: boolean;
        if (rgRes !== null) {
          matches = rgRes.matches;
          truncated = rgRes.truncated;
        } else {
          const lowerQ = query.toLowerCase();
          const activeRegex = compiledRegex;
          const lineMatcher = activeRegex
            ? (line: string) => activeRegex.test(line)
            : caseSensitive
              ? (line: string) => line.includes(query)
              : (line: string) => line.toLowerCase().includes(lowerQ);
          const state = { matches: [] as string[], matchCount: 0, truncated: false };
          const compiledGlob = globFilter ? compileSingleGlob(globFilter) : undefined;
          await recursiveSearchFallback(
            canonicalTarget,
            canonicalizePathSync(options.cwd),
            lineMatcher,
            compiledGlob,
            contextLines,
            maxResults,
            state,
            options.signal,
          );
          matches = state.matches;
          truncated = state.truncated;
        }
        const body = matches.join("\n") || "No matches found.";
        return {
          output: truncateToolText(
            truncated ? `${body}\n[... matches truncated at ${maxResults}; refine query, glob, or path]` : body,
          ),
          isError: false,
          exitCode: null,
          diffs: null,
          locations: [{ path: displayTarget, line: null }],
        };
      }
      case "run_command": {
        const command = String(args.command ?? "");
        const subCwd =
          typeof args.cwd === "string" && args.cwd.trim() ? resolve(options.cwd, args.cwd.trim()) : options.cwd;
        const resolvedSub = resolveDisplayTarget(options.cwd, subCwd);
        const denied = checkSensitiveGuard(subCwd, resolvedSub.canonicalTarget, mode, options.env);
        if (denied) return denied;
        if (mode !== "full" && !isInsideWorkspace(options.cwd, subCwd)) {
          return {
            output: `Access denied: run_command cwd "${args.cwd}" must stay inside the workspace unless permission mode is "full".`,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [],
          };
        }
        const res = await runShell({
          command,
          cwd: resolvedSub.canonicalTarget,
          env: options.env,
          permissionMode: mode,
          writableRoots: options.writableRoots,
          timeoutSec: typeof args.timeout_sec === "number" ? args.timeout_sec : undefined,
          allowNetwork: typeof args.allow_network === "boolean" ? args.allow_network : undefined,
          signal: options.signal,
          onOutputDelta: options.onOutputDelta,
        });
        const prefix = res.sandboxWarning ? `[Sandbox notice: ${res.sandboxWarning}]\n` : "";
        return {
          output: truncateToolText(`${prefix}${res.output}`),
          isError: !res.ok,
          exitCode: res.code,
          diffs: null,
          locations: [],
        };
      }
      case "run_python": {
        const res = await runPythonScript({
          code: String(args.code ?? ""),
          packages: args.packages,
          timeoutSec: typeof args.timeout_sec === "number" ? args.timeout_sec : undefined,
          allowNetwork: typeof args.allow_network === "boolean" ? args.allow_network : undefined,
          cwd: options.cwd,
          env: options.env,
          permissionMode: mode,
          writableRoots: options.writableRoots,
          signal: options.signal,
          onOutputDelta: options.onOutputDelta,
        });
        return {
          output: res.output,
          isError: res.isError,
          exitCode: res.exitCode,
          diffs: null,
          locations: res.locations,
        };
      }
      case "web_search": {
        const query = String(args.query ?? "");
        const maxResults = typeof args.max_results === "number" ? args.max_results : undefined;
        const searchRes = await runWebSearch(query, {
          env: options.env,
          signal: options.signal,
          fetch: options.fetch,
          lookup: options.lookup,
          maxResults,
        });
        return {
          output: formatWebSearchOutput(searchRes),
          isError: false,
          exitCode: null,
          diffs: null,
          locations: [],
        };
      }
      case "fetch_url": {
        const url = String(args.url ?? "");
        const fetched = await fetchUrlSafely(url, {
          env: options.env,
          signal: options.signal,
          fetch: options.fetch,
          lookup: options.lookup,
        });
        const header = [
          `URL: ${fetched.url}`,
          ...(fetched.title ? [`Title: ${fetched.title}`] : []),
          `Content-Type: ${fetched.contentType}`,
        ].join("\n");
        return {
          output: `${header}\n\n${fetched.text}`,
          isError: false,
          exitCode: null,
          diffs: null,
          locations: [],
        };
      }
      case "generate_image": {
        const prompt = String(args.prompt ?? "").trim();
        if (!prompt) {
          return {
            output: "Image prompt must not be empty.",
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [],
          };
        }
        const requestedPath =
          typeof args.output_path === "string" && args.output_path.trim()
            ? args.output_path.trim()
            : `generated-images/image-${Date.now()}.png`;
        if (!isInsideWorkspace(options.cwd, requestedPath)) {
          return {
            output: `Access denied: generate_image output_path "${requestedPath}" must stay inside the workspace.`,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [],
          };
        }
        const rawTarget = resolve(options.cwd, requestedPath);
        const { displayTarget, canonicalTarget } = resolveDisplayTarget(options.cwd, rawTarget);
        const denied = checkSensitiveGuard(rawTarget, canonicalTarget, mode, options.env);
        if (denied) return denied;

        const rawSize = args.size;
        const size: GeneratedImageSize =
          rawSize === "1536x1024" || rawSize === "1024x1536" || rawSize === "1024x1024" ? rawSize : "1024x1024";

        const imgRes = await generateProviderImage({
          providers: options.providers ?? [],
          preferredProvider: options.activeProvider,
          prompt,
          size,
          env: options.env,
          signal: options.signal,
          fetch: options.fetch,
        });

        await mkdir(dirname(canonicalTarget), { recursive: true });
        await options.onBeforeMutateFile?.(displayTarget, { cwd: options.cwd, sessionId });
        await writeFile(canonicalTarget, imgRes.bytes);

        const relPath = relative(options.cwd, displayTarget) || requestedPath;
        const lines = [
          `Generated image saved to ${relPath} (${imgRes.bytes.byteLength} bytes, ${size}, via ${imgRes.providerLabel}).`,
        ];
        if (imgRes.revisedPrompt) lines.push(`Revised prompt: ${imgRes.revisedPrompt}`);
        return {
          output: lines.join("\n"),
          isError: false,
          exitCode: null,
          diffs: null,
          locations: [{ path: displayTarget, line: null }],
        };
      }
      case "create_genui": {
        const parsed = GenuiPublishInput.safeParse({
          title: args.title,
          html: args.html,
          summary: typeof args.summary === "string" ? args.summary : null,
          kind: typeof args.kind === "string" ? args.kind : "custom",
          libs: Array.isArray(args.libs) ? args.libs : [],
          heightHint:
            typeof args.height_hint === "number" && Number.isFinite(args.height_hint)
              ? Math.round(args.height_hint)
              : null,
          opId: typeof args.op_id === "string" ? args.op_id : null,
          bundleAssets: typeof args.bundle_assets === "boolean" ? args.bundle_assets : true,
        });
        if (!parsed.success) {
          return {
            output: `Invalid create_genui input: ${parsed.error.issues[0]?.message ?? "validation failed"}`,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [],
          };
        }
        const meta = options.onPublishGenui
          ? await options.onPublishGenui(parsed.data, {
              env: options.env,
              sessionId,
              signal: options.signal,
            })
          : await publishGenuiOverHostEnv(parsed.data, options.env, options.signal, options.fetch);
        const warnings = new Set<string>(meta.warnings ?? []);
        if (!meta.warnings?.length) {
          const lint = lintGenuiHtml(parsed.data.html);
          for (const issue of [...lint.errors, ...lint.warnings]) {
            if (
              issue.code === "raw_local_media_src" ||
              issue.code === "local_script_or_stylesheet_src" ||
              issue.code === "relative_fetch_blocked" ||
              issue.code === "raw_local_href" ||
              issue.code === "empty_media_attr_with_data_src" ||
              issue.code === "file_uri_media_path" ||
              issue.code === "relative_code_traversal" ||
              (issue.code === "relative_media_path" && !(meta.bundledAssets && meta.bundledAssets > 0))
            ) {
              warnings.add(`[${issue.code}] ${issue.message}`);
            }
          }
        }
        const warningList = [...warnings].slice(0, 16);
        return {
          output: JSON.stringify(
            {
              id: meta.id,
              title: meta.title,
              kind: meta.kind,
              libs: meta.libs,
              sizeBytes: meta.sizeBytes,
              ...(meta.bundledAssets ? { bundledAssets: meta.bundledAssets } : {}),
              ref: meta.ref,
              ...(warningList.length > 0 ? { warnings: warningList } : {}),
              instruction:
                warningList.length > 0
                  ? `Review warnings above and republish with exact absolute paths / declarative data-rm-* attributes if any media or link may fail. Otherwise place ${meta.ref} on its own line in your reply (outside code fences) to render this GenUI surface inline.`
                  : `Place ${meta.ref} on its own line in your reply (outside code fences) to render this GenUI surface inline.`,
            },
            null,
            2,
          ),
          isError: false,
          exitCode: null,
          diffs: null,
          locations: [],
        };
      }
      case COMPUTER_ACTION_TOOL_NAME: {
        return await executeComputerAction(args, {
          env: options.env,
          signal: options.signal,
          permissionMode: mode,
          readOnly: options.readOnly,
          computerSessionId: options.computerSessionId,
          directComputerTransport: options.directComputerTransport,
          fetch: options.fetch,
          postTelemetry: options.postTelemetry,
        });
      }
      case "update_plan": {
        const raw = Array.isArray(args.entries) ? args.entries : [];
        const entries: PlanEntry[] = raw
          .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
          .map(
            (e): PlanEntry => ({
              text: String(e.text ?? ""),
              status:
                e.status === "completed" || e.status === "in_progress" || e.status === "pending" ? e.status : "pending",
            }),
          )
          .filter((e) => Boolean(e.text));
        return {
          output: `Updated plan (${entries.length} steps)`,
          isError: false,
          exitCode: null,
          diffs: null,
          locations: [],
          planEntries: entries,
        };
      }
      default:
        return {
          output: `Unknown tool: ${name}`,
          isError: true,
          exitCode: null,
          diffs: null,
          locations: [],
        };
    }
  } catch (error) {
    return {
      output: error instanceof Error ? error.message : String(error),
      isError: true,
      exitCode: null,
      diffs: null,
      locations: [],
    };
  }
}
