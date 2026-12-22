// Declarative Host Native Sync specifications for all supported external Agents.
// Used both by read-only Native Inventory scanning and Opt-in Host Native Sync.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import type { ExecutorId, LibrarySyncKind } from "@ramulus/core";
import { miniMaxConfigDir } from "./internal/acp-discovery.ts";
import { collectExtraUserBinDirs, readPathEnv } from "./internal/process.ts";
import { isWindowsLauncher, windowsCandidates, windowsDirectories, windowsEnv } from "./internal/windows-launch.ts";

export type NativeMcpFormat =
  "claude" | "codex-toml" | "grok-toml" | "opencode" | "gemini" | "standard" | "agy" | "goose-yaml" | "hermes-yaml";
export type NativeHookFormat = "claude" | "codex" | "gemini" | "agy";
export type NativeSubagentFormat =
  | "claude-md"
  | "droid-md"
  | "codex-toml"
  | "opencode-md"
  | "gemini-md"
  | "grok-md"
  | "copilot-md"
  | "omp-md"
  | "agy-md";

export interface NativeProjectSyncSpec {
  /** Workspace-relative file for Ramulus-managed project instructions (kept untracked via .git/info/exclude). */
  readonly instructionsFile?: string;
  /** Optional YAML frontmatter when creating a fresh project instructions file (e.g. Cursor .mdc). */
  readonly instructionsNewFileHeader?: string;
  /** Workspace-relative native MCP file & format. */
  readonly mcp?: {
    readonly path: string;
    readonly format: NativeMcpFormat;
    /** Optional Claude-style settings.local.json path for `disabledMcpServers`. */
    readonly localDisableFile?: string;
    /** True when format supports writing `enabled = false` directly for global-off overrides (Codex TOML). */
    readonly supportsInlineDisable?: boolean;
  };
  /** Workspace-relative skills directory (e.g. `.claude/skills`, `.agents/skills`). */
  readonly skillsDir?: string;
  /** True when the executor automatically reads `<workspace>/.agents/skills`. */
  readonly readsSharedProjectSkills?: boolean;
  /** Workspace-relative hooks file & format. */
  readonly hooks?: {
    readonly path: string;
    readonly format: NativeHookFormat;
  };
  /** Workspace-relative subagents directory & format. */
  readonly subagents?: {
    readonly dir: string;
    readonly format: NativeSubagentFormat;
    readonly ext: string;
  };
  /** Project's own tracked/authored native files to scan read-only (never written by Ramulus). */
  readonly ownFiles?: {
    readonly instructions?: readonly string[];
    readonly mcp?: readonly string[];
    readonly skillsDirs?: readonly string[];
    readonly hooks?: readonly string[];
    readonly subagentsDirs?: readonly string[];
  };
}

export interface NativeSyncTargetSpec {
  readonly executor: ExecutorId;
  readonly supportedKinds: readonly LibrarySyncKind[];
  /** Primary native config root directory (used for installation detection). */
  readonly configRoot: (home: string, env: NodeJS.ProcessEnv) => string;
  /** Executable names checked on PATH when detecting installation on the real host home. */
  readonly binaryNames?: readonly string[];
  /** True when the executor natively discovers skills placed in `~/.agents/skills`. */
  readonly readsSharedSkillsDir?: boolean;
  readonly instructionsFile?: (home: string, env: NodeJS.ProcessEnv) => string;
  /** Optional YAML frontmatter prepended when creating a brand-new dedicated rules file (e.g. Cursor .mdc). */
  readonly instructionsNewFileHeader?: string;
  readonly mcp?: {
    readonly path: (home: string, env: NodeJS.ProcessEnv) => string;
    readonly format: NativeMcpFormat;
    readonly key?: string;
    readonly supportsSse: boolean;
    readonly supportsHttp: boolean;
    readonly supportsDisabledTools: boolean;
    readonly supportsStartupTimeout: boolean;
    readonly supportsEnvPlaceholder: boolean;
  };
  readonly skillsDir?: (home: string, env: NodeJS.ProcessEnv) => string;
  /** Additional legacy/secondary skill directories checked during read-only Native Inventory scans. */
  readonly extraSkillsDirs?: (home: string, env: NodeJS.ProcessEnv) => readonly string[];
  readonly hooks?: {
    readonly path: (home: string, env: NodeJS.ProcessEnv) => string;
    readonly format: NativeHookFormat;
  };
  /** Optional detector returning a human-readable warning when hooks are disabled in the agent's own config. */
  readonly hooksDisabledCheck?: (home: string, env: NodeJS.ProcessEnv) => string | null;
  readonly subagents?: {
    readonly dir: (home: string, env: NodeJS.ProcessEnv) => string;
    readonly format: NativeSubagentFormat;
    readonly ext: string;
    readonly reservedNames?: readonly string[];
  };
  /** Workspace / Project-level native materialization spec. */
  readonly project?: NativeProjectSyncSpec;
}

