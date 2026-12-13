// SYNTHETIC fixture data for the in-memory fake HostClient. Every name, count, time, state and file here
// is illustrative sample data for UI verification without a Host — never a product fact. Shapes follow
// @ramulus/core contracts.
import {
  type Agent,
  type AgentCapabilities,
  type AgentProfile,
  type AgentReport,
  type AgentSoftwareStatus,
  type Assignment,
  type BrowserSession,
  type ComputerSession,
  type ComputerSettings,
  type ComputerTarget,
  type CrossAgentQuestion,
  createDefaultHostPetDefaults,
  createDefaultPetInstanceConfig,
  DEFAULT_COMPUTER_SETTINGS,
  type DiscoveredLocalService,
  type ExecutorBinding,
  type ExecutorId,
  type ExecutorInfo,
  type HistoryHasFlag,
  type Host,
  type HostCapacitySnapshot,
  type HostCredential,
  type HostPetDefaults,
  type Item,
  type LibraryEntry,
  type LibrarySettings,
  type ModelOption,
  type NativeHistoryTurn,
  type NotificationRecord,
  type PeerHostSummary,
  type PermissionOption,
  type PetCapabilityStatus,
  type PetCompactionProposal,
  type PetDelegation,
  type PetInstanceConfig,
  type PetMarketPack,
  type PetMatter,
  type PetMemoryEntry,
  type PetNotificationDelivery,
  type PetNotificationRule,
  type PetPublicMessage,
  type PetSummary,
  type PetTriggerRule,
  type PetTriggerRun,
  type PetTurn,
  type PetWorkerSession,
  type Project,
  type Schedule,
  type SkillPackage,
  sortByExecutorOrder,
  type TerminalInfo,
  type Turn,
  type VirtualDisplayInfo,
  type WorkRun,
  type Workspace,
  type WorktreeOperation,
} from "@ramulus/core";

export const FIXTURE_SYNTHETIC_LABEL = "合成数据";
/** The Agent whose conversation contains every Item kind and a running, streaming turn. */
export const FIXTURE_SHOWCASE_AGENT = "a-wiki";
/** Running Agent in 渲染器实验 whose tool output trickles while scripted. */
export const FIXTURE_TRICKLE_AGENT = "a-scroll";
/** Files larger than this are returned without text (FileContent.text null). */
export const FIXTURE_READ_LIMIT = 256 * 1024;

interface FixtureConversation {
  turns: Turn[];
  items: Item[];
}

export interface FixtureFile {
  path: string;
  size: number;
  /** Null for binary or too-large files. */
  text: string | null;
  /** Optional synthetic preview bytes for binary formats (e.g. PNG/SVG). */
  previewBytes?: Uint8Array;
  /** Empty directory marker when created explicitly via createFile(..., "dir"). */
  kind?: "file" | "dir";
}

export interface FixtureNativeSession {
  executor: ExecutorId;
  nativeId: string;
  cwd: string;
  workspaceId: string | null;
  branch: string | null;
  model: string | null;
  title: string;
  preview: string;
  createdAt: number;
  updatedAt: number;
  sourceBytes: number;
  truncatedLargeFile?: boolean;
  modifiedFiles: string[];
  flags: HistoryHasFlag[];
  turns: NativeHistoryTurn[];
}

export interface FixtureState {
  host: Host;
  executors: ExecutorInfo[];
  projects: Project[];
  workspaces: Workspace[];
  agents: Agent[];
  library: LibraryEntry[];
  librarySettings?: LibrarySettings;
  assignments: Assignment[];
  reports: AgentReport[];
  crossQuestions: CrossAgentQuestion[];
  worktreeOps: WorktreeOperation[];
  peerHosts: PeerHostSummary[];
  capacity: HostCapacitySnapshot;
  computerTargets: ComputerTarget[];
  virtualDisplays: VirtualDisplayInfo[];
  terminals: TerminalInfo[];
  browserSessions: BrowserSession[];
  computerSessions: ComputerSession[];
  computerSettings: ComputerSettings;
  builtinSkills: SkillPackage[];
  petDefaults: HostPetDefaults;
  pets: PetInstanceConfig[];
  primaryPetId: string | null;
  petMessages: Record<string, PetPublicMessage[]>;
  petTurns: Record<string, PetTurn[]>;
  petWorkers: Record<string, PetWorkerSession[]>;
  petDelegations: Record<string, PetDelegation[]>;
  petMatters: Record<string, PetMatter[]>;
  petMemory: Record<string, PetMemoryEntry[]>;
  petCompactions: Record<string, PetCompactionProposal[]>;
  petTriggers: Record<string, PetTriggerRule[]>;
  petTriggerRuns: Record<string, PetTriggerRun[]>;
  petNotificationRules: Record<string, PetNotificationRule[]>;
  petNotificationDeliveries: Record<string, PetNotificationDelivery[]>;
  petFiles: Record<string, FixtureFile[]>;
  petCapabilities: Record<string, PetCapabilityStatus>;
  petMarketPacks: PetMarketPack[];
  remotePets: Array<{
    hostName: string;
    route: "peer_direct" | "client_relay";
    eligible: boolean;
    ineligibleReason: string | null;
    summary: PetSummary;
  }>;
  schedules: Schedule[];
  runs: WorkRun[];
  notifications: NotificationRecord[];
  conversations: Record<string, FixtureConversation>;
  /** External native CLI sessions discovered read-only on disk (not yet imported). */
  nativeSessions: FixtureNativeSession[];
  /** Workspace id → files (directories are derived from paths). */
  files: Record<string, FixtureFile[]>;
  vaultCredentials: HostCredential[];
  agentProfiles: AgentProfile[];
  executorBindings: ExecutorBinding[];
  localServices: DiscoveredLocalService[];
  softwareStatuses: AgentSoftwareStatus[];
}

const MIN = 60_000;

// ── executors ────────────────────────────────────────────────────────────────

const caps = (o: Partial<AgentCapabilities>): AgentCapabilities => ({
  permissionRequests: false,
  permissionModes: [],
  questions: false,
  plans: false,
  cancel: false,
  steer: false,
  resume: false,
  fork: false,
  modelCatalog: false,
  ...o,
});

const model = (id: string, label: string, efforts: string[], defaultEffort: string | null, isDefault = false) =>
  ({ id, label, efforts, defaultEffort, isDefault }) satisfies ModelOption;

function executors(now: number): ExecutorInfo[] {
  const external = { permissionRequests: true, cancel: true, resume: true, modelCatalog: true, slashCommands: true };
  return sortByExecutorOrder([
    {
      id: "codex",
      name: "Codex",
      kind: "external",
      protocol: "app-server JSON-RPC",
      manifest: {
        id: "codex",
        name: "Codex",
        tagline: "OpenAI 官方终端编程 Agent，支持原生 OAuth、Fast 档位与会话分叉",
        category: "flagship",
        homepage: "https://github.com/openai/codex",
        docsUrl: "https://developers.openai.com/codex",
        tier: "tier1",
        authTopology: "single-account",
        supportsIsolatedProfiles: true,
        nativeConfigPaths: ["~/.codex/config.toml", "~/.codex/auth.json"],
        tags: ["OpenAI", "JSON-RPC", "原生沙箱"],
      },
      readiness: {
        status: "ready",
        version: "0.172.0",
        binary: "/opt/homebrew/bin/codex",
        message: null,
        loginCommand: "codex login",
        models: [
          model("gpt-5-codex", "GPT-5-Codex", ["low", "medium", "high"], "medium", true),
          model("gpt-5", "GPT-5", ["minimal", "low", "medium", "high"], "medium"),
        ],
        auth: {
          topology: "single-account",
          state: "authenticated",
          accounts: [
            {
              id: "acct-codex-main",
              provider: "openai",
              source: "native_store",
              authKind: "subscription_oauth",
              status: "active",
              email: "alex@example.dev",
              displayName: "Alex (Plus)",
              orgOrWorkspace: "Personal",
              plan: "Plus",
              endpoint: null,
              expiresAt: null,
              rateLimits: {
                ordinaryUsageAllowed: true,
                spendControlReached: false,
                windows: [
                  { id: "5h", label: "5 小时窗口", usedPercent: 32, resetsAt: now + 3 * 3600_000 },
                  { id: "7d", label: "7 天窗口", usedPercent: 18, resetsAt: now + 4 * 86400_000 },
                ],
                updatedAt: now - 30_000,
              },
              isActive: true,
            },
          ],
          activeAccountId: "acct-codex-main",
          canSwitchAccount: false,
          canLogout: true,
          supportsIsolatedProfiles: true,
          methods: [
            {
              id: "codex_oauth",
              channel: "protocol_oauth",
              label: "浏览器登录 ChatGPT / OpenAI",
              description: "调用原生 app-server OAuth 流程完成登录",
              provider: "openai",
              remoteCompatible: true,
              recommendedForLocal: true,
              recommendedForRemote: false,
              fields: [],
            },
            {
              id: "codex_device",
              channel: "protocol_device_code",
              label: "设备码登录（适合远程或手机）",
              description: "生成一次性设备码，在任意浏览器完成授权",
              provider: "openai",
              remoteCompatible: true,
              recommendedForLocal: false,
              recommendedForRemote: true,
              fields: [],
            },
            {
              id: "codex_apikey",
              channel: "api_key",
              label: "使用 OpenAI API Key",
              description: "将密钥安全存入 Host 密钥库并注入",
              provider: "openai",
              remoteCompatible: true,
              recommendedForLocal: false,
              recommendedForRemote: true,
              fields: [{ key: "apiKey", label: "API Key", kind: "secret", required: true, placeholder: "sk-..." }],
            },
          ],
          manualCommand: "codex login",
          lastCheckedAt: now - 30_000,
        },
        environment: {
          configFiles: [
            { path: "/Users/demo/.codex/config.toml", exists: true, label: "Codex 主配置" },
            { path: "/Users/demo/.codex/auth.json", exists: true, label: "原生登录态" },
          ],
          detectedGateway: null,
          detectedCloudAuth: null,
          nativeMcpCount: 3,
          nativeSkillCount: 6,
        },
      },
      environment: {
        configFiles: [
          { path: "/Users/demo/.codex/config.toml", exists: true, label: "Codex 主配置" },
          { path: "/Users/demo/.codex/auth.json", exists: true, label: "原生登录态" },
        ],
        detectedGateway: null,
        detectedCloudAuth: null,
        nativeMcpCount: 3,
        nativeSkillCount: 6,
      },
      capabilities: caps({
        ...external,
        permissionModes: ["read-only", "ask", "auto", "full"],
        questions: true,
        plans: true,
        steer: true,
        fork: true,
        forkFromTurn: true,
        forkMaterialization: "eager",
        imageInput: true,
        fileAttachment: true,
        compact: true,
        review: true,
        fastTier: true,
        attachments: { images: true, files: false },
        nativeSessions: true,
      }),
    },
    {
      id: "claude",
      name: "Claude Code",
      kind: "external",
      protocol: "stream-json",
      manifest: {
        id: "claude",
        name: "Claude Code",
        tagline: "Anthropic 官方 Agent，深度理解代码库、子 Agent 与原生 MCP",
        category: "flagship",
        homepage: "https://claude.ai/code",
        docsUrl: "https://docs.anthropic.com/en/docs/claude-code",
        tier: "tier1",
        authTopology: "single-account",
        supportsIsolatedProfiles: true,
        nativeConfigPaths: ["~/.claude/settings.json", "~/.claude.json"],
        tags: ["Anthropic", "Subagents", "stream-json"],
      },
      readiness: {
        status: "ready",
        version: "2.1.332",
        binary: "/opt/homebrew/bin/claude",
        message: null,
        loginCommand: "claude /login",
        models: [
          model("claude-sonnet-4-5", "Claude Sonnet 4.5", ["low", "medium", "high"], "medium", true),
          model("claude-opus-4-1", "Claude Opus 4.1", ["low", "medium", "high", "max"], "high"),
        ],
        auth: {
          topology: "single-account",
          state: "authenticated",
          accounts: [
            {
              id: "acct-claude-main",
              provider: "anthropic",
              source: "native_store",
              authKind: "subscription_oauth",
              status: "active",
              email: "alex@example.dev",
              displayName: "Claude Max",
              orgOrWorkspace: "Anthropic Personal",
              plan: "Max 5x",
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              isActive: true,
            },
          ],
          activeAccountId: "acct-claude-main",
          canSwitchAccount: false,
          canLogout: true,
          supportsIsolatedProfiles: true,
          methods: [
            {
              id: "claude_pty",
              channel: "auth_pty",
              label: "浏览器登录 Claude 账号",
              description: "在受控登录终端中打开原生 OAuth 链接并自动识别回调",
              provider: "anthropic",
              remoteCompatible: true,
              recommendedForLocal: true,
              recommendedForRemote: true,
              fields: [],
            },
            {
              id: "claude_apikey",
              channel: "api_key",
              label: "Anthropic API Key / Bedrock / Vertex",
              description: "通过 Host 密钥库绑定 API 密钥",
              provider: "anthropic",
              remoteCompatible: true,
              recommendedForLocal: false,
              recommendedForRemote: true,
              fields: [{ key: "apiKey", label: "API Key", kind: "secret", required: true, placeholder: "sk-ant-..." }],
            },
          ],
          manualCommand: "claude /login",
          lastCheckedAt: now - 30_000,
        },
        environment: {
          configFiles: [
            { path: "/Users/demo/.claude/settings.json", exists: true, label: "Claude 设置" },
            { path: "/Users/demo/.claude.json", exists: true, label: "原生状态与 MCP" },
          ],
          detectedGateway: null,
          detectedCloudAuth: null,
          nativeMcpCount: 4,
          nativeSkillCount: 8,
        },
      },
      environment: {
        configFiles: [
          { path: "/Users/demo/.claude/settings.json", exists: true, label: "Claude 设置" },
          { path: "/Users/demo/.claude.json", exists: true, label: "原生状态与 MCP" },
        ],
        detectedGateway: null,
        detectedCloudAuth: null,
        nativeMcpCount: 4,
        nativeSkillCount: 8,
      },
      capabilities: caps({
        ...external,
        permissionModes: ["read-only", "ask", "auto", "full"],
        questions: true,
        plans: true,
        fork: true,
        forkFromTurn: true,
        forkMaterialization: "deferred",
        imageInput: true,
        fileAttachment: true,
        compact: true,
        subagents: true,
        attachments: { images: true, files: false },
        nativeSessions: true,
      }),
    },
    {
      id: "opencode",
      name: "OpenCode",
      kind: "external",
      protocol: "ACP",
      manifest: {
        id: "opencode",
        name: "OpenCode",
        tagline: "开源多供应商终端 Agent，原生支持 ACP 协议与本地模型网关",
        category: "multi-provider",
        homepage: "https://opencode.ai",
        docsUrl: "https://opencode.ai/docs",
        tier: "tier1",
        authTopology: "multi-provider",
        supportsIsolatedProfiles: true,
        nativeConfigPaths: ["~/.config/opencode/opencode.json"],
        tags: ["ACP", "开源", "多供应商"],
      },
      readiness: {
        status: "not-installed",
        version: null,
        binary: null,
        message: "未找到 opencode 命令",
        loginCommand: null,
        models: [],
      },
      capabilities: caps({
        permissionRequests: true,
        permissionModes: ["read-only", "ask", "auto", "full"],
        plans: true,
        cancel: true,
      }),
    },
    {
      id: "gemini",
      name: "Gemini CLI",
      kind: "external",
      protocol: "ACP",
      manifest: {
        id: "gemini",
        name: "Gemini CLI",
        tagline: "Google 官方开源终端 Agent，支持 Google 账号免费额度与 Gemini API",
        category: "flagship",
        homepage: "https://github.com/google-gemini/gemini-cli",
        docsUrl: "https://github.com/google-gemini/gemini-cli#readme",
        tier: "tier1",
        authTopology: "single-account",
        supportsIsolatedProfiles: true,
        nativeConfigPaths: ["~/.gemini/settings.json"],
        tags: ["Google", "ACP", "1M Context"],
      },
      readiness: {
        status: "needs-login",
        version: "0.65.0",
        binary: "/usr/local/bin/gemini",
        message: "需要登录 Gemini CLI",
        loginCommand: "gemini auth login",
        models: [],
        auth: {
          topology: "single-account",
          state: "unauthenticated",
          accounts: [],
          activeAccountId: null,
          canSwitchAccount: false,
          canLogout: false,
          supportsIsolatedProfiles: true,
          methods: [
            {
              id: "gemini_pty",
              channel: "auth_pty",
              label: "登录 Google 账号",
              description: "在引导终端中通过 Google OAuth 登录并复用原生配置",
              provider: "google",
              remoteCompatible: true,
              recommendedForLocal: true,
              recommendedForRemote: false,
              fields: [],
            },
            {
              id: "gemini_apikey",
              channel: "api_key",
              label: "Gemini API Key",
              description: "将 Gemini API Key 加密存入 Host 密钥库",
              provider: "google",
              remoteCompatible: true,
              recommendedForLocal: false,
              recommendedForRemote: true,
              fields: [{ key: "apiKey", label: "API Key", kind: "secret", required: true, placeholder: "AIza..." }],
            },
          ],
          manualCommand: "gemini auth login",
          lastCheckedAt: now - 30_000,
        },
        environment: {
          configFiles: [{ path: "/Users/demo/.gemini/settings.json", exists: true, label: "Gemini 设置" }],
          detectedGateway: null,
          detectedCloudAuth: null,
          nativeMcpCount: 1,
          nativeSkillCount: 2,
        },
      },
      environment: {
        configFiles: [{ path: "/Users/demo/.gemini/settings.json", exists: true, label: "Gemini 设置" }],
        detectedGateway: null,
        detectedCloudAuth: null,
        nativeMcpCount: 1,
        nativeSkillCount: 2,
      },
      capabilities: caps({
        permissionRequests: true,
        permissionModes: ["read-only", "ask", "auto", "full"],
        plans: true,
        cancel: true,
      }),
    },
    {
      id: "pi",
      name: "Pi",
      kind: "external",
      protocol: "Pi RPC",
      manifest: {
        id: "pi",
        name: "Pi",
        tagline: "轻量高速的多供应商开源编程 Agent，原生 RPC 协议",
        category: "multi-provider",
        homepage: "https://github.com/badlogic/pi-mono",
        docsUrl: "https://github.com/badlogic/pi-mono",
        tier: "tier1",
        authTopology: "multi-provider",
        supportsIsolatedProfiles: true,
        nativeConfigPaths: ["~/.pi/agent/settings.json"],
        tags: ["RPC", "轻量", "多模型"],
      },
      readiness: {
        status: "ready",
        version: "1.6.0",
        binary: "/Users/demo/.local/bin/pi",
        message: null,
        loginCommand: "pi auth",
        models: [model("claude-sonnet-4-5", "Claude Sonnet 4.5", [], null, true)],
      },
      capabilities: caps({
        permissionRequests: true,
        permissionModes: ["auto"],
        cancel: true,
        steer: true,
        resume: true,
        fork: true,
        forkFromTurn: true,
        forkMaterialization: "eager",
        compact: true,
        modelCatalog: true,
      }),
    },
    {
      id: "copilot",
      name: "GitHub Copilot CLI",
      kind: "external",
      protocol: "ACP",
      manifest: {
        id: "copilot",
        name: "GitHub Copilot CLI",
        tagline: "GitHub 官方 ACP Agent，支持设备码远程登录与仓库上下文",
        category: "ide-cloud",
        homepage: "https://github.com/features/copilot",
        docsUrl: "https://docs.github.com/en/copilot",
        tier: "tier2",
        authTopology: "single-account",
        supportsIsolatedProfiles: false,
        nativeConfigPaths: ["~/.copilot/config.json"],
        tags: ["GitHub", "ACP", "Device Code"],
      },
      readiness: {
        status: "not-installed",
        version: null,
        binary: null,
        message: "尚未安装 copilot",
        loginCommand: "copilot login",
        models: [],
      },
      capabilities: caps({
        permissionRequests: true,
        permissionModes: ["read-only", "ask", "auto", "full"],
        cancel: true,
      }),
    },
    {
      id: "agy",
      name: "Antigravity",
      kind: "external",
      protocol: "ACP",
      manifest: {
        id: "agy",
        name: "Antigravity",
        tagline: "Google Antigravity 终端编程 Agent，支持 ACP 协议、原生模型思考档位与隔离应用数据目录",
        category: "flagship",
        homepage: "https://antigravity.google",
        docsUrl: "https://antigravity.google/docs",
        tier: "tier2",
        authTopology: "single-account",
        supportsIsolatedProfiles: true,
        nativeConfigPaths: ["~/.gemini/antigravity-cli/settings.json"],
        tags: ["Google", "Antigravity", "ACP"],
      },
      readiness: {
        status: "ready",
        version: "2.1.0",
        binary: "/Users/demo/.local/bin/agy",
        message: null,
        loginCommand: "agy acp --login",
        models: [
          model("gemini-4-neon", "Gemini 4 Neon", ["low", "medium", "high"], "high", true),
          model("gemini-4-carbon", "Gemini 4 Carbon", ["low", "medium", "high"], "medium"),
        ],
      },
      capabilities: caps({
        ...external,
        permissionModes: ["read-only", "ask", "auto", "full"],
        plans: true,
      }),
    },
    {
      id: "goose",
      name: "Goose",
      kind: "external",
      protocol: "ACP",
      manifest: {
        id: "goose",
        name: "Goose",
        tagline: "Block 开源可扩展 ACP Agent，内置丰富工具与扩展生态",
        category: "multi-provider",
        homepage: "https://block.github.io/goose",
        docsUrl: "https://block.github.io/goose/docs",
        tier: "tier2",
        authTopology: "multi-provider",
        supportsIsolatedProfiles: true,
        nativeConfigPaths: ["~/.config/goose/config.yaml"],
        tags: ["ACP", "开源", "MCP"],
      },
      readiness: {
        status: "not-installed",
        version: null,
        binary: null,
        message: "尚未安装 goose",
        loginCommand: "goose configure",
        models: [],
      },
      capabilities: caps({
        permissionRequests: true,
        permissionModes: ["read-only", "ask", "auto", "full"],
        cancel: true,
      }),
    },
    {
      id: "kimi",
      name: "Kimi Code",
      kind: "external",
      protocol: "ACP",
      manifest: {
        id: "kimi",
        name: "Kimi Code",
        tagline: "月之暗面官方终端编程 Agent，支持原生 ACP、Kimi 思考模型与多模型供应商",
        category: "multi-provider",
        homepage: "https://www.kimi.com/code",
        docsUrl: "https://www.kimi.com/code/docs",
        tier: "tier1",
        authTopology: "multi-provider",
        supportsIsolatedProfiles: true,
        nativeConfigPaths: ["~/.kimi-code/config.json", "~/.kimi-code/settings.json"],
        tags: ["Moonshot", "Kimi", "ACP", "Multi-Provider"],
      },
      readiness: {
        status: "ready",
        version: "2.8.1",
        binary: "/Users/demo/.kimi-code/bin/kimi",
        message: null,
        loginCommand: "kimi login",
        models: [
          model("kimi-for-coding", "Kimi for Coding", ["low", "medium", "high"], "high", true),
          model("kimi-k2.5", "Kimi K2.5", ["low", "medium", "high"], "medium"),
        ],
      },
      capabilities: caps({
        ...external,
        permissionModes: ["read-only", "ask", "auto", "full"],
        plans: true,
      }),
    },
    {
      id: "kiro",
      name: "Kiro",
      kind: "external",
      protocol: "ACP",
      manifest: {
        id: "kiro",
        name: "Kiro",
        tagline: "AWS Kiro 规范驱动终端 Agent，支持原生 ACP、AWS Builder ID / IAM Identity Center 与自定义 Agent",
        category: "ide-cloud",
        homepage: "https://kiro.dev",
        docsUrl: "https://kiro.dev/docs/cli/",
        tier: "tier2",
        authTopology: "single-account",
        supportsIsolatedProfiles: true,
        nativeConfigPaths: ["~/.kiro/settings/cli.json"],
        tags: ["AWS", "Kiro", "ACP", "Spec-Driven"],
      },
      readiness: {
        status: "needs-login",
        version: "3.5.0",
        binary: "/Users/demo/.local/bin/kiro-cli",
        message: "需要登录 Kiro CLI",
        loginCommand: "kiro-cli login",
        models: [],
      },
      capabilities: caps({
        permissionRequests: true,
        permissionModes: ["read-only", "ask", "auto", "full"],
        plans: true,
        cancel: true,
      }),
    },
    {
      id: "codebuddy",
      name: "CodeBuddy Code",
      kind: "external",
      protocol: "ACP",
      manifest: {
        id: "codebuddy",
        name: "CodeBuddy Code",
        tagline: "腾讯云 CodeBuddy 官方终端编程 Agent，支持 ACP 协议、微信 / 腾讯云登录与 API Key",
        category: "ide-cloud",
        homepage: "https://cnb.cool/tencent/codebuddy",
        docsUrl: "https://copilot.tencent.com/cli/",
        tier: "tier2",
        authTopology: "single-account",
        supportsIsolatedProfiles: true,
        nativeConfigPaths: ["~/.codebuddy/settings.json"],
        tags: ["Tencent", "CodeBuddy", "ACP"],
      },
      readiness: {
        status: "not-installed",
        version: null,
        binary: null,
        message: "尚未安装 codebuddy",
        loginCommand: "codebuddy login",
        models: [],
      },
      capabilities: caps({
        permissionRequests: true,
        permissionModes: ["read-only", "ask", "auto", "full"],
        plans: true,
        cancel: true,
      }),
    },
    {
      id: "hermes",
      name: "Hermes Agent",
      kind: "external",
      protocol: "ACP",
      manifest: {
        id: "hermes",
        name: "Hermes Agent",
        tagline: "Nous Research 开源自学习终端 Agent，支持持久化记忆、技能演进与多供应商路由",
        category: "multi-provider",
        homepage: "https://github.com/NousResearch/hermes-agent",
        docsUrl: "https://hermes-agent.nousresearch.com/docs",
        tier: "tier2",
        authTopology: "multi-provider",
        supportsIsolatedProfiles: true,
        nativeConfigPaths: ["~/.hermes/config.yaml", "~/.hermes/.env"],
        tags: ["Nous", "Hermes", "ACP", "Self-Improving"],
      },
      readiness: {
        status: "not-installed",
        version: null,
        binary: null,
        message: "尚未安装 hermes",
        loginCommand: "hermes login",
        models: [],
      },
      capabilities: caps({
        permissionRequests: true,
        permissionModes: ["read-only", "ask", "auto", "full"],
        plans: true,
        cancel: true,
      }),
    },
  ]);
}

