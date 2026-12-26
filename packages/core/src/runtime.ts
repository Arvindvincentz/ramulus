// Managed Runtime Layer and System Environment Doctor contracts.
// Shared across Host, Client SDK, Desktop, CLI, and Workbench UI.
import { z } from "zod";
import { VaultSecurityLevel } from "./accounts.ts";

export const ManagedRuntimeId = z.enum(["bun", "uv", "rg", "git", "ffmpeg"]);
export type ManagedRuntimeId = z.infer<typeof ManagedRuntimeId>;

export const MANAGED_RUNTIME_IDS: readonly ManagedRuntimeId[] = ["bun", "uv", "rg", "git", "ffmpeg"] as const;

export const RuntimeSource = z.enum(["bundled", "managed", "system", "override", "missing"]);
export type RuntimeSource = z.infer<typeof RuntimeSource>;

export const RuntimeHealthStatus = z.enum(["ready", "missing", "outdated", "installing", "error"]);
export type RuntimeHealthStatus = z.infer<typeof RuntimeHealthStatus>;

export const RuntimeMirrorPreset = z.enum(["official", "cn"]);
export type RuntimeMirrorPreset = z.infer<typeof RuntimeMirrorPreset>;

export const RuntimeStatusEntry = z.object({
  id: ManagedRuntimeId,
  /** Primary executable name (e.g. "bun", "uv", "rg", "git", "ffmpeg"). */
  command: z.string().min(1),
  /** Secondary shim aliases exposed in `<dataDir>/runtimes/bin` (e.g. `["bunx", "npx"]`, `["uvx"]`). */
  aliases: z.array(z.string()).default([]),
  required: z.boolean(),
  status: RuntimeHealthStatus,
  source: RuntimeSource,
  path: z.string().nullable(),
  version: z.string().nullable(),
  bundledAvailable: z.boolean(),
  installable: z.boolean(),
  /** Approximate download size in MB when installing on demand. */
  sizeHintMb: z.number().nonnegative(),
  error: z.string().nullable().default(null),
});
export type RuntimeStatusEntry = z.infer<typeof RuntimeStatusEntry>;

export const DoctorCheckCategory = z.enum(["runtime", "cli", "security", "storage", "network", "permissions"]);
export type DoctorCheckCategory = z.infer<typeof DoctorCheckCategory>;

export const DoctorCheckStatus = z.enum(["ok", "warn", "error"]);
export type DoctorCheckStatus = z.infer<typeof DoctorCheckStatus>;

export const DoctorCheckAction = z.enum(["install_runtime", "install_cli", "open_settings", "refresh"]);
export type DoctorCheckAction = z.infer<typeof DoctorCheckAction>;

export const CliBinaryState = z.enum(["installed", "missing", "outdated", "shadowed", "conflict", "unavailable"]);
export type CliBinaryState = z.infer<typeof CliBinaryState>;

export const CliBinaryStatus = z.object({
  command: z.enum(["ramulus", "ramulus-nightly", "ramulus-computer", "ramulus-computer-nightly"]),
  status: CliBinaryState,
  targetPath: z.string(),
  resolvedPath: z.string().nullable(),
  sourcePath: z.string().nullable(),
  managedByRamulus: z.boolean(),
  onPath: z.boolean(),
  version: z.string().nullable().default(null),
  detail: z.string().nullable().default(null),
});
export type CliBinaryStatus = z.infer<typeof CliBinaryStatus>;

export const BuiltinCatalogSummary = z.object({
  skills: z.number().int().nonnegative(),
  profiles: z.number().int().nonnegative(),
  suites: z.number().int().nonnegative(),
  topics: z.number().int().nonnegative(),
  dir: z.string().nullable(),
});
export type BuiltinCatalogSummary = z.infer<typeof BuiltinCatalogSummary>;

