// Public entry for @ramulus/agents. Responsibilities and boundaries: ../README.md
import { type AgentAdapter, sortByExecutorOrder } from "@ramulus/core";
import { createAcpAdapter, geminiConfig, opencodeConfig } from "./acp.ts";
import { additionalAcpAgents } from "./acp-agents.ts";
import { createClaudeAdapter } from "./claude.ts";
import { createCodexAdapter } from "./codex.ts";
import { captureInstallationDirs } from "./internal/process.ts";
import { createPiAdapter } from "./pi.ts";
import type { AdapterOptions } from "./types.ts";

/** External Agents in the canonical order shown in the executor picker. */
export function createAgentAdapters(options: Partial<AdapterOptions> = {}): AgentAdapter[] {
  const resolved = captureInstallationDirs({ ...options, env: options.env ?? process.env });
  return sortByExecutorOrder([
    createCodexAdapter(resolved),
    createClaudeAdapter(resolved),
    createPiAdapter(resolved),
    createAcpAdapter(opencodeConfig, resolved),
    createAcpAdapter(geminiConfig, resolved),
    ...additionalAcpAgents.map((config) => createAcpAdapter(config, resolved)),
  ]);
}

export type { AcpAgentConfig, NormalizedAcpPromptUsage } from "./acp.ts";
export { createAcpAdapter, geminiConfig, normalizeAcpPromptUsage, opencodeConfig } from "./acp.ts";
export {
  ACP_REGISTRY_BUILTIN_MAP,
  acpBinaryDigest,
  fetchAcpRegistryCatalog,
  installAcpRegistryBinary,
  OFFICIAL_ACP_REGISTRY_URL,
  type ParsedAcpRegistry,
  preferredAcpChannel,
  resolveAcpBinaryTarget,
  resolveAcpPlatformKeys,
  slugifyCustomAcpId,
  supportedAcpChannels,
} from "./acp-registry.ts";
export {
  buildCustomAcpConfig,
  buildCustomAgentManifest,
  createCustomAcpAdapter,
  testCustomAcpConnection,
} from "./custom-acp.ts";
export {
  type AgentRelease,
  agentDistributionSupported,
  agentDistributions,
  compareAgentVersions,
  type ManagedExecutor,
  resolveAgentRelease,
  stageAgentRelease,
} from "./distribution.ts";
export type { FakeAdapter, FakeForkOptions, FakeScript, FakeSession, FakeStep, FakeTurn } from "./fake.ts";
export { createFakeAdapter, fakeText } from "./fake.ts";
export { AGY_API_KEY_MODE_ENV, miniMaxConfigDir } from "./internal/acp-discovery.ts";
export {
  isAnonymousMagpieKey,
  MAGPIE_ACP_BINDING_ENV,
  MAGPIE_ACP_KEY_ENV,
  MAGPIE_ACP_URL_ENV,
  magpieProfileDirectory,
  verifyLocalMagpieModels,
} from "./internal/acp-magpie.ts";
export {
  CHUNK_SIZE,
  DEFAULT_HEAD_BYTES,
  DEFAULT_MAX_FULL_SCAN_BYTES,
  DEFAULT_TAIL_BYTES,
  MAX_LINE_BYTES,
  type ReadBoundedJsonlTurnsOptions,
  type ReadBoundedJsonlTurnsResult,
  type ReadJsonlHeadOptions,
  type ReadJsonlHeadResult,
  type ReadJsonlTailOptions,
  type ReadJsonlTailResult,
  readBoundedJsonlTurns,
  readJsonlHead,
  readJsonlTail,
  type StreamJsonlOptions,
  type StreamJsonlResult,
  streamJsonlLines,
} from "./internal/bounded-jsonl.ts";
export { AgentError } from "./internal/errors.ts";
export { redact, registerSecretRedactor } from "./internal/json.ts";
export { vaultEnvVarName } from "./internal/library.ts";
export { formatPromptText, imageAttachmentsOf, readImageBase64 } from "./internal/mentions.ts";
export {
  detectNativeGatewayForExecutor,
  discoverNativeLoopbackGateways,
  isLocalMagpieEndpoint,
  isLoopbackUrl,
  type NativeDetectedGateway,
  stripJsonProviderSecrets,
  stripYamlInlineApiKeys,
} from "./internal/native-gateways.ts";
export { parseVersion } from "./internal/probe.ts";
export {
  type AgentLauncher,
  binaryOverrideVar,
  findAgentBinary,
  invalidateBinaryCache,
  prepareAgentSpawn,
  runCommand,
  setAgentSessionLauncher,
  withDiscoveryPriority,
} from "./internal/process.ts";
export {
  buildSkillRouterDescription,
  buildSystemSkillRouterDescription,
  isBuiltinSystemSkill,
  isSkillRoutable,
  SKILL_ROUTER_NAME,
  SYSTEM_SKILL_ROUTER_NAME,
  stageSkillsWithRouter,
  stageSystemSkillRouter,
  writeSkillDir,
} from "./internal/skill-router.ts";
export {
  isHiddenInternalCommand,
  normalizeSlashName,
  parseAcpCommands,
  parseClaudeCommands,
  parseCodexSkills,
  parsePiCommands,
  stripNativePaths,
  stripScopeSuffix,
} from "./internal/slash-commands.ts";
export { renderSubagentFile, type SubagentSpec } from "./internal/subagents.ts";
export { isWindowsLauncher, windowsCandidates, windowsDirectories, windowsEnv } from "./internal/windows-launch.ts";
export {
  listManagedVersions,
  type ManagedReleaseRecord,
  pruneOldManagedVersions,
  publishManagedBinary,
  readManagedBinary,
  recordManagedStageMeta,
  removeManagedBinary,
  rollbackManagedBinary,
} from "./managed-binary.ts";
export {
  DEFAULT_INCREMENTAL_SCAN_BYTES,
  type DiscoverDiskNativeSessionsOptions,
  discoverDiskNativeSessions,
  type ExtractDiskNativeSessionInput,
  extractDiskNativeSessionIncremental,
  LARGE_HISTORY_FULL_SCAN_MAX_BYTES,
  MAX_INDEX_TEXT_PER_SESSION,
  type NativeDiskExecutor,
  type NativeDiskScanTarget,
  type NativeHistoryPageResult,
  type NativeSessionExtractDoc,
  type NativeSessionIncrementalResult,
  normalizeCwdKey,
  paginateNativeHistoryTurns,
  type ReadDiskNativeHistoryPageInput,
  readDiskNativeHistoryPage,
  resolveClaudeProjectsRoot,
  resolveCodexRoot,
  resolveDefaultNativeRoots,
  resolveDiskNativeSessionFile,
  resolveGrokSessionsRoot,
  resolvePiSessionsRoot,
} from "./native-history.ts";
export {
  checkExecutorHooksDisabled,
  detectInstalledExecutor,
  getNativeSyncSpec,
  NATIVE_SYNC_PATH_ENV_VARS,
  NATIVE_SYNC_SPECS,
  type NativeHookFormat,
  type NativeMcpFormat,
  type NativeProjectSyncSpec,
  type NativeSubagentFormat,
  type NativeSyncTargetSpec,
  resolveNativeSyncPaths,
  stripNativeSyncPathEnv,
} from "./native-sync-spec.ts";
export {
  type NativeRateLimitSnapshot,
  type NativeUsageRecord,
  type NativeUsageRootTarget,
  NativeUsageScanCache,
  type NativeUsageScanResult,
  type NativeUsageSourceId,
  type NativeUsageSourceScanInfo,
  type ReadOnlySqliteQueryRow,
  type ReadOnlySqliteRunner,
  resolveDefaultNativeUsageRoots,
  type ScanNativeUsageOptions,
  scanNativeUsage,
} from "./native-usage.ts";
export {
  AGENT_MANIFESTS,
  type AgentManifestEntry,
  getAgentManifest,
  listAgentManifests,
  type NativeEnvDetectionSpec,
  type NativeInstallerSpec,
  type ProfileIsolationSpec,
  toManifestSummary,
} from "./registry.ts";
export {
  parseByteSize,
  parseCliProgressLine,
  type SoftwareProgressUpdate,
  SpeedTracker,
  stripAnsi,
} from "./software/progress.ts";
export {
  detectInstalledVersionFromPath,
  detectInstallProvenance,
  inspectNativeEnvironment,
  type ProvenanceOptions,
} from "./software/provenance.ts";
export {
  checkLatestAgentVersion,
  type DetectedToolchains,
  describeUpdateStrategy,
  detectToolchains,
  resolveSoftwareCapabilities,
  type SoftwareCapabilities,
  strategyLabel,
} from "./software/recipes.ts";
export {
  ensureUserBinSymlink,
  removeUserBinSymlinkIfPointingTo,
  runNativeInstall,
  runNativeRollback,
  runNativeUninstall,
  runNativeUpdate,
  type SoftwareRunCallbacks,
} from "./software/runner.ts";