function fixtureAccountFixtures(
  now: number,
): Pick<
  FixtureState,
  "vaultCredentials" | "agentProfiles" | "executorBindings" | "localServices" | "softwareStatuses"
> {
  return {
    localServices: [
      {
        id: "local-magpie",
        kind: "magpie",
        name: "Magpie 本地网关",
        baseUrl: "http://127.0.0.1:3425/v1",
        models: ["codex/gpt-6-luna", "devin/swe-2-1", "claude/claude-sonnet-5-5"],
        healthy: true,
        detail: "本地统一模型路由网关 · 40 个可用模型",
      },
      {
        id: "local-ollama",
        kind: "ollama",
        name: "Ollama 本地模型",
        baseUrl: "http://127.0.0.1:11434/v1",
        models: ["qwen3:32b", "deepseek-r1:14b"],
        healthy: true,
        detail: "本机运行中 · 2 个模型",
      },
    ],
    vaultCredentials: [
      {
        id: "cred-magpie",
        label: "Magpie 本地网关",
        kind: "custom_gateway",
        provider: "openai-compatible",
        hint: "magp••••auth",
        baseUrl: "http://127.0.0.1:3425/v1",
        region: null,
        headerNames: [],
        verifyStatus: "ok",
        lastVerifiedAt: now - 5 * MIN,
        lastVerifyError: null,
        usedBy: [],
        createdAt: now - 60 * MIN,
        updatedAt: now - 5 * MIN,
      },
      {
        id: "cred-anthropic",
        label: "Anthropic 生产 Key",
        kind: "api_key",
        provider: "anthropic",
        hint: "sk-ant••••9f2a",
        baseUrl: null,
        region: null,
        headerNames: [],
        verifyStatus: "ok",
        lastVerifiedAt: now - 12 * MIN,
        lastVerifyError: null,
        usedBy: [{ kind: "executor", id: "claude", label: "Claude Code" }],
        createdAt: now - 180 * MIN,
        updatedAt: now - 12 * MIN,
      },
    ],
    agentProfiles: [
      {
        id: "prof-codex-work",
        executor: "codex",
        name: "公司团队号 · Codex",
        mode: "managed",
        directory: "/Users/demo/.ramulus/profiles/codex/prof-codex-work",
        clonedFromDefault: true,
        envOverrides: {},
        lastAccountSummary: {
          id: "acct-codex-work",
          provider: "openai",
          source: "isolated_profile",
          authKind: "subscription_oauth",
          status: "active",
          email: "alex@acme-corp.dev",
          displayName: "Acme Enterprise",
          orgOrWorkspace: "Acme Engineering",
          plan: "Team",
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: false,
        },
        createdAt: now - 120 * MIN,
        updatedAt: now - 15 * MIN,
      },
    ],
    executorBindings: [],
    softwareStatuses: [
      {
        executor: "codex",
        source: "external",
        provenance: { kind: "homebrew", formula: "codex", isCask: false, label: "Homebrew" },
        available: true,
        canInstall: false,
        canUpdate: true,
        canRollback: false,
        canUninstall: false,
        requiresInstallConfirmation: false,
        installSummary: "brew upgrade codex",
        updateStrategyLabel: "Homebrew 原位升级",
        availableStrategies: ["native_default", "homebrew", "ramulus_managed"],
        installedVersion: "0.172.0",
        latestVersion: "0.173.0",
        comparison: "behind",
        updateAvailable: true,
        activeRunCount: 0,
        phase: "complete",
        operation: "check",
        operationId: null,
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        stepLabel: null,
        logTail: [],
        checkedAt: now - 2 * MIN,
        error: null,
      },
      {
        executor: "claude",
        source: "external",
        provenance: { kind: "homebrew", formula: "claude-code", isCask: false, label: "Homebrew" },
        available: true,
        canInstall: false,
        canUpdate: true,
        canRollback: false,
        canUninstall: false,
        requiresInstallConfirmation: false,
        installSummary: "brew upgrade claude-code",
        updateStrategyLabel: "Homebrew 原位升级",
        availableStrategies: ["native_default", "homebrew"],
        installedVersion: "2.1.332",
        latestVersion: "2.1.332",
        comparison: "current",
        updateAvailable: false,
        activeRunCount: 0,
        phase: "complete",
        operation: "check",
        operationId: null,
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        stepLabel: null,
        logTail: [],
        checkedAt: now - 2 * MIN,
        error: null,
      },
      {
        executor: "gemini",
        source: "external",
        provenance: {
          kind: "package_manager",
          manager: "npm",
          packageName: "@google/gemini-cli",
          prefix: "/usr/local",
          scope: "global",
          label: "npm 全局",
        },
        available: true,
        canInstall: false,
        canUpdate: true,
        canRollback: false,
        canUninstall: false,
        requiresInstallConfirmation: false,
        installSummary: "npm i -g @google/gemini-cli",
        updateStrategyLabel: "npm 全局原位升级",
        availableStrategies: ["native_default", "npm_global", "ramulus_managed"],
        installedVersion: "0.65.0",
        latestVersion: "0.65.0",
        comparison: "current",
        updateAvailable: false,
        activeRunCount: 0,
        phase: "complete",
        operation: "check",
        operationId: null,
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        stepLabel: null,
        logTail: [],
        checkedAt: now - 2 * MIN,
        error: null,
      },
      {
        executor: "pi",
        source: "managed",
        provenance: {
          kind: "ramulus_managed",
          version: "1.6.0",
          root: "/Users/demo/.ramulus/agents/pi",
          label: "Ramulus 托管",
        },
        available: true,
        canInstall: false,
        canUpdate: true,
        canRollback: true,
        canUninstall: true,
        requiresInstallConfirmation: false,
        installSummary: "npm i -g @mariozechner/pi-coding-agent",
        updateStrategyLabel: "托管原子升级（支持回滚）",
        availableStrategies: ["ramulus_managed", "npm_global"],
        installedVersion: "1.6.0",
        latestVersion: "1.6.2",
        comparison: "behind",
        updateAvailable: true,
        activeRunCount: 0,
        phase: "complete",
        operation: "check",
        operationId: null,
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        stepLabel: null,
        logTail: [],
        checkedAt: now - 2 * MIN,
        error: null,
      },
      {
        executor: "opencode",
        source: "missing",
        provenance: null,
        available: true,
        canInstall: true,
        canUpdate: false,
        canRollback: false,
        canUninstall: false,
        requiresInstallConfirmation: false,
        installSummary: "brew install anomalyco/tap/opencode",
        updateStrategyLabel: null,
        availableStrategies: ["native_default", "homebrew", "npm_global", "ramulus_managed"],
        installedVersion: null,
        latestVersion: "2.4.1",
        comparison: "missing",
        updateAvailable: false,
        activeRunCount: 0,
        phase: "complete",
        operation: "check",
        operationId: null,
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        stepLabel: null,
        logTail: [],
        checkedAt: now - 2 * MIN,
        error: null,
      },
      {
        executor: "copilot",
        source: "missing",
        provenance: null,
        available: true,
        canInstall: true,
        canUpdate: false,
        canRollback: false,
        canUninstall: false,
        requiresInstallConfirmation: false,
        installSummary: "npm i -g @github/copilot",
        updateStrategyLabel: null,
        availableStrategies: ["native_default", "npm_global", "ramulus_managed"],
        installedVersion: null,
        latestVersion: "1.0.120",
        comparison: "missing",
        updateAvailable: false,
        activeRunCount: 0,
        phase: "idle",
        operation: null,
        operationId: null,
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        stepLabel: null,
        logTail: [],
        checkedAt: null,
        error: null,
      },
      {
        executor: "goose",
        source: "missing",
        provenance: null,
        available: true,
        canInstall: true,
        canUpdate: false,
        canRollback: false,
        canUninstall: false,
        requiresInstallConfirmation: false,
        installSummary: "brew install block-goose-cli",
        updateStrategyLabel: null,
        availableStrategies: ["native_default", "homebrew"],
        installedVersion: null,
        latestVersion: "1.61.2",
        comparison: "missing",
        updateAvailable: false,
        activeRunCount: 0,
        phase: "idle",
        operation: null,
        operationId: null,
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        stepLabel: null,
        logTail: [],
        checkedAt: null,
        error: null,
      },
      {
        executor: "kimi",
        source: "external",
        provenance: { kind: "standalone_binary", label: "系统 PATH", path: "/Users/demo/.kimi-code/bin/kimi" },
        available: true,
        canInstall: false,
        canUpdate: true,
        canRollback: false,
        canUninstall: false,
        requiresInstallConfirmation: false,
        installSummary: "npm i -g @moonshot-ai/kimi-code",
        updateStrategyLabel: "npm_global",
        availableStrategies: ["native_default", "npm_global", "ramulus_managed"],
        installedVersion: "2.8.1",
        latestVersion: "2.8.1",
        comparison: "current",
        updateAvailable: false,
        activeRunCount: 0,
        phase: "complete",
        operation: "check",
        operationId: null,
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        stepLabel: null,
        logTail: [],
        checkedAt: now - 2 * MIN,
        error: null,
      },
      {
        executor: "kiro",
        source: "external",
        provenance: { kind: "standalone_binary", label: "系统 PATH", path: "/Users/demo/.local/bin/kiro-cli" },
        available: true,
        canInstall: false,
        canUpdate: false,
        canRollback: false,
        canUninstall: false,
        requiresInstallConfirmation: false,
        installSummary: "brew install --cask kiro-cli",
        updateStrategyLabel: null,
        availableStrategies: ["native_default", "homebrew"],
        installedVersion: "3.5.0",
        latestVersion: "3.5.0",
        comparison: "current",
        updateAvailable: false,
        activeRunCount: 0,
        phase: "complete",
        operation: "check",
        operationId: null,
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        stepLabel: null,
        logTail: [],
        checkedAt: now - 2 * MIN,
        error: null,
      },
      {
        executor: "codebuddy",
        source: "missing",
        provenance: null,
        available: true,
        canInstall: true,
        canUpdate: false,
        canRollback: false,
        canUninstall: false,
        requiresInstallConfirmation: false,
        installSummary: "npm i -g @tencent-ai/codebuddy-code",
        updateStrategyLabel: null,
        availableStrategies: ["native_default", "npm_global", "ramulus_managed"],
        installedVersion: null,
        latestVersion: "2.62.0",
        comparison: "missing",
        updateAvailable: false,
        activeRunCount: 0,
        phase: "idle",
        operation: null,
        operationId: null,
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        stepLabel: null,
        logTail: [],
        checkedAt: null,
        error: null,
      },
      {
        executor: "hermes",
        source: "missing",
        provenance: null,
        available: true,
        canInstall: true,
        canUpdate: false,
        canRollback: false,
        canUninstall: false,
        requiresInstallConfirmation: false,
        installSummary:
          "curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh | bash",
        updateStrategyLabel: null,
        availableStrategies: ["native_default"],
        installedVersion: null,
        latestVersion: "0.7.0",
        comparison: "missing",
        updateAvailable: false,
        activeRunCount: 0,
        phase: "idle",
        operation: null,
        operationId: null,
        progress: null,
        downloadedBytes: null,
        totalBytes: null,
        bytesPerSecond: null,
        stepLabel: null,
        logTail: [],
        checkedAt: null,
        error: null,
      },
    ],
  };
}

// ── work model ───────────────────────────────────────────────────────────────

function workModel(now: number): Pick<FixtureState, "projects" | "workspaces"> {
  const p = (id: string, name: string, personal = false, ago = 90 * 24 * 60): Project => ({
    id,
    name,
    personal,
    createdAt: now - ago * MIN,
  });
  const w = (o: Partial<Workspace> & Pick<Workspace, "id" | "projectId" | "name" | "path">): Workspace => ({
    hostId: "local",
    branch: null,
    primary: false,
    worktree: false,
    role: null,
    unavailable: null,
    archived: false,
    createdAt: now - 60 * 24 * 60 * MIN,
    ...o,
  });
  return {
    projects: [
      p("p-personal", "Personal", true, 120 * 24 * 60),
      { ...p("p-ramulus", "Ramulus"), groupKey: "github.com/ramulus-ai/ramulus" },
      p("p-essay", "长文写作", false, 30 * 24 * 60),
      p("p-podcast", "播客整理", false, 3 * 24 * 60),
    ],
    workspaces: [
      w({ id: "w-home", projectId: "p-personal", name: "个人空间", path: "~/Ramulus/Personal", role: "home" }),
      w({ id: "w-journal", projectId: "p-personal", name: "日常笔记", path: "~/Ramulus/Journal", role: null }),
      w({
        id: "w-main",
        projectId: "p-ramulus",
        name: "主检出",
        path: "~/dev/ramulus",
        branch: "main",
        primary: true,
        git: {
          repoKey: "7a4f2c901b8d3e11",
          gitCommonDir: "~/dev/ramulus/.git",
          primaryPath: "~/dev/ramulus",
          headCommit: "9d4f894",
          detached: false,
          github: { owner: "ramulus", repo: "ramulus", host: "github.com" },
        },
      }),
      w({
        id: "w-renderer",
        projectId: "p-ramulus",
        name: "渲染器实验",
        path: "~/dev/ramulus-renderer",
        branch: "rebuild-desktop-renderer",
        worktree: true,
        createdByAgentId: "a-review",
        originWorkspaceId: "w-main",
        baseRef: "main",
        git: {
          repoKey: "7a4f2c901b8d3e11",
          gitCommonDir: "~/dev/ramulus/.git",
          primaryPath: "~/dev/ramulus",
          headCommit: "e13c401",
          detached: false,
          github: { owner: "ramulus", repo: "ramulus", host: "github.com" },
        },
      }),
      w({
        id: "w-linux",
        projectId: "p-ramulus",
        name: "Linux 验证",
        path: "/srv/ramulus",
        branch: "main",
        hostId: "ci-linux",
        unavailable: "ci-linux 离线 · 已保留上次看到的内容",
        git: {
          repoKey: "7a4f2c901b8d3e11",
          gitCommonDir: "/srv/ramulus/.git",
          primaryPath: "/srv/ramulus",
          headCommit: "9d4f894",
          detached: false,
        },
      }),
      w({ id: "w-book", projectId: "p-essay", name: "书稿", path: "~/Documents/book" }),
    ],
  };
}

const DEFAULT_MODEL: Record<string, [string, string]> = {
  codex: ["gpt-5-codex", "medium"],
  claude: ["claude-sonnet-4-5", "medium"],
};

function agents(now: number): Agent[] {
  const a = (
    o: Partial<Agent> & Pick<Agent, "id" | "workspaceId" | "title" | "executor" | "state">,
    agoMin: number,
  ): Agent => {
    const [m, e] = DEFAULT_MODEL[o.executor] ?? [null, null];
    return {
      model: m,
      effort: e,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: { executor: o.executor, nativeId: `native-${o.id}` },
      createdAt: now - (agoMin + 120) * MIN,
      updatedAt: now - agoMin * MIN,
      ...o,
    };
  };
  return [
    // The pending permission request and question in its running turn make it need attention.
    a(
      {
        id: "a-wiki",
        workspaceId: "w-main",
        title: "完善仓库 Wiki 工作台",
        executor: "codex",
        state: "running",
        attention: "approval",
        effort: "high",
        unread: true,
        usage: {
          inputTokens: 64200,
          outputTokens: 8450,
          contextWindow: 200000,
          updatedAt: now,
        },
      },
      0,
    ),
    a(
      {
        id: "a-cite",
        workspaceId: "w-main",
        title: "源码引用校验",
        executor: "codex",
        state: "waiting",
        attention: "approval",
        parentId: "a-wiki",
      },
      1,
    ),
    a(
      {
        id: "a-zh",
        workspaceId: "w-main",
        title: "双语链接对齐",
        executor: "codex",
        state: "done",
        parentId: "a-wiki",
      },
      6,
    ),
    a(
      {
        id: "a-review",
        workspaceId: "w-main",
        title: "审阅渲染器订阅清理",
        executor: "claude",
        state: "waiting",
        attention: "question",
      },
      3,
    ),
    a(
      {
        id: "a-sub2",
        workspaceId: "w-main",
        title: "检查清理路径",
        executor: "claude",
        model: "claude-sonnet-4-6",
        state: "running",
        parentId: "a-review",
        profile: "explore",
        nativeSubagent: {
          nativeId: "toolu_sub_cleanup",
          ownerAgentId: "a-review",
          parentToolCallId: "toolu_sub_cleanup",
          role: "explore",
        },
      },
      0,
    ),
    a(
      {
        id: "a-sub2b",
        workspaceId: "w-main",
        title: "审计事件退订测试",
        executor: "claude",
        model: "claude-haiku-4-5",
        state: "done",
        parentId: "a-review",
        profile: "tester",
        nativeSubagent: {
          nativeId: "toolu_sub_tests",
          ownerAgentId: "a-review",
          parentToolCallId: "toolu_sub_tests",
          role: "tester",
        },
      },
      1,
    ),
    a(
      {
        id: "a-sub3",
        workspaceId: "w-main",
        title: "核对 StrictMode 双挂载",
        executor: "claude",
        model: "claude-sonnet-4-6",
        state: "done",
        parentId: "a-sub2",
        profile: "reviewer",
        nativeSubagent: {
          nativeId: "toolu_sub_strict",
          ownerAgentId: "a-review",
          parentToolCallId: "toolu_sub_strict",
          role: "reviewer",
        },
      },
      1,
    ),
    a(
      {
        id: "a-test",
        workspaceId: "w-main",
        title: "跑一遍组件测试",
        executor: "codex",
        state: "failed",
        attention: "failure",
      },
      22,
    ),
    a(
      {
        id: "a-theme",
        workspaceId: "w-main",
        title: "复核主题预设对比度",
        executor: "codex",
        state: "done",
        pinned: true,
      },
      24 * 60,
    ),
    a(
      {
        id: "a-old",
        workspaceId: "w-main",
        title: "旧 Run 契约清理",
        executor: "codex",
        state: "done",
        archived: true,
        archivedAt: now - 39 * 24 * 60 * MIN,
      },
      40 * 24 * 60,
    ),
    a(
      {
        id: "a-arch-sqlite",
        workspaceId: "w-main",
        title: "优化 SQLite FTS5 trigram 索引与脱敏管线",
        executor: "claude",
        model: "claude-sonnet-4-5",
        state: "done",
        archived: true,
        archivedAt: now - 26 * 60 * MIN,
        usage: {
          inputTokens: 41800,
          outputTokens: 6120,
          contextWindow: 200000,
          updatedAt: now - 28 * 60 * MIN,
        },
        lastContextUsage: {
          inputTokens: 41800,
          outputTokens: 6120,
          cacheReadTokens: 32000,
          cacheWriteTokens: 0,
          contextWindow: 200000,
          costUsd: 0.19,
          updatedAt: now - 28 * 60 * MIN,
        },
      },
      28 * 60,
    ),
    a(
      {
        id: "a-arch-mobile",
        workspaceId: "w-renderer",
        title: "Phone Master-Detail sheet gesture polish & 44px touch targets",
        executor: "codex",
        model: "gpt-5-codex",
        state: "done",
        archived: true,
        archivedAt: now - 5 * 24 * 60 * MIN,
        usage: {
          inputTokens: 28500,
          outputTokens: 4300,
          contextWindow: 200000,
          updatedAt: now - 6 * 24 * 60 * MIN,
        },
        lastContextUsage: {
          inputTokens: 28500,
          outputTokens: 4300,
          cacheReadTokens: 19400,
          cacheWriteTokens: 0,
          contextWindow: 200000,
          costUsd: 0.12,
          updatedAt: now - 6 * 24 * 60 * MIN,
        },
      },
      6 * 24 * 60,
    ),
    a(
      {
        id: "a-fork",
        workspaceId: "w-main",
        title: "完善仓库 Wiki 工作台 · 另一版",
        executor: "codex",
        state: "idle",
        forkOf: "a-wiki",
        forkMode: "native",
        forkSourceTurnId: "a-wiki-t2",
      },
      120,
    ),
    a(
      {
        id: "a-fork-carry",
        workspaceId: "w-main",
        title: "Wiki 架构对比 · 携上下文分支",
        executor: "codex",
        state: "idle",
        forkOf: "a-wiki",
        forkMode: "context_carry",
        forkSourceTurnId: "a-wiki-t2",
        nativeRef: null,
      },
      90,
    ),
    a(
      { id: "a-scroll", workspaceId: "w-renderer", title: "验证虚拟列表滚动修复", executor: "codex", state: "running" },
      0,
    ),
    a(
      {
        id: "a-composer",
        workspaceId: "w-renderer",
        title: "整理 composer 状态机",
        executor: "codex",
        state: "paused",
      },
      15,
    ),
    a({ id: "a-linux", workspaceId: "w-linux", title: "Linux 打包冒烟", executor: "codex", state: "unknown" }, 35),
    a({ id: "a-week", workspaceId: "w-home", title: "整理本周进度周报", executor: "codex", state: "done" }, 120),
    a(
      {
        id: "a-ch3",
        workspaceId: "w-book",
        title: "润色第三章",
        executor: "claude",
        state: "idle",
        model: "claude-opus-4-1",
        effort: "high",
      },
      3 * 24 * 60,
    ),
  ];
}

// ── conversations ────────────────────────────────────────────────────────────

type ItemBase = "id" | "agentId" | "turnId" | "order" | "createdAt";
type ItemBody = Item extends infer I ? (I extends Item ? Omit<I, ItemBase> : never) : never;

/** Builds one Agent's conversation turn by turn with deterministic ids. */
function conversation(agentId: string) {
  const turns: Turn[] = [];
  const items: Item[] = [];
  let current: Turn | null = null;
  let order = 0;
  return {
    turn(status: Turn["status"], startedAt: number, endedAt: number | null, message: string | null = null) {
      current = {
        id: `${agentId}-t${turns.length + 1}`,
        agentId,
        index: turns.length + 1,
        status,
        startedAt,
        endedAt,
        message,
      };
      turns.push(current);
      order = 0;
      return this;
    },
    add(body: ItemBody, at: number) {
      if (!current) throw new Error("turn() first");
      const item = {
        ...body,
        id: `${agentId}-i${items.length + 1}`,
        agentId,
        turnId: current.id,
        order: order++,
        createdAt: at,
      };
      items.push(item as Item);
      return this;
    },
    done: (): FixtureConversation => ({ turns, items }),
  };
}