/** Environment variables that redirect native Agent config roots away from `$HOME`. */
export const NATIVE_SYNC_PATH_ENV_VARS = [
  "XDG_CONFIG_HOME",
  "MINIMAX_DATA_DIR",
  "MAVIS_DATA_DIR",
  "MINIMAX_PROFILE",
  "KILO_CONFIG",
  "KILO_CONFIG_DIR",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GEMINI_CLI_HOME",
  "ANTIGRAVITY_APP_DATA_DIR",
  "PI_CODING_AGENT_DIR",
  "COPILOT_HOME",
  "CLINE_DIR",
  "GROK_HOME",
  "KIRO_HOME",
  "KIMI_CODE_HOME",
  "CODEBUDDY_CONFIG_DIR",
  "HERMES_HOME",
  "DSH_HOME",
  "OMP_AGENT_DIR",
] as const;

/** Returns a shallow copy of `env` with native Agent path override variables removed so a custom `home` stays isolated. */
export function stripNativeSyncPathEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of NATIVE_SYNC_PATH_ENV_VARS) {
    delete next[key];
  }
  return next;
}

function xdgConfig(home: string, env: NodeJS.ProcessEnv): string {
  return env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
}

function claudeDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
}

function codexDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.CODEX_HOME?.trim() || join(home, ".codex");
}

function geminiDir(home: string, env: NodeJS.ProcessEnv): string {
  const base = env.GEMINI_CLI_HOME?.trim() || home;
  return join(base, ".gemini");
}

function agyAppDataDir(home: string, env: NodeJS.ProcessEnv): string {
  const override = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (override) {
    return isAbsolute(override) ? override : join(geminiDir(home, env), override);
  }
  return join(geminiDir(home, env), "antigravity-cli");
}

function agyConfigDir(home: string, env: NodeJS.ProcessEnv): string {
  const override = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (override) {
    const resolved = isAbsolute(override) ? override : join(geminiDir(home, env), override);
    // When ANTIGRAVITY_APP_DATA_DIR sits under a `.gemini` directory (e.g. `~/.gemini/antigravity-cli`),
    // Antigravity stores shared config (`GEMINI.md`, `mcp_config.json`, `hooks.json`, `skills`) in sibling `config/`.
    if (basename(dirname(resolved)) === ".gemini") {
      return join(dirname(resolved), "config");
    }
    return resolved;
  }
  return join(geminiDir(home, env), "config");
}

function piDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent");
}

function copilotDir(home: string, env: NodeJS.ProcessEnv): string {
  const explicit = env.COPILOT_HOME?.trim();
  if (explicit) return explicit;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg ? join(xdg, "copilot") : join(home, ".copilot");
}

function clineDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.CLINE_DIR?.trim() || join(home, ".cline");
}

function grokDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.GROK_HOME?.trim() || join(home, ".grok");
}

function kiroDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.KIRO_HOME?.trim() || join(home, ".kiro");
}

function kimiDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.KIMI_CODE_HOME?.trim() || join(home, ".kimi-code");
}

function codebuddyDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.CODEBUDDY_CONFIG_DIR?.trim() || join(home, ".codebuddy");
}

function kiloDir(home: string, env: NodeJS.ProcessEnv) {
  return env.KILO_CONFIG_DIR?.trim() || join(xdgConfig(home, env), "kilo");
}
function hermesDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.HERMES_HOME?.trim() || join(home, ".hermes");
}

function dshDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.DSH_HOME?.trim() || join(home, ".dsh");
}

function ompDir(home: string, env: NodeJS.ProcessEnv): string {
  return env.OMP_AGENT_DIR?.trim() || join(home, ".omp", "agent");
}

function checkClaudeHooksDisabled(home: string, env: NodeJS.ProcessEnv): string | null {
  try {
    const file = join(claudeDir(home, env), "settings.json");
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (parsed.disableAllHooks === true) {
      return "Claude Code has disableAllHooks: true in settings.json";
    }
  } catch {
    // ignore malformed settings
  }
  return null;
}