export const CliInstallStatus = z.object({
  installDir: z.string(),
  installDirOnPath: z.boolean(),
  pathHint: z.string().nullable(),
  ramulus: CliBinaryStatus,
  computer: CliBinaryStatus,
  builtins: BuiltinCatalogSummary,
});
export type CliInstallStatus = z.infer<typeof CliInstallStatus>;

export const CliInstallInput = z.object({
  force: z.boolean().optional(),
  includeComputer: z.boolean().optional(),
});
export type CliInstallInput = z.infer<typeof CliInstallInput>;

export const CliInstallActionResult = z.object({
  ok: z.boolean(),
  status: CliInstallStatus,
  message: z.string(),
});
export type CliInstallActionResult = z.infer<typeof CliInstallActionResult>;

export const DoctorCheckItem = z.object({
  id: z.string().min(1),
  category: DoctorCheckCategory,
  status: DoctorCheckStatus,
  /** Locale-neutral summary code resolved by client i18n. */
  code: z.string().min(1),
  /** Optional non-secret detail (paths, version, free GB, backend name). */
  detail: z.string().nullable().default(null),
  action: DoctorCheckAction.nullable().default(null),
  runtimeId: ManagedRuntimeId.nullable().default(null),
});
export type DoctorCheckItem = z.infer<typeof DoctorCheckItem>;

export const SystemDoctorReport = z.object({
  checkedAt: z.number().int(),
  platform: z.string(),
  arch: z.string(),
  nodeVersion: z.string(),
  electronAsNode: z.boolean(),
  vaultSecurityLevel: VaultSecurityLevel,
  managedBinDir: z.string(),
  bundledRuntimesDir: z.string().nullable(),
  diskFreeBytes: z.number().nonnegative().nullable(),
  runtimes: z.array(RuntimeStatusEntry),
  cli: CliInstallStatus.optional(),
  checks: z.array(DoctorCheckItem),
});
export type SystemDoctorReport = z.infer<typeof SystemDoctorReport>;

export const RuntimeInstallInput = z.object({
  runtimeId: ManagedRuntimeId,
  mirror: RuntimeMirrorPreset.optional(),
  force: z.boolean().optional(),
});
export type RuntimeInstallInput = z.infer<typeof RuntimeInstallInput>;

export const RuntimeInstallResult = z.object({
  ok: z.boolean(),
  runtime: RuntimeStatusEntry,
  message: z.string(),
});
export type RuntimeInstallResult = z.infer<typeof RuntimeInstallResult>;

/** Structured hint surfaced when an MCP server, Skill installer, or Agent fails with missing binary (`ENOENT`). */
export const MissingRuntimeHint = z.object({
  command: z.string().min(1),
  runtimeId: ManagedRuntimeId,
});
export type MissingRuntimeHint = z.infer<typeof MissingRuntimeHint>;

/** Maps common CLI binary names to the ManagedRuntimeId that provides them. */
export function inferManagedRuntimeForCommand(command: string): ManagedRuntimeId | null {
  const base = command
    .trim()
    .replace(/^["']|["']$/g, "")
    .split(/[/\\]/)
    .pop()
    ?.replace(/\.(exe|cmd|bat)$/i, "")
    .toLowerCase();
  switch (base) {
    case "bun":
    case "bunx":
    case "npx":
    case "npm":
    case "node":
      return "bun";
    case "uv":
    case "uvx":
    case "python":
    case "python3":
    case "pip":
    case "pip3":
      return "uv";
    case "rg":
    case "ripgrep":
      return "rg";
    case "git":
      return "git";
    case "ffmpeg":
    case "ffprobe":
      return "ffmpeg";
    default:
      return null;
  }
}

export const SystemDoctorRoutes = {
  doctor: "/api/system/doctor",
  installRuntime: "/api/system/runtime/install",
  cliStatus: "/api/system/cli",
  nativeCli: "/api/system/cli/native",
  cliInstall: "/api/system/cli/install",
  cliUninstall: "/api/system/cli/uninstall",
} as const;