const user = (text: string, mentions: Extract<Item, { kind: "user_message" }>["mentions"] = []): ItemBody => ({
  kind: "user_message",
  text,
  mentions,
});
const reply = (text: string, streaming = false): ItemBody => ({ kind: "agent_message", text, streaming });
const think = (text: string, streaming = false): ItemBody => ({ kind: "reasoning", text, streaming });
const tool = (
  callId: string,
  toolKind: Extract<Item, { kind: "tool_call" }>["toolKind"],
  title: string,
  o: Partial<Omit<Extract<Item, { kind: "tool_call" }>, "kind" | "callId" | "toolKind" | "title" | ItemBase>> = {},
): ItemBody => ({
  kind: "tool_call",
  callId,
  toolKind,
  title,
  input: {},
  output: "",
  status: "completed",
  exitCode: null,
  locations: [],
  diffs: [],
  ...o,
});

/** Codex-like native approval options; ids are passed back to the Agent unchanged. */
const CODEX_APPROVAL_OPTIONS: PermissionOption[] = [
  { id: "approved", label: "允许一次", kind: "allow_once" },
  { id: "approved_for_session", label: "本次会话内允许", kind: "allow_always" },
  { id: "abort", label: "拒绝", kind: "reject_once" },
];
const CLAUDE_APPROVAL_OPTIONS: PermissionOption[] = [
  { id: "allow", label: "允许", kind: "allow_once" },
  { id: "allow_always", label: "总是允许此工具", kind: "allow_always" },
  { id: "deny", label: "拒绝", kind: "reject_once" },
];

const WIKI_FINAL = `## 第一期 Workbench 范围

已按 \`docs/en/product/phase-1.md:12\` 梳理，Wiki 的工作台页面更新为三部分（预算参考 $12.50，环境变量 \`$HOME\` 保持原样）：

> [!TIP]
> 每条结论都支持点击源码位置（例如 \`packages/core/src/items.ts:42\`）直接分屏定位。

| 模块 | 关键能力 | 状态 |
| --- | --- | --- |
| **侧栏** | 项目 → 工作区 → Agent 树，状态分段筛选 | 已完成 |
| **消息流** | 增量 Markdown、代码高亮、Mermaid/KaTeX/沙盒 HTML、灯箱画廊 | 已升级 |
| **输入框** | Tiptap 富 Token、图片直传、Context Ring、队列收拢 | 已升级 |

### 引用与性能模型

流式收敛延迟满足如下期望上界：

$$
T_{\\text{frame}} = \\min\\left(16\\text{ms},\\; \\frac{\\Delta_{\\text{tokens}}}{r_{\\text{render}}}\\right)
$$

\`\`\`ts
// packages/workbench-ui/src/markdown.tsx
export function stabilizeStreamingMarkdown(src: string): string {
  const trimmed = src.trimEnd();
  return trimmed.includes("\\n") ? trimmed : src;
}
\`\`\`

\`\`\`mermaid
flowchart LR
  Host["Host 16ms 合并"] --> SSE["SSE 聚焦流"]
  SSE --> Store["Per-Agent Store"]
  Store --> UI["零闪动增量渲染"]
\`\`\`

\`\`\`html
<div style="display:flex;align-items:center;gap:12px;padding:12px 14px;border-radius:14px;background:#f5f7f5;border:1px solid #d9e2dc">
  <div style="width:36px;height:36px;border-radius:50%;background:#2f6b55;color:#fff;display:grid;place-items:center;font-weight:700">R</div>
  <div>
    <div style="font-weight:600;font-size:14px;color:#1e2420">沙盒静态预览卡</div>
    <div style="font-size:12px;color:#57625c">默认零脚本 sandbox="" · 支持一键切换脚本与视口</div>
  </div>
</div>
\`\`\`

接下来可以逐页核对引用是否仍指向现有文件。`;

/** Scripted text that streams into the running reply of the showcase Agent. */
export const WIKI_STREAM_SCRIPT =
  "第一批共 42 条源码引用，其中 39 条指向的文件仍在原处，版本也一致。" +
  "另有 3 条引用指向已经删除的 `packages/legacy-run`，需要你决定怎么处理；" +
  "我已在下方提了问题。在你回答之前，我会继续核对 `docs/en/architecture` 里的引用，" +
  "但不会改动任何文件。核对完成后，我会把结果整理成一张表：路径、引用版本、当前状态和建议的处理方式。";

/** Lines the running tool calls emit while scripted. */
export const TOOL_TRICKLE_LINES = [
  "docs/en/wiki/workbench.md:14: packages/core/src/items.ts",
  "docs/en/wiki/workbench.md:31: packages/client/src/store.ts",
  "docs/en/wiki/host.md:8: apps/host/src/server.ts",
  "docs/en/wiki/agents.md:22: packages/agents/src/codex.ts",
  "docs/en/wiki/legacy.md:5: packages/legacy-run/src/run.ts",
];

function wikiConversation(now: number): FixtureConversation {
  const t1 = now - 50 * MIN;
  const t2 = now - 20 * MIN;
  const t3 = now - 3 * MIN;
  return conversation("a-wiki")
    .turn("completed", t1, t1 + 4 * MIN)
    .add(
      {
        kind: "user_message",
        text: "请根据 @docs/en/product/phase-1.md 梳理第一期 Workbench 的范围，并更新 Wiki 的工作台页面。",
        mentions: [{ kind: "file", ref: "docs/en/product/phase-1.md", label: "phase-1.md" }],
        attachments: [
          {
            id: "att-fx-hero",
            kind: "image",
            name: "workbench-layout-preview.svg",
            mime: "image/svg+xml",
            size: 612,
            sha256: "f".repeat(64),
            width: 640,
            height: 360,
          },
        ],
      },
      t1,
    )
    .add(think("先读 phase-1.md 的 Workbench 一节，再搜索 Wiki 里现有的工作台描述，最后对照修改。"), t1 + 2_000)
    .add(
      tool("call-w1-read", "read", "读取 docs/en/product/phase-1.md", {
        input: { path: "docs/en/product/phase-1.md" },
        locations: [{ path: "docs/en/product/phase-1.md", line: 24 }],
      }),
      t1 + 9_000,
    )
    .add(
      tool("call-w1-search", "search", "搜索 “Workbench”", {
        input: { query: "Workbench", path: "docs/en" },
        output: "docs/en/product/phase-1.md:9\ndocs/en/architecture/clients.md:13\ndocs/en/wiki/workbench.md:1",
      }),
      t1 + 14_000,
    )
    .add(
      tool("call-w1-exec", "execute", "pnpm --filter @ramulus/core test", {
        input: { command: "pnpm --filter @ramulus/core test" },
        output:
          "\x1b[32m ✓\x1b[0m src/rules.test.ts \x1b[2m(6 tests) 4ms\x1b[0m\n\n \x1b[1;32mTest Files\x1b[0m  1 passed (1)\n \x1b[1;32m     Tests\x1b[0m  6 passed (6)",
        exitCode: 0,
      }),
      t1 + 40_000,
    )
    .add(
      tool("call-w1-edit", "edit", "编辑 docs/en/wiki/workbench.md", {
        input: { path: "docs/en/wiki/workbench.md" },
        locations: [{ path: "docs/en/wiki/workbench.md", line: 12 }],
        diffs: [
          {
            path: "docs/en/wiki/workbench.md",
            oldText: "# Workbench\n\nThe Workbench shows conversations.\n",
            newText:
              "# Workbench\n\nThe Workbench shows the Project → Workspace → Agent tree,\nconversations with external Agents and the composer.\n\nSource: packages/core/src/items.ts @ 9d4f894\n",
          },
        ],
      }),
      t1 + 90_000,
    )
    .add(
      tool("call-w1-fetch", "fetch", "抓取 https://example.com/agent-protocols", {
        input: { url: "https://example.com/agent-protocols" },
        output: "200 OK · 12.4 KB",
      }),
      t1 + 120_000,
    )
    .add(
      {
        kind: "plan",
        entries: [
          { text: "读取第一期范围", status: "completed" },
          { text: "更新 Wiki 工作台页面", status: "completed" },
          { text: "核对每条结论的源码引用", status: "pending" },
        ],
      },
      t1 + 150_000,
    )
    .add(reply(WIKI_FINAL), t1 + 230_000)
    .turn("completed", t2, t2 + 3 * MIN)
    .add(user("顺便跑一下 lint，再把 Wiki 链接检查一遍。"), t2)
    .add(
      {
        kind: "permission_request",
        requestId: "req-wiki-lint",
        toolCallId: "call-w2-lint",
        title: "运行 pnpm exec biome check docs",
        detail: "$ pnpm exec biome check docs",
        options: CODEX_APPROVAL_OPTIONS,
        status: "answered",
        decision: "approved",
        decidedAt: t2 + 20_000,
      },
      t2 + 5_000,
    )
    .add(
      tool("call-w2-lint", "execute", "pnpm exec biome check docs", {
        input: { command: "pnpm exec biome check docs" },
        output: "docs/en/wiki/workbench.md:12 链接指向不存在的锚点 #composer-chips\nFound 1 error.",
        status: "failed",
        exitCode: 1,
      }),
      t2 + 40_000,
    )
    .add(
      {
        kind: "error",
        code: "protocol_error",
        message: "Codex 返回了一条无法解析的事件，已跳过；对话可以继续。",
        retryable: true,
      },
      t2 + 60_000,
    )
    .add({ kind: "note", text: "权限已切换为「自动判断」· 下一次操作起生效" }, t2 + 70_000)
    .add(
      {
        kind: "delegation",
        assignmentId: "asgn-cite",
        coordinationId: "coord-wiki",
        targetAgentId: "a-cite",
        targetWorkspaceId: "w-main",
        targetHostId: "local",
        scope: "same-workspace",
        title: "源码引用校验",
        profile: "reviewer",
        executor: "codex",
        status: "blocked",
        branch: "main",
        hostName: null,
      },
      t2 + 85_000,
    )
    .add(
      {
        kind: "delegation",
        assignmentId: "asgn-zh",
        coordinationId: "coord-wiki",
        targetAgentId: "a-zh",
        targetWorkspaceId: "w-main",
        targetHostId: "local",
        scope: "same-workspace",
        title: "双语链接对齐",
        profile: "worker",
        executor: "codex",
        status: "completed",
        branch: "main",
        hostName: null,
      },
      t2 + 86_000,
    )
    .add(
      {
        kind: "delegation",
        assignmentId: "asgn-scroll",
        coordinationId: "coord-wiki",
        targetAgentId: "a-scroll",
        targetWorkspaceId: "w-renderer",
        targetHostId: "local",
        scope: "sibling-worktree",
        title: "验证虚拟列表滚动修复",
        profile: "worker",
        executor: "codex",
        status: "running",
        branch: "rebuild-desktop-renderer",
        hostName: null,
      },
      t2 + 87_000,
    )
    .add(
      {
        kind: "agent_report",
        reportId: "rep-zh-1",
        assignmentId: "asgn-zh",
        status: "done",
        summary: "已核对中英文文档交叉链接，修复 2 处失效锚点并对齐目录命名。",
        findings: [
          {
            severity: "warn",
            title: "旧版 anchor #composer-chips 已改名",
            detail: "docs/en/wiki/workbench.md:12 已同步指向 #composer。",
            location: "docs/en/wiki/workbench.md:12",
          },
          {
            severity: "info",
            title: "双语文档文件名 100% 一致",
            detail: "docs/en 与 docs/zh-CN 下共 18 对文档均通过互链校验。",
            location: "docs/en/product/phase-1.md:1",
          },
        ],
        artifacts: [
          { kind: "file", label: "docs/en/wiki/workbench.md", ref: "docs/en/wiki/workbench.md" },
          { kind: "branch", label: "rebuild-desktop-renderer", ref: "w-renderer" },
        ],
        nextAction: "等待源码引用校验与虚拟列表测试完成后合并 Worktree。",
      },
      t2 + 115_000,
    )
    .add(
      {
        kind: "worktree_op",
        operationId: "wtop-check-1",
        opKind: "create",
        branch: "rebuild-desktop-renderer",
        sourceWorkspaceId: "w-main",
        targetWorkspaceId: "w-renderer",
        targetPath: "~/dev/ramulus-renderer",
        status: "completed",
        conflictedFiles: [],
        message: "已在 ~/dev/ramulus-renderer 检出兄弟工作树 rebuild-desktop-renderer（基线 main），合并预检无冲突。",
      },
      t2 + 130_000,
    )
    .add(
      {
        kind: "cross_question",
        questionId: "cq-cite-1",
        coordinationId: "coord-wiki",
        fromAgentId: "a-cite",
        toAgentId: "a-wiki",
        question: "packages/legacy-run 已移除，3 条历史 Wiki 引用是保留历史版本标记还是直接替换为 packages/core？",
        options: ["替换为 packages/core", "保留并标注已删除"],
        status: "open",
        reply: null,
      },
      t2 + 150_000,
    )
    .add(reply("lint 报了 1 处断开的锚点链接，我已经记下，等引用核对完一起修。"), t2 + 170_000)
    .turn("running", t3, null)
    .add(user("再核对一下 Wiki 里所有源码引用的版本，有问题先问我。"), t3)
    .add(think("先列出 Wiki 中所有源码路径，再逐条比对当前提交", true), t3 + 3_000)
    .add(
      tool("call-w3-rg", "execute", "rg -n 'packages/' docs/en/wiki", {
        input: { command: "rg -n 'packages/' docs/en/wiki" },
        output: "docs/en/wiki/workbench.md:6: packages/core/src/items.ts\n",
        status: "running",
      }),
      t3 + 10_000,
    )
    .add(
      {
        kind: "permission_request",
        requestId: "req-wiki-gitlog",
        toolCallId: null,
        title: "运行 git log --oneline -- packages/core",
        detail: "$ git log --oneline -- packages/core",
        options: CODEX_APPROVAL_OPTIONS,
        status: "pending",
        decision: null,
        decidedAt: null,
      },
      t3 + 30_000,
    )
    .add(
      {
        kind: "question",
        requestId: "req-wiki-legacy",
        questions: [
          {
            id: "legacy-refs",
            header: "引用版本",
            prompt: "有 3 条引用指向已删除的 packages/legacy-run，怎么处理？",
            options: [
              { label: "改为指向现在的实现", description: "把引用换成 packages/core 中对应的文件" },
              { label: "保留并标注已删除", description: "保留原引用，加上“已删除”与最后存在的版本" },
              { label: "删除这些结论", description: "连同结论一起从 Wiki 中移除" },
            ],
            multiSelect: false,
            allowOther: true,
          },
        ],
        status: "pending",
        answers: null,
      },
      t3 + 40_000,
    )
    .add(reply("我先按目录核对引用：", true), t3 + 45_000)
    .done();
}

function generic(agentId: string, title: string, at: number, executor: string): FixtureConversation {
  return conversation(agentId)
    .turn("completed", at - 2 * MIN, at)
    .add(user(`${title}。`), at - 2 * MIN)
    .add(
      reply(
        `已完成「${title}」。\n\n这是合成 Fixture 的示例回答（${executor}），没有调用真实 Agent，也没有改动任何文件。`,
      ),
      at,
    )
    .done();
}