function checkCodexHooksDisabled(home: string, env: NodeJS.ProcessEnv): string | null {
  try {
    const file = join(codexDir(home, env), "config.toml");
    if (!existsSync(file)) return null;
    const raw = readFileSync(file, "utf8");
    if (/\bcodex_hooks\s*=\s*false\b/.test(raw)) {
      return "Codex has codex_hooks = false in config.toml";
    }
  } catch {
    // ignore
  }
  return null;
}

export const NATIVE_SYNC_SPECS: readonly NativeSyncTargetSpec[] = [
  {
    executor: "claude",
    supportedKinds: ["instruction", "mcp", "skill", "hook", "profile"],
    configRoot: claudeDir,
    binaryNames: ["claude"],
    readsSharedSkillsDir: false,
    instructionsFile: (home, env) => join(claudeDir(home, env), "CLAUDE.md"),
    mcp: {
      path: (home, env) =>
        env.CLAUDE_CONFIG_DIR?.trim() ? join(env.CLAUDE_CONFIG_DIR.trim(), ".claude.json") : join(home, ".claude.json"),
      format: "claude",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: true,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(claudeDir(home, env), "skills"),
    hooks: {
      path: (home, env) => join(claudeDir(home, env), "settings.json"),
      format: "claude",
    },
    hooksDisabledCheck: checkClaudeHooksDisabled,
    subagents: {
      dir: (home, env) => join(claudeDir(home, env), "agents"),
      format: "claude-md",
      ext: ".md",
      reservedNames: ["default", "main"],
    },
    project: {
      instructionsFile: "CLAUDE.local.md",
      mcp: {
        path: ".mcp.json",
        format: "claude",
        localDisableFile: ".claude/settings.local.json",
      },
      skillsDir: ".claude/skills",
      readsSharedProjectSkills: false,
      hooks: {
        path: ".claude/settings.local.json",
        format: "claude",
      },
      subagents: {
        dir: ".claude/agents",
        format: "claude-md",
        ext: ".md",
      },
      ownFiles: {
        instructions: ["CLAUDE.md", ".claude/CLAUDE.md"],
        mcp: [".mcp.json"],
        skillsDirs: [".claude/skills"],
        hooks: [".claude/settings.json", ".claude/settings.local.json"],
        subagentsDirs: [".claude/agents"],
      },
    },
  },
  {
    executor: "codex",
    supportedKinds: ["instruction", "mcp", "skill", "hook", "profile"],
    configRoot: codexDir,
    binaryNames: ["codex"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(codexDir(home, env), "AGENTS.md"),
    mcp: {
      path: (home, env) => join(codexDir(home, env), "config.toml"),
      format: "codex-toml",
      supportsSse: false,
      supportsHttp: true,
      supportsDisabledTools: true,
      supportsStartupTimeout: true,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(codexDir(home, env), "skills"),
    hooks: {
      path: (home, env) => join(codexDir(home, env), "hooks.json"),
      format: "codex",
    },
    hooksDisabledCheck: checkCodexHooksDisabled,
    subagents: {
      dir: (home, env) => join(codexDir(home, env), "agents"),
      format: "codex-toml",
      ext: ".toml",
      reservedNames: ["default", "main"],
    },
    project: {
      instructionsFile: "AGENTS.override.md",
      mcp: {
        path: ".codex/config.toml",
        format: "codex-toml",
        supportsInlineDisable: true,
      },
      skillsDir: ".agents/skills",
      readsSharedProjectSkills: true,
      hooks: {
        path: ".codex/hooks.json",
        format: "codex",
      },
      subagents: {
        dir: ".codex/agents",
        format: "codex-toml",
        ext: ".toml",
      },
      ownFiles: {
        instructions: ["AGENTS.md"],
        mcp: [".codex/config.toml"],
        skillsDirs: [".agents/skills", ".codex/skills"],
        hooks: [".codex/hooks.json"],
        subagentsDirs: [".codex/agents"],
      },
    },
  },
  {
    executor: "opencode",
    supportedKinds: ["instruction", "mcp", "skill", "profile"],
    configRoot: (home, env) => join(xdgConfig(home, env), "opencode"),
    binaryNames: ["opencode"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(xdgConfig(home, env), "opencode", "AGENTS.md"),
    mcp: {
      path: (home, env) => join(xdgConfig(home, env), "opencode", "opencode.json"),
      format: "opencode",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: true,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(xdgConfig(home, env), "opencode", "skills"),
    subagents: {
      dir: (home, env) => join(xdgConfig(home, env), "opencode", "agents"),
      format: "opencode-md",
      ext: ".md",
      reservedNames: ["default", "main", "build", "plan"],
    },
    project: {
      instructionsFile: "AGENTS.override.md",
      mcp: {
        path: "opencode.json",
        format: "opencode",
      },
      skillsDir: ".agents/skills",
      readsSharedProjectSkills: true,
      subagents: {
        dir: ".opencode/agents",
        format: "opencode-md",
        ext: ".md",
      },
      ownFiles: {
        instructions: ["AGENTS.md"],
        mcp: ["opencode.json"],
        skillsDirs: [".opencode/skills", ".agents/skills"],
        subagentsDirs: [".opencode/agents"],
      },
    },
  },
  {
    executor: "gemini",
    supportedKinds: ["instruction", "mcp", "skill", "hook", "profile"],
    configRoot: geminiDir,
    binaryNames: ["gemini"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(geminiDir(home, env), "GEMINI.md"),
    mcp: {
      path: (home, env) => join(geminiDir(home, env), "settings.json"),
      format: "gemini",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: true,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(geminiDir(home, env), "skills"),
    hooks: {
      path: (home, env) => join(geminiDir(home, env), "settings.json"),
      format: "gemini",
    },
    subagents: {
      dir: (home, env) => join(geminiDir(home, env), "agents"),
      format: "gemini-md",
      ext: ".md",
      reservedNames: ["default", "main"],
    },
    project: {
      instructionsFile: ".gemini/GEMINI.md",
      mcp: {
        path: ".gemini/settings.json",
        format: "gemini",
      },
      skillsDir: ".agents/skills",
      readsSharedProjectSkills: true,
      hooks: {
        path: ".gemini/settings.json",
        format: "gemini",
      },
      subagents: {
        dir: ".gemini/agents",
        format: "gemini-md",
        ext: ".md",
      },
      ownFiles: {
        instructions: ["GEMINI.md", ".gemini/GEMINI.md"],
        mcp: [".gemini/settings.json"],
        skillsDirs: [".gemini/skills", ".agents/skills"],
        subagentsDirs: [".gemini/agents"],
      },
    },
  },
  {
    executor: "pi",
    supportedKinds: ["instruction", "mcp", "skill"],
    configRoot: piDir,
    binaryNames: ["pi"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(piDir(home, env), "AGENTS.md"),
    mcp: {
      path: (home, env) => join(piDir(home, env), "mcp.json"),
      format: "standard",
      supportsSse: false,
      supportsHttp: true,
      supportsDisabledTools: true,
      supportsStartupTimeout: true,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(piDir(home, env), "skills"),
    project: {
      instructionsFile: "AGENTS.override.md",
      mcp: {
        path: ".pi/mcp.json",
        format: "standard",
      },
      skillsDir: ".agents/skills",
      readsSharedProjectSkills: true,
      ownFiles: {
        instructions: ["AGENTS.md"],
        mcp: [".pi/mcp.json"],
        skillsDirs: [".pi/skills", ".agents/skills"],
      },
    },
  },
  {
    executor: "copilot",
    supportedKinds: ["instruction", "mcp", "skill", "profile"],
    configRoot: copilotDir,
    binaryNames: ["copilot"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(copilotDir(home, env), "copilot-instructions.md"),
    mcp: {
      path: (home, env) => join(copilotDir(home, env), "mcp-config.json"),
      format: "standard",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(copilotDir(home, env), "skills"),
    subagents: {
      dir: (home, env) => join(copilotDir(home, env), "agents"),
      format: "copilot-md",
      ext: ".agent.md",
      reservedNames: ["default", "main"],
    },
    project: {
      instructionsFile: ".github/copilot-instructions.md",
      skillsDir: ".agents/skills",
      readsSharedProjectSkills: true,
      subagents: {
        dir: ".github/agents",
        format: "copilot-md",
        ext: ".agent.md",
      },
      ownFiles: {
        instructions: [".github/copilot-instructions.md"],
        subagentsDirs: [".github/agents"],
      },
    },
  },
  {
    executor: "cline",
    supportedKinds: ["instruction", "mcp", "skill"],
    configRoot: clineDir,
    binaryNames: ["cline"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(clineDir(home, env), "rules", "ramulus.md"),
    mcp: {
      path: (home, env) => join(clineDir(home, env), "data", "settings", "cline_mcp_settings.json"),
      format: "standard",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: true,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: false,
    },
    skillsDir: (home, env) => join(clineDir(home, env), "skills"),
    project: {
      instructionsFile: ".clinerules/ramulus.md",
      skillsDir: ".agents/skills",
      readsSharedProjectSkills: true,
    },
  },
  {
    executor: "grok",
    supportedKinds: ["instruction", "mcp", "skill", "hook", "profile"],
    configRoot: grokDir,
    binaryNames: ["grok"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(grokDir(home, env), "AGENTS.md"),
    mcp: {
      path: (home, env) => join(grokDir(home, env), "config.toml"),
      format: "grok-toml",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: true,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(grokDir(home, env), "skills"),
    hooks: {
      path: (home, env) => join(grokDir(home, env), "hooks", "ramulus.json"),
      format: "claude",
    },
    subagents: {
      dir: (home, env) => join(grokDir(home, env), "agents"),
      format: "grok-md",
      ext: ".md",
      reservedNames: ["default", "main", "general-purpose", "explore", "plan"],
    },
    project: {
      instructionsFile: ".grok/rules/ramulus.md",
      mcp: {
        path: ".grok/config.toml",
        format: "grok-toml",
      },
      skillsDir: ".grok/skills",
      readsSharedProjectSkills: true,
      hooks: {
        path: ".grok/hooks/ramulus.json",
        format: "claude",
      },
      subagents: {
        dir: ".grok/agents",
        format: "grok-md",
        ext: ".md",
      },
      ownFiles: {
        instructions: ["AGENTS.md", "CLAUDE.md", ".cursorrules"],
        mcp: [".grok/config.toml", ".mcp.json"],
        skillsDirs: [".grok/skills", ".agents/skills"],
        hooks: [".grok/hooks/ramulus.json"],
        subagentsDirs: [".grok/agents"],
      },
    },
  },
  {
    executor: "qoder",
    supportedKinds: ["instruction", "mcp", "skill"],
    configRoot: (home) => join(home, ".qoder"),
    binaryNames: ["qodercli"],
    readsSharedSkillsDir: false,
    instructionsFile: (home) => join(home, ".qoder", "AGENTS.md"),
    mcp: {
      path: (home) => join(home, ".qoder", "settings.json"),
      format: "standard",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home) => join(home, ".qoder", "skills"),
    project: {
      skillsDir: ".qoder/skills",
      readsSharedProjectSkills: false,
    },
  },
  {
    executor: "goose",
    supportedKinds: ["instruction", "mcp", "skill"],
    configRoot: (home, env) => join(xdgConfig(home, env), "goose"),
    binaryNames: ["goose"],
    readsSharedSkillsDir: false,
    instructionsFile: (home, env) => join(xdgConfig(home, env), "goose", ".goosehints"),
    mcp: {
      path: (home, env) => join(xdgConfig(home, env), "goose", "config.yaml"),
      format: "goose-yaml",
      supportsSse: false,
      supportsHttp: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(xdgConfig(home, env), "goose", "skills"),
    project: {
      instructionsFile: ".goosehints",
      readsSharedProjectSkills: false,
    },
  },
  {
    executor: "omp",
    supportedKinds: ["instruction", "mcp", "skill", "profile"],
    configRoot: ompDir,
    binaryNames: ["omp"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(ompDir(home, env), "AGENTS.md"),
    mcp: {
      path: (home, env) => join(ompDir(home, env), "mcp.json"),
      format: "standard",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(ompDir(home, env), "skills"),
    subagents: {
      dir: (home, env) => join(ompDir(home, env), "agents"),
      format: "omp-md",
      ext: ".md",
      reservedNames: ["default", "main"],
    },
    project: {
      instructionsFile: ".omp/AGENTS.md",
      skillsDir: ".agents/skills",
      readsSharedProjectSkills: true,
      subagents: {
        dir: ".omp/agents",
        format: "omp-md",
        ext: ".md",
      },
    },
  },
  {
    executor: "deepseek-harness",
    supportedKinds: ["instruction", "mcp", "skill"],
    configRoot: dshDir,
    binaryNames: ["dsh"],
    readsSharedSkillsDir: false,
    instructionsFile: (home, env) => join(dshDir(home, env), "AGENTS.md"),
    mcp: {
      path: (home, env) => join(dshDir(home, env), "mcp.json"),
      format: "standard",
      supportsSse: false,
      supportsHttp: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(dshDir(home, env), "skills"),
    project: {
      skillsDir: ".dsh/skills",
      readsSharedProjectSkills: false,
    },
  },
  {
    executor: "devin",
    supportedKinds: ["instruction", "mcp", "skill"],
    configRoot: (home, env) => join(xdgConfig(home, env), "devin"),
    binaryNames: ["devin"],
    readsSharedSkillsDir: false,
    instructionsFile: (home, env) => join(xdgConfig(home, env), "devin", "AGENTS.md"),
    mcp: {
      path: (home, env) => join(xdgConfig(home, env), "devin", "mcp.json"),
      format: "standard",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(xdgConfig(home, env), "devin", "skills"),
    project: {
      skillsDir: ".devin/skills",
      readsSharedProjectSkills: false,
    },
  },
  {
    executor: "agy",
    supportedKinds: ["instruction", "mcp", "skill", "hook", "profile"],
    configRoot: agyConfigDir,
    binaryNames: ["agy"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(agyConfigDir(home, env), "GEMINI.md"),
    mcp: {
      path: (home, env) => join(agyConfigDir(home, env), "mcp_config.json"),
      format: "agy",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(agyConfigDir(home, env), "skills"),
    extraSkillsDirs: (home, env) => {
      const legacy = join(agyAppDataDir(home, env), "skills");
      const primary = join(agyConfigDir(home, env), "skills");
      return legacy === primary ? [] : [legacy];
    },
    hooks: {
      path: (home, env) => join(agyConfigDir(home, env), "hooks.json"),
      format: "agy",
    },
    subagents: {
      dir: (home) => join(home, ".agents", "agents"),
      format: "agy-md",
      ext: ".md",
      reservedNames: ["self", "browser", "research", "deepagent", "review-agent", "default", "main"],
    },
    project: {
      instructionsFile: ".gemini/GEMINI.md",
      skillsDir: ".agents/skills",
      readsSharedProjectSkills: true,
      subagents: {
        dir: ".agents/agents",
        format: "agy-md",
        ext: ".md",
      },
    },
  },
  {
    executor: "kiro",
    supportedKinds: ["instruction", "mcp", "skill", "profile"],
    configRoot: kiroDir,
    binaryNames: ["kiro-cli"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(kiroDir(home, env), "steering", "ramulus.md"),
    mcp: {
      path: (home, env) => join(kiroDir(home, env), "settings", "mcp.json"),
      format: "standard",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(kiroDir(home, env), "skills"),
    subagents: {
      dir: (home, env) => join(kiroDir(home, env), "agents"),
      format: "claude-md",
      ext: ".md",
      reservedNames: ["default", "main"],
    },
    project: {
      instructionsFile: ".kiro/steering/ramulus.md",
      mcp: {
        path: ".kiro/settings/mcp.json",
        format: "standard",
      },
      skillsDir: ".kiro/skills",
      readsSharedProjectSkills: true,
      subagents: {
        dir: ".kiro/agents",
        format: "claude-md",
        ext: ".md",
      },
      ownFiles: {
        instructions: [".kiro/steering/product.md", ".kiro/steering/tech.md"],
        mcp: [".kiro/settings/mcp.json"],
        skillsDirs: [".kiro/skills", ".agents/skills"],
        subagentsDirs: [".kiro/agents"],
      },
    },
  },
  {
    executor: "kimi",
    supportedKinds: ["instruction", "mcp", "skill", "profile"],
    configRoot: kimiDir,
    binaryNames: ["kimi"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(kimiDir(home, env), "AGENTS.md"),
    mcp: {
      path: (home, env) => join(kimiDir(home, env), "mcp.json"),
      format: "standard",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(kimiDir(home, env), "skills"),
    subagents: {
      dir: (home, env) => join(kimiDir(home, env), "agents"),
      format: "claude-md",
      ext: ".md",
      reservedNames: ["default", "main"],
    },
    project: {
      instructionsFile: "AGENTS.override.md",
      skillsDir: ".agents/skills",
      readsSharedProjectSkills: true,
      subagents: {
        dir: ".kimi-code/agents",
        format: "claude-md",
        ext: ".md",
      },
      ownFiles: {
        instructions: ["AGENTS.md"],
        skillsDirs: [".agents/skills"],
        subagentsDirs: [".kimi-code/agents"],
      },
    },
  },
  {
    executor: "codebuddy",
    supportedKinds: ["instruction", "mcp", "skill", "profile"],
    configRoot: codebuddyDir,
    binaryNames: ["codebuddy"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(codebuddyDir(home, env), "CODEBUDDY.md"),
    mcp: {
      path: (home, env) => join(codebuddyDir(home, env), "mcp.json"),
      format: "standard",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(codebuddyDir(home, env), "skills"),
    subagents: {
      dir: (home, env) => join(codebuddyDir(home, env), "agents"),
      format: "claude-md",
      ext: ".md",
      reservedNames: ["default", "main"],
    },
    project: {
      instructionsFile: "CODEBUDDY.md",
      mcp: {
        path: ".codebuddy/mcp.json",
        format: "standard",
      },
      skillsDir: ".codebuddy/skills",
      readsSharedProjectSkills: true,
      subagents: {
        dir: ".codebuddy/agents",
        format: "claude-md",
        ext: ".md",
      },
      ownFiles: {
        instructions: ["CODEBUDDY.md"],
        mcp: [".codebuddy/mcp.json"],
        skillsDirs: [".codebuddy/skills", ".agents/skills"],
        subagentsDirs: [".codebuddy/agents"],
      },
    },
  },
  {
    executor: "kilo",
    supportedKinds: ["instruction", "mcp", "skill", "profile"],
    configRoot: kiloDir,
    binaryNames: ["kilo", "kilocode"],
    instructionsFile: (home, env) => join(kiloDir(home, env), "AGENTS.md"),
    readsSharedSkillsDir: true,
    skillsDir: (home, env) => join(kiloDir(home, env), "skills"),
    mcp: {
      path: (home, env) => env.KILO_CONFIG?.trim() || join(kiloDir(home, env), "kilo.json"),
      format: "opencode",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: true,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    subagents: {
      dir: (home, env) => join(kiloDir(home, env), "agents"),
      format: "opencode-md",
      ext: ".md",
      reservedNames: ["code", "plan", "ask", "debug", "orchestrator", "general", "explore"],
    },
    project: {
      // Shared AGENTS.md is discovery-only. Keep executor-specific addenda in the per-session launch.
      mcp: { path: "kilo.json", format: "opencode" },
      skillsDir: ".kilo/skills",
      readsSharedProjectSkills: true,
      subagents: { dir: ".kilo/agents", format: "opencode-md", ext: ".md" },
      ownFiles: {
        instructions: ["AGENTS.md"],
        mcp: ["kilo.json", "kilo.jsonc"],
        skillsDirs: [".kilo/skills", ".agents/skills"],
        subagentsDirs: [".kilo/agents"],
      },
    },
  },
  {
    executor: "factory-droid",
    configRoot: (home) => join(home, ".factory"),
    binaryNames: ["droid"],
    supportedKinds: ["instruction", "skill", "mcp", "hook", "profile"],
    subagents: { dir: (home) => join(home, ".factory", "droids"), format: "droid-md", ext: ".md" },
    instructionsFile: (home) => join(home, ".factory", "AGENTS.md"),
    skillsDir: (home) => join(home, ".factory", "skills"),
    mcp: {
      path: (home) => join(home, ".factory", "mcp.json"),
      format: "standard",
      supportsHttp: true,
      supportsSse: false,
      supportsDisabledTools: false,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: true,
    },
    hooks: { path: (home) => join(home, ".factory", "settings.json"), format: "claude" },
    project: {
      // Shared AGENTS.md is discovery-only. Keep executor-specific addenda in the per-session launch.
      skillsDir: ".factory/skills",
      subagents: { dir: ".factory/droids", format: "droid-md", ext: ".md" },
      mcp: { path: ".factory/mcp.json", format: "standard" },
      hooks: { path: ".factory/settings.json", format: "claude" },
      ownFiles: {
        instructions: ["AGENTS.md"],
        skillsDirs: [".factory/skills"],
        mcp: [".factory/mcp.json"],
        hooks: [".factory/settings.json"],
        subagentsDirs: [".factory/droids"],
      },
    },
  },
  {
    executor: "minimax-code",
    configRoot: miniMaxConfigDir,
    binaryNames: ["mcode"],
    readsSharedSkillsDir: true,
    supportedKinds: ["instruction", "skill", "mcp"],
    instructionsFile: (home, env) => join(miniMaxConfigDir(home, env), "AGENTS.md"),
    skillsDir: (home, env) => join(miniMaxConfigDir(home, env), "skills"),
    mcp: {
      path: (home, env) => join(miniMaxConfigDir(home, env), "mcp.json"),
      format: "standard",
      supportsHttp: true,
      supportsSse: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: false,
      supportsEnvPlaceholder: false,
    },
    project: {
      // Shared AGENTS.md is discovery-only. Keep executor-specific addenda in the per-session launch.
      skillsDir: ".agents/skills",
      readsSharedProjectSkills: true,
      mcp: { path: ".mcp.json", format: "standard" },
      ownFiles: { instructions: ["AGENTS.md"], skillsDirs: [".agents/skills", ".claude/skills"], mcp: [".mcp.json"] },
    },
  },
  {
    executor: "hermes",
    supportedKinds: ["instruction", "mcp", "skill"],
    configRoot: hermesDir,
    binaryNames: ["hermes"],
    readsSharedSkillsDir: true,
    instructionsFile: (home, env) => join(hermesDir(home, env), "AGENTS.md"),
    mcp: {
      path: (home, env) => join(hermesDir(home, env), "config.yaml"),
      format: "hermes-yaml",
      key: "mcp_servers",
      supportsSse: true,
      supportsHttp: true,
      supportsDisabledTools: false,
      supportsStartupTimeout: true,
      supportsEnvPlaceholder: true,
    },
    skillsDir: (home, env) => join(hermesDir(home, env), "skills"),
    project: {
      instructionsFile: "AGENTS.override.md",
      skillsDir: ".agents/skills",
      readsSharedProjectSkills: true,
      ownFiles: {
        instructions: ["AGENTS.md"],
        skillsDirs: [".agents/skills"],
      },
    },
  },
] as const;

const SPEC_MAP = new Map<ExecutorId, NativeSyncTargetSpec>(NATIVE_SYNC_SPECS.map((s) => [s.executor, s]));

export function getNativeSyncSpec(executor: ExecutorId): NativeSyncTargetSpec | undefined {
  return SPEC_MAP.get(executor);
}

export function resolveNativeSyncPaths(
  spec: NativeSyncTargetSpec,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const paths: Record<string, string> = {};
  if (spec.instructionsFile) paths.instruction = spec.instructionsFile(home, env);
  if (spec.mcp) paths.mcp = spec.mcp.path(home, env);
  if (spec.skillsDir) paths.skill = spec.skillsDir(home, env);
  if (spec.hooks) paths.hook = spec.hooks.path(home, env);
  if (spec.subagents) paths.profile = spec.subagents.dir(home, env);
  return paths;
}

function binaryExistsOnPath(names: readonly string[] | undefined, env: NodeJS.ProcessEnv): boolean {
  if (!names?.length) return false;
  const windows = process.platform === "win32";
  const path = readPathEnv(env).split(delimiter).filter(Boolean);
  const dirs = windows ? windowsDirectories([...path, ...collectExtraUserBinDirs(env)]) : path;
  for (const dir of dirs) {
    for (const name of names) {
      for (const candidate of windows ? windowsCandidates(name, windowsEnv(env, "PATHEXT")) : [name]) {
        const binary = join(dir, candidate);
        try {
          if (statSync(binary, { throwIfNoEntry: false })?.isFile() && (!windows || isWindowsLauncher(binary)))
            return true;
        } catch {}
      }
    }
  }
  return false;
}

/**
 * Detects whether an external Agent is installed on this machine (or inside an isolated test home).
 * When `checkPath` is false (recommended for isolated test homes), only native config roots/files are checked.
 */
export function detectInstalledExecutor(
  spec: NativeSyncTargetSpec,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  options: { checkPath?: boolean } = {},
): boolean {
  if (existsSync(spec.configRoot(home, env))) return true;
  if (spec.mcp && existsSync(spec.mcp.path(home, env))) return true;
  if (spec.instructionsFile && existsSync(spec.instructionsFile(home, env))) return true;
  if (spec.skillsDir && existsSync(spec.skillsDir(home, env))) return true;
  if (options.checkPath && binaryExistsOnPath(spec.binaryNames, env)) return true;
  return false;
}

export function checkExecutorHooksDisabled(
  spec: NativeSyncTargetSpec,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return spec.hooksDisabledCheck ? spec.hooksDisabledCheck(home, env) : null;
}
