// Opt-in, marker-managed hook bridge for interactive CLI agents running inside Ramulus terminals.
// Never modifies `~/.claude`, `~/.codex`, or `~/.config/opencode` unless the user explicitly runs
// `installTerminalActivityHooks`. Hook commands are inert no-ops outside Ramulus terminals
// (when `RAMULUS_ACTIVITY_URL` / `RAMULUS_ACTIVITY_TOKEN` are unset).
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type TerminalActivityHookAgent = "claude" | "codex" | "opencode";

export interface TerminalActivityHookStatus {
  readonly agent: TerminalActivityHookAgent;
  readonly configPath: string;
  readonly installed: boolean;
  readonly exists: boolean;
}

export const TERMINAL_ACTIVITY_HOOK_MARKER = "ramulus-terminal-activity-v1";

/**
 * Builds the inner POSIX `sh` script body (using `:` no-op builtin for the marker — NEVER `#`,
 * which would comment out the entire single-line `-c` script!).
 */
function buildShellReportScript(state: "running" | "idle" | "needs-input", source: TerminalActivityHookAgent): string {
  return `: ${TERMINAL_ACTIVITY_HOOK_MARKER}; [ -n "$RAMULUS_ACTIVITY_URL" ] && [ -n "$RAMULUS_ACTIVITY_TOKEN" ] && curl -fsS -m 1 -X POST -H "Content-Type: application/json" -H "Authorization: Ramulus-Terminal-Activity $RAMULUS_ACTIVITY_TOKEN" -d '{"state":"${state}","source":"${source}"}' "$RAMULUS_ACTIVITY_URL" >/dev/null 2>&1 || true`;
}

function buildShellReportCommand(state: "running" | "idle" | "needs-input", source: TerminalActivityHookAgent): string {
  // Escape single quotes safely for `sh -c '...'`.
  const escaped = buildShellReportScript(state, source).replaceAll("'", "'\\''");
  return `sh -c '${escaped}'`;
}

function resolveHookConfigPaths(
  options: { home?: string; env?: NodeJS.ProcessEnv } = {},
): Record<TerminalActivityHookAgent, string> {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? homedir();
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
  const codexDir = env.CODEX_HOME?.trim() || join(home, ".codex");
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return {
    claude: join(claudeDir, "settings.json"),
    codex: join(codexDir, "config.toml"),
    // OpenCode natively discovers JS plugins under `<xdg>/opencode/plugins/` without polluting `opencode.json`.
    opencode: join(xdgConfig, "opencode", "plugins", "ramulus-terminal-activity.js"),
  };
}

function isMarkedCommand(value: unknown): boolean {
  return typeof value === "string" && value.includes(TERMINAL_ACTIVITY_HOOK_MARKER);
}

function readJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${path}`);
  }
  return parsed as Record<string, unknown>;
}

/** Atomic temp-file + rename write that refuses overwriting a symlink target. */
function writeFileAtomic(path: string, content: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(path)) {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink hook config: ${path}`);
    }
  }
  const tmp = join(dir, `.ramulus-hook-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup error.
    }
    throw err;
  }
}

function inspectClaude(configPath: string): TerminalActivityHookStatus {
  const exists = existsSync(configPath);
  if (!exists) return { agent: "claude", configPath, installed: false, exists: false };
  try {
    const raw = readFileSync(configPath, "utf8");
    return {
      agent: "claude",
      configPath,
      installed: raw.includes(TERMINAL_ACTIVITY_HOOK_MARKER),
      exists: true,
    };
  } catch {
    return { agent: "claude", configPath, installed: false, exists: true };
  }
}

function installClaude(configPath: string): TerminalActivityHookStatus {
  const doc = readJsonObject(configPath);
  const hooks =
    doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks)
      ? ({ ...(doc.hooks as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  const eventStates: Array<["UserPromptSubmit" | "Notification" | "Stop", "running" | "needs-input" | "idle"]> = [
    ["UserPromptSubmit", "running"],
    ["Notification", "needs-input"],
    ["Stop", "idle"],
  ];

  for (const [eventName, state] of eventStates) {
    const existingList = Array.isArray(hooks[eventName]) ? [...(hooks[eventName] as unknown[])] : [];
    const filtered = existingList.filter((entry) => {
      if (!entry || typeof entry !== "object") return true;
      const inner = (entry as { hooks?: unknown }).hooks;
      if (!Array.isArray(inner)) return true;
      return !inner.some((h) => h && typeof h === "object" && isMarkedCommand((h as { command?: unknown }).command));
    });
    filtered.push({
      matcher: "",
      hooks: [{ type: "command", command: buildShellReportCommand(state, "claude") }],
    });
    hooks[eventName] = filtered;
  }

  doc.hooks = hooks;
  writeFileAtomic(configPath, `${JSON.stringify(doc, null, 2)}\n`);
  return { agent: "claude", configPath, installed: true, exists: true };
}

function uninstallClaude(configPath: string): TerminalActivityHookStatus {
  if (!existsSync(configPath)) return { agent: "claude", configPath, installed: false, exists: false };
  const doc = readJsonObject(configPath);
  if (doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks)) {
    const hooks = { ...(doc.hooks as Record<string, unknown>) };
    for (const eventName of ["UserPromptSubmit", "Notification", "Stop"]) {
      const list = hooks[eventName];
      if (!Array.isArray(list)) continue;
      const next = list.filter((entry) => {
        if (!entry || typeof entry !== "object") return true;
        const inner = (entry as { hooks?: unknown }).hooks;
        if (!Array.isArray(inner)) return true;
        return !inner.some((h) => h && typeof h === "object" && isMarkedCommand((h as { command?: unknown }).command));
      });
      if (next.length > 0) hooks[eventName] = next;
      else delete hooks[eventName];
    }
    doc.hooks = hooks;
    writeFileAtomic(configPath, `${JSON.stringify(doc, null, 2)}\n`);
  }
  return { agent: "claude", configPath, installed: false, exists: true };
}

const CODEX_BLOCK_BEGIN = `# BEGIN ${TERMINAL_ACTIVITY_HOOK_MARKER}`;
const CODEX_BLOCK_END = `# END ${TERMINAL_ACTIVITY_HOOK_MARKER}`;
const CODEX_PREV_PREFIX = `# ramulus-prev-notify: `;

function stripCodexManagedBlock(raw: string): string {
  const re = new RegExp(`\\n?${CODEX_BLOCK_BEGIN}[\\s\\S]*?${CODEX_BLOCK_END}\\n?`, "g");
  const withoutBlock = raw.replace(re, "\n");
  // Restore any previously commented top-level `notify = ...` line on uninstall/reinstall.
  const restored = withoutBlock
    .split("\n")
    .map((line) => (line.startsWith(CODEX_PREV_PREFIX) ? line.slice(CODEX_PREV_PREFIX.length) : line))
    .join("\n");
  return restored.replace(/^\n+/, "");
}

function inspectCodex(configPath: string): TerminalActivityHookStatus {
  const exists = existsSync(configPath);
  if (!exists) return { agent: "codex", configPath, installed: false, exists: false };
  try {
    const raw = readFileSync(configPath, "utf8");
    return { agent: "codex", configPath, installed: raw.includes(TERMINAL_ACTIVITY_HOOK_MARKER), exists: true };
  } catch {
    return { agent: "codex", configPath, installed: false, exists: true };
  }
}

function installCodex(configPath: string): TerminalActivityHookStatus {
  const current = existsSync(configPath) ? stripCodexManagedBlock(readFileSync(configPath, "utf8")) : "";
  // Pass the inner POSIX script directly to `["sh", "-c", "..."]` (no double `sh -c` nesting).
  const script = buildShellReportScript("idle", "codex").replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  const block = `${CODEX_BLOCK_BEGIN}\nnotify = ["sh", "-c", "${script}"]\n${CODEX_BLOCK_END}`;

  // Insert strictly at TOML root level (BEFORE the first `[table]` header) and preserve any prior
  // root-level `notify = ...` as a commented backup so we never emit duplicate TOML keys.
  const lines = current ? current.split("\n") : [];
  let firstTableIdx = lines.findIndex((line) => /^\s*\[/.test(line));
  if (firstTableIdx < 0) firstTableIdx = lines.length;

  const rootLines = lines.slice(0, firstTableIdx).map((line) => {
    if (/^\s*notify\s*=/.test(line)) {
      return `${CODEX_PREV_PREFIX}${line}`;
    }
    return line;
  });
  const tableLines = lines.slice(firstTableIdx);

  const parts: string[] = [];
  const rootText = rootLines.join("\n").trimEnd();
  if (rootText) parts.push(rootText);
  parts.push(block);
  const tableText = tableLines.join("\n").replace(/^\n+/, "").trimEnd();
  if (tableText) parts.push(tableText);

  writeFileAtomic(configPath, `${parts.join("\n\n")}\n`);
  return { agent: "codex", configPath, installed: true, exists: true };
}

function uninstallCodex(configPath: string): TerminalActivityHookStatus {
  if (!existsSync(configPath)) return { agent: "codex", configPath, installed: false, exists: false };
  const cleaned = stripCodexManagedBlock(readFileSync(configPath, "utf8"));
  writeFileAtomic(configPath, cleaned.trim() ? `${cleaned.trimEnd()}\n` : "");
  return { agent: "codex", configPath, installed: false, exists: true };
}

const OPENCODE_PLUGIN_SOURCE = `// ${TERMINAL_ACTIVITY_HOOK_MARKER}
// Opt-in Ramulus interactive terminal activity reporter for OpenCode.
// Inert no-op when RAMULUS_ACTIVITY_URL / RAMULUS_ACTIVITY_TOKEN are unset.
async function report(state) {
  const url = process.env.RAMULUS_ACTIVITY_URL;
  const token = process.env.RAMULUS_ACTIVITY_TOKEN;
  if (!url || !token) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Ramulus-Terminal-Activity " + token,
      },
      body: JSON.stringify({ state, source: "opencode" }),
      signal: AbortSignal.timeout(1000),
    });
  } catch {
    // Ignore transient loopback errors.
  }
}

export const RamulusTerminalActivityPlugin = async () => ({
  event: async ({ event }) => {
    const type = event && typeof event.type === "string" ? event.type : "";
    if (type === "session.idle") {
      await report("idle");
    } else if (type === "permission.asked" || type === "question.asked") {
      await report("needs-input");
    } else if (type === "session.status" && event.properties?.status?.type === "busy") {
      await report("running");
    }
  },
});
`;

function inspectOpenCode(pluginPath: string): TerminalActivityHookStatus {
  const exists = existsSync(pluginPath);
  if (!exists) return { agent: "opencode", configPath: pluginPath, installed: false, exists: false };
  try {
    const raw = readFileSync(pluginPath, "utf8");
    return {
      agent: "opencode",
      configPath: pluginPath,
      installed: raw.includes(TERMINAL_ACTIVITY_HOOK_MARKER),
      exists: true,
    };
  } catch {
    return { agent: "opencode", configPath: pluginPath, installed: false, exists: true };
  }
}

function installOpenCode(pluginPath: string): TerminalActivityHookStatus {
  writeFileAtomic(pluginPath, OPENCODE_PLUGIN_SOURCE);
  return { agent: "opencode", configPath: pluginPath, installed: true, exists: true };
}

function uninstallOpenCode(pluginPath: string): TerminalActivityHookStatus {
  if (!existsSync(pluginPath)) return { agent: "opencode", configPath: pluginPath, installed: false, exists: false };
  try {
    const raw = readFileSync(pluginPath, "utf8");
    if (raw.includes(TERMINAL_ACTIVITY_HOOK_MARKER)) {
      unlinkSync(pluginPath);
      return { agent: "opencode", configPath: pluginPath, installed: false, exists: false };
    }
  } catch {
    // Ignore unreadable file.
  }
  return { agent: "opencode", configPath: pluginPath, installed: false, exists: true };
}

const ALL_AGENTS: readonly TerminalActivityHookAgent[] = ["claude", "codex", "opencode"];

export function inspectTerminalActivityHooks(
  options: { agents?: readonly TerminalActivityHookAgent[]; home?: string; env?: NodeJS.ProcessEnv } = {},
): TerminalActivityHookStatus[] {
  const paths = resolveHookConfigPaths(options);
  const targets = options.agents?.length ? options.agents : ALL_AGENTS;
  return targets.map((agent) => {
    if (agent === "claude") return inspectClaude(paths.claude);
    if (agent === "codex") return inspectCodex(paths.codex);
    return inspectOpenCode(paths.opencode);
  });
}

export function installTerminalActivityHooks(
  options: { agents?: readonly TerminalActivityHookAgent[]; home?: string; env?: NodeJS.ProcessEnv } = {},
): TerminalActivityHookStatus[] {
  const paths = resolveHookConfigPaths(options);
  const targets = options.agents?.length ? options.agents : ALL_AGENTS;
  return targets.map((agent) => {
    if (agent === "claude") return installClaude(paths.claude);
    if (agent === "codex") return installCodex(paths.codex);
    return installOpenCode(paths.opencode);
  });
}

export function uninstallTerminalActivityHooks(
  options: { agents?: readonly TerminalActivityHookAgent[]; home?: string; env?: NodeJS.ProcessEnv } = {},
): TerminalActivityHookStatus[] {
  const paths = resolveHookConfigPaths(options);
  const targets = options.agents?.length ? options.agents : ALL_AGENTS;
  return targets.map((agent) => {
    if (agent === "claude") return uninstallClaude(paths.claude);
    if (agent === "codex") return uninstallCodex(paths.codex);
    return uninstallOpenCode(paths.opencode);
  });
}