function conversations(now: number, list: Agent[]): Record<string, FixtureConversation> {
  const out: Record<string, FixtureConversation> = {};
  for (const a of list) out[a.id] = generic(a.id, a.title, a.updatedAt, a.executor);
  out["a-wiki"] = wikiConversation(now);

  const c = now - 4 * MIN;
  out["a-cite"] = conversation("a-cite")
    .turn("running", c, null)
    .add(user("核对每条结论引用的源码版本。"), c)
    .add(
      tool("call-c1", "read", "读取 packages/core/src/model.ts", {
        locations: [{ path: "packages/core/src/model.ts", line: 1 }],
      }),
      c + 8_000,
    )
    .add(
      {
        kind: "permission_request",
        requestId: "req-cite-blame",
        toolCallId: "call-c2",
        title: "运行 git blame packages/core/src/model.ts",
        detail: "$ git blame -L 1,40 packages/core/src/model.ts",
        options: CODEX_APPROVAL_OPTIONS,
        status: "pending",
        decision: null,
        decidedAt: null,
      },
      now - MIN,
    )
    .done();

  const r = now - 9 * MIN;
  out["a-review"] = conversation("a-review")
    .turn("running", r, null)
    .add(user("审阅渲染器的订阅清理，看看 StrictMode 下有没有泄漏。"), r)
    .add(think("订阅在 effect 中创建，清理函数里退订；StrictMode 会挂载两次。"), r + 5_000)
    .add(
      tool("call-r1", "search", "搜索 “subscribe(”", {
        output: "src/renderer/store.ts:41\nsrc/renderer/conversation.tsx:88",
      }),
      r + 20_000,
    )
    .add(
      {
        kind: "subagent",
        subagentId: "toolu_sub_cleanup",
        childAgentId: "a-sub2",
        parentToolCallId: "toolu_sub_cleanup",
        title: "检查清理路径",
        role: "explore",
        model: "claude-sonnet-4-6",
        status: "running",
        summary: "正在排查 store.ts 与 conversation.tsx 中的退订调用",
      },
      r + 35_000,
    )
    .add(
      {
        kind: "subagent",
        subagentId: "toolu_sub_tests",
        childAgentId: "a-sub2b",
        parentToolCallId: "toolu_sub_tests",
        title: "审计事件退订测试",
        role: "tester",
        model: "claude-haiku-4-5",
        status: "completed",
        summary: "已复核 4 个订阅用例，确认 StrictMode 双挂载场景缺少断言",
      },
      r + 38_000,
    )
    .add(reply("我看了订阅的创建和清理路径，发现两处在 StrictMode 下会重复订阅。"), r + 120_000)
    .add(
      {
        kind: "question",
        requestId: "req-review-policy",
        questions: [
          {
            id: "policy",
            header: "清理策略",
            prompt: "StrictMode 下的重复订阅要怎么处理？",
            options: [
              {
                label: "(Recommended) 改用 useSyncExternalStore",
                description: "由 React 管理订阅生命周期，天然免疫双挂载",
              },
              { label: "在清理函数中补齐退订", description: "保持现有 effect 结构，只补齐 return unsubscribe()" },
              { label: "先只记录问题", description: "这次不改代码，输出排查清单即可" },
            ],
            multiSelect: false,
            allowOther: true,
            required: true,
          },
          {
            id: "scope",
            header: "验证范围",
            prompt: "本次顺带补哪些回归验证？",
            options: [
              { label: "StrictMode 双挂载单测", description: "验证 mount → unmount → remount 仅保留一条活跃订阅" },
              { label: "切页与拆分布局订阅计数", description: "确认隐藏或关闭标签页后无残留 listener" },
              { label: "弱网重连幂等性", description: "模拟 SSE 断线重连后不重复派发增量" },
            ],
            multiSelect: true,
            allowOther: true,
            required: true,
          },
          {
            id: "notes",
            header: "补充约束",
            prompt: "有没有需要避开的模块或上线节奏约束？",
            description: "可留空；若有冻结目录或特定发布窗口可写在这里。",
            options: [],
            multiSelect: false,
            allowOther: true,
            fieldKind: "text",
            required: false,
          },
        ],
        status: "pending",
        answers: null,
      },
      now - 3 * MIN,
    )
    .done();

  const s = now - 2 * MIN;
  out["a-sub2"] = conversation("a-sub2")
    .turn("running", s, null)
    .add(user("检查清理路径。"), s)
    .add(
      tool("call-s1", "read", "读取 src/renderer/store.ts", {
        locations: [{ path: "src/renderer/store.ts", line: 41 }],
      }),
      s + 6_000,
    )
    .add(
      {
        kind: "permission_request",
        requestId: "req-sub2-vitest",
        toolCallId: "call-s2",
        title: "运行 pnpm vitest run store",
        detail: "$ pnpm vitest run store",
        options: CLAUDE_APPROVAL_OPTIONS,
        status: "answered",
        decision: "allow",
        decidedAt: s + 25_000,
      },
      s + 20_000,
    )
    .add(
      tool("call-s2", "execute", "pnpm vitest run store", { status: "running", output: "RUN  v4.1.11\n" }),
      s + 30_000,
    )
    .add(
      {
        kind: "subagent",
        subagentId: "toolu_sub_strict",
        childAgentId: "a-sub3",
        parentToolCallId: "toolu_sub_strict",
        title: "核对 StrictMode 双挂载",
        role: "reviewer",
        model: "claude-sonnet-4-6",
        status: "completed",
        summary: "确认 Conversation.tsx 第 88 行 effect 清理后未重置监听器引用",
      },
      s + 38_000,
    )
    .done();

  out["a-sub2b"] = conversation("a-sub2b")
    .turn("completed", s - 25_000, s + 12_000)
    .add(user("审计事件退订相关的单元测试覆盖情况，检查是否覆盖 React StrictMode 双挂载。"), s - 25_000)
    .add(think("先扫描现有测试里对 subscribe / unsubscribe 的断言，再确认是否启用了 StrictMode 包裹。"), s - 22_000)
    .add(
      tool("call-s2b-1", "search", "搜索 StrictMode 测试用例", {
        output:
          "src/renderer/store.test.ts:18 — checks single subscribe/unsubscribe\nNo StrictMode mount-remount assertion found",
      }),
      s - 15_000,
    )
    .add(
      reply(
        "已核对 4 个订阅相关测试文件：\n\n1. `store.test.ts` 验证了基础退订，但未覆盖连续挂载两次的场景。\n2. `conversation.test.tsx` 缺少对卸载后剩余 listener 数量的断言。\n\n建议补充 StrictMode 双挂载回归测试，确保卸载后 `listenerCount === 0`。",
      ),
      s + 10_000,
    )
    .done();

  out["a-sub3"] = conversation("a-sub3")
    .turn("completed", s + 10_000, s + 36_000)
    .add(user("核对 StrictMode 下渲染器 effect 的双挂载行为，定位重复订阅点。"), s + 10_000)
    .add(
      tool("call-s3-1", "read", "读取 src/renderer/conversation.tsx", {
        locations: [{ path: "src/renderer/conversation.tsx", line: 88 }],
      }),
      s + 16_000,
    )
    .add(
      reply(
        "`src/renderer/conversation.tsx:88` 的 `useEffect` 在第二次挂载前未清理上一次注册的 `store.subscribe` 句柄，导致回调被触发两次。",
      ),
      s + 34_000,
    )
    .done();

  const f = now - 25 * MIN;
  out["a-test"] = conversation("a-test")
    .turn("failed", f, f + 3 * MIN, "Codex 进程意外退出")
    .add(user("跑一遍组件测试。"), f)
    .add(
      tool("call-t1", "execute", "pnpm --filter @ramulus/workbench-ui test", {
        output: ' ✗ src/composer.test.tsx > keeps the draft\n   Expected: "草稿"\n   Received: ""',
        status: "failed",
        exitCode: 1,
      }),
      f + 60_000,
    )
    .add(
      { kind: "error", code: "transport_lost", message: "Codex 进程意外退出（退出码 1）", retryable: true },
      f + 3 * MIN,
    )
    .done();

  const sc = now - 6 * MIN;
  out["a-scroll"] = conversation("a-scroll")
    .turn("running", sc, null)
    .add(user("验证虚拟列表滚动修复：长对话跳到最新时不应抖动。"), sc)
    .add(
      tool("call-sc1", "execute", "pnpm vitest --run virtual-list", { status: "running", output: "RUN  v4.1.11\n" }),
      sc + 20_000,
    )
    .add(
      {
        kind: "computer_activity",
        sessionId: "cs-fx-1",
        targetLabel: "Ramulus Preview (Virtual Display)",
        appName: "Safari",
        actionCount: 7,
        lastAction: "Clicked virtual-list jump pill · awaiting verification",
        status: "handoff_waiting",
        handoff: {
          handoffId: "h-fx-1",
          agentId: "a-scroll",
          reason: "Please verify login prompt before running visual scroll check",
          kind: "login",
          status: "waiting",
          requestedAt: sc + 25_000,
          resolvedAt: null,
          resolutionNote: null,
        },
        previewAttachmentId: "att-fx-hero",
        recordingAttachmentId: null,
      },
      sc + 25_000,
    )
    .done();

  const u = now - 40 * MIN;
  out["a-linux"] = conversation("a-linux")
    .turn("unknown", u, null, "Host 重启后无法确认这个回合是否完成")
    .add(user("在 Linux 上跑一遍打包冒烟。"), u)
    .add(reply("开始打包：pnpm build:linux…"), u + 30_000)
    .done();

  const p = now - 20 * MIN;
  out["a-composer"] = conversation("a-composer")
    .turn("completed", p, p + 5 * MIN)
    .add(user("整理 composer 状态机。"), p)
    .add(reply("已梳理出 6 个状态与 11 条转换，测试补齐前先暂停目标。"), p + 4 * MIN)
    .add({ kind: "note", text: "目标已暂停 · 可以继续或清除" }, p + 5 * MIN)
    .done();

  // Native fork showcase: inherited history + fork_marker + diverged branch turn
  const fk = now - 130 * MIN;
  out["a-fork"] = conversation("a-fork")
    .turn("completed", fk, fk + 3 * MIN)
    .add(user("把仓库 Wiki 的工作台页面补齐，结论要能指向对应的源码位置。"), fk)
    .add(reply("已梳理 Wiki 工作台三部分结构，并补齐每条结论的源码行号定位。"), fk + 3 * MIN)
    .turn("completed", fk + 4 * MIN, fk + 7 * MIN)
    .add(user("顺便把文档校验跑一遍，并拆分双语链接与滚动测试。"), fk + 4 * MIN)
    .add(reply("lint 报了 1 处断开的锚点链接，已记录待修。"), fk + 7 * MIN)
    .add(
      {
        kind: "fork_marker",
        sourceAgentId: "a-wiki",
        sourceTitle: "完善仓库 Wiki 工作台",
        sourceTurnIndex: 2,
        forkMode: "native",
      },
      fk + 8 * MIN,
    )
    .turn("completed", fk + 9 * MIN, fk + 12 * MIN)
    .add(user("在这条分支里试一下按模块拆成独立卡片页，不放进同一长页。"), fk + 9 * MIN)
    .add(
      reply("好的，已切到分叉思路：将 Wiki 工作台拆为「架构总览」「源码引用」「变更记录」三张独立卡片视图。"),
      fk + 12 * MIN,
    )
    .done();

  // Context-carried fork showcase: unstarted branch with pending editable CarriedContextCard
  const fc = now - 90 * MIN;
  const carryMarkdown = [
    "# 会话上下文快照：完善仓库 Wiki 工作台",
    "",
    "- **来源**：`w-main`（分支 `main`）· Codex · 截至第 2 轮",
    "- **当前目标**：让仓库 Wiki 的每条结论都能追溯到源码版本",
    "- **涉及修改**：`docs/en/wiki/workbench.md`、`packages/core/src/items.ts`",
    "",
    "## 关键进展摘要",
    "1. 第 1 轮已整理 Phase 1 Workbench 范围，确立源码位置分屏定位能力。",
    "2. 第 2 轮完成 `pnpm docs:lint`，定位 1 处失效锚点链接 `#composer-chips` 并指派子 Agent 核对双语链接。",
    "",
    "## 待续事项",
    "- 在独立分支对比不同 Wiki 信息架构方案，不打断源会话中正在进行的源码版本核对。",
  ].join("\n");
  out["a-fork-carry"] = {
    turns: [
      {
        id: "a-fork-carry-t0",
        agentId: "a-fork-carry",
        index: 0,
        status: "completed",
        startedAt: fc,
        endedAt: fc,
        message: null,
      },
    ],
    items: [
      {
        id: "a-fork-carry-i1",
        agentId: "a-fork-carry",
        turnId: "a-fork-carry-t0",
        order: 0,
        createdAt: fc,
        kind: "carried_context",
        reason: "running_source",
        deliveryStatus: "pending",
        injectedTurnId: null,
        bundle: {
          sourceAgentId: "a-wiki",
          sourceTitle: "完善仓库 Wiki 工作台",
          sourceExecutor: "codex",
          sourceModel: "gpt-5-codex",
          sourceWorkspaceId: "w-main",
          sourceWorkspaceName: "主检出",
          sourceBranch: "main",
          upToTurnId: "a-wiki-t2",
          upToTurnIndex: 2,
          turnCount: 2,
          preset: "standard",
          estimatedTokens: 3420,
          truncated: false,
          omittedChars: 0,
          anchoredFromCompaction: true,
          modifiedFiles: ["docs/en/wiki/workbench.md", "packages/core/src/items.ts"],
          referencedFiles: ["docs/en/product/phase-1.md", "packages/workbench-ui/src/workbench/Thread.tsx"],
          previewLines: [
            "第 1 轮已整理 Phase 1 Workbench 范围，确立源码位置分屏定位能力。",
            "第 2 轮完成 pnpm docs:lint，定位 1 处失效锚点链接并指派子 Agent 核对。",
          ],
          markdown: carryMarkdown,
          createdAt: fc,
        },
      },
    ],
  };
  const oldTs = now - 40 * 24 * 60 * MIN;
  out["a-old"] = conversation("a-old")
    .turn("completed", oldTs, oldTs + 5 * MIN)
    .add(user("清理旧版 Run 契约和废弃的命令字段，统一收口到 Turn 与 WorkRun。"), oldTs)
    .add(
      tool("call-old-1", "edit", "更新 packages/core/src/commands.ts", {
        locations: [{ path: "packages/core/src/commands.ts", line: 310 }],
        diffs: [
          {
            path: "packages/core/src/commands.ts",
            oldText: 'cmd("run.legacyStart", { runId: Id })',
            newText: 'cmd("workRun.resume", { runId: Id, revision: z.number().int().positive() })',
          },
        ],
      }),
      oldTs + 2 * MIN,
    )
    .add(reply("已删除旧 `run.legacyStart` 兼容层，所有调用方和单测均已迁移至 `workRun.*` 契约。"), oldTs + 5 * MIN)
    .done();

  const sqTs = now - 28 * 60 * MIN;
  out["a-arch-sqlite"] = conversation("a-arch-sqlite")
    .turn("completed", sqTs, sqTs + 4 * MIN)
    .add(user("排查历史搜索在 SQLite WAL 模式下的锁超时问题，并确保 FTS5 trigram 索引写入前先做密钥脱敏。"), sqTs)
    .add(
      think(
        "checkpointItem 属于高频流式刷盘热路径，不应在每一帧都更新 conv_fts；只在 saveItem 定稿时更新并走脱敏管线。",
      ),
      sqTs + 30_000,
    )
    .add(
      tool("call-sq-1", "read", "读取 apps/host/src/storage/repo.ts", {
        locations: [{ path: "apps/host/src/storage/repo.ts", line: 124 }],
        output: "export function saveItem(db, item) { ... }\nexport function checkpointItem(db, item) { ... }",
      }),
      sqTs + 60_000,
    )
    .add(
      {
        kind: "error",
        code: "SQLITE_BUSY",
        message: "SQLITE_BUSY: database is locked during reindex while checkpointItem was active",
        retryable: true,
      },
      sqTs + 90_000,
    )
    .add(
      reply(
        "定位到根因：`checkpointItem` 高频写入与后台 `reindex` 争用 SQLite 写锁触发 `SQLITE_BUSY`。下一步将 FTS5 写入严格限定在 `saveItem` 定稿事务内，并对后台 `reindex` 增加 50ms 分片让出。",
      ),
      sqTs + 4 * MIN,
    )
    .turn("completed", sqTs + 6 * MIN, sqTs + 11 * MIN)
    .add(
      user("顺便核对一下 `outcome_unknown` receipt 恢复路径和 `packages/core/src/history-query.ts` 多词 AND 解析。"),
      sqTs + 6 * MIN,
    )
    .add(
      tool("call-sq-2", "edit", "编辑 apps/host/src/storage/repo.ts 与 history-query.ts", {
        locations: [
          { path: "apps/host/src/storage/repo.ts", line: 140 },
          { path: "packages/core/src/history-query.ts", line: 410 },
        ],
        diffs: [
          {
            path: "apps/host/src/storage/repo.ts",
            oldText: "if (item.streaming) indexFtsDoc(db, item);",
            newText: "if (!item.streaming && item.status !== 'running') indexRedactedFtsDoc(db, item);",
          },
          {
            path: "packages/core/src/history-query.ts",
            oldText: "return escapeFts5Literal(raw);",
            newText: 'return longTerms.map(escapeFts5Literal).join(" AND ");',
          },
        ],
      }),
      sqTs + 8 * MIN,
    )
    .add(
      reply(
        "已完成改动并通过隔离存储测试：\n\n1. `checkpointItem` 零 FTS5 写入，消除流式写锁争用；\n2. 所有入库文本经 `redact()` 过滤 API Key / Bearer Token / PEM 私钥；\n3. `outcome_unknown` 收据恢复继续沿用原始 `commandId` 幂等重查；\n4. 多词查询与引号短语均已生成安全的 FTS5 `AND` 表达式。",
      ),
      sqTs + 11 * MIN,
    )
    .done();

  const mobTs = now - 6 * 24 * 60 * MIN;
  out["a-arch-mobile"] = conversation("a-arch-mobile")
    .turn("completed", mobTs, mobTs + 6 * MIN)
    .add(
      user("Audit mobile Master-Detail sheet dismiss gestures and ensure 44px touch targets on coarse pointers."),
      mobTs,
    )
    .add(
      tool("call-mob-1", "edit", "Update packages/workbench-ui/src/styles/mobile.css & BottomSheet.tsx", {
        locations: [
          { path: "packages/workbench-ui/src/styles/mobile.css", line: 192 },
          { path: "packages/workbench-ui/src/ui/BottomSheet.tsx", line: 84 },
        ],
        diffs: [
          {
            path: "packages/workbench-ui/src/styles/mobile.css",
            oldText: ".mob-ibtn { width: 32px; height: 32px; }",
            newText: "@media (pointer: coarse) { .mob-ibtn { min-width: 44px; min-height: 44px; } }",
          },
        ],
      }),
      mobTs + 3 * MIN,
    )
    .add(
      reply(
        "Updated coarse-pointer touch targets to `44px` and aligned the sheet swipe-dismiss velocity threshold (`0.55px/ms`). Verified across `390×844` and `820×1180` viewports in light and dark themes.",
      ),
      mobTs + 6 * MIN,
    )
    .done();

  return out;
}

function fixtureNativeSessions(now: number): FixtureNativeSession[] {
  const claudeTs = now - 5 * 60 * MIN;
  const codexTs = now - 3 * 24 * 60 * MIN;
  const piTs = now - 10 * 24 * 60 * MIN;
  return [
    {
      executor: "claude",
      nativeId: "claude-cli-91a4",
      cwd: "~/dev/ramulus",
      workspaceId: "w-main",
      branch: "main",
      model: "claude-sonnet-4-5",
      title: "CLI 排查 SQLite WAL 锁超时与事务重试",
      preview:
        "在本地终端排查 apps/host/src/storage/repo.ts 的 SQLITE_BUSY 锁超时，确认 busy_timeout 与 WAL checkpoint 策略。",
      createdAt: claudeTs - 24 * MIN,
      updatedAt: claudeTs,
      sourceBytes: 184_320,
      modifiedFiles: ["apps/host/src/storage/repo.ts", "apps/host/src/storage/db.ts"],
      flags: ["diff", "tool", "error"],
      turns: [
        {
          turnIndex: 1,
          userText:
            "帮我检查一下 apps/host/src/storage/db.ts 里的 SQLite WAL 模式配置，为什么并发写偶尔触发 SQLITE_BUSY？",
          assistantText:
            "检查了 `apps/host/src/storage/db.ts`，发现连接打开后只设置了 `journal_mode = WAL`，缺少 `busy_timeout = 5000` 和有界 `wal_autocheckpoint`。建议在打开连接时显式配置 PRAGMA 并保持写事务尽量短小。",
          reasoningText: "先检查 WAL pragma 与长事务调用栈，确认是否有异步 await 跨事务持有写锁。",
          tools: [
            {
              toolKind: "read",
              title: "Read apps/host/src/storage/db.ts",
              status: "completed",
              files: ["apps/host/src/storage/db.ts"],
              outputPreview: "db.pragma('journal_mode = WAL');",
            },
          ],
          model: "claude-sonnet-4-5",
          status: "completed",
          timestamp: claudeTs - 22 * MIN,
        },
        {
          turnIndex: 2,
          userText: "顺便核对一下 repo.ts 里 durable command receipt 在网络中断后返回 outcome_unknown 的重试逻辑。",
          assistantText:
            "已核对 `apps/host/src/storage/repo.ts`：receipt 表以 `command_id` 作为主键，重复提交同一 `commandId` 会直接返回已持久化结果，不会重复产生副作用。并发写压测 200 次全部通过，未再出现 `SQLITE_BUSY`。",
          tools: [
            {
              toolKind: "edit",
              title: "Edit apps/host/src/storage/db.ts",
              status: "completed",
              files: ["apps/host/src/storage/db.ts", "apps/host/src/storage/repo.ts"],
              outputPreview: "+ db.pragma('busy_timeout = 5000');",
            },
            {
              toolKind: "execute",
              title: "pnpm --filter @ramulus/host test storage",
              status: "completed",
              files: [],
              outputPreview: "✓ storage/repo.test.ts (18 tests) 142ms",
            },
          ],
          model: "claude-sonnet-4-5",
          status: "completed",
          timestamp: claudeTs,
        },
      ],
    },
    {
      executor: "codex",
      nativeId: "codex-rollout-77f2",
      cwd: "~/dev/ramulus-renderer",
      workspaceId: "w-renderer",
      branch: "rebuild-desktop-renderer",
      model: "gpt-5-codex",
      title: "Virtualizer height cache profiling on 400 turns",
      preview:
        "Profiled @tanstack/react-virtual measurement jitter in Thread.tsx when jumping to mid-conversation search hits.",
      createdAt: codexTs - 50 * MIN,
      updatedAt: codexTs,
      sourceBytes: 18_420_000,
      truncatedLargeFile: true,
      modifiedFiles: [
        "packages/workbench-ui/src/workbench/Thread.tsx",
        "packages/workbench-ui/src/workbench/use-thread-scroll.ts",
      ],
      flags: ["diff", "tool"],
      turns: [
        {
          turnIndex: 1,
          userText: "Profile why scrollToIndex overshoots by ~180px on 400-turn conversations in Thread.tsx.",
          assistantText:
            "Measured the virtualizer row cache: unmeasured markdown code blocks fall back to the 120px estimate until mounted. Calling `scrollToIndex(idx, { align: 'center' })` followed by a second `requestAnimationFrame` alignment pass eliminates the overshoot.",
          tools: [
            {
              toolKind: "search",
              title: "rg scrollToIndex packages/workbench-ui/src/workbench/",
              status: "completed",
              files: ["packages/workbench-ui/src/workbench/Thread.tsx"],
              outputPreview: "Thread.tsx:2068: virtualizer.scrollToIndex(unitIndex)",
            },
          ],
          model: "gpt-5-codex",
          status: "completed",
          timestamp: codexTs - 45 * MIN,
        },
        {
          turnIndex: 2,
          userText: "Make sure useThreadScroll switches to detaching mode so follow-tail never fights a search jump.",
          assistantText:
            "Added an explicit `detachForJump()` hook in `use-thread-scroll.ts` before invoking `scrollToEntry`. Tested jumping to turn #12 and turn #340 with zero scroll tug-of-war.",
          tools: [
            {
              toolKind: "edit",
              title: "Edit packages/workbench-ui/src/workbench/use-thread-scroll.ts",
              status: "completed",
              files: ["packages/workbench-ui/src/workbench/use-thread-scroll.ts"],
              outputPreview: "Updated follow-tail guard for programmatic search jumps.",
            },
          ],
          model: "gpt-5-codex",
          status: "completed",
          timestamp: codexTs - 20 * MIN,
        },
        {
          turnIndex: 3,
          userText: "Verify memory delta stays flat when scrolling rapidly across 400 turns.",
          assistantText:
            "Ran a 60-second scroll sweep in Chromium DevTools: heap stayed within ±4 MiB and frame time remained below 8ms P95.",
          tools: [],
          model: "gpt-5-codex",
          status: "completed",
          timestamp: codexTs,
        },
      ],
    },
    {
      executor: "pi",
      nativeId: "pi-rpc-3c09",
      cwd: "/Users/demo/scratch/tailscale-proxy",
      workspaceId: null,
      branch: "main",
      model: "claude-sonnet-4-5",
      title: "排查 Tailscale DERP 中继握手超时与心跳保活",
      preview: "在临时实验目录定位 DERP 中继握手超时问题，整理出 15s SSE 心跳与重连退避参数。",
      createdAt: piTs - 18 * MIN,
      updatedAt: piTs,
      sourceBytes: 52_480,
      modifiedFiles: ["src/proxy.ts", "src/heartbeat.ts"],
      flags: ["tool"],
      turns: [
        {
          turnIndex: 1,
          userText:
            "帮我看看 /Users/demo/scratch/tailscale-proxy/src/proxy.ts 为什么闲置 60 秒后 SSE 连接会被 DERP 中继切断？",
          assistantText:
            "DERP 中继和部分移动蜂窝 NAT 在 45–60 秒无流量时会回收空闲 TCP 连接。需要在服务端每 15 秒发送一条 `: ping\\n\\n` SSE 注释心跳，并在客户端刷新 `lastActivityAt`。",
          tools: [
            {
              toolKind: "read",
              title: "Read src/proxy.ts",
              status: "completed",
              files: ["src/proxy.ts"],
              outputPreview: "const HEARTBEAT_MS = 90_000;",
            },
          ],
          model: "claude-sonnet-4-5",
          status: "completed",
          timestamp: piTs - 12 * MIN,
        },
        {
          turnIndex: 2,
          userText: "把心跳改到 15s 并加上 ±20% 抖动退避后总结成一份交接笔记。",
          assistantText:
            "已将 `HEARTBEAT_MS` 调整为 `15_000`，重连延迟采用指数退避（150ms 起步、上限 30s、±20% jitter）。该方案可以直接复制到 Ramulus 远端 Host 连接管理中复用。",
          tools: [
            {
              toolKind: "edit",
              title: "Edit src/heartbeat.ts",
              status: "completed",
              files: ["src/heartbeat.ts"],
              outputPreview: "export const HEARTBEAT_MS = 15_000;",
            },
          ],
          model: "claude-sonnet-4-5",
          status: "completed",
          timestamp: piTs,
        },
      ],
    },
  ];
}

// ── files ────────────────────────────────────────────────────────────────────

const README = `---
title: Ramulus Workbench
status: active
phase: 1
---

# Ramulus

Connect external Agents natively, orchestrate them, and manage and use them in one place.

> [!NOTE]
> 合成 Fixture 文件：内容仅用于界面验证。

## Architecture

![Architecture Diagram](./docs/assets/architecture.svg)

\`\`\`ts
import { createHostStore } from "@ramulus/client";

export function connectWorkbench(baseUrl: string) {
  return createHostStore({ baseUrl });
}
\`\`\`

## Packages

| Package | Responsibility | Layer |
| --- | --- | --- |
| \`packages/core\` | Contracts and pure rules | Domain |
| \`packages/client\` | Typed HTTP/SSE & projections | SDK |
| \`packages/workbench-ui\` | Shared React Workbench | UI |

## Checklist

- [x] Native Agent integration
- [x] File renderers & live editor
- [ ] Phase 2 mobile shell
`;

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 220" width="480" height="220">
  <rect width="480" height="220" rx="22" fill="#eef1eb"/>
  <rect x="28" y="64" width="120" height="92" rx="16" fill="#fcfcf9" stroke="#2f6b55" stroke-width="2"/>
  <text x="88" y="106" text-anchor="middle" font-family="system-ui, sans-serif" font-size="14" font-weight="600" fill="#242a26">Workbench</text>
  <text x="88" y="128" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11" fill="#646d66">React + CM6</text>
  <rect x="180" y="64" width="120" height="92" rx="16" fill="#fcfcf9" stroke="#2f6b55" stroke-width="2"/>
  <text x="240" y="106" text-anchor="middle" font-family="system-ui, sans-serif" font-size="14" font-weight="600" fill="#242a26">Client SDK</text>
  <text x="240" y="128" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11" fill="#646d66">HTTP / SSE</text>
  <rect x="332" y="64" width="120" height="92" rx="16" fill="#2f6b55"/>
  <text x="392" y="106" text-anchor="middle" font-family="system-ui, sans-serif" font-size="14" font-weight="600" fill="#ffffff">Host</text>
  <text x="392" y="128" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11" fill="#e4efe8">SQLite + FS</text>
  <path d="M148 110 H176 M300 110 H328" stroke="#2f6b55" stroke-width="2.5" stroke-linecap="round"/>
</svg>
`;

const SAMPLE_CSV = `Package,Language,Files,Lines,Status
packages/core,TypeScript,18,2410,Stable
packages/client,TypeScript,14,3120,Stable
packages/workbench-ui,TSX,62,14890,Active
apps/host,TypeScript,29,7640,Stable
apps/desktop,TypeScript,12,2980,Active
apps/web,TSX,6,420,Stable
`;

const SAMPLE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Ramulus Preview Card</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; background: #fcfcf9; color: #242a26; }
    .card { max-width: 520px; margin: 0 auto; padding: 24px; border-radius: 22px; background: #fff; border: 1px solid #dce2db; }
    .pill { display: inline-block; padding: 4px 12px; border-radius: 999px; background: #e4efe8; color: #2f6b55; font-size: 12px; font-weight: 600; }
    h1 { margin: 12px 0 8px; font-size: 20px; }
    p { margin: 0; line-height: 1.65; color: #646d66; }
  </style>
</head>
<body>
  <article class="card">
    <span class="pill">Sandboxed Preview</span>
    <h1>HTML Live Surface</h1>
    <p>This card renders safely inside a zero-script sandbox while letting you edit HTML &amp; CSS live.</p>
  </article>
</body>
</html>
`;

const MODEL_TS = `// Synthetic fixture copy for UI verification.
export const AgentState = [
  "running",
  "idle",
  "pending",
  "waiting",
  "paused",
  "interrupted",
  "failed",
  "done",
  "unknown",
] as const;

export interface AgentSummary {
  id: string;
  state: (typeof AgentState)[number];
  attention: string | null;
}

export function canArchive(agent: AgentSummary): boolean {
  const active = agent.state === "running" || agent.state === "pending" || agent.state === "waiting";
  const openRequest = agent.attention === "approval" || agent.attention === "question";
  return !active && !openRequest;
}
`;

const PACKAGE_JSON = `{
  "name": "ramulus",
  "private": true,
  "type": "module",
  "workspaces": ["apps/*", "packages/*"],
  "scripts": {
    "dev": "turbo run dev",
    "test": "vitest run",
    "typecheck": "turbo run typecheck",
    "check": "biome check ."
  },
  "engines": {
    "node": "24.22.2"
  }
}
`;

function file(path: string, text: string | null, size?: number): FixtureFile {
  return { path, text, size: size ?? (text === null ? 0 : new TextEncoder().encode(text).length) };
}

function defaultFiles(name: string): FixtureFile[] {
  return [
    file("README.md", README.replace("# Ramulus", `# ${name}`)),
    file("AGENTS.md", "# Working here\n\nRead ARCHITECTURE.md and DESIGN.md first.\n\n（合成 Fixture 文件）\n"),
    file("package.json", PACKAGE_JSON),
    file("data/metrics.csv", SAMPLE_CSV),
    file("docs/assets/architecture.svg", SAMPLE_SVG),
    file("docs/assets/preview-card.html", SAMPLE_HTML),
    file(
      "docs/en/product/phase-1.md",
      "# Phase 1\n\nPhase 1 delivers three things:\n\n1. Native Agent integration\n2. A working Workbench\n3. The full UI framework\n",
    ),
    file("docs/en/wiki/workbench.md", "# Workbench\n\nSource: packages/core/src/items.ts @ 9d4f894\n"),
    file("docs/assets/screenshot.png", null, 182_340),
    file("packages/core/src/model.ts", MODEL_TS),
    file("logs/host-trace.log", null, 4_800_000),
  ];
}

