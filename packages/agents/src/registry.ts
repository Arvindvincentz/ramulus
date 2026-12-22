// Declarative Agent Manifest Registry: single source of truth for discovery, provenance,
// native installation/update recipes, isolated profile cloning, and auth topology.
import {
  type AgentCategory,
  type AgentManifestSummary,
  type AgentTier,
  type ExecutorId,
  type InstallStrategy,
  type ManagedNpmExecutor,
  sortByExecutorOrder,
} from "@ramulus/core";

export interface ProfileIsolationSpec {
  /** Whether Ramulus can cleanly isolate auth & session state in a separate directory. */
  supported: boolean;
  /** Primary env var that redirects the Agent's home/config root (if env-based). */
  envVar?: string;
  /** Whether the Agent uses XDG_CONFIG_HOME / XDG_DATA_HOME / XDG_STATE_HOME / XDG_CACHE_HOME. */
  usesXdg?: boolean;
  /** CLI arguments added when launching in an isolated profile directory (if flag-based). */
  cliArgs?: (dir: string) => string[];
  /** Relative paths under the user's native home to resolve the default config root for cloning. */
  defaultHomeRelPaths: string[];
  /** Non-secret files/directories safe to copy when `cloneBaseConfig: true`. */
  cloneInclude: string[];
  /** Auth/session files/directories that MUST NEVER be cloned into an isolated profile. */
  cloneExclude: string[];
  /** Subpath under the profile directory where native config lives (default "."). */
  configSubpath?: string;
}

export interface NativeInstallerSpec {
  /** Official curl/sh or powershell installer URL (explicitly shown to the user before running). */
  unixScriptUrl?: string;
  /** Optional safe CLI arguments passed to the Unix installer script (e.g. `--non-interactive`). */
  unixScriptArgs?: string[];
  /** Official Windows PowerShell installer URL. */
  windowsPsUrl?: string;
  /** Optional safe arguments passed to the Windows PowerShell installer script. */
  windowsPsArgs?: string[];
  /** Non-interactive options scoped to the installer process. */
  scriptEnv?: Record<string, string>;
  /** Human-readable command shown for confirmation / documentation. */
  displayCommand: string;
  /** Optional Windows-specific display command when different from Unix `displayCommand`. */
  windowsDisplayCommand?: string;
  /** Direct package/formula/cask alternatives. */
  homebrewFormula?: string;
  homebrewCask?: string;
  npmPackage?: string;
  /** Native CLI self-update command args (run against the detected binary itself). */
  selfUpdateArgs?: string[];
  /** Official JSON release feed with a version field for native self-updates. */
  nativeVersionUrl?: string;
  /** Native CLI update check args (if supported without mutating). */
  checkUpdateArgs?: string[];
  /** Native CLI rollback args (if supported). */
  rollbackArgs?: string[];
  /** Native CLI uninstall args (if supported). */
  uninstallArgs?: string[];
  /** GitHub owner/repo for release tag fallback version check when npm isn't canonical. */
  githubRepo?: string;
  /** Whether Ramulus private npm fallback staging is available. */
  managedNpmId?: ManagedNpmExecutor;
  /** Preferred install strategies in order for fresh installs. */
  preferredStrategies: InstallStrategy[];
  /** Whether native_default executes a remote vendor script that benefits from transparent summary. */
  usesRemoteScript?: boolean;
}

export interface NativeEnvDetectionSpec {
  /** Tilde-prefixed config files to inspect for existence (never read secret values out). */
  configFiles: Array<{ relPath: string; label: string }>;
  /** Env vars indicating API key auth is already configured in the user's shell. */
  apiKeyEnvVars: string[];
  /** Env vars indicating a custom gateway / base URL (e.g. Magpie, proxy, Ollama). */
  gatewayEnvVars: string[];
  /** Env vars indicating cloud IAM / enterprise auth (Bedrock, Vertex, Foundry). */
  cloudAuthEnvVars: Array<{ envVar: string; label: string }>;
  /** Optional relative JSON config path that may hold `mcpServers` for non-secret count. */
  mcpConfigRelPath?: string;
  /** Optional relative skills directory for non-secret count. */
  skillsDirRelPath?: string;
}

export interface AgentManifestEntry {
  id: ExecutorId;
  name: string;
  tagline: string;
  category: AgentCategory;
  tier: AgentTier;
  homepage: string | null;
  docsUrl: string | null;
  command: string | null;
  authTopology: "single-account" | "multi-provider";
  manualLoginCommand: string | null;
  tags: string[];
  icon?: string | null;
  registryId?: string | null;
  registryVersion?: string | null;
  distributionKind?: "local" | "npx" | "uvx" | "binary" | null;
  installer: NativeInstallerSpec | null;
  profile: ProfileIsolationSpec;
  nativeEnv: NativeEnvDetectionSpec;
}

