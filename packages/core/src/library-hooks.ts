import { z } from "zod";

export const LibraryHookEvent = z.enum([
  "before-tool",
  "after-tool",
  "on-prompt",
  "turn-end",
  "session-start",
  "codex:PermissionRequest",
  "codex:PostToolUseFailure",
  "claude:PreCompact",
  "claude:Notification",
  "claude:SubagentStart",
  "claude:SubagentStop",
  "claude:PostToolUseFailure",
  "agy:PostInvocation",
]);
export type LibraryHookEvent = z.infer<typeof LibraryHookEvent>;

export const SESSION_START_MATCHERS = ["startup", "resume", "clear", "compact", "fork"] as const;

export function libraryHookHasMatcher(event: LibraryHookEvent): boolean {
  return (
    event === "before-tool" ||
    event === "after-tool" ||
    event === "session-start" ||
    event === "codex:PermissionRequest" ||
    event === "codex:PostToolUseFailure" ||
    event === "claude:PostToolUseFailure" ||
    event === "claude:Notification"
  );
}

export const LibraryHook = z
  .object({
    kind: z.literal("hook"),
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(200).optional(),
    event: LibraryHookEvent,
    command: z
      .string()
      .trim()
      .min(1)
      .max(8192)
      .regex(/^[^\0]+$/),
    matcher: z
      .string()
      .trim()
      .max(256)
      .regex(/^(?:[\w.:-]+(?:\s*[,|]\s*[\w.:-]+)*)?$/),
    timeout: z.number().int().min(1).max(3600),
  })
  .refine((hook) => !hook.matcher || libraryHookHasMatcher(hook.event), { path: ["matcher"] });
export type LibraryHook = z.infer<typeof LibraryHook>;

const nativeEvents: Readonly<Record<string, Partial<Record<LibraryHookEvent, string>>>> = {
  codex: {
    "before-tool": "PreToolUse",
    "after-tool": "PostToolUse",
    "on-prompt": "UserPromptSubmit",
    "turn-end": "Stop",
    "session-start": "SessionStart",
    "codex:PermissionRequest": "PermissionRequest",
    "codex:PostToolUseFailure": "PostToolUseFailure",
  },
  claude: {
    "before-tool": "PreToolUse",
    "after-tool": "PostToolUse",
    "on-prompt": "UserPromptSubmit",
    "turn-end": "Stop",
    "session-start": "SessionStart",
    "claude:PreCompact": "PreCompact",
    "claude:Notification": "Notification",
    "claude:SubagentStart": "SubagentStart",
    "claude:SubagentStop": "SubagentStop",
    "claude:PostToolUseFailure": "PostToolUseFailure",
  },
  gemini: {
    "before-tool": "BeforeTool",
    "after-tool": "AfterTool",
    "on-prompt": "BeforeAgent",
    "turn-end": "AfterAgent",
    "session-start": "SessionStart",
  },
  "factory-droid": {
    "before-tool": "PreToolUse",
    "after-tool": "PostToolUse",
    "session-start": "SessionStart",
    "turn-end": "Stop",
    "on-prompt": "UserPromptSubmit",
  },
  grok: {
    "before-tool": "PreToolUse",
    "after-tool": "PostToolUse",
    "on-prompt": "UserPromptSubmit",
    "turn-end": "Stop",
    "session-start": "SessionStart",
  },
  agy: {
    "before-tool": "PreToolUse",
    "after-tool": "PostToolUse",
    "on-prompt": "PreInvocation",
    "turn-end": "Stop",
    "session-start": "SessionStart",
    "agy:PostInvocation": "PostInvocation",
  },
  ramulus: {
    "before-tool": "PreToolUse",
    "after-tool": "PostToolUse",
    "on-prompt": "UserPromptSubmit",
    "turn-end": "Stop",
    "session-start": "SessionStart",
  },
};

const PORTABLE_TOOL_ALIASES: Readonly<Record<string, Readonly<Record<"shell" | "edit", readonly string[]>>>> = {
  codex: {
    shell: ["Bash", "shell_command", "exec_command", "exec"],
    edit: ["apply_patch", "Edit", "Write"],
  },
  claude: {
    shell: ["Bash", "PowerShell"],
    edit: ["Edit", "Write", "MultiEdit", "NotebookEdit"],
  },
  gemini: {
    shell: ["run_shell_command"],
    edit: ["write_file", "replace"],
  },
  "factory-droid": {
    shell: ["Execute"],
    edit: ["ApplyPatch", "Edit", "Create", "MultiEdit"],
  },
  grok: {
    shell: ["bash", "Bash"],
    edit: ["search_replace", "Edit", "Write"],
  },
  agy: {
    shell: ["run_command"],
    edit: ["edit_file", "write_file"],
  },
  ramulus: {
    shell: ["Bash", "run_command"],
    edit: ["Edit", "Write", "edit_file", "write_file"],
  },
};

/**
 * Translates a Library Hook matcher into the executor's native regex matcher string.
 * Supports portable aliases (`shell` / `Shell`, `edit`) for tool events and source narrowing
 * (`startup|resume|clear|compact|fork`) for `session-start`.
 */
export function translateLibraryHookMatcher(executor: string, event: LibraryHookEvent, matcher: string): string {
  const trimmed = matcher.trim();
  if (!trimmed) return "";
  const tokens = trimmed
    .split(/[,|]/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return "";
  if (event === "session-start") {
    return tokens.map((t) => t.replaceAll(".", "\\.")).join("|");
  }
  const aliases = PORTABLE_TOOL_ALIASES[executor];
  const expanded = tokens.flatMap((token) => {
    if (aliases) {
      if (token === "shell" || token === "Shell") return [...aliases.shell];
      if (token === "edit") return [...aliases.edit];
    }
    return [token];
  });
  const unique = [...new Set(expanded)];
  if (executor === "agy") {
    return unique.join("|");
  }
  return `^(${unique.map((name) => name.replaceAll(".", "\\.")).join("|")})$`;
}

export function libraryNativeHookEvent(executor: string, event: LibraryHookEvent): string | undefined {
  return Object.hasOwn(nativeEvents, executor) ? nativeEvents[executor]?.[event] : undefined;
}

export function libraryHookEventFromNative(executor: string, nativeEvent: string): LibraryHookEvent | undefined {
  if (!Object.hasOwn(nativeEvents, executor)) return undefined;
  const mapping = nativeEvents[executor];
  if (!mapping) return undefined;
  for (const [event, mapped] of Object.entries(mapping)) {
    if (mapped === nativeEvent) return event as LibraryHookEvent;
  }
  return undefined;
}

export function sameLibraryHook(a: LibraryHook, b: LibraryHook): boolean {
  return a.command === b.command && a.event === b.event && a.matcher === b.matcher && a.timeout === b.timeout;
}