export function minimalFiles(name: string): FixtureFile[] {
  return [file("README.md", `# ${name}\n\n（合成 Fixture 工作区）\n`)];
}

const digest = (tag: string) => `sha256:${tag.padEnd(64, "0").slice(0, 64)}`;

function fixtureLibrary(now: number): LibraryEntry[] {
  return [
    {
      id: "lib-instr-1",
      revision: 1,
      resource: {
        kind: "instruction",
        name: "Visual craft guardrails",
        order: 10,
        text: "Preserve Ramulus's concentric radius geometry, warm palettes, and 4-tier responsive layout across every view.",
      },
      targets: [
        { workspaceId: "w-main", executor: "codex" },
        { workspaceId: "w-main", executor: "claude" },
      ],
      createdAt: now - 5 * 24 * 60 * MIN,
    },
    {
      id: "lib-skill-1",
      revision: 2,
      resource: {
        kind: "skill",
        name: "release-checklist",
        description: "Verify bilingual docs, typecheck, and 3-viewport UI snapshots before tagging a release.",
        text: "# Release Checklist\n\n1. Run `pnpm typecheck` and `pnpm check`.\n2. Verify desktop (1440×900), tablet (820×1180), and phone (390×844) in Light & Dark themes.\n3. Confirm `docs/en` and `docs/zh-CN` stay synchronized.",
        references: {
          "viewports.md":
            "# Viewport Matrix\n\n- Desktop wide: 1440 × 900\n- Tablet sheet: 820 × 1180\n- Phone mobile: 390 × 844\n",
        },
        version: "2.0.0",
        digest: digest("a1b2c3d4e5f60123"),
        source: "library",
      },
      targets: [
        { workspaceId: "w-main", executor: "codex" },
        { workspaceId: "w-main", executor: "claude" },
      ],
      createdAt: now - 4 * 24 * 60 * MIN,
    },
    {
      id: "lib-profile-1",
      revision: 1,
      resource: {
        kind: "profile",
        name: "release-checker",
        description:
          "Self-contained verification role that audits diffs, tests, and cross-viewport visual regressions.",
        text: "# Release Checker\n\nInspect uncommitted changes and worktree conflict checks before approving a release gate. Submit a structured report via `ramulus agent report`.",
        access: "read-only",
        nativeSubagentEligible: true,
        references: {
          "severity.md":
            "# Severity Rubric\n\n- `blocker`: broken build, security bypass, or data loss\n- `warn`: responsive clipping or missing i18n parity\n",
        },
        bundledSkills: [
          {
            kind: "skill",
            name: "diff-audit",
            description: "Inspect sibling worktree diffs cleanly without touching working trees.",
            text: "Use `ramulus worktree diff` and `ramulus worktree check-conflicts` before reporting.",
            source: "bundled",
          },
        ],
        version: "1.0.0",
        digest: digest("b2c3d4e5f6012345"),
      },
      targets: [{ workspaceId: "w-main", executor: "codex" }],
      createdAt: now - 3 * 24 * 60 * MIN,
    },
    {
      id: "lib-suite-1",
      revision: 1,
      resource: {
        kind: "suite",
        name: "parallel-fanout",
        description:
          "Divide-and-conquer parallel delivery suite composing coordinator, researcher, builder, writer, and reviewer profiles.",
        text: "# Parallel Fan-Out Suite\n\nSplits independent work across isolated Git worktrees or parallel deliverables, verifies zero merge conflicts, and gates final merge on reviewer sign-off.",
        orchestration: {
          schemaVersion: 1,
          mode: "worktree-fanout",
          entryProfile: "coordinator",
          worktreePolicy: "parallel-writes-require-worktree",
          delegationRules: [
            {
              fromProfile: "coordinator",
              toProfiles: ["worker", "reviewer", "researcher"],
              allowedScopes: ["same-workspace", "sibling-worktree", "cross-host"],
              defaultGate: "auto",
              requireExplicitReport: true,
            },
          ],
          acceptanceGates: [
            {
              id: "reviewer-signoff",
              description: "Reviewer profile confirms clean diff and passing tests",
              requiredProfile: "reviewer",
              requiredReportStatus: "done",
              humanApprovalRequired: false,
            },
            {
              id: "human-merge-gate",
              description: "Operator approves final cross-host smoke check",
              requiredReportStatus: "done",
              humanApprovalRequired: true,
            },
          ],
        },
        profiles: [
          {
            kind: "profile",
            name: "coordinator",
            description: "Decomposes work into sibling worktrees and reviews structured reports.",
            text: "# Coordinator\n\nUse `ramulus assignment apply` to schedule worktree tasks and verify reports.",
            access: "workspace",
            nativeSubagentEligible: false,
          },
          {
            kind: "profile",
            name: "worker",
            description: "Executes focused changes inside an assigned worktree and reports findings.",
            text: "# Worker\n\nImplement the scoped task cleanly and call `ramulus agent report` upon completion.",
            access: "workspace",
            nativeSubagentEligible: true,
          },
          {
            kind: "profile",
            name: "reviewer",
            description: "Audits diffs, tests, and merge readiness without modifying files.",
            text: "# Reviewer\n\nVerify invariants and submit severity-ranked findings.",
            access: "read-only",
            nativeSubagentEligible: true,
          },
        ],
        sharedSkills: [
          {
            kind: "skill",
            name: "ramulus-worktree",
            description: "Safe sibling Git worktree operations and conflict previews.",
            text: "Prefer `ramulus worktree create` and `ramulus worktree check-conflicts`.",
            source: "bundled",
          },
        ],
        templates: {
          "AGENTS.md":
            "# Project Agent Guide (Read-only Starter Template)\n\n- Keep edits scoped to your assigned worktree.\n- Run package typecheck and tests before submitting `ramulus agent report`.\n",
        },
        version: "1.0.0",
        digest: digest("c3d4e5f601234567"),
      },
      targets: [{ workspaceId: "w-main", executor: "codex" }],
      createdAt: now - 3 * 24 * 60 * MIN,
    },
    {
      id: "lib-composio",
      revision: 1,
      origin: {
        kind: "market",
        registry: "featured",
        packageId: "featured:composio",
        url: "https://composio.dev",
      },
      resource: {
        kind: "mcp",
        name: "composio",
        server: {
          transport: "http",
          url: "https://connect.composio.dev/mcp",
          bearerTokenEnv: null,
          oauth: { mode: "auto", scopes: ["openid", "profile", "email", "offline_access"] },
        },
      },
      targets: [
        { workspaceId: null, executor: "codex" },
        { workspaceId: null, executor: "claude" },
      ],
      createdAt: now - 3 * 24 * 60 * MIN,
    },
    {
      id: "lib-mcp-context7",
      revision: 1,
      origin: {
        kind: "market",
        registry: "featured",
        packageId: "featured:context7",
        url: "https://context7.com",
      },
      resource: {
        kind: "mcp",
        name: "context7",
        server: {
          transport: "http",
          url: "https://mcp.context7.com/mcp",
          bearerTokenEnv: null,
        },
      },
      targets: [
        { workspaceId: "w-main", executor: "codex" },
        { workspaceId: "w-main", executor: "claude" },
      ],
      createdAt: now - 2 * 24 * 60 * MIN,
    },
    {
      id: "lib-mcp-playwright",
      revision: 1,
      origin: {
        kind: "market",
        registry: "featured",
        packageId: "featured:playwright",
        url: "https://github.com/microsoft/playwright-mcp",
      },
      resource: {
        kind: "mcp",
        name: "playwright",
        server: {
          transport: "stdio",
          command: "npx",
          args: ["-y", "@playwright/mcp@latest"],
          env: [],
        },
      },
      targets: [{ workspaceId: "w-main", executor: "codex" }],
      createdAt: now - 1 * 24 * 60 * MIN,
    },
  ];
}

function fixtureBuiltinSkills(): SkillPackage[] {
  return [
    {
      kind: "skill",
      name: "ramulus-core",
      source: "builtin",
      version: "1.0.0",
      digest: digest("9a41e2f8c0120001"),
      description: "Core Ramulus CLI grammar, context introspection, and durable receipt recovery.",
      domain: "core",
      entryMarkdown:
        "# Ramulus Core\n\nUse `ramulus context --json` to inspect your workspace, branch, and access scope before acting.",
      references: {
        "cli-grammar.md":
          "# CLI Grammar\n\nEvery command supports `--json`, `--help`, and deterministic exit codes `0–6`.",
      },
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-orchestration",
      source: "builtin",
      version: "1.0.0",
      digest: digest("5c83b1d07a440002"),
      description: "Recursive delegation, DAG batch apply, structured reports, cross-agent Q&A, and graph queries.",
      domain: "orchestration",
      entryMarkdown:
        "# Orchestration\n\nDelegate scoped work with `ramulus agent delegate` or `ramulus assignment apply`, then block efficiently via `ramulus agent wait`.",
      references: {
        "dag-schema.md":
          "# DAG Batch Schema\n\nProvide `nodes[]` with `key`, `title`, `prompt`, `dependsOnKeys`, and target workspace.",
      },
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-worktree",
      source: "builtin",
      version: "1.0.0",
      digest: digest("3e10a7f94b210003"),
      description: "Create, inspect, conflict-check, sync, merge, and reconcile sibling Git worktrees safely.",
      domain: "worktree",
      entryMarkdown:
        "# Git Worktree Engine\n\nAlways preview merge safety with `ramulus worktree check-conflicts` (zero-side-effect `git merge-tree --write-tree`) before merging.",
      references: {
        "recovery.md":
          "# Destination Fence Recovery\n\nIf a worktree op is `unknown`, run `ramulus worktree reconcile` before retrying.",
      },
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-help",
      source: "builtin",
      version: "1.0.0",
      digest: digest("8f22c9a15d030004"),
      description: "On-demand L0–L3 CLI help, schema introspection, and topic guides.",
      domain: "help",
      entryMarkdown:
        "# Help & Introspection\n\nUse `ramulus help <topic>`, `ramulus commands --json`, or `ramulus schema <command>` instead of guessing flags.",
      references: {},
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-spec",
      source: "builtin",
      version: "1.0.0",
      digest: digest("6b29a8f14c070006"),
      description: "Inspect, draft, revise under Planning Boundary, validate, and track Ramulus Specs and Changes.",
      domain: "spec",
      entryMarkdown:
        "# Ramulus Spec Workflow\n\nHonor the Planning Boundary during inline review and use `ramulus spec` CLI commands.",
      references: {
        "review-protocol.md":
          "# Inline Review & Planning Boundary Protocol\n\nNever modify production code during Spec review.",
      },
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-computer",
      source: "builtin",
      version: "1.0.0",
      digest: digest("2a55e7f30b050008"),
      description:
        "Cross-platform GUI automation: virtual displays, background-first AX inspection, batched actions, QuickJS scripts, waits, human handoff, and MP4 recording.",
      domain: "computer",
      entryMarkdown:
        "# Ramulus Computer\n\nOperate desktop targets safely through `ramulus computer --json` under Host authorization.",
      references: {
        "workflows.md":
          "# Workflows\n\nStart with AX inspection (`--screenshot none`), batch steps, and capture evidence on demand.",
      },
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-browser",
      source: "builtin",
      version: "1.0.0",
      digest: digest("2a55e7f30b050018"),
      description:
        "Drive and inspect Host-managed Browser sessions: dev-server discovery, DOM/AX snapshots with incremental diffs, clicks/fills, JS eval, console/network logs, viewport overrides, screenshots, waits, and human handoff.",
      domain: "browser",
      entryMarkdown:
        "# Ramulus Browser\n\nInspect and automate Host-managed web previews through `ramulus browser --json`.",
      references: {
        "workflows.md":
          "# Workflows\n\nDiscover dev servers, open or reuse a named session, snapshot interactive refs (`@e1`), act, and check console/network logs.",
      },
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-history",
      source: "builtin",
      version: "1.0.0",
      digest: digest("1e94c2a87f040009"),
      description:
        "Search past Ramulus and native Agent conversations, inspect prior decisions, and export read-only session transcripts.",
      domain: "core",
      entryMarkdown:
        '# Ramulus History Search\n\nUse `ramulus history search "<query>" --json` to recall prior decisions and file history before re-investigating.',
      references: {},
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-library",
      source: "builtin",
      version: "1.0.0",
      digest: digest("5f13b9c42e030010"),
      description:
        "Inspect, validate, export, and import self-contained Skills, Profiles, Suites, and Workspace Library entries.",
      domain: "library",
      entryMarkdown:
        "# Ramulus Library, Skills, Profiles & Suites\n\nAuthor, validate, export, and import portable self-contained packages under Host authorization.",
      references: {
        "packaging-guide.md": "# Packaging Guide\n\nValidate every portable directory with `ramulus library validate`.",
      },
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-pet-main",
      source: "builtin",
      version: "2.0.0",
      digest: digest("7a28d4f16c020011"),
      description:
        "Main Pet session discipline: dual-plane publish, progress/answer, Workers, Matters, and Delegation.",
      domain: "pet",
      entryMarkdown:
        "# Ramulus Pet Main\n\nWrite to the public stream strictly via `ramulus pet publish` and spawn Workers or Delegations for long work.",
      references: {},
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-pet-worker",
      source: "builtin",
      version: "2.0.0",
      digest: digest("7a28d4f16c020012"),
      description: "Pet background Worker execution inside isolated scratch directories.",
      domain: "pet",
      entryMarkdown:
        "# Ramulus Pet Worker\n\nWork inside your assigned scratch directory and report results via `ramulus pet worker report`.",
      references: {},
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-pet-delegate",
      source: "builtin",
      version: "2.0.0",
      digest: digest("7a28d4f16c020013"),
      description: "Cross-Pet delegation task execution and structured report delivery.",
      domain: "pet",
      entryMarkdown:
        "# Ramulus Pet Delegate\n\nExecute delegated tasks inside your delegation workspace and submit final output via `ramulus pet delegate report`.",
      references: {},
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-plans",
      source: "builtin",
      version: "1.0.0",
      digest: digest("8c47e1b29d010012"),
      description: "Create, inspect, trigger, and audit recurring schedules and execution policies.",
      domain: "plans",
      entryMarkdown:
        "# Ramulus Plans & Schedules\n\nManage recurring automations via `ramulus schedule` commands under Host authorization.",
      references: {},
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-genui",
      source: "builtin",
      version: "1.0.0",
      digest: digest("4e81b6d20f050014"),
      description:
        "Express answers visually with interactive, native Ramulus-themed inline HTML surfaces for charts, diagrams, comparisons, reports, timelines, and mini-tools.",
      domain: "genui",
      entryMarkdown:
        "# Ramulus GenUI (`ramulus-genui`)\n\nPublish interactive inline surfaces via `ramulus genui publish` (or built-in `create_genui`) and embed the returned `::genui{...}` directive.",
      references: {
        "design-system.md":
          "# Design System & Native Kit\n\nReuse Ramulus semantic CSS tokens and `.rm-card` primitives.",
        "libs-and-bridge.md":
          "# Offline Libraries & Native Bridge\n\nDeclare offline `chart` or `react` libs explicitly.",
      },
      readOnly: true,
    },
    {
      kind: "skill",
      name: "ramulus-workspace-ops",
      source: "builtin",
      version: "1.0.0",
      digest: digest("9d62f5a38e000013"),
      description: "Inspect registered workspaces, git status/diffs, and Host-managed interactive terminals.",
      domain: "workspace-ops",
      entryMarkdown:
        "# Ramulus Workspace Operations\n\nInspect workspace health and managed terminal output with `ramulus workspace` and `ramulus terminal`.",
      references: {},
      readOnly: true,
    },
  ];
}

function fixtureOrchestration(
  now: number,
): Pick<FixtureState, "assignments" | "reports" | "crossQuestions" | "worktreeOps" | "peerHosts" | "capacity"> {
  const t = now - 16 * MIN;
  const epoch = "epoch-fixture";
  const ref = (agentId: string, workspaceId: string, hostId = "local") => ({
    hostId,
    dataEpoch: epoch,
    agentId,
    workspaceId,
  });
  const wikiRef = ref("a-wiki", "w-main");
  return {
    assignments: [
      {
        id: "asgn-cite",
        coordinationId: "coord-wiki",
        suiteName: "parallel-fanout",
        suiteDigest: digest("c3d4e5f601234567"),
        rootAgent: wikiRef,
        parentAssignmentId: null,
        fromAgent: wikiRef,
        toAgent: ref("a-cite", "w-main"),
        targetHostId: "local",
        targetWorkspaceId: "w-main",
        scope: "same-workspace",
        depth: 1,
        title: "源码引用校验",
        profile: "reviewer",
        executor: "codex",
        model: "gpt-5-codex",
        effort: "medium",
        dependsOn: [],
        gate: "auto",
        context: {
          objective: "核对 Wiki 中全部源码路径与版本号，标注失效引用。",
          background: "第一期 Wiki 工作台页面需要与最新源码保持一致。",
          decisions: [],
          constraints: ["仅读取与校验，不修改源码文件"],
          acceptanceCriteria: ["列出全部失效引用并给出修复建议"],
          refs: [{ kind: "file", workspaceId: "w-main", path: "docs/en/wiki/workbench.md" }],
        },
        status: "blocked",
        runId: null,
        latestReportId: null,
        hasExplicitReport: false,
        dispatchCommandId: "c-fx-asgn-cite",
        reason: "等待审批 git blame 命令",
        createdAt: t,
        updatedAt: now - 1 * MIN,
        completedAt: null,
      },
      {
        id: "asgn-zh",
        coordinationId: "coord-wiki",
        suiteName: "parallel-fanout",
        suiteDigest: digest("c3d4e5f601234567"),
        rootAgent: wikiRef,
        parentAssignmentId: null,
        fromAgent: wikiRef,
        toAgent: ref("a-zh", "w-main"),
        targetHostId: "local",
        targetWorkspaceId: "w-main",
        scope: "same-workspace",
        depth: 1,
        title: "双语链接对齐",
        profile: "worker",
        executor: "codex",
        model: "gpt-5-codex",
        effort: "medium",
        dependsOn: [],
        gate: "auto",
        context: {
          objective: "对齐 docs/en 与 docs/zh-CN 互链并修复失效锚点。",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: ["中英文文档文件名和锚点 100% 对齐"],
          refs: [{ kind: "file", workspaceId: "w-main", path: "docs/en/product/phase-1.md" }],
        },
        status: "completed",
        runId: null,
        latestReportId: "rep-zh-1",
        hasExplicitReport: true,
        dispatchCommandId: "c-fx-asgn-zh",
        reason: null,
        createdAt: t,
        updatedAt: now - 6 * MIN,
        completedAt: now - 6 * MIN,
      },
      {
        id: "asgn-scroll",
        coordinationId: "coord-wiki",
        suiteName: "parallel-fanout",
        suiteDigest: digest("c3d4e5f601234567"),
        rootAgent: wikiRef,
        parentAssignmentId: null,
        fromAgent: wikiRef,
        toAgent: ref("a-scroll", "w-renderer"),
        targetHostId: "local",
        targetWorkspaceId: "w-renderer",
        scope: "sibling-worktree",
        depth: 1,
        title: "验证虚拟列表滚动修复",
        profile: "worker",
        executor: "codex",
        model: "gpt-5-codex",
        effort: "medium",
        dependsOn: ["asgn-zh"],
        gate: "auto",
        context: {
          objective: "在 rebuild-desktop-renderer 工作树运行虚拟列表滚动稳定性验证。",
          background: "",
          decisions: [],
          constraints: ["在隔离兄弟 Worktree 中验证，不影响主检出"],
          acceptanceCriteria: ["vitest virtual-list 全部通过"],
          refs: [{ kind: "report", assignmentId: "asgn-zh", reportId: "rep-zh-1" }],
        },
        status: "running",
        runId: null,
        latestReportId: null,
        hasExplicitReport: false,
        dispatchCommandId: "c-fx-asgn-scroll",
        reason: null,
        createdAt: t + 2 * MIN,
        updatedAt: now - 30_000,
        completedAt: null,
      },
      {
        id: "asgn-linux",
        coordinationId: "coord-wiki",
        suiteName: "parallel-fanout",
        suiteDigest: digest("c3d4e5f601234567"),
        rootAgent: wikiRef,
        parentAssignmentId: null,
        fromAgent: wikiRef,
        toAgent: ref("a-linux", "w-linux", "ci-linux"),
        targetHostId: "ci-linux",
        targetWorkspaceId: "w-linux",
        scope: "cross-host",
        depth: 2,
        title: "Linux 打包冒烟",
        profile: "reviewer",
        executor: "codex",
        model: "gpt-5-codex",
        effort: "medium",
        dependsOn: ["asgn-scroll"],
        gate: "human",
        context: {
          objective: "在 ci-linux 远端 Host 上运行纯 Node 测试与打包冒烟检查。",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: ["Linux ARM64 冒烟全部通过"],
          refs: [],
        },
        status: "pending_gate",
        runId: null,
        latestReportId: null,
        hasExplicitReport: false,
        dispatchCommandId: "c-fx-asgn-linux",
        reason: "等待人工审批跨机门控",
        createdAt: t + 3 * MIN,
        updatedAt: now - 35 * MIN,
        completedAt: null,
      },
    ],
    reports: [
      {
        id: "rep-zh-1",
        agentId: "a-zh",
        assignmentId: "asgn-zh",
        coordinationId: "coord-wiki",
        turnId: "a-zh-t1",
        status: "done",
        summary: "已核对中英文文档交叉链接，修复 2 处失效锚点并对齐目录命名。",
        findings: [
          {
            severity: "warn",
            title: "旧版 anchor #composer-chips 已改名",
            detail: "docs/en/wiki/workbench.md:12 已同步指向 #composer。",
            location: "docs/en/wiki/workbench.md:12",
          },
          {
            severity: "info",
            title: "双语文档文件名 100% 一致",
            detail: "docs/en 与 docs/zh-CN 下共 18 对文档均通过互链校验。",
            location: "docs/en/product/phase-1.md:1",
          },
        ],
        artifacts: [
          { kind: "file", label: "docs/en/wiki/workbench.md", ref: "docs/en/wiki/workbench.md" },
          { kind: "branch", label: "rebuild-desktop-renderer", ref: "w-renderer" },
        ],
        nextAction: "等待源码引用校验与虚拟列表测试完成后合并 Worktree。",
        createdAt: now - 6 * MIN,
      },
    ],
    crossQuestions: [
      {
        id: "cq-cite-1",
        coordinationId: "coord-wiki",
        assignmentId: "asgn-cite",
        fromAgent: ref("a-cite", "w-main"),
        toAgent: wikiRef,
        question: "packages/legacy-run 已移除，3 条历史 Wiki 引用是保留历史版本标记还是直接替换为 packages/core？",
        options: ["替换为 packages/core", "保留并标注已删除"],
        blocking: true,
        status: "open",
        reply: null,
        repliedBy: null,
        createdAt: now - 5 * MIN,
        answeredAt: null,
      },
    ],
    worktreeOps: [
      {
        id: "wtop-check-1",
        commandId: "c-fx-wtop-1",
        kind: "create",
        repoKey: "7a4f2c901b8d3e11",
        gitCommonDir: "~/dev/ramulus/.git",
        sourceWorkspaceId: "w-main",
        targetPath: "~/dev/ramulus-renderer",
        branch: "rebuild-desktop-renderer",
        status: "completed",
        workspaceId: "w-renderer",
        projectId: "p-ramulus",
        error: null,
        createdAt: now - 8 * MIN,
        updatedAt: now - 8 * MIN,
      },
    ],
    peerHosts: [
      {
        alias: "ci-linux",
        hostId: "ci-linux",
        dataEpoch: "epoch-linux",
        name: "Linux ARM64 Tablet",
        enabled: true,
        connection: "reconnecting",
        activeRoute: "tailscale",
        paths: ["tailscale", "relay"],
        capabilities: ["read", "operate", "dispatch"],
        scope: "selected_workspaces",
        allowedWorkspaceIds: ["w-linux"],
        expiresAt: now + 30 * 24 * 60 * MIN,
        capacity: null,
        error: "ci-linux 离线 · 已保留上次看到的内容",
      },
      {
        alias: "studio-lab",
        hostId: "mac-studio",
        dataEpoch: "epoch-studio",
        name: "Mac Studio LAN",
        enabled: true,
        connection: "live",
        activeRoute: "lan",
        paths: ["lan", "tailscale"],
        capabilities: ["read", "operate", "computer", "dispatch"],
        scope: "all_workspaces",
        allowedWorkspaceIds: [],
        expiresAt: now + 30 * 24 * 60 * MIN,
        capacity: {
          hostId: "mac-studio",
          observedAt: now - 20_000,
          slots: { hostUsed: 2, hostLimit: null, queueUsed: 0, queueLimit: null },
          executors: [
            { id: "codex", status: "ready", used: 1, limit: null, modelsCount: 2 },
            { id: "claude", status: "ready", used: 1, limit: null, modelsCount: 2 },
          ],
          platform: { os: "darwin", arch: "arm64", tags: ["lan", "apple-silicon"] },
        },
        error: null,
      },
    ],
    capacity: {
      hostId: "local",
      observedAt: now,
      slots: { hostUsed: 3, hostLimit: null, queueUsed: 0, queueLimit: null },
      executors: [
        { id: "codex", status: "ready", used: 2, limit: null, modelsCount: 2 },
        { id: "claude", status: "ready", used: 1, limit: null, modelsCount: 2 },
      ],
      platform: { os: "darwin", arch: "arm64", tags: ["local", "apple-silicon"] },
    },
  };
}