const RAW_AGENT_MANIFESTS: readonly AgentManifestEntry[] = [
  {
    id: "codex",
    name: "Codex",
    tagline: "Official OpenAI terminal coding Agent with account pools, quota visibility, and Fast mode",
    category: "flagship",
    tier: "tier1",
    homepage: "https://openai.com/codex",
    docsUrl: "https://developers.openai.com/codex/cli",
    command: "codex",
    authTopology: "single-account",
    manualLoginCommand: "codex login",
    tags: ["OpenAI", "ChatGPT", "API Key", "Quota", "Fast mode"],
    installer: {
      displayCommand: "npm install -g @openai/codex",
      homebrewCask: "codex",
      npmPackage: "@openai/codex",
      selfUpdateArgs: ["update"],
      managedNpmId: "codex",
      preferredStrategies: ["homebrew", "npm_global", "ramulus_managed"],
    },
    profile: {
      supported: true,
      envVar: "CODEX_HOME",
      defaultHomeRelPaths: [".codex"],
      cloneInclude: ["config.toml", "instructions.md", "AGENTS.md", "skills", "rules"],
      cloneExclude: ["auth.json", "sessions", "history.jsonl", "log", "packages", "tmp", "cache"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".codex/config.toml", label: "Codex Main Config" },
        { relPath: ".codex/auth.json", label: "Codex Native Credentials" },
      ],
      apiKeyEnvVars: ["OPENAI_API_KEY"],
      gatewayEnvVars: ["OPENAI_BASE_URL", "OPENAI_API_BASE"],
      cloudAuthEnvVars: [{ envVar: "AWS_PROFILE", label: "AWS Bedrock" }],
      skillsDirRelPath: ".codex/skills",
    },
  },
  {
    id: "claude",
    name: "Claude Code",
    tagline: "Official Anthropic Agent supporting Claude subscriptions, Console, Bedrock, and Vertex",
    category: "flagship",
    tier: "tier1",
    homepage: "https://claude.ai/code",
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code",
    command: "claude",
    authTopology: "single-account",
    manualLoginCommand: "claude auth login",
    tags: ["Anthropic", "Claude", "Bedrock", "Vertex", "Subagents"],
    installer: {
      unixScriptUrl: "https://claude.ai/install.sh",
      windowsPsUrl: "https://claude.ai/install.ps1",
      displayCommand: "curl -fsSL https://claude.ai/install.sh | bash",
      windowsDisplayCommand: "irm https://claude.ai/install.ps1 | iex",
      homebrewCask: "claude-code",
      npmPackage: "@anthropic-ai/claude-code",
      selfUpdateArgs: ["update"],
      managedNpmId: "claude",
      preferredStrategies: ["native_default", "homebrew", "npm_global", "ramulus_managed"],
      usesRemoteScript: true,
    },
    profile: {
      supported: true,
      envVar: "CLAUDE_CONFIG_DIR",
      defaultHomeRelPaths: [".claude"],
      cloneInclude: ["settings.json", "CLAUDE.md", "commands", "skills", "agents"],
      cloneExclude: [".credentials.json", "credentials.json", "projects", "history.jsonl", "todos", "statsig", "cache"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".claude/settings.json", label: "Claude Code Settings" },
        { relPath: ".claude.json", label: "Claude Global State & MCP" },
      ],
      apiKeyEnvVars: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
      gatewayEnvVars: ["ANTHROPIC_BASE_URL"],
      cloudAuthEnvVars: [
        { envVar: "CLAUDE_CODE_USE_BEDROCK", label: "Amazon Bedrock" },
        { envVar: "CLAUDE_CODE_USE_VERTEX", label: "Google Vertex AI" },
        { envVar: "CLAUDE_CODE_USE_FOUNDRY", label: "Azure AI Foundry" },
      ],
      mcpConfigRelPath: ".claude.json",
      skillsDirRelPath: ".claude/skills",
    },
  },
  {
    id: "opencode",
    name: "OpenCode",
    tagline: "Open-source multi-provider terminal Agent supporting 75+ providers and local gateways",
    category: "multi-provider",
    tier: "tier1",
    homepage: "https://opencode.ai",
    docsUrl: "https://opencode.ai/docs",
    command: "opencode",
    authTopology: "multi-provider",
    manualLoginCommand: "opencode auth login",
    tags: ["Open Source", "Multi-Provider", "ACP", "Local Models"],
    installer: {
      unixScriptUrl: "https://opencode.ai/install",
      displayCommand: "curl -fsSL https://opencode.ai/install | bash",
      windowsDisplayCommand: "npm install -g @opencode/cli",
      homebrewFormula: "opencode",
      npmPackage: "@opencode/cli",
      selfUpdateArgs: ["upgrade"],
      uninstallArgs: ["uninstall"],
      managedNpmId: "opencode",
      preferredStrategies: ["native_default", "homebrew", "npm_global", "ramulus_managed"],
      usesRemoteScript: true,
    },
    profile: {
      supported: true,
      usesXdg: true,
      defaultHomeRelPaths: [".config/opencode"],
      configSubpath: "config/opencode",
      cloneInclude: ["opencode.json", "opencode.jsonc", "config.json", "agents", "skills", "commands"],
      cloneExclude: ["auth.json", "opencode.db", "sessions", "storage", "cache"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".config/opencode/opencode.json", label: "OpenCode Config" },
        { relPath: ".local/share/opencode/auth.json", label: "OpenCode Auth Store" },
      ],
      apiKeyEnvVars: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY"],
      gatewayEnvVars: ["OPENCODE_SERVER_URL", "OPENAI_BASE_URL"],
      cloudAuthEnvVars: [{ envVar: "AWS_PROFILE", label: "AWS Bedrock" }],
      skillsDirRelPath: ".config/opencode/skills",
    },
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    tagline: "Official Google Gemini terminal Agent with Google account, Vertex AI, and API key support",
    category: "flagship",
    tier: "tier1",
    homepage: "https://github.com/google-gemini/gemini-cli",
    docsUrl: "https://github.com/google-gemini/gemini-cli#readme",
    command: "gemini",
    authTopology: "single-account",
    manualLoginCommand: "gemini",
    tags: ["Google", "Gemini", "ACP", "Vertex AI"],
    installer: {
      displayCommand: "npm install -g @google/gemini-cli",
      homebrewFormula: "gemini-cli",
      npmPackage: "@google/gemini-cli",
      managedNpmId: "gemini",
      preferredStrategies: ["homebrew", "npm_global", "ramulus_managed"],
    },
    profile: {
      supported: true,
      envVar: "GEMINI_CLI_HOME",
      defaultHomeRelPaths: [".gemini"],
      configSubpath: ".gemini",
      cloneInclude: ["settings.json", "GEMINI.md", "extensions", "skills"],
      cloneExclude: ["oauth_creds.json", "google_accounts.json", ".env", "tmp", "history", "telemetry"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".gemini/settings.json", label: "Gemini CLI Settings" },
        { relPath: ".gemini/oauth_creds.json", label: "Gemini OAuth Credentials" },
      ],
      apiKeyEnvVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
      gatewayEnvVars: ["GOOGLE_GEMINI_BASE_URL"],
      cloudAuthEnvVars: [
        { envVar: "GOOGLE_GENAI_USE_VERTEXAI", label: "Google Vertex AI" },
        { envVar: "GOOGLE_CLOUD_PROJECT", label: "Google Cloud Project" },
      ],
      mcpConfigRelPath: ".gemini/settings.json",
      skillsDirRelPath: ".gemini/skills",
    },
  },
  {
    id: "pi",
    name: "Pi",
    tagline: "Extensible multi-provider coding Agent with native RPC session tree forking and extensions",
    category: "multi-provider",
    tier: "tier1",
    homepage: "https://shittycodingagent.ai",
    docsUrl: "https://github.com/badlogic/pi-mono",
    command: "pi",
    authTopology: "multi-provider",
    manualLoginCommand: "pi auth login",
    tags: ["Multi-Provider", "RPC", "Extensible", "Session Fork"],
    installer: {
      displayCommand: "npm install -g @earendil-works/pi-coding-agent",
      npmPackage: "@earendil-works/pi-coding-agent",
      selfUpdateArgs: ["update", "--self"],
      managedNpmId: "pi",
      preferredStrategies: ["npm_global", "ramulus_managed"],
    },
    profile: {
      supported: true,
      envVar: "PI_CODING_AGENT_DIR",
      defaultHomeRelPaths: [".pi/agent"],
      cloneInclude: ["settings.json", "models.json", "AGENTS.md", "skills", "extensions"],
      cloneExclude: ["auth.json", "sessions", "cache", "logs"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".pi/agent/settings.json", label: "Pi Settings" },
        { relPath: ".pi/agent/auth.json", label: "Pi Provider Credentials" },
      ],
      apiKeyEnvVars: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"],
      gatewayEnvVars: ["OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"],
      cloudAuthEnvVars: [],
      skillsDirRelPath: ".pi/agent/skills",
    },
  },
  {
    id: "copilot",
    name: "GitHub Copilot CLI",
    tagline: "Official GitHub Copilot CLI Agent supporting GitHub subscriptions and device-code sign-in",
    category: "ide-cloud",
    tier: "tier2",
    homepage: "https://github.com/features/copilot/cli",
    docsUrl: "https://docs.github.com/en/copilot",
    command: "copilot",
    authTopology: "single-account",
    manualLoginCommand: "copilot login",
    tags: ["GitHub", "Device Code", "ACP"],
    installer: {
      displayCommand: "npm install -g @github/copilot",
      homebrewCask: "copilot-cli",
      npmPackage: "@github/copilot",
      selfUpdateArgs: ["update"],
      preferredStrategies: ["homebrew", "npm_global"],
    },
    profile: {
      supported: true,
      envVar: "XDG_CONFIG_HOME",
      usesXdg: true,
      defaultHomeRelPaths: [".copilot", ".config/copilot"],
      configSubpath: "config/copilot",
      cloneInclude: ["config.json", "mcp-config.json", "copilot-instructions.md", "skills", "agents"],
      cloneExclude: ["hosts.json", "oauth.json", "sessions", "logs"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".copilot/config.json", label: "Copilot CLI Config" },
        { relPath: ".copilot/settings.json", label: "Copilot CLI Settings" },
        { relPath: ".copilot/providers.json", label: "Copilot CLI Providers" },
      ],
      apiKeyEnvVars: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
      gatewayEnvVars: [],
      cloudAuthEnvVars: [],
    },
  },
  {
    id: "cline",
    name: "Cline",
    tagline: "Popular open-source multi-model Agent CLI with BYOK, OAuth, and isolated config directories",
    category: "multi-provider",
    tier: "tier2",
    homepage: "https://cline.bot",
    docsUrl: "https://docs.cline.bot",
    command: "cline",
    authTopology: "multi-provider",
    manualLoginCommand: "cline auth",
    tags: ["Open Source", "Multi-Provider", "ACP"],
    installer: {
      displayCommand: "npm install -g cline",
      npmPackage: "cline",
      selfUpdateArgs: ["update"],
      preferredStrategies: ["npm_global"],
    },
    profile: {
      supported: true,
      envVar: "CLINE_DIR",
      cliArgs: (dir) => ["--config", dir],
      defaultHomeRelPaths: [".cline"],
      cloneInclude: ["data/settings", "rules", "mcp"],
      cloneExclude: [
        "data/secrets.json",
        "data/settings/providers.json",
        "data/settings/providers.json.bak",
        "secrets.json",
        "auth.json",
        "tasks",
        "logs",
      ],
    },
    nativeEnv: {
      configFiles: [{ relPath: ".cline/data/globalState.json", label: "Cline Global State" }],
      apiKeyEnvVars: ["CLINE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"],
      gatewayEnvVars: ["OPENAI_BASE_URL"],
      cloudAuthEnvVars: [],
    },
  },
  {
    id: "grok",
    name: "Grok Build",
    tagline: "Official Grok Build CLI (formerly Cursor) unifying Grok and third-party models over ACP",
    category: "ide-cloud",
    tier: "tier2",
    homepage: "https://grok.com",
    docsUrl: "https://grok.com/product/build",
    command: "grok",
    authTopology: "multi-provider",
    manualLoginCommand: "grok login",
    tags: ["Grok Build", "xAI", "ACP"],
    installer: {
      unixScriptUrl: "https://x.ai/cli/install.sh",
      windowsPsUrl: "https://x.ai/cli/install.ps1",
      npmPackage: "@xai-official/grok",
      displayCommand: "curl -fsSL https://x.ai/cli/install.sh | bash",
      windowsDisplayCommand: "irm 'https://x.ai/cli/install.ps1' | iex",
      selfUpdateArgs: ["update"],
      checkUpdateArgs: ["update", "--check", "--json"],
      preferredStrategies: ["native_default", "npm_global"],
      usesRemoteScript: true,
    },
    profile: {
      supported: true,
      envVar: "GROK_HOME",
      defaultHomeRelPaths: [".grok"],
      cloneInclude: ["config.toml", "AGENTS.md", "skills", "agents", "hooks", "rules"],
      cloneExclude: ["auth.json", "sessions", "logs", "debug", "memory-v2", "memtrace", "leader.sock", "worktrees.db"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".grok/config.toml", label: "Grok Build Config" },
        { relPath: ".grok/AGENTS.md", label: "Grok Build Global Instructions" },
      ],
      apiKeyEnvVars: ["XAI_API_KEY"],
      gatewayEnvVars: ["GROK_MODELS_BASE_URL", "GROK_CLI_CHAT_PROXY_BASE_URL"],
      cloudAuthEnvVars: [
        { envVar: "GROK_OIDC_ISSUER", label: "Grok OIDC SSO" },
        { envVar: "GROK_AUTH_PROVIDER_COMMAND", label: "External Auth Provider" },
      ],
      mcpConfigRelPath: ".grok/config.toml",
    },
  },
  {
    id: "qoder",
    name: "Qoder",
    tagline: "Official Qoder CLI coding Agent with native rollback, session management, and ACP",
    category: "ide-cloud",
    tier: "tier2",
    homepage: "https://qoder.com",
    docsUrl: "https://docs.qoder.com",
    command: "qodercli",
    authTopology: "single-account",
    manualLoginCommand: "qodercli login",
    tags: ["Qoder", "ACP", "Native Rollback"],
    installer: {
      unixScriptUrl: "https://qoder.com/install",
      displayCommand: "npm install -g @qoder-ai/qodercli",
      windowsDisplayCommand: "npm install -g @qoder-ai/qodercli",
      npmPackage: "@qoder-ai/qodercli",
      selfUpdateArgs: ["update"],
      checkUpdateArgs: ["update", "--check"],
      rollbackArgs: ["rollback"],
      preferredStrategies: ["npm_global", "native_default"],
      usesRemoteScript: true,
    },
    profile: {
      supported: true,
      cliArgs: (dir) => ["--config-dir", dir],
      defaultHomeRelPaths: [".qoder"],
      cloneInclude: ["settings.json", "AGENTS.md", "skills"],
      cloneExclude: ["auth.json", "token.json", "sessions", "logs"],
    },
    nativeEnv: {
      configFiles: [{ relPath: ".qoder/settings.json", label: "Qoder Settings" }],
      apiKeyEnvVars: ["QODER_API_KEY"],
      gatewayEnvVars: [],
      cloudAuthEnvVars: [],
      mcpConfigRelPath: ".qoder/settings.json",
      skillsDirRelPath: ".qoder/skills",
    },
  },
  {
    id: "goose",
    name: "Goose",
    tagline: "Block's open-source local extensible Agent supporting multiple providers and MCP extensions",
    category: "multi-provider",
    tier: "tier2",
    homepage: "https://block.github.io/goose",
    docsUrl: "https://block.github.io/goose/docs/quickstart",
    command: "goose",
    authTopology: "multi-provider",
    manualLoginCommand: "goose configure",
    tags: ["Open Source", "Multi-Provider", "ACP", "MCP"],
    installer: {
      unixScriptUrl: "https://github.com/block/goose/releases/download/stable/download_cli.sh",
      scriptEnv: { CONFIGURE: "false" },
      windowsPsUrl: "https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1",
      displayCommand: "brew install block-goose-cli",
      windowsDisplayCommand: "irm https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1 | iex",
      homebrewFormula: "block-goose-cli",
      selfUpdateArgs: ["update"],
      githubRepo: "block/goose",
      preferredStrategies: ["homebrew", "native_default"],
      usesRemoteScript: true,
    },
    profile: {
      supported: true,
      usesXdg: true,
      defaultHomeRelPaths: [".config/goose"],
      configSubpath: "config/goose",
      cloneInclude: ["config.yaml", "profiles.yaml"],
      cloneExclude: ["secrets.yaml", "sessions", "logs"],
    },
    nativeEnv: {
      configFiles: [{ relPath: ".config/goose/config.yaml", label: "Goose Config" }],
      apiKeyEnvVars: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY"],
      gatewayEnvVars: ["OPENAI_HOST", "OPENAI_BASE_URL"],
      cloudAuthEnvVars: [{ envVar: "AWS_PROFILE", label: "AWS Bedrock" }],
    },
  },
  {
    id: "omp",
    name: "Oh My Pi",
    tagline: "Workflow-focused Pi distribution with multi-profile and provider login support",
    category: "multi-provider",
    tier: "tier2",
    homepage: "https://github.com/oh-my-pi/omp",
    docsUrl: "https://github.com/oh-my-pi/omp",
    command: "omp",
    authTopology: "multi-provider",
    manualLoginCommand: "omp login",
    tags: ["Multi-Provider", "Multi-Profile", "ACP"],
    installer: {
      unixScriptUrl: "https://omp.sh/install",
      windowsPsUrl: "https://omp.sh/install.ps1",
      displayCommand: "npm install -g @oh-my-pi/pi-coding-agent",
      windowsDisplayCommand: "npm install -g @oh-my-pi/pi-coding-agent",
      npmPackage: "@oh-my-pi/pi-coding-agent",
      selfUpdateArgs: ["update"],
      preferredStrategies: ["npm_global", "native_default"],
      usesRemoteScript: true,
    },
    profile: {
      supported: true,
      envVar: "OMP_AGENT_DIR",
      usesXdg: true,
      defaultHomeRelPaths: [".omp/agent", ".omp", ".config/omp"],
      cloneInclude: ["config.yml", "models.yml", "settings.json", "AGENTS.md", "mcp.json", "skills", "agents"],
      cloneExclude: ["auth.json", "agent.db", "agent.db-wal", "agent.db-shm", "sessions", "logs"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".omp/agent/config.yml", label: "Oh My Pi Config" },
        { relPath: ".omp/agent/models.yml", label: "Oh My Pi Model Providers" },
        { relPath: ".omp/agent/auth.json", label: "Oh My Pi Auth Store" },
      ],
      apiKeyEnvVars: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"],
      gatewayEnvVars: ["OPENAI_BASE_URL"],
      cloudAuthEnvVars: [],
    },
  },
  {
    id: "deepseek-harness",
    name: "DeepSeek Harness",
    tagline: "Official DeepSeek terminal coding Agent supporting the DeepSeek API and isolated working directories",
    category: "flagship",
    tier: "tier2",
    homepage: "https://www.deepseek.com",
    docsUrl: "https://api-docs.deepseek.com",
    command: "dsh",
    authTopology: "single-account",
    manualLoginCommand: "dsh",
    tags: ["DeepSeek", "API Key", "ACP"],
    installer: {
      displayCommand: "npm install -g @deepseek-ai/dsh",
      npmPackage: "@deepseek-ai/dsh",
      preferredStrategies: ["npm_global"],
    },
    profile: {
      supported: true,
      envVar: "DSH_HOME",
      defaultHomeRelPaths: [".dsh"],
      cloneInclude: ["settings.yaml", "config.json", "settings.json", "AGENTS.md", "mcp.json", "skills"],
      cloneExclude: [".credentials.yaml", ".env", "auth.json", "credentials.json", "sessions", "logs"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".dsh/settings.yaml", label: "DeepSeek Harness Settings" },
        { relPath: ".dsh/.credentials.yaml", label: "DeepSeek Harness Credentials" },
      ],
      apiKeyEnvVars: ["DEEPSEEK_API_KEY"],
      gatewayEnvVars: ["DEEPSEEK_BASE_URL"],
      cloudAuthEnvVars: [],
    },
  },
  {
    id: "devin",
    name: "Devin",
    tagline: "Official Cognition Devin CLI supporting Devin subscriptions, manual tokens, and ACP",
    category: "ide-cloud",
    tier: "tier2",
    homepage: "https://devin.ai",
    docsUrl: "https://docs.devin.ai",
    command: "devin",
    authTopology: "single-account",
    manualLoginCommand: "devin auth login",
    tags: ["Devin", "Cloud Collaboration", "ACP"],
    installer: {
      unixScriptUrl: "https://cli.devin.ai/install.sh",
      nativeVersionUrl: "https://static.devin.ai/cli/current/manifest.json",
      windowsPsUrl: "https://static.devin.ai/cli/setup.ps1",
      displayCommand: "curl -fsSL https://cli.devin.ai/install.sh | sh",
      windowsDisplayCommand: "irm https://static.devin.ai/cli/setup.ps1 | iex",
      selfUpdateArgs: ["update"],
      uninstallArgs: ["uninstall"],
      preferredStrategies: ["native_default"],
      usesRemoteScript: true,
    },
    profile: {
      supported: true,
      usesXdg: true,
      cliArgs: (dir) => ["--config", `${dir}/config/devin/config.json`],
      defaultHomeRelPaths: [".config/devin", ".devin"],
      configSubpath: "config/devin",
      cloneInclude: ["config.json", "AGENTS.md", "mcp.json", "skills"],
      cloneExclude: ["auth.json", "credentials.json", "credentials.toml", "sessions", "sessions.db", "logs"],
    },
    nativeEnv: {
      configFiles: [{ relPath: ".config/devin/config.json", label: "Devin CLI Config" }],
      apiKeyEnvVars: ["DEVIN_API_KEY"],
      gatewayEnvVars: [],
      cloudAuthEnvVars: [],
    },
  },
  {
    id: "agy",
    name: "Antigravity",
    tagline: "Google Antigravity terminal Agent with ACP terminal sign-in and isolated app data directories",
    category: "flagship",
    tier: "tier2",
    homepage: "https://antigravity.google",
    docsUrl: "https://antigravity.google/docs",
    command: "agy",
    authTopology: "single-account",
    manualLoginCommand: "agy acp --login",
    tags: ["Google", "Antigravity", "ACP"],
    installer: {
      unixScriptUrl: "https://antigravity.google/cli/install.sh",
      windowsPsUrl: "https://antigravity.google/cli/install.ps1",
      displayCommand: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      windowsDisplayCommand: "irm https://antigravity.google/cli/install.ps1 | iex",
      nativeVersionUrl:
        "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{platform}.json",
      usesRemoteScript: true,
      selfUpdateArgs: ["update"],
      preferredStrategies: ["native_default"],
    },
    profile: {
      supported: true,
      cliArgs: (dir) => ["--gemini-dir", dir, "--app-data-dir", "antigravity-cli"],
      defaultHomeRelPaths: [".gemini/antigravity-cli"],
      configSubpath: "antigravity-cli",
      cloneInclude: ["settings.json", "skills", "rules"],
      cloneExclude: ["antigravity-oauth-token", "auth.json", "oauth_creds.json", "brain", "sessions", "logs"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".gemini/antigravity-cli/settings.json", label: "Antigravity CLI Settings" },
        { relPath: ".gemini/antigravity-cli/antigravity-oauth-token", label: "Antigravity OAuth Credentials" },
      ],
      apiKeyEnvVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
      gatewayEnvVars: ["GOOGLE_GEMINI_BASE_URL"],
      cloudAuthEnvVars: [],
    },
  },
  {
    id: "kiro",
    name: "Kiro",
    tagline: "Official AWS Kiro CLI coding Agent with spec-driven workflows, Builder ID / SSO, and ACP",
    category: "ide-cloud",
    tier: "tier2",
    homepage: "https://kiro.dev",
    docsUrl: "https://kiro.dev/docs/cli/acp/",
    command: "kiro-cli",
    authTopology: "single-account",
    manualLoginCommand: "kiro-cli login",
    tags: ["AWS", "Kiro", "Spec-Driven", "ACP"],
    installer: {
      unixScriptUrl: "https://cli.kiro.dev/install",
      windowsPsUrl: "https://cli.kiro.dev/install.ps1",
      nativeVersionUrl: "https://prod.download.cli.kiro.dev/stable/latest/manifest.json",
      displayCommand: "brew install --cask kiro-cli",
      windowsDisplayCommand: "irm https://cli.kiro.dev/install.ps1 | iex",
      homebrewCask: "kiro-cli",
      selfUpdateArgs: ["update"],
      checkUpdateArgs: ["update", "--check"],
      preferredStrategies: ["homebrew", "native_default"],
      usesRemoteScript: true,
    },
    profile: {
      supported: true,
      envVar: "KIRO_HOME",
      defaultHomeRelPaths: [".kiro"],
      cloneInclude: ["settings", "settings.json", "steering", "skills", "agents", "powers"],
      cloneExclude: ["auth", "credentials", "tokens", "sessions", "logs", "cache", "workspace-roots"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".kiro/settings.json", label: "Kiro Settings" },
        { relPath: ".kiro/settings/mcp.json", label: "Kiro MCP Config" },
      ],
      apiKeyEnvVars: ["KIRO_API_KEY"],
      gatewayEnvVars: [],
      cloudAuthEnvVars: [{ envVar: "AWS_PROFILE", label: "AWS Profile" }],
      mcpConfigRelPath: ".kiro/settings/mcp.json",
      skillsDirRelPath: ".kiro/skills",
    },
  },
  {
    id: "kimi",
    name: "Kimi Code",
    tagline: "Official Moonshot AI terminal coding Agent with long-context sessions, multi-provider support, and ACP",
    category: "flagship",
    tier: "tier2",
    homepage: "https://moonshotai.github.io/kimi-code/",
    docsUrl: "https://moonshotai.github.io/kimi-code/",
    command: "kimi",
    authTopology: "multi-provider",
    manualLoginCommand: "kimi login",
    tags: ["Moonshot", "Kimi", "Multi-Provider", "ACP"],
    installer: {
      unixScriptUrl: "https://code.kimi.com/kimi-code/install.sh",
      windowsPsUrl: "https://code.kimi.com/kimi-code/install.ps1",
      displayCommand: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
      windowsDisplayCommand: "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
      npmPackage: "@moonshot-ai/kimi-code",
      nativeVersionUrl: "https://code.kimi.com/kimi-code/latest.json",
      // Without --yes a non-TTY upgrade prints manual instructions and exits 0.
      selfUpdateArgs: ["upgrade", "--yes"],
      githubRepo: "MoonshotAI/kimi-code",
      preferredStrategies: ["native_default", "npm_global"],
      usesRemoteScript: true,
    },
    profile: {
      supported: true,
      envVar: "KIMI_CODE_HOME",
      defaultHomeRelPaths: [".kimi-code", ".kimi"],
      cloneInclude: ["config.toml", "tui.toml", "mcp.json", "AGENTS.md", "skills", "agents"],
      cloneExclude: [
        "credentials",
        "oauth",
        "credentials.json",
        "auth.json",
        "sessions",
        "session_index.jsonl",
        "logs",
        "cache",
      ],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".kimi-code/config.toml", label: "Kimi Code Config" },
        { relPath: ".kimi-code/mcp.json", label: "Kimi Code MCP Config" },
      ],
      apiKeyEnvVars: ["KIMI_API_KEY", "MOONSHOT_API_KEY"],
      gatewayEnvVars: ["KIMI_BASE_URL", "OPENAI_BASE_URL"],
      cloudAuthEnvVars: [],
      mcpConfigRelPath: ".kimi-code/mcp.json",
      skillsDirRelPath: ".kimi-code/skills",
    },
  },
  {
    id: "codebuddy",
    name: "CodeBuddy",
    tagline: "Official Tencent Cloud CodeBuddy CLI coding Agent with Global, China, and Enterprise login over ACP",
    category: "ide-cloud",
    tier: "tier2",
    homepage: "https://www.codebuddy.cn/cli/",
    docsUrl: "https://www.codebuddy.cn/docs/cli/overview",
    command: "codebuddy",
    authTopology: "single-account",
    manualLoginCommand: "codebuddy",
    tags: ["Tencent", "CodeBuddy", "ACP"],
    installer: {
      displayCommand: "npm install -g @tencent-ai/codebuddy-code",
      windowsDisplayCommand: "npm install -g @tencent-ai/codebuddy-code",
      npmPackage: "@tencent-ai/codebuddy-code",
      selfUpdateArgs: ["update"],
      preferredStrategies: ["npm_global"],
    },
    profile: {
      supported: true,
      envVar: "CODEBUDDY_CONFIG_DIR",
      defaultHomeRelPaths: [".codebuddy"],
      cloneInclude: ["settings.json", "models.json", "CODEBUDDY.md", "mcp.json", "skills", "agents", "commands"],
      cloneExclude: [
        "auth.json",
        "credentials.json",
        ".credentials.json",
        "token.json",
        "sessions",
        "projects",
        "logs",
        "cache",
      ],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".codebuddy/settings.json", label: "CodeBuddy Settings" },
        { relPath: ".codebuddy/models.json", label: "CodeBuddy Models" },
      ],
      apiKeyEnvVars: ["CODEBUDDY_API_KEY"],
      gatewayEnvVars: ["CODEBUDDY_INTERNET_ENVIRONMENT"],
      cloudAuthEnvVars: [],
      mcpConfigRelPath: ".codebuddy/mcp.json",
      skillsDirRelPath: ".codebuddy/skills",
    },
  },
  {
    id: "kilo",
    name: "Kilo",
    tagline: "Kilo Code terminal Agent with multiple model providers and native ACP sessions",
    category: "multi-provider",
    tier: "tier2",
    homepage: "https://kilo.ai",
    docsUrl: "https://kilo.ai/docs/code-with-ai/platforms/cli",
    command: "kilo",
    authTopology: "multi-provider",
    manualLoginCommand: "kilo auth login",
    tags: ["Kilo Code", "Open Source", "Multi-Provider", "ACP"],
    installer: {
      displayCommand: "npm install -g @kilocode/cli",
      npmPackage: "@kilocode/cli",
      selfUpdateArgs: ["upgrade"],
      managedNpmId: "kilo",
      preferredStrategies: ["npm_global", "ramulus_managed"],
    },
    profile: {
      supported: true,
      usesXdg: true,
      defaultHomeRelPaths: [".config/kilo"],
      configSubpath: "config/kilo",
      cloneInclude: ["AGENTS.md", "skills", "agents", "commands"],
      cloneExclude: ["auth.json", "kilo.json", "kilo.jsonc", "kilo.db", "storage", "sessions"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".config/kilo/kilo.json", label: "Kilo Config" },
        { relPath: ".config/kilo/kilo.jsonc", label: "Kilo Config (JSONC)" },
        { relPath: ".local/share/kilo/auth.json", label: "Kilo Auth Store" },
      ],
      apiKeyEnvVars: ["KILO_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY"],
      gatewayEnvVars: ["OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"],
      cloudAuthEnvVars: [],
      skillsDirRelPath: ".config/kilo/skills",
    },
  },
  {
    id: "factory-droid",
    name: "Factory Droid",
    tagline: "Factory terminal Agent with native sessions and custom models",
    category: "ide-cloud",
    tier: "tier2",
    homepage: "https://factory.ai/product/cli",
    docsUrl: "https://docs.factory.com/droid-cli/cli-reference",
    command: "droid",
    authTopology: "single-account",
    manualLoginCommand: "droid",
    tags: ["Factory", "Droid", "ACP"],
    installer: {
      displayCommand: "npm install -g droid",
      npmPackage: "droid",
      managedNpmId: "factory-droid",
      preferredStrategies: ["npm_global", "ramulus_managed"],
    },
    profile: {
      supported: true,
      envVar: "HOME",
      defaultHomeRelPaths: [".factory"],
      configSubpath: ".factory",
      cloneInclude: ["AGENTS.md", "skills", "droids", "commands"],
      cloneExclude: ["auth.json", "settings.json", "settings.local.json", "mcp.json", "sessions", "state"],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".factory/settings.json", label: "Factory Droid Settings" },
        { relPath: ".factory/mcp.json", label: "Factory Droid MCP" },
      ],
      apiKeyEnvVars: ["FACTORY_API_KEY"],
      gatewayEnvVars: [],
      cloudAuthEnvVars: [],
      mcpConfigRelPath: ".factory/mcp.json",
      skillsDirRelPath: ".factory/skills",
    },
  },
  {
    id: "minimax-code",
    name: "MiniMax Code",
    tagline: "MiniMax terminal Agent with regional sign-in and custom model providers",
    category: "multi-provider",
    tier: "tier2",
    homepage: "https://agent.minimax.io",
    docsUrl: "https://github.com/MiniMax-AI/minimax-code",
    command: "mcode",
    authTopology: "multi-provider",
    manualLoginCommand: "mcode login",
    tags: ["MiniMax", "mcode", "ACP"],
    installer: {
      displayCommand: "npm install -g @minimax-ai/code --allow-scripts=@minimax-ai/code,better-sqlite3",
      npmPackage: "@minimax-ai/code",
      preferredStrategies: ["npm_global"],
    },
    profile: {
      supported: true,
      envVar: "MINIMAX_DATA_DIR",
      defaultHomeRelPaths: [".minimax"],
      cloneInclude: ["AGENTS.md", "skills"],
      cloneExclude: ["auth", "config.yaml", "v2", "sessions", "cli-auth"],
    },
    nativeEnv: {
      configFiles: [{ relPath: ".minimax/config.yaml", label: "MiniMax Code Config" }],
      apiKeyEnvVars: [],
      gatewayEnvVars: [],
      cloudAuthEnvVars: [],
      skillsDirRelPath: ".minimax/skills",
    },
  },
  {
    id: "hermes",
    name: "Hermes Agent",
    tagline:
      "Nous Research's open-source local coding & general Agent with persistent memory, self-evolving skills, and ACP",
    category: "multi-provider",
    tier: "tier2",
    homepage: "https://hermes-agent.nousresearch.com",
    docsUrl: "https://hermes-agent.nousresearch.com/docs/user-guide/features/acp/",
    command: "hermes",
    authTopology: "multi-provider",
    manualLoginCommand: "hermes setup",
    tags: ["Nous Research", "Open Source", "Multi-Provider", "Memory", "ACP"],
    installer: {
      unixScriptUrl: "https://hermes-agent.nousresearch.com/install.sh",
      unixScriptArgs: ["--non-interactive", "--skip-browser", "--skip-computer-use"],
      windowsPsUrl: "https://hermes-agent.nousresearch.com/install.ps1",
      windowsPsArgs: ["-NonInteractive", "-SkipBrowser", "-SkipComputerUse"],
      displayCommand: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
      windowsDisplayCommand: "irm https://hermes-agent.nousresearch.com/install.ps1 | iex",
      selfUpdateArgs: ["update"],
      uninstallArgs: ["uninstall"],
      githubRepo: "NousResearch/hermes-agent",
      preferredStrategies: ["native_default"],
      usesRemoteScript: true,
    },
    profile: {
      supported: true,
      envVar: "HERMES_HOME",
      defaultHomeRelPaths: [".hermes"],
      cloneInclude: ["config.yaml", "AGENTS.md", "skills", "MEMORY.md", "USER.md"],
      cloneExclude: [
        ".env",
        "auth.json",
        "portal_auth.json",
        "oauth.json",
        "state.db",
        "state.db-wal",
        "state.db-shm",
        "sessions",
        "logs",
        "checkpoints",
        "cache",
      ],
    },
    nativeEnv: {
      configFiles: [
        { relPath: ".hermes/config.yaml", label: "Hermes Config" },
        { relPath: ".hermes/.env", label: "Hermes Secrets (.env)" },
      ],
      apiKeyEnvVars: ["OPENROUTER_API_KEY", "NOUS_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"],
      gatewayEnvVars: ["OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"],
      cloudAuthEnvVars: [],
      skillsDirRelPath: ".hermes/skills",
    },
  },
] as const;