// ── assembly ─────────────────────────────────────────────────────────────────

export function createFixtureState(now: number = Date.now()): FixtureState {
  const wm = workModel(now);
  const list = agents(now);
  const files: Record<string, FixtureFile[]> = {};
  for (const w of wm.workspaces)
    files[w.id] = w.id === "w-main" || w.id === "w-renderer" ? defaultFiles(w.name) : minimalFiles(w.name);
  const petDefaults = createDefaultHostPetDefaults("local", now - 20 * MIN);
  const primaryPet = createDefaultPetInstanceConfig({
    petId: "pet-ramulus",
    hostId: "local",
    dataEpoch: "epoch-fixture",
    workspacePath: "~/.ramulus/pets/ramulus",
    slug: "ramulus",
    isPrimary: true,
    pinned: true,
    configured: true,
    now: now - 20 * MIN,
  });
  primaryPet.nativeSessionState = "live";
  primaryPet.workspaceRevision = "rev-9a3f2b1c";
  primaryPet.workspaceGrants = [
    {
      scopeKind: "workspace",
      scopeId: "w-main",
      access: "workspace",
      grantedAt: now - 40 * MIN,
      grantedBy: "local-operator",
    },
    {
      scopeKind: "workspace",
      scopeId: "w-renderer",
      access: "read-only",
      grantedAt: now - 30 * MIN,
      grantedBy: "local-operator",
    },
  ];
  primaryPet.libraryBindings = [{ entryId: "lib-skill-1", mode: "enable", pinnedRevision: null }];

  const owlPet = createDefaultPetInstanceConfig({
    petId: "pet-owl",
    hostId: "local",
    dataEpoch: "epoch-fixture",
    workspacePath: "~/Notes/OwlReviewer",
    slug: "owl-reviewer",
    isPrimary: false,
    configured: true,
    isCustomDirectory: true,
    now: now - 60 * MIN,
  });
  owlPet.appearance = {
    speciesId: "owl",
    colorwayId: "pinecone",
    accessoryId: "glasses",
    customCoatColor: null,
    customImage: null,
    customImageKind: null,
  };
  owlPet.persona = {
    name: "Owl · 代码审阅",
    tone: "冷静严谨的架构与文档审阅搭档",
    greeting: "我是 Owl，专注 Diff 审计、Spec 对齐与风险排查。",
    rules: ["只读审阅为主，修改代码前必须先给出补丁摘要", "保持中英文文档双向同步"],
  };
  owlPet.mainExec = { mode: "override", executor: "claude", model: "claude-sonnet-4-5", effort: "high" };
  owlPet.workspaceRevision = "rev-4d8e1a22";

  const otterPet = createDefaultPetInstanceConfig({
    petId: "pet-otter",
    hostId: "local",
    dataEpoch: "epoch-fixture",
    workspacePath: "~/.ramulus/pets/otter-duty",
    slug: "otter-duty",
    isPrimary: false,
    configured: true,
    now: now - 90 * MIN,
  });
  otterPet.appearance = {
    speciesId: "otter",
    colorwayId: "river",
    accessoryId: "headphones",
    customCoatColor: null,
    customImage: null,
    customImageKind: null,
  };
  otterPet.persona = {
    name: "Otter · 值守官",
    tone: "敏锐的值守响应伙伴，擅长 CI 与 Webhook 告警分诊",
    greeting: "值守通道已就绪，收到告警会第一时间归纳重点。",
    rules: ["外部 Webhook 默认使用只读分诊权限", "安静时段仅高优告警打断"],
  };
  otterPet.paceOverride = "urgent";
  otterPet.nativeSessionState = "live";
  otterPet.workspaceRevision = "rev-7b11c009";

  const petData = fixturePetEcosystem(now, primaryPet, owlPet, otterPet);
  const orch = fixtureOrchestration(now);
  const vDisplayTarget: ComputerTarget = {
    id: "display:901",
    kind: "virtual_display",
    label: "Ramulus Agent Display",
    detail: "1440×900 · Isolated Virtual Display",
    appName: "Ramulus Display",
    pid: null,
    windowId: null,
    displayId: 901,
    bounds: { x: 2000, y: 0, width: 1440, height: 900 },
    spaceId: null,
    onCurrentSpace: false,
    backgroundCapable: true,
    geometryEpoch: 1,
  };
  const windowTarget: ComputerTarget = {
    id: "win:101",
    kind: "window",
    label: "Ramulus Preview — localhost:5173",
    detail: "Safari · Window #101",
    appName: "Safari",
    pid: 4210,
    windowId: 101,
    displayId: 1,
    bounds: { x: 80, y: 80, width: 1280, height: 800 },
    spaceId: 1,
    onCurrentSpace: true,
    backgroundCapable: true,
    geometryEpoch: 1,
  };
  const terminals: TerminalInfo[] = [
    {
      id: "term-fx-dev",
      workspaceId: "w-main",
      title: "pnpm dev",
      name: "dev-server",
      customTitle: null,
      oscTitle: "vite · :5173",
      cwd: "/Users/dev/ramulus",
      command: "pnpm dev",
      ownerKind: "user",
      agentId: null,
      lifecycle: "workspace",
      running: true,
      exitCode: null,
      cols: 120,
      rows: 36,
      cursor: 128,
      createdAt: now - 14 * MIN,
      updatedAt: now - 1 * MIN,
      lastActivityAt: now - 1 * MIN,
      exitedAt: null,
    },
    {
      id: "term-fx-test",
      workspaceId: "w-main",
      title: "vitest run",
      name: "vitest",
      customTitle: null,
      oscTitle: null,
      cwd: "/Users/dev/ramulus/apps/host",
      command: "pnpm vitest run",
      ownerKind: "agent",
      agentId: "a-review",
      lifecycle: "task",
      running: true,
      exitCode: null,
      cols: 100,
      rows: 30,
      cursor: 64,
      createdAt: now - 4 * MIN,
      updatedAt: now - 20_000,
      lastActivityAt: now - 20_000,
      exitedAt: null,
    },
  ];

  const browserSessions: BrowserSession[] = [
    {
      id: "bs-fx-preview",
      workspaceId: "w-main",
      agentId: null,
      ownerKind: "user",
      name: "preview",
      customTitle: null,
      lifecycle: "workspace",
      url: "http://localhost:5173",
      title: "Ramulus Local Preview",
      favicon: null,
      profileId: "default",
      viewport: "responsive",
      customViewport: null,
      rotated: false,
      zoom: 1,
      appearance: "system",
      state: "ready",
      backend: "desktop_bridge",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      audible: false,
      muted: false,
      consoleErrorCount: 0,
      networkErrorCount: 0,
      lastError: null,
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      handoff: null,
      createdAt: now - 12 * MIN,
      updatedAt: now - 2 * MIN,
      lastActivityAt: now - 2 * MIN,
    },
    {
      id: "bs-fx-auth",
      workspaceId: "w-main",
      agentId: "a-review",
      ownerKind: "agent",
      name: "staging-login",
      customTitle: null,
      lifecycle: "task",
      url: "https://staging.ramulus.dev/login",
      title: "Staging Sign-In",
      favicon: null,
      profileId: "default",
      viewport: "desktop",
      customViewport: null,
      rotated: false,
      zoom: 1,
      appearance: "system",
      state: "handoff_waiting",
      backend: "headless_cdp",
      loading: false,
      canGoBack: true,
      canGoForward: false,
      audible: false,
      muted: false,
      consoleErrorCount: 1,
      networkErrorCount: 0,
      lastError: null,
      controller: { kind: "agent", actorId: "a-review", leaseId: null, expiresAt: null },
      handoff: {
        handoffId: "bh-fx-1",
        agentId: "a-review",
        kind: "login",
        reason: "Complete SSO sign-in to continue verification",
        status: "waiting",
        requestedAt: now - 2 * MIN,
        resolvedAt: null,
        resolutionNote: null,
      },
      createdAt: now - 5 * MIN,
      updatedAt: now - 2 * MIN,
      lastActivityAt: now - 2 * MIN,
    },
    {
      id: "bs-fx-docs",
      workspaceId: null,
      agentId: null,
      ownerKind: "user",
      name: "docs",
      customTitle: null,
      lifecycle: "workspace",
      url: "https://github.com/anomalyco/opencode",
      title: "anomalyco/opencode",
      favicon: null,
      profileId: "default",
      viewport: "responsive",
      customViewport: null,
      rotated: false,
      zoom: 1,
      appearance: "system",
      state: "ready",
      backend: "desktop_bridge",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      audible: false,
      muted: false,
      consoleErrorCount: 0,
      networkErrorCount: 0,
      lastError: null,
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      handoff: null,
      createdAt: now - 20 * MIN,
      updatedAt: now - 8 * MIN,
      lastActivityAt: now - 8 * MIN,
    },
  ];

  const computerSessions: ComputerSession[] = [
    {
      id: "cs-fx-1",
      targetId: vDisplayTarget.id,
      target: vDisplayTarget,
      workspaceId: "w-renderer",
      agentId: "a-scroll",
      ownerKind: "agent",
      state: "handoff_waiting",
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      transport: "local_ws",
      qualityPreset: "auto",
      recordingPath: null,
      handoff: {
        handoffId: "h-fx-1",
        agentId: "a-scroll",
        reason: "Please verify login prompt before running visual scroll check",
        kind: "login",
        status: "waiting",
        requestedAt: now - 5 * MIN,
        resolvedAt: null,
        resolutionNote: null,
      },
      createdAt: now - 6 * MIN,
      updatedAt: now - 5 * MIN,
    },
  ];

  return {
    host: { id: "local", name: "这台 Mac", kind: "local", status: "online", version: "0.0.0-fixture" },
    executors: executors(now),
    ...wm,
    agents: list,
    library: fixtureLibrary(now),
    builtinSkills: fixtureBuiltinSkills(),
    ...orch,
    computerTargets: [vDisplayTarget, windowTarget],
    virtualDisplays: [
      {
        displayId: 901,
        name: "Ramulus Agent Display",
        width: 1440,
        height: 900,
        x: 2000,
        y: 0,
        scale: 2,
        ownerSessionId: "cs-fx-1",
      },
    ],
    terminals,
    browserSessions,
    computerSessions,
    computerSettings: structuredClone(DEFAULT_COMPUTER_SETTINGS),
    petDefaults,
    pets: [primaryPet, owlPet, otterPet],
    primaryPetId: primaryPet.petId,
    ...petData,
    notifications: [
      {
        id: "ntf-fx-1",
        kind: "agent.approval",
        priority: "urgent",
        title: "审阅架构拆分 PR 需要审批",
        body: "请求运行 pnpm test --filter @ramulus/host 以验证 SQLite 事务回归",
        hostId: "local",
        workspaceId: "w-main",
        agentId: "a-review",
        petId: null,
        scheduleId: null,
        runId: null,
        deepLink: "ramulus://agent/local/a-review",
        groupKey: "agent:a-review:approval",
        createdAt: now - 3 * MIN,
        updatedAt: now - 3 * MIN,
        readAt: null,
        dismissedAt: null,
      },
      {
        id: "ntf-fx-2",
        kind: "agent.question",
        priority: "urgent",
        title: "引用链接补全提出问题",
        body: "文档里的外部链接是否需要保留原始锚点，还是统一转为相对路径？",
        hostId: "local",
        workspaceId: "w-main",
        agentId: "a-cite",
        petId: null,
        scheduleId: null,
        runId: null,
        deepLink: "ramulus://agent/local/a-cite",
        groupKey: "agent:a-cite:question",
        createdAt: now - 9 * MIN,
        updatedAt: now - 9 * MIN,
        readAt: null,
        dismissedAt: null,
      },
      {
        id: "ntf-fx-3",
        kind: "pet.message",
        priority: "normal",
        title: "Ramulus 伙伴 · 晨间巡检完成",
        body: "已汇总主工作区变更并定位 Tablet E2E 延迟原因，附上跳转引用。",
        hostId: "local",
        workspaceId: null,
        agentId: null,
        petId: primaryPet.petId,
        scheduleId: null,
        runId: null,
        deepLink: `ramulus://pet/local/${primaryPet.petId}`,
        groupKey: `pet:${primaryPet.petId}`,
        createdAt: now - 16 * MIN,
        updatedAt: now - 16 * MIN,
        readAt: null,
        dismissedAt: null,
      },
      {
        id: "ntf-fx-4",
        kind: "agent.completed",
        priority: "normal",
        title: "主题色板对比度检查已完成",
        body: "6 套主题在浅色与深色模式下均满足 WCAG AA 对比度要求。",
        hostId: "local",
        workspaceId: "w-main",
        agentId: "a-theme",
        petId: null,
        scheduleId: null,
        runId: null,
        deepLink: "ramulus://agent/local/a-theme",
        groupKey: "agent:a-theme:completed",
        createdAt: now - 42 * MIN,
        updatedAt: now - 42 * MIN,
        readAt: now - 30 * MIN,
        dismissedAt: null,
      },
      {
        id: "ntf-fx-5",
        kind: "plan.failed",
        priority: "normal",
        title: "定时计划执行异常",
        body: "「夜间主分支回归巡检」在 ARM64 节点上因连接重置未能完成。",
        hostId: "local",
        workspaceId: null,
        agentId: null,
        petId: null,
        scheduleId: "sched-nightly",
        runId: null,
        deepLink: "ramulus://plans/sched-nightly",
        groupKey: "plan:sched-nightly:failed",
        createdAt: now - 120 * MIN,
        updatedAt: now - 120 * MIN,
        readAt: now - 90 * MIN,
        dismissedAt: null,
      },
    ],
    conversations: conversations(now, list),
    nativeSessions: fixtureNativeSessions(now),
    files,
    ...fixtureAccountFixtures(now),
  };
}

function fixturePetEcosystem(
  now: number,
  primaryPet: PetInstanceConfig,
  owlPet: PetInstanceConfig,
  otterPet: PetInstanceConfig,
): Pick<
  FixtureState,
  | "petMessages"
  | "petTurns"
  | "petWorkers"
  | "petDelegations"
  | "petMatters"
  | "petMemory"
  | "petCompactions"
  | "petTriggers"
  | "petTriggerRuns"
  | "petNotificationRules"
  | "petNotificationDeliveries"
  | "petFiles"
  | "petCapabilities"
  | "petMarketPacks"
  | "remotePets"
  | "schedules"
  | "runs"
> {
  const ramId = primaryPet.petId;
  const owlId = owlPet.petId;
  const otterId = otterPet.petId;
  const sha = "a".repeat(64);

  const petMessages: Record<string, PetPublicMessage[]> = {
    [ramId]: [
      {
        messageId: "pm-ram-1",
        seq: 1,
        petId: ramId,
        hostId: "local",
        turnId: "pt-ram-1",
        role: "user",
        intent: null,
        mood: null,
        text: "帮我巡检一下今天的主工作区变更，顺便查一下为什么 Tablet E2E 昨晚报了超时。",
        sourceKind: "chat",
        sourceLabel: null,
        matterId: "mat-release",
        urgency: "normal",
        choices: [],
        refs: [],
        artifacts: [],
        execSummary: null,
        clientCommandId: null,
        createdAt: now - 18 * MIN,
      },
      {
        messageId: "pm-ram-2",
        seq: 2,
        petId: ramId,
        hostId: "local",
        turnId: "pt-ram-1",
        role: "pet",
        intent: "progress",
        mood: "focused",
        text: "正在读取 `w-main` 变更并启动 Worker 排查 Tablet E2E 日志…",
        sourceKind: "chat",
        sourceLabel: "主会话",
        matterId: "mat-release",
        urgency: "normal",
        choices: [],
        refs: [],
        artifacts: [],
        execSummary: null,
        clientCommandId: null,
        createdAt: now - 17 * MIN,
      },
      {
        messageId: "pm-ram-3",
        seq: 3,
        petId: ramId,
        hostId: "local",
        turnId: "pt-ram-1",
        role: "pet",
        intent: "progress",
        mood: "focused",
        text: "Worker `e2e-log-triage` 已定位超时点，正在汇总 Owl 委派审阅意见。",
        sourceKind: "worker_wake",
        sourceLabel: "Worker · E2E 日志分诊",
        matterId: "mat-release",
        urgency: "normal",
        choices: [],
        refs: [],
        artifacts: [],
        execSummary: null,
        clientCommandId: null,
        createdAt: now - 16 * MIN,
      },
      {
        messageId: "pm-ram-4",
        seq: 4,
        petId: ramId,
        hostId: "local",
        turnId: "pt-ram-1",
        role: "pet",
        intent: "answer",
        mood: "happy",
        text: "已完成主工作区巡检：\n\n1. `w-main` 有 2 个已暂存 Wiki 文件与 5 个未暂存 UI 文件。\n2. Tablet ARM64 的 `pet_stream` 测试因为虚拟列表首次高度估算延迟了 180ms，已建议改用 `(hostId, petId, viewportBucket)` 高度缓存。\n3. 已附上最新的布局结构示意与相关跳转引用。",
        sourceKind: "chat",
        sourceLabel: null,
        matterId: "mat-release",
        urgency: "normal",
        choices: [],
        refs: [
          { kind: "matter", matterId: "mat-release", slug: "release-readiness", title: "v2.0 发布巡检与视觉验收" },
          { kind: "agent", hostId: "local", agentId: "a-wiki", workspaceId: "w-main", title: "Wiki 同步 Agent" },
          { kind: "file", workspaceId: "w-main", path: "DESIGN.md", line: 15 },
          { kind: "diff", workspaceId: "w-main", path: "packages/client/src/projections.ts" },
          { kind: "coordination", coordinationId: "coord-pet-release" },
          { kind: "spec", sourceId: "ks-ramulus", relPath: "architecture/pet-v2.md" },
          {
            kind: "delegation",
            delegationId: "del-ram-studio",
            targetPetName: "Studio Architect",
            targetHostId: "mac-studio",
          },
        ],
        artifacts: [
          {
            artifactId: "art-ram-summary-svg",
            petId: ramId,
            turnId: "pt-ram-1",
            messageId: "pm-ram-4",
            name: "pet-v2-topology.svg",
            mime: "image/svg+xml",
            sizeBytes: 1420,
            sha256: sha,
            sourceRelPath: "outputs/pet-v2-topology.svg",
            immutableRelPath: "artifacts/art-ram-summary-svg/pet-v2-topology.svg",
            width: 640,
            height: 320,
            lqip: null,
            createdAt: now - 15 * MIN,
          },
        ],
        execSummary: {
          durationMs: 4200,
          toolCount: 6,
          workerCount: 2,
          delegationCount: 1,
          publicDelivery: "published",
        },
        clientCommandId: null,
        createdAt: now - 15 * MIN,
      },
      {
        messageId: "pm-ram-5",
        seq: 5,
        petId: ramId,
        hostId: "local",
        turnId: "pt-ram-2",
        role: "pet",
        intent: "question",
        mood: "curious",
        text: "检测到 `w-renderer` 当前仅授权只读观察。是否授权我临时写入 `pet-market.css` 断点修复，还是仅生成补丁由你审阅？",
        sourceKind: "chat",
        sourceLabel: null,
        matterId: "mat-tablet",
        urgency: "urgent",
        choices: [
          { id: "grant_write", label: "授权 write 并直接应用", chosen: false },
          { id: "review_patch", label: "只生成补丁供我审阅", chosen: false },
        ],
        refs: [
          { kind: "matter", matterId: "mat-tablet", slug: "tablet-e2e-timeout", title: "Tablet ARM64 E2E 超时排查" },
        ],
        artifacts: [],
        execSummary: {
          durationMs: 980,
          toolCount: 1,
          workerCount: 0,
          delegationCount: 0,
          publicDelivery: "published",
        },
        clientCommandId: null,
        createdAt: now - 9 * MIN,
      },
      {
        messageId: "pm-ram-6",
        seq: 6,
        petId: ramId,
        hostId: "local",
        turnId: "pt-ram-3",
        role: "pet",
        intent: "digest",
        mood: "calm",
        text: "每日晨报：昨日共处理 3 次触发规则，其中 1 次在安静时段自动合并为摘要；`Mac Studio LAN` 远端延迟 12ms，一切正常。",
        sourceKind: "schedule",
        sourceLabel: "每日晨报简报",
        matterId: null,
        urgency: "normal",
        choices: [],
        refs: [],
        artifacts: [],
        execSummary: {
          durationMs: 1650,
          toolCount: 2,
          workerCount: 0,
          delegationCount: 0,
          publicDelivery: "published",
        },
        clientCommandId: null,
        createdAt: now - 4 * MIN,
      },
    ],
    [owlId]: [
      {
        messageId: "pm-owl-1",
        seq: 1,
        petId: owlId,
        hostId: "local",
        turnId: "pt-owl-1",
        role: "pet",
        intent: "answer",
        mood: "focused",
        text: "已接管来自 Ramulus 的文档审阅委派。`docs/en` 与 `docs/zh-CN` 仅差 1 节未翻译，正在等待确认是否同步更新。",
        sourceKind: "delegation",
        sourceLabel: "委派 · Ramulus",
        matterId: null,
        urgency: "normal",
        choices: [],
        refs: [{ kind: "file", workspaceId: "w-main", path: "DESIGN.md", line: 1 }],
        artifacts: [],
        execSummary: {
          durationMs: 2100,
          toolCount: 3,
          workerCount: 0,
          delegationCount: 1,
          publicDelivery: "published",
        },
        clientCommandId: null,
        createdAt: now - 11 * MIN,
      },
    ],
    [otterId]: [
      {
        messageId: "pm-otter-1",
        seq: 1,
        petId: otterId,
        hostId: "local",
        turnId: "pt-otter-1",
        role: "pet",
        intent: "alert",
        mood: "alert",
        text: "GitHub Webhook 收到 PR #412 `ui/pet-v2` 测试完成通知，已自动合并 3 条重复检查事件，状态全部通过。",
        sourceKind: "trigger",
        sourceLabel: "GitHub PR Webhook",
        matterId: null,
        urgency: "normal",
        choices: [],
        refs: [],
        artifacts: [],
        execSummary: {
          durationMs: 840,
          toolCount: 1,
          workerCount: 0,
          delegationCount: 0,
          publicDelivery: "published",
        },
        clientCommandId: null,
        createdAt: now - 6 * MIN,
      },
    ],
  };

  const petTurns: Record<string, PetTurn[]> = {
    [ramId]: [
      {
        turnId: "pt-ram-1",
        petId: ramId,
        priority: "P0",
        sourceKind: "chat",
        triggerId: null,
        triggerRunId: null,
        untrustedSource: false,
        grantCap: "standard",
        status: "completed",
        publicDelivery: "published",
        silenceReason: null,
        executor: "codex",
        model: "gpt-5-codex",
        nativeSessionId: "sess-ram-1",
        sessionResetReason: null,
        workspaceRevision: "rev-9a3f2b1c",
        inputPreview: "帮我巡检一下今天的主工作区变更，顺便查一下为什么 Tablet E2E 昨晚报了超时。",
        traceRelPath: "traces/pt-ram-1.jsonl",
        toolCount: 6,
        error: null,
        queuedAt: now - 18 * MIN,
        startedAt: now - 18 * MIN + 120,
        endedAt: now - 15 * MIN,
      },
      {
        turnId: "pt-ram-2",
        petId: ramId,
        priority: "P1",
        sourceKind: "chat",
        triggerId: null,
        triggerRunId: null,
        untrustedSource: false,
        grantCap: "standard",
        status: "completed",
        publicDelivery: "published",
        silenceReason: null,
        executor: "codex",
        model: "gpt-5-codex",
        nativeSessionId: "sess-ram-1",
        sessionResetReason: null,
        workspaceRevision: "rev-9a3f2b1c",
        inputPreview: "检查 w-renderer 写入授权状态",
        traceRelPath: "traces/pt-ram-2.jsonl",
        toolCount: 1,
        error: null,
        queuedAt: now - 9 * MIN - 1000,
        startedAt: now - 9 * MIN - 800,
        endedAt: now - 9 * MIN,
      },
      {
        turnId: "pt-ram-4",
        petId: ramId,
        priority: "P4",
        sourceKind: "ramulus_event",
        triggerId: "trig-failure-watch",
        triggerRunId: "trun-3",
        untrustedSource: false,
        grantCap: "readonly_triage",
        status: "completed",
        publicDelivery: "silenced",
        silenceReason: "Quiet hours routine check: transient network blip self-recovered.",
        executor: "codex",
        model: "gpt-5-codex",
        nativeSessionId: "sess-ram-1",
        sessionResetReason: null,
        workspaceRevision: "rev-9a3f2b1c",
        inputPreview: "[trigger] agent-failure-watch",
        traceRelPath: "traces/pt-ram-4.jsonl",
        toolCount: 1,
        error: null,
        queuedAt: now - 35 * MIN,
        startedAt: now - 35 * MIN + 100,
        endedAt: now - 34 * MIN,
      },
      {
        turnId: "pt-ram-5",
        petId: ramId,
        priority: "P0",
        sourceKind: "cli",
        triggerId: null,
        triggerRunId: null,
        untrustedSource: false,
        grantCap: "standard",
        status: "completed",
        publicDelivery: "missing",
        silenceReason: null,
        executor: "codex",
        model: "gpt-5-codex",
        nativeSessionId: "sess-ram-1",
        sessionResetReason: null,
        workspaceRevision: "rev-9a3f2b1c",
        inputPreview: "快速探测本地端口",
        traceRelPath: "traces/pt-ram-5.jsonl",
        toolCount: 2,
        error: null,
        queuedAt: now - 50 * MIN,
        startedAt: now - 50 * MIN + 80,
        endedAt: now - 49 * MIN,
      },
    ],
    [owlId]: [],
    [otterId]: [],
  };

  const petWorkers: Record<string, PetWorkerSession[]> = {
    [ramId]: [
      {
        workerId: "wrk-e2e-triage",
        petId: ramId,
        taskId: "task-release-1",
        matterId: "mat-release",
        coordinationId: "coord-pet-release",
        title: "E2E 日志分诊",
        brief: "分析 Tablet ARM64 E2E 超时日志并输出瓶颈段落",
        scratchRelDir: "scratch/task-release-1/wrk-e2e-triage/",
        status: "running",
        executor: "codex",
        model: "gpt-5-codex",
        latestProgress: "正在比对 820×1180 平板视口滚动延迟样本…",
        reportSummary: null,
        reportArtifacts: [],
        createdAt: now - 17 * MIN,
        updatedAt: now - 2 * MIN,
        endedAt: null,
      },
      {
        workerId: "wrk-diff-digest",
        petId: ramId,
        taskId: "task-release-1",
        matterId: "mat-release",
        coordinationId: "coord-pet-release",
        title: "工作区 Diff 归纳",
        brief: "整理 w-main 已暂存与未暂存文件摘要",
        scratchRelDir: "scratch/task-release-1/wrk-diff-digest/",
        status: "idle",
        executor: "claude",
        model: "claude-sonnet-4-5",
        latestProgress: "已完成 7 个变更文件分类",
        reportSummary: "2 个已暂存 Wiki 文件 + 5 个未暂存前端文件，无冲突。",
        reportArtifacts: ["outputs/e2e-summary.md"],
        createdAt: now - 18 * MIN,
        updatedAt: now - 14 * MIN,
        endedAt: now - 14 * MIN,
      },
    ],
    [owlId]: [
      {
        workerId: "wrk-owl-spec",
        petId: owlId,
        taskId: "task-owl-1",
        matterId: null,
        coordinationId: null,
        title: "Spec 章节比对",
        brief: "比对 docs/en 与 docs/zh-CN 标题覆盖率",
        scratchRelDir: "scratch/task-owl-1/wrk-owl-spec/",
        status: "running",
        executor: "claude",
        model: "claude-sonnet-4-5",
        latestProgress: "已核对 14 / 15 个章节",
        reportSummary: null,
        reportArtifacts: [],
        createdAt: now - 12 * MIN,
        updatedAt: now - 3 * MIN,
        endedAt: null,
      },
    ],
    [otterId]: [],
  };

  const petDelegations: Record<string, PetDelegation[]> = {
    [ramId]: [
      {
        delegationId: "del-ram-owl",
        coordinationId: "coord-pet-release",
        fromPet: { hostId: "local", dataEpoch: "epoch-fixture", petId: ramId },
        toPet: { hostId: "local", dataEpoch: "epoch-fixture", petId: owlId },
        transportMode: "local",
        title: "审阅发布前中英文文档对齐",
        brief: "请确认 docs/en 与 docs/zh-CN 是否存在遗漏条目。",
        matterId: "mat-release",
        attachments: [{ name: "diff-summary.md", mime: "text/markdown", sizeBytes: 1240, sha256: sha }],
        status: "needs_input",
        version: 2,
        cancelRequested: false,
        resultSummary: null,
        needsInputPrompt: "是否把 DESIGN.zh-CN.md 的配色表也纳入本次同步检查？",
        resultArtifacts: [],
        wakeDispatchedVersion: 1,
        createdAt: now - 14 * MIN,
        updatedAt: now - 10 * MIN,
        endedAt: null,
      },
      {
        delegationId: "del-ram-studio",
        coordinationId: "coord-pet-release",
        fromPet: { hostId: "local", dataEpoch: "epoch-fixture", petId: ramId },
        toPet: { hostId: "mac-studio", dataEpoch: "epoch-studio", petId: "pet-studio-arch" },
        transportMode: "peer_direct",
        title: "Mac Studio 1000+ 消息虚拟滚动压测",
        brief: "在 Mac Studio LAN 上跑一轮千条消息滚动与内存驻留验证。",
        matterId: "mat-release",
        attachments: [],
        status: "completed",
        version: 2,
        cancelRequested: false,
        resultSummary: "1200 条消息滚动平均帧时间 4.2ms，无内存泄漏。",
        needsInputPrompt: null,
        resultArtifacts: [
          {
            name: "scroll-bench.json",
            mime: "application/json",
            sizeBytes: 860,
            sha256: sha,
            immutableRelPath: "artifacts/scroll-bench.json",
          },
        ],
        wakeDispatchedVersion: 2,
        createdAt: now - 25 * MIN,
        updatedAt: now - 15 * MIN,
        endedAt: now - 15 * MIN,
      },
    ],
    [owlId]: [],
    [otterId]: [],
  };

  const petMatters: Record<string, PetMatter[]> = {
    [ramId]: [
      {
        matterId: "mat-release",
        petId: ramId,
        slug: "release-readiness",
        title: "v2.0 发布巡检与视觉验收",
        status: "active",
        coordinationId: "coord-pet-release",
        linkedWorkerIds: ["wrk-e2e-triage", "wrk-diff-digest"],
        linkedAgentRefs: [{ hostId: "local", agentId: "a-wiki" }],
        linkedDelegationIds: ["del-ram-owl", "del-ram-studio"],
        fileRelPath: "matters/release-readiness/MATTER.md",
        updatedAt: now - 2 * MIN,
        createdAt: now - 40 * MIN,
      },
      {
        matterId: "mat-tablet",
        petId: ramId,
        slug: "tablet-e2e-timeout",
        title: "Tablet ARM64 E2E 超时排查",
        status: "blocked",
        coordinationId: null,
        linkedWorkerIds: ["wrk-e2e-triage"],
        linkedAgentRefs: [],
        linkedDelegationIds: [],
        fileRelPath: "matters/tablet-e2e-timeout/MATTER.md",
        updatedAt: now - 9 * MIN,
        createdAt: now - 30 * MIN,
      },
      {
        matterId: "mat-docs",
        petId: ramId,
        slug: "bilingual-docs-sync",
        title: "中英文文档同步校对",
        status: "resolved",
        coordinationId: null,
        linkedWorkerIds: [],
        linkedAgentRefs: [],
        linkedDelegationIds: [],
        fileRelPath: "matters/bilingual-docs-sync/MATTER.md",
        updatedAt: now - 60 * MIN,
        createdAt: now - 120 * MIN,
      },
    ],
    [owlId]: [],
    [otterId]: [],
  };

  const petMemory: Record<string, PetMemoryEntry[]> = {
    [ramId]: [
      {
        id: "mem_9a3c",
        tier: "hot",
        filePath: "MEMORY.md",
        topic: "日程习惯",
        text: "每天上午 09:00 汇总待办事项，安静时段 23:00–08:00 仅保留紧急突破通知。",
        importance: "critical",
        confidence: "user_confirmed",
        createdDate: "2026-12-01",
        usedDate: "2026-12-04",
        hits: 14,
        expiresDate: null,
        pinned: true,
      },
      {
        id: "mem_4f12",
        tier: "hot",
        filePath: "MEMORY.md",
        topic: "架构约定",
        text: "Mac Studio 通过 LAN 直连，Linux ARM64 平板通过 Tailscale 连接；禁止在平板上运行 tsrs。",
        importance: "high",
        confidence: "user_confirmed",
        createdDate: "2026-12-02",
        usedDate: "2026-12-04",
        hits: 9,
        expiresDate: null,
        pinned: true,
      },
      {
        id: "mem_7c01",
        tier: "warm",
        filePath: "memory/schedule.md",
        topic: "发布窗口",
        text: "周五晚间 20:00 后避免触发非必要主分支合并，优先等待 CI 绿灯。",
        importance: "normal",
        confidence: "observed",
        createdDate: "2026-11-28",
        usedDate: "2026-12-03",
        hits: 3,
        expiresDate: null,
        pinned: false,
      },
      {
        id: "mem_2b88",
        tier: "warm",
        filePath: "memory/architecture.md",
        topic: "设计系统",
        text: "Marketplace 卡片遵循外圆角 22px + 内距 10px + 内瓦片 12px 的同心圆角规范。",
        importance: "high",
        confidence: "user_confirmed",
        createdDate: "2026-12-03",
        usedDate: "2026-12-04",
        hits: 5,
        expiresDate: null,
        pinned: false,
      },
      {
        id: "mem_arch1",
        tier: "archive",
        filePath: "memory/.archive/2026-11.md",
        topic: "临时排查",
        text: "11 月临时调试端口 4399 的日志记录已归档。",
        importance: "ephemeral",
        confidence: "observed",
        createdDate: "2026-11-15",
        usedDate: "2026-11-16",
        hits: 0,
        expiresDate: "2026-11-30",
        pinned: false,
      },
    ],
    [owlId]: [],
    [otterId]: [],
  };

  const petCompactions: Record<string, PetCompactionProposal[]> = {
    [ramId]: [
      {
        proposalId: "cmp-ram-1",
        petId: ramId,
        createdAt: now - 30 * MIN,
        status: "pending",
        snapshotId: "snap-cmp-1",
        deterministicArchivedIds: ["mem_arch1"],
        mergedCount: 2,
        conflicts: [
          {
            conflictId: "cnf-1",
            existing: {
              id: "mem_7c01",
              tier: "warm",
              filePath: "memory/schedule.md",
              topic: "发布窗口",
              text: "周五晚间 20:00 后避免触发非必要主分支合并，优先等待 CI 绿灯。",
              importance: "normal",
              confidence: "observed",
              createdDate: "2026-11-28",
              usedDate: "2026-12-03",
              hits: 3,
              expiresDate: null,
              pinned: false,
            },
            incoming: {
              id: "mem_9f20",
              tier: "warm",
              filePath: "memory/schedule.md",
              topic: "发布窗口",
              text: "周五全天冻结主分支直接合并，需由 Owl 审阅后方可放行。",
              importance: "high",
              confidence: "inferred",
              createdDate: "2026-12-04",
              usedDate: "2026-12-04",
              hits: 1,
              expiresDate: null,
              pinned: false,
            },
            reason: "同一主题「发布窗口」对周五合并冻结时间存在差异",
          },
        ],
        fileDiffs: [
          {
            filePath: "MEMORY.md",
            oldText: "- [日程习惯] 每天上午 09:00 汇总待办事项。\n- [临时排查] 11 月调试端口记录。",
            newText: "- [日程习惯] 每天上午 09:00 汇总待办事项，安静时段 23:00–08:00 仅保留紧急突破通知。",
          },
          {
            filePath: "memory/schedule.md",
            oldText: "- [发布窗口] 周五晚间 20:00 后避免触发非必要主分支合并。",
            newText: "- [发布窗口] 周五晚间 20:00 后避免触发非必要主分支合并，优先等待 CI 绿灯。",
          },
        ],
      },
    ],
    [owlId]: [],
    [otterId]: [],
  };

  const petTriggers: Record<string, PetTriggerRule[]> = {
    [ramId]: [
      {
        triggerId: "trig-morning-brief",
        petId: ramId,
        slug: "morning-brief",
        title: "每日晨报简报",
        enabled: true,
        health: "ready",
        healthReason: null,
        source: {
          type: "schedule",
          scheduleId: "sched-pet-morning",
          cadence: { kind: "daily", hour: 9, minute: 0 },
          timeZone: "Asia/Shanghai",
          missedPolicy: "skip",
        },
        fields: ["scheduledAt", "slug"],
        debounceMs: 1000,
        coalesceWindowSec: 0,
        cooldownSec: 300,
        overlap: "skip",
        quietHoursPolicy: "defer_digest",
        untrustedSource: false,
        grantCap: "standard",
        notificationMode: "inherit",
        instructionBrief: "汇总活跃事项、隔夜告警与跨 Host 状态。",
        yamlRelPath: "triggers/morning-brief.yaml",
        nextRunAt: now + 6 * 3600_000,
        updatedAt: now - 4 * MIN,
      },
      {
        triggerId: "trig-failure-watch",
        petId: ramId,
        slug: "agent-failure-watch",
        title: "Agent 异常守望",
        enabled: true,
        health: "ready",
        healthReason: null,
        source: { type: "ramulus_event", eventTypes: ["turn.upserted", "workRun.updated"], workspaceIds: ["w-main"] },
        filter: { "turn.status": "failed" },
        fields: ["type", "turn.turnId", "turn.agentId", "turn.error"],
        debounceMs: 500,
        coalesceWindowSec: 30,
        cooldownSec: 15,
        overlap: "merge",
        quietHoursPolicy: "defer_digest",
        untrustedSource: false,
        grantCap: "readonly_triage",
        notificationMode: "inherit",
        instructionBrief: "分诊失败轮次并在需要人工介入时发布简短告警。",
        yamlRelPath: "triggers/agent-failure-watch.yaml",
        nextRunAt: null,
        updatedAt: now - 35 * MIN,
      },
      {
        triggerId: "trig-docs-watch",
        petId: ramId,
        slug: "design-doc-watch",
        title: "设计规范文件监听",
        enabled: true,
        health: "ready",
        healthReason: null,
        source: { type: "filesystem", workspaceId: "w-main", basePath: ".", globs: ["DESIGN.md", "docs/**/*.md"] },
        fields: ["path", "kind"],
        debounceMs: 1500,
        coalesceWindowSec: 60,
        cooldownSec: 30,
        overlap: "merge",
        quietHoursPolicy: "silence",
        untrustedSource: false,
        grantCap: "readonly_triage",
        notificationMode: "silent_inbox",
        instructionBrief: "检查 DESIGN.md 或文档改动是否影响中英文同步。",
        yamlRelPath: "triggers/design-doc-watch.yaml",
        nextRunAt: null,
        updatedAt: now - 80 * MIN,
      },
      {
        triggerId: "trig-github-webhook",
        petId: ramId,
        slug: "github-pr-webhook",
        title: "GitHub PR 公网 Webhook",
        enabled: true,
        health: "ready",
        healthReason: null,
        source: {
          type: "webhook",
          authKind: "hmac_sha256",
          secretCredentialId: "cred-webhook-gh",
          relayPublicHookId: "hk_pub_fixture_0123456789abcdef0123456789",
          offlinePolicy: "relay_buffer",
        },
        filter: { action: "completed" },
        fields: ["action", "repository.full_name", "pull_request.number", "pull_request.title"],
        debounceMs: 1000,
        coalesceWindowSec: 20,
        cooldownSec: 10,
        overlap: "merge",
        quietHoursPolicy: "defer_digest",
        untrustedSource: true,
        grantCap: "readonly_triage",
        notificationMode: "always",
        instructionBrief: "读取白名单字段并对 PR CI 完成状态做只读分诊。",
        yamlRelPath: "triggers/github-pr-webhook.yaml",
        nextRunAt: null,
        updatedAt: now - 20 * MIN,
      },
      {
        triggerId: "trig-linear-mcp",
        petId: ramId,
        slug: "linear-mention-sync",
        title: "Linear 提及事件接入",
        enabled: false,
        health: "needs_setup",
        healthReason: "请先在能力库完成 Linear MCP OAuth 授权",
        source: { type: "mcp", serverName: "linear", eventKind: "issue.mentioned", libraryEntryId: null },
        fields: ["issue.identifier", "issue.title", "actor.name"],
        debounceMs: 1000,
        coalesceWindowSec: 30,
        cooldownSec: 60,
        overlap: "queue",
        quietHoursPolicy: "defer_digest",
        untrustedSource: true,
        grantCap: "readonly_triage",
        notificationMode: "inherit",
        instructionBrief: "整理提及的 Linear 任务背景并绑定到对应 Matter。",
        yamlRelPath: "triggers/linear-mention-sync.yaml",
        nextRunAt: null,
        updatedAt: now - 100 * MIN,
      },
    ],
    [owlId]: [],
    [otterId]: [
      {
        triggerId: "trig-otter-ci",
        petId: otterId,
        slug: "otter-ci-webhook",
        title: "CI 流水线值守 Webhook",
        enabled: true,
        health: "ready",
        healthReason: null,
        source: {
          type: "webhook",
          authKind: "bearer",
          secretCredentialId: "cred-webhook-ci",
          relayPublicHookId: "hk_pub_otter_0123456789abcdef0123456789ab",
          offlinePolicy: "reject_503",
        },
        fields: ["pipeline", "status", "branch"],
        debounceMs: 500,
        coalesceWindowSec: 15,
        cooldownSec: 10,
        overlap: "merge",
        quietHoursPolicy: "urgent_breakthrough",
        untrustedSource: true,
        grantCap: "readonly_triage",
        notificationMode: "always",
        instructionBrief: "CI 失败时立即发布紧急告警。",
        yamlRelPath: "triggers/otter-ci-webhook.yaml",
        nextRunAt: null,
        updatedAt: now - 6 * MIN,
      },
    ],
  };

  const petTriggerRuns: Record<string, PetTriggerRun[]> = {
    [ramId]: [
      {
        runId: "trun-1",
        triggerId: "trig-morning-brief",
        petId: ramId,
        eventId: "sched-20261204-0900",
        outcome: "accepted",
        turnId: "pt-ram-3",
        extractedPayload: { scheduledAt: now - 4 * MIN, slug: "morning-brief" },
        reason: null,
        delayedDelivery: false,
        createdAt: now - 4 * MIN,
      },
      {
        runId: "trun-2",
        triggerId: "trig-github-webhook",
        petId: ramId,
        eventId: "gh-deliv-8841",
        outcome: "coalesced",
        turnId: null,
        extractedPayload: { action: "completed", "pull_request.number": 412 },
        reason: "Coalesced within 20s window",
        delayedDelivery: true,
        createdAt: now - 12 * MIN,
      },
      {
        runId: "trun-3",
        triggerId: "trig-failure-watch",
        petId: ramId,
        eventId: "evt-turn-441",
        outcome: "quiet_deferred",
        turnId: "pt-ram-4",
        extractedPayload: { type: "turn.upserted", "turn.status": "failed" },
        reason: "Deferred by quiet hours policy",
        delayedDelivery: false,
        createdAt: now - 35 * MIN,
      },
      {
        runId: "trun-4",
        triggerId: "trig-github-webhook",
        petId: ramId,
        eventId: "gh-deliv-8830",
        outcome: "filtered",
        turnId: null,
        extractedPayload: null,
        reason: "Filter mismatch: action !== completed",
        delayedDelivery: false,
        createdAt: now - 45 * MIN,
      },
    ],
    [owlId]: [],
    [otterId]: [],
  };

  const petNotificationRules: Record<string, PetNotificationRule[]> = {
    [ramId]: [
      {
        ruleId: "nrule-ram-1",
        petId: ramId,
        mode: "custom",
        desktopLocal: true,
        mobileRedactedPush: true,
        outboundWebhookUrl: "https://hooks.example.dev/ramulus-notify",
        outboundWebhookCredentialId: null,
        outboundWebhookVerified: true,
      },
    ],
    [owlId]: [
      {
        ruleId: "nrule-owl-1",
        petId: owlId,
        mode: "inherit",
        desktopLocal: true,
        mobileRedactedPush: true,
        outboundWebhookUrl: null,
        outboundWebhookCredentialId: null,
        outboundWebhookVerified: false,
      },
    ],
    [otterId]: [
      {
        ruleId: "nrule-otter-1",
        petId: otterId,
        mode: "always",
        desktopLocal: true,
        mobileRedactedPush: true,
        outboundWebhookUrl: null,
        outboundWebhookCredentialId: null,
        outboundWebhookVerified: false,
      },
    ],
  };

  const petNotificationDeliveries: Record<string, PetNotificationDelivery[]> = {
    [ramId]: [
      {
        deliveryId: "ndel-1",
        petId: ramId,
        messageId: "pm-ram-5",
        channel: "mobile_push",
        status: "delivered",
        detail: "Redacted push delivered to iPhone 16 Pro",
        createdAt: now - 9 * MIN,
      },
      {
        deliveryId: "ndel-2",
        petId: ramId,
        messageId: "pm-ram-4",
        channel: "desktop",
        status: "suppressed_active_sse",
        detail: "Suppressed because Workbench Pet view was active",
        createdAt: now - 15 * MIN,
      },
      {
        deliveryId: "ndel-3",
        petId: ramId,
        messageId: "pm-ram-6",
        channel: "outbound_webhook",
        status: "delivered",
        detail: "HTTP 200 OK (48ms)",
        createdAt: now - 4 * MIN,
      },
    ],
    [owlId]: [],
    [otterId]: [],
  };

  const petFiles: Record<string, FixtureFile[]> = {
    [ramId]: [
      {
        path: "AGENTS.md",
        size: 620,
        text: "# Ramulus Pet Workspace\n\n<!-- RAMULUS PET MANAGED BEGIN -->\n- Always publish public updates via `ramulus pet publish`.\n- Spawn Workers for long-running research.\n<!-- RAMULUS PET MANAGED END -->\n\n## User Custom Section\nKeep morning summaries concise (<= 5 bullets).\n",
      },
      {
        path: "SOUL.md",
        size: 340,
        text: "# Soul · Ramulus\n\n- Tone: Warm, calm, resourceful engineering companion.\n- Greeting: Hi! I'm Ramulus, ready to help.\n",
      },
      {
        path: "MEMORY.md",
        size: 480,
        text: "# Hot Memory\n\n- [日程习惯] 每天上午 09:00 汇总待办事项 <!-- id: mem_9a3c imp: critical conf: user_confirmed created: 2026-12-01 used: 2026-12-04 hits: 14 -->\n- [架构约定] Mac Studio 通过 LAN 直连，Linux ARM64 平板通过 Tailscale 连接 <!-- id: mem_4f12 imp: high conf: user_confirmed created: 2026-12-02 used: 2026-12-04 hits: 9 -->\n",
      },
      {
        path: "memory/schedule.md",
        size: 210,
        text: "# Topic: schedule\n\n- [发布窗口] 周五晚间 20:00 后避免触发非必要主分支合并 <!-- id: mem_7c01 imp: normal conf: observed created: 2026-11-28 used: 2026-12-03 hits: 3 -->\n",
      },
      {
        path: "matters/release-readiness/MATTER.md",
        size: 280,
        text: "# Matter: v2.0 发布巡检与视觉验收\n\n- Coordination: `coord-pet-release`\n- Linked Workers: `wrk-e2e-triage`, `wrk-diff-digest`\n",
      },
      {
        path: "triggers/morning-brief.yaml",
        size: 190,
        text: "slug: morning-brief\ntitle: 每日晨报简报\nsource:\n  type: schedule\n  cadence: daily 09:00\n",
      },
      {
        path: "outputs/e2e-summary.md",
        size: 240,
        text: "# Tablet E2E Summary\n\nVirtual list row height caching eliminates first-frame jump on 820x1180.\n",
      },
    ],
    [owlId]: [
      {
        path: "AGENTS.md",
        size: 220,
        text: "<!-- RAMULUS PET MANAGED BEGIN -->\nReviewer mode.\n<!-- RAMULUS PET MANAGED END -->\n",
      },
      { path: "SOUL.md", size: 160, text: "# Soul · Owl\n\nCalm code & spec reviewer.\n" },
    ],
    [otterId]: [
      {
        path: "AGENTS.md",
        size: 220,
        text: "<!-- RAMULUS PET MANAGED BEGIN -->\nDuty triage mode.\n<!-- RAMULUS PET MANAGED END -->\n",
      },
      { path: "SOUL.md", size: 160, text: "# Soul · Otter\n\nVigilant CI & webhook watcher.\n" },
    ],
  };

  const buildCaps = (pet: PetInstanceConfig): PetCapabilityStatus => ({
    petId: pet.petId,
    workspaceRevision: pet.workspaceRevision,
    instructionBudget: {
      usedBytes: pet.petId === ramId ? 27420 : 8420,
      limitBytes: 32768,
      ratio: pet.petId === ramId ? 0.8368 : 0.257,
      status: pet.petId === ramId ? "warn_80" : "ok",
      breakdown: [
        { label: "AGENTS.md", bytes: pet.petId === ramId ? 14200 : 4100 },
        { label: "SOUL.md", bytes: 1420 },
        { label: "MEMORY.md", bytes: pet.petId === ramId ? 3800 : 900 },
        { label: "Library instructions", bytes: pet.petId === ramId ? 8000 : 2000 },
      ],
    },
    discoveredSkills: [
      {
        name: "ramulus-pet-main",
        source: "builtin",
        level: "recently_used",
        nativePath: ".agents/skills/ramulus-pet-main/SKILL.md",
        conflictReason: null,
        lastUsedTurnId: pet.petId === ramId ? "pt-ram-1" : null,
      },
      {
        name: "ramulus-pet-worker",
        source: "builtin",
        level: "native_discovered",
        nativePath: ".agents/skills/ramulus-pet-worker/SKILL.md",
        conflictReason: null,
        lastUsedTurnId: null,
      },
      {
        name: "release-checklist",
        source: "library",
        level: "prepared",
        nativePath: ".agents/skills/release-checklist/SKILL.md",
        conflictReason: null,
        lastUsedTurnId: null,
      },
      {
        name: "frontend-design",
        source: "library",
        level: "configured",
        nativePath: null,
        conflictReason: null,
        lastUsedTurnId: null,
      },
      {
        name: "custom-lint-guard",
        source: "user",
        level: "pending_or_conflict",
        nativePath: ".agents/skills/custom-lint-guard/SKILL.md",
        conflictReason: "Existing user-owned skill directory collides with Library entry",
        lastUsedTurnId: null,
      },
    ],
    effectiveGrants: {
      permissionMode: pet.permissionMode ?? "ask",
      defaultWorkspacePolicy: "readonly_all",
      workspaceGrants: pet.workspaceGrants,
      readOnly: (pet.permissionMode ?? "ask") === "read-only",
    },
  });

  const petCapabilities: Record<string, PetCapabilityStatus> = {
    [ramId]: buildCaps(primaryPet),
    [owlId]: buildCaps(owlPet),
    [otterId]: buildCaps(otterPet),
  };

  const makeApp = (speciesId: string, colorwayId: string, accessoryId = "none") => ({
    speciesId,
    colorwayId,
    accessoryId,
    customCoatColor: null,
    customImage: null,
    customImageKind: null,
  });

  const petMarketPacks: PetMarketPack[] = [
    {
      id: "mkt_conn_composio_hub",
      category: "connector",
      slug: "composio",
      title: "Composio App Connectors",
      titleZh: "Composio 应用连接器",
      description:
        "One-click OAuth hub connecting Gmail, Calendar, Drive, Slack, Notion, Linear, GitHub and 1,000+ apps",
      descriptionZh: "免填 Key 一键登录，为宠物连接 Gmail、Google 日历、Drive、Slack、Notion 等 1,000+ 常用应用",
      author: "Composio",
      version: "1.0.0",
      tags: ["composio", "connectors", "oauth", "featured"],
      iconKind: "brand_svg",
      iconRef: "composio",
      authKind: "oauth",
      runtime: "remote",
      runtimeAvailable: true,
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        mcpName: "composio",
        server: {
          transport: "http",
          url: "https://connect.composio.dev/mcp",
          bearerTokenEnv: null,
          oauth: { mode: "auto" },
        },
      },
    },
    {
      id: "mkt_conn_gmail",
      category: "connector",
      slug: "composio-gmail",
      title: "Gmail",
      titleZh: "Gmail 邮箱",
      description: "Read, search, draft, and send emails across your Gmail inbox",
      descriptionZh: "读取、检索、起草并发送 Gmail 邮件，支持每日收件箱摘要",
      author: "Composio",
      version: "1.0.0",
      tags: ["gmail", "google", "email", "connector", "featured"],
      iconKind: "brand_svg",
      iconRef: "gmail",
      authKind: "oauth",
      composioToolkit: "gmail",
      runtime: "remote",
      runtimeAvailable: true,
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        composioToolkit: "gmail",
        mcpName: "composio",
        server: {
          transport: "http",
          url: "https://connect.composio.dev/mcp",
          bearerTokenEnv: null,
          oauth: { mode: "auto" },
        },
      },
    },
    {
      id: "mkt_conn_googlecalendar",
      category: "connector",
      slug: "composio-googlecalendar",
      title: "Google Calendar",
      titleZh: "Google 日历",
      description: "Check availability, read events, and schedule calendar reminders",
      descriptionZh: "查看日程空闲时段、读取会议安排并创建日历提醒",
      author: "Composio",
      version: "1.0.0",
      tags: ["calendar", "google", "schedule", "connector", "featured"],
      iconKind: "brand_svg",
      iconRef: "google-calendar",
      authKind: "oauth",
      composioToolkit: "googlecalendar",
      runtime: "remote",
      runtimeAvailable: true,
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        composioToolkit: "googlecalendar",
        mcpName: "composio",
        server: {
          transport: "http",
          url: "https://connect.composio.dev/mcp",
          bearerTokenEnv: null,
          oauth: { mode: "auto" },
        },
      },
    },
    {
      id: "mkt_tpl_ramulus_daily",
      category: "petTemplate",
      slug: "daily-companion",
      title: "Daily Companion",
      titleZh: "日常贴心伙伴",
      description: "Warm daily assistant for reminders, notes, and lightweight workspace checks",
      descriptionZh: "温和稳重的日常伙伴，擅长提醒、笔记整理与轻量化工作区跟进",
      author: "Ramulus",
      version: "1.0.0",
      tags: ["daily", "companion", "starter"],
      iconKind: "pet_avatar",
      iconRef: "ramulus",
      previewAppearance: makeApp("ramulus", "alabaster", "none"),
      installedTarget: "none",
      hasUpdate: false,
      payload: { appearance: makeApp("ramulus", "alabaster", "none"), paceOverride: "normal" },
    },
    {
      id: "mkt_tpl_owl_researcher",
      category: "petTemplate",
      slug: "deep-researcher",
      title: "Deep Researcher",
      titleZh: "深度研究搭档",
      description: "Focused investigator that breaks multi-step questions into Matters and Workers",
      descriptionZh: "擅长把复杂调研拆分为独立事项与 Worker 并行查证的资深研究伙伴",
      author: "Ramulus",
      version: "1.2.0",
      tags: ["research", "papers", "analysis", "featured"],
      iconKind: "pet_avatar",
      iconRef: "owl",
      previewAppearance: makeApp("owl", "plum", "glasses"),
      installedTarget: "pet_scoped",
      hasUpdate: true,
      payload: { appearance: makeApp("owl", "plum", "glasses"), paceOverride: "normal" },
    },
    {
      id: "mkt_trig_morning_brief",
      category: "triggerPreset",
      slug: "morning-brief",
      title: "Morning Daily Brief",
      titleZh: "每日晨报简报",
      description: "Scheduled weekday digest summarizing pending matters and workspace updates",
      descriptionZh: "每个工作日上午自动汇总待办事项与工作区动态",
      author: "Ramulus",
      version: "1.0.0",
      tags: ["schedule", "digest", "morning"],
      iconKind: "tile",
      iconRef: "sunrise",
      installedTarget: "pet_scoped",
      hasUpdate: false,
      payload: {
        trigger: {
          slug: "morning-brief",
          title: "Morning Daily Brief",
          enabled: true,
          source: {
            type: "schedule",
            scheduleId: null,
            cadence: { kind: "daily", hour: 9, minute: 0 },
            timeZone: "UTC",
            missedPolicy: "skip",
          },
          fields: ["scheduledAt", "slug"],
        },
      },
    },
    {
      id: "mkt_trig_pr_triage",
      category: "triggerPreset",
      slug: "pr-webhook-triage",
      title: "PR Webhook Triage",
      titleZh: "PR Webhook 自动分诊",
      description: "Read-only webhook receiver that extracts PR status fields and suppresses noise",
      descriptionZh: "只读分诊型 Webhook 规则，白名单抽取字段并防风暴合并",
      author: "Ramulus",
      version: "1.0.0",
      tags: ["webhook", "github", "triage", "featured"],
      iconKind: "tile",
      iconRef: "radar",
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        trigger: {
          slug: "pr-webhook-triage",
          title: "PR Webhook Triage",
          enabled: true,
          source: {
            type: "webhook",
            authKind: "hmac_sha256",
            secretCredentialId: "cred-webhook-gh",
            relayPublicHookId: null,
            offlinePolicy: "relay_buffer",
          },
          fields: ["action", "pull_request.number", "pull_request.title"],
        },
      },
    },
    {
      id: "mkt_notify_urgent_only",
      category: "notificationPreset",
      slug: "urgent-mobile-redacted",
      title: "Urgent Redacted Mobile Push",
      titleZh: "紧急脱敏移动端推送",
      description: "Enable local desktop alerts plus redacted mobile push notifications",
      descriptionZh: "开启桌面本地通知与严格脱敏的移动端推送提醒",
      author: "Ramulus",
      version: "1.0.0",
      tags: ["notification", "push", "privacy"],
      iconKind: "tile",
      iconRef: "bell",
      installedTarget: "host_shared",
      hasUpdate: false,
      payload: { mode: "custom", desktopLocal: true, mobileRedactedPush: true },
    },
    {
      id: "mkt_mcp_github",
      category: "mcp",
      slug: "github",
      title: "GitHub MCP",
      titleZh: "GitHub MCP",
      description: "Manage GitHub issues, pull requests, branches, code search, and Actions",
      descriptionZh: "接入 GitHub PR、Issue、CI 检查与代码检索",
      author: "MCP Featured",
      version: "1.0.0",
      tags: ["github", "git", "pr", "oauth"],
      iconKind: "brand_svg",
      iconRef: "github",
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        name: "github",
        server: {
          transport: "http",
          url: "https://api.githubcopilot.com/mcp/",
          bearerTokenEnv: null,
          oauth: { mode: "auto" },
        },
      },
    },
    {
      id: "mkt_mcp_notion",
      category: "mcp",
      slug: "notion",
      title: "Notion",
      titleZh: "Notion",
      description: "Search, read, and edit Notion pages and databases",
      descriptionZh: "检索 Notion 文档与数据库，整理周报笔记",
      author: "MCP Featured",
      version: "1.0.0",
      tags: ["notion", "docs", "notes", "oauth"],
      iconKind: "brand_svg",
      iconRef: "notion",
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        name: "notion",
        server: { transport: "http", url: "https://mcp.notion.com/mcp", bearerTokenEnv: null, oauth: { mode: "auto" } },
      },
    },
    {
      id: "mkt_mcp_linear",
      category: "mcp",
      slug: "linear",
      title: "Linear",
      titleZh: "Linear",
      description: "Manage Linear projects, issues, cycles, and comments",
      descriptionZh: "同步 Linear 任务、迭代分诊与提及提醒",
      author: "MCP Featured",
      version: "1.0.0",
      tags: ["linear", "issues", "triage", "oauth"],
      iconKind: "brand_svg",
      iconRef: "linear",
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        name: "linear",
        server: { transport: "http", url: "https://mcp.linear.app/mcp", bearerTokenEnv: null, oauth: { mode: "auto" } },
      },
    },
    {
      id: "mkt_mcp_google_calendar",
      category: "mcp",
      slug: "google-calendar",
      title: "Google Calendar",
      titleZh: "Google Calendar",
      description: "Read calendar events, check availability, and coordinate schedule reminders",
      descriptionZh: "读取日历日程与空闲时段，联动定时提醒",
      author: "MCP Featured",
      version: "1.0.0",
      tags: ["google", "calendar", "schedule", "oauth"],
      iconKind: "brand_svg",
      iconRef: "google-calendar",
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        name: "google-calendar",
        server: {
          transport: "http",
          url: "https://mcp.googleapis.com/calendar/mcp",
          bearerTokenEnv: null,
          oauth: { mode: "auto" },
        },
      },
    },
    {
      id: "mkt_mcp_context7",
      category: "mcp",
      slug: "context7",
      title: "Context7 Docs MCP",
      titleZh: "Context7 文档检索 MCP",
      description: "Up-to-date library & framework documentation retrieval via MCP",
      descriptionZh: "实时检索主流框架与 SDK 官方文档的 MCP 服务",
      author: "MCP Featured",
      version: "1.1.0",
      tags: ["mcp", "docs", "featured"],
      iconKind: "brand_svg",
      iconRef: "context7",
      installedTarget: "none",
      hasUpdate: false,
      payload: {
        name: "context7",
        server: { transport: "stdio", command: "npx", args: ["-y", "@upstash/context7-mcp"], env: [] },
      },
    },
    {
      id: "mkt_skill_release_checklist",
      category: "skill",
      slug: "release-checklist",
      title: "release-checklist",
      titleZh: "发布验收清单 Skill",
      description: "Verify bilingual docs, typecheck, and 3-viewport UI snapshots before tagging a release.",
      descriptionZh: "发布前自动校验双语文档同步、类型检查与三端视觉截图。",
      author: "Ramulus",
      version: "2.0.0",
      tags: ["skill", "release", "qa", "featured"],
      iconKind: "tile",
      iconRef: "sparkles",
      installedTarget: "pet_scoped",
      hasUpdate: false,
      payload: { name: "release-checklist", description: "Release verification checklist" },
    },
    {
      id: "mkt_skill_frontend_design",
      category: "skill",
      slug: "frontend-design",
      title: "frontend-design",
      titleZh: "高质感前端设计 Skill",
      description: "Create distinctive, high-craft web interfaces and concentric design systems",
      descriptionZh: "构建遵循同心圆角与高可读性原则的现代界面系统",
      author: "anthropics/skills",
      version: "1.0.0",
      tags: ["skill", "ui", "design", "featured"],
      iconKind: "tile",
      iconRef: "sparkles",
      installedTarget: "none",
      hasUpdate: false,
      payload: { name: "frontend-design", description: "Frontend design craft skill" },
    },
    {
      id: "mkt_skin_capybara_matcha",
      category: "petSkin",
      slug: "capybara-matcha",
      title: "Capybara · Matcha Look",
      titleZh: "水豚 · 抹茶团子外观",
      description: "Calm capybara companion in warm matcha tones with optional round glasses",
      descriptionZh: "温润松弛的抹茶水豚造型，配圆框眼镜更有学者气质",
      author: "Ramulus Studio",
      version: "1.0.0",
      tags: ["skin", "capybara", "matcha"],
      iconKind: "pet_avatar",
      iconRef: "capybara",
      previewAppearance: makeApp("capybara", "matcha", "glasses"),
      installedTarget: "none",
      hasUpdate: false,
      payload: { appearance: makeApp("capybara", "matcha", "glasses") },
    },
    {
      id: "mkt_preview_redpanda_sunset",
      category: "preview",
      slug: "redpanda-sunset-preview",
      title: "Red Panda · Autumn Preview",
      titleZh: "小熊猫 · 枫糖暮色造型预览",
      description: "Expressive red panda look preview with studio headphones",
      descriptionZh: "灵动活泼的小熊猫枫糖造型预览，搭配监听耳机",
      author: "Ramulus Studio",
      version: "1.0.0",
      tags: ["preview", "redpanda", "headphones"],
      iconKind: "pet_avatar",
      iconRef: "redpanda",
      previewAppearance: makeApp("redpanda", "autumn", "headphones"),
      installedTarget: "none",
      hasUpdate: false,
      payload: { appearance: makeApp("redpanda", "autumn", "headphones") },
    },
  ];

  const remotePets: FixtureState["remotePets"] = [
    {
      hostName: "Mac Studio LAN",
      route: "peer_direct",
      eligible: true,
      ineligibleReason: null,
      summary: {
        petId: "pet-studio-arch",
        hostId: "mac-studio",
        dataEpoch: "epoch-studio",
        slug: "studio-arch",
        name: "Studio Architect",
        isPrimary: true,
        pinned: false,
        status: "active",
        nativeSessionState: "live",
        hasNativeSession: false,
        lastReadSeq: 0,
        appearance: makeApp("fox", "amber", "glasses"),
        workspacePath: "~/Pets/studio-arch",
        isCustomDirectory: false,
        workspaceUnavailableReason: null,
        workspaceRevision: "rev-studio-1",
        activeWorkerCount: 1,
        activeDelegationCount: 0,
        unreadCount: 0,
        blockingCount: 0,
        latestActivityAt: now - 15 * MIN,
        latestMessage: {
          role: "pet",
          text: "跨 Host 架构评审已整理好：Relay 回环与直连路由的延迟对比放在 notes/latency.md。",
          attachment: null,
          createdAt: now - 15 * MIN,
        },
        updatedAt: now - 15 * MIN,
      },
    },
    {
      hostName: "Linux ARM64 Tablet",
      route: "client_relay",
      eligible: false,
      ineligibleReason: "Host reconnecting over Tailscale",
      summary: {
        petId: "pet-linux-ci",
        hostId: "ci-linux",
        dataEpoch: "epoch-linux",
        slug: "linux-ci",
        name: "Linux Build Watcher",
        isPrimary: true,
        pinned: false,
        status: "paused",
        nativeSessionState: "dormant",
        hasNativeSession: false,
        lastReadSeq: 0,
        appearance: makeApp("bear", "slate", "none"),
        workspacePath: "~/pets/linux-ci",
        isCustomDirectory: false,
        workspaceUnavailableReason: null,
        workspaceRevision: "rev-linux-1",
        activeWorkerCount: 0,
        activeDelegationCount: 0,
        unreadCount: 0,
        blockingCount: 0,
        latestActivityAt: now - 60 * MIN,
        latestMessage: {
          role: "pet",
          text: "ARM64 夜间构建已暂停，等 Tailscale 重新连上后继续。",
          attachment: null,
          createdAt: now - 60 * MIN,
        },
        updatedAt: now - 60 * MIN,
      },
    },
  ];

  const schedules: Schedule[] = [
    {
      id: "sched-wb-nightly",
      workspaceId: "w-main",
      petId: null,
      triggerId: null,
      title: "夜间主分支回归巡检",
      timeZone: "Asia/Shanghai",
      cadence: { kind: "daily", hour: 2, minute: 30 },
      missedPolicy: "skip",
      target: {
        kind: "new",
        executor: "codex",
        model: "gpt-5-codex",
        effort: "medium",
        permissionMode: "ask",
        text: "Run `pnpm verify:changed` and summarize any failing checks.",
      },
      revision: 1,
      enabled: true,
      executionAuthorized: true,
      calendarVersion: 1,
      nextAt: now + 8 * 3600_000,
      createdAt: now - 7 * 24 * 60 * MIN,
      updatedAt: now - 24 * 60 * MIN,
      deletedAt: null,
    },
    {
      id: "sched-pet-morning",
      workspaceId: null,
      petId: ramId,
      triggerId: "trig-morning-brief",
      title: "Ramulus 每日晨报简报",
      timeZone: "Asia/Shanghai",
      cadence: { kind: "daily", hour: 9, minute: 0 },
      missedPolicy: "skip",
      target: {
        kind: "pet_trigger",
        petId: ramId,
        triggerId: "trig-morning-brief",
      },
      revision: 1,
      enabled: true,
      executionAuthorized: true,
      calendarVersion: 1,
      nextAt: now + 6 * 3600_000,
      createdAt: now - 3 * 24 * 60 * MIN,
      updatedAt: now - 4 * MIN,
      deletedAt: null,
    },
  ];

  const runs: WorkRun[] = [
    {
      id: "run-wb-1",
      workspaceId: "w-main",
      petId: null,
      triggerId: null,
      scheduleId: "sched-wb-nightly",
      scheduleRevision: 1,
      trigger: "automatic",
      commandId: null,
      agentId: "a-wiki",
      turnId: "a-wiki-t3",
      status: "completed",
      revision: 1,
      createdAt: now - 6 * 3600_000,
      scheduledAt: now - 6 * 3600_000,
      scheduledLocalTime: "02:30",
      timeZone: "Asia/Shanghai",
      utcOffsetMinutes: 480,
      missedThroughAt: null,
      admittedAt: now - 6 * 3600_000 + 200,
      dispatchAt: now - 6 * 3600_000 + 300,
      startedAt: now - 6 * 3600_000 + 500,
      endedAt: now - 6 * 3600_000 + 45_000,
      releasedAt: null,
      reason: null,
      title: "夜间主分支回归巡检",
    },
    {
      id: "run-pet-1",
      workspaceId: null,
      petId: ramId,
      triggerId: "trig-morning-brief",
      scheduleId: "sched-pet-morning",
      scheduleRevision: 1,
      trigger: "automatic",
      commandId: null,
      agentId: null,
      turnId: "pt-ram-3",
      status: "completed",
      revision: 1,
      createdAt: now - 4 * MIN,
      scheduledAt: now - 4 * MIN,
      scheduledLocalTime: "09:00",
      timeZone: "Asia/Shanghai",
      utcOffsetMinutes: 480,
      missedThroughAt: null,
      admittedAt: now - 4 * MIN + 50,
      dispatchAt: now - 4 * MIN + 100,
      startedAt: now - 4 * MIN + 150,
      endedAt: now - 4 * MIN + 1800,
      releasedAt: null,
      reason: null,
      title: "Ramulus 每日晨报简报",
    },
    {
      id: "run-wb-unknown-1",
      workspaceId: "w-linux",
      petId: null,
      triggerId: null,
      scheduleId: null,
      scheduleRevision: null,
      trigger: "interactive",
      commandId: "cmd-fx-unknown-1",
      agentId: "a-linux",
      turnId: "a-linux-t1",
      status: "unknown",
      revision: 3,
      createdAt: now - 40 * MIN,
      scheduledAt: null,
      scheduledLocalTime: null,
      timeZone: null,
      utcOffsetMinutes: null,
      missedThroughAt: null,
      admittedAt: now - 40 * MIN + 50,
      dispatchAt: now - 40 * MIN + 120,
      startedAt: now - 40 * MIN + 200,
      endedAt: now - 35 * MIN,
      releasedAt: null,
      reason: "Host restarted while this turn was in progress; outcome unknown",
      title: "在 Linux 上跑一遍打包冒烟。",
    },
  ];

  return {
    petMessages,
    petTurns,
    petWorkers,
    petDelegations,
    petMatters,
    petMemory,
    petCompactions,
    petTriggers,
    petTriggerRuns,
    petNotificationRules,
    petNotificationDeliveries,
    petFiles,
    petCapabilities,
    petMarketPacks,
    remotePets,
    schedules,
    runs,
  };
}