export const AGENT_MANIFESTS: readonly AgentManifestEntry[] = sortByExecutorOrder(RAW_AGENT_MANIFESTS);

const MANIFEST_BY_ID = new Map<ExecutorId, AgentManifestEntry>(AGENT_MANIFESTS.map((entry) => [entry.id, entry]));

export function getAgentManifest(id: ExecutorId): AgentManifestEntry | undefined {
  return MANIFEST_BY_ID.get(id);
}

export function listAgentManifests(): readonly AgentManifestEntry[] {
  return AGENT_MANIFESTS;
}

export function toManifestSummary(entry: AgentManifestEntry): AgentManifestSummary {
  return {
    id: entry.id,
    name: entry.name,
    tagline: entry.tagline,
    category: entry.category,
    homepage: entry.homepage,
    docsUrl: entry.docsUrl,
    tier: entry.tier,
    authTopology: entry.authTopology,
    supportsIsolatedProfiles: entry.profile.supported,
    nativeConfigPaths: entry.nativeEnv.configFiles.map((file) => `~/${file.relPath}`),
    tags: [...entry.tags],
    ...(entry.icon !== undefined ? { icon: entry.icon } : {}),
    ...(entry.registryId !== undefined ? { registryId: entry.registryId } : {}),
    ...(entry.registryVersion !== undefined ? { registryVersion: entry.registryVersion } : {}),
    ...(entry.distributionKind !== undefined ? { distributionKind: entry.distributionKind } : {}),
  };
}
