// System Environment Doctor: aggregates managed runtime status, vault security level,
// disk free space, and structured actionable diagnostics.
import { statfsSync } from "node:fs";
import type { CliInstallStatus, DoctorCheckItem, SystemDoctorReport, VaultSecurityLevel } from "@ramulus/core";
import type { ProfileCatalog } from "@ramulus/profile";
import { isElectronAsNode } from "../util/cli-shim.ts";
import { inspectCliInstallStatus } from "./cli-install.ts";
import type { RuntimeManager } from "./manager.ts";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;
const DISK_LOW_BYTES = 2 * GIB;
const DISK_CRITICAL_BYTES = 512 * MIB;

export interface BuildDoctorReportOptions {
  runtimeManager: RuntimeManager;
  dataDir: string;
  vaultSecurityLevel: VaultSecurityLevel;
  profileCatalog?: ProfileCatalog;
  home?: string;
  cliInstallDir?: string;
  env?: NodeJS.ProcessEnv;
  fresh?: boolean;
  signal?: AbortSignal;
  cliStatus?: CliInstallStatus;
  extraChecks?: readonly DoctorCheckItem[];
  now?: () => number;
}

function readDiskFreeBytes(dir: string): number | null {
  try {
    const st = statfsSync(dir);
    const free = Number(st.bavail) * Number(st.bsize);
    return Number.isFinite(free) && free >= 0 ? Math.floor(free) : null;
  } catch {
    return null;
  }
}

function formatBytesGiB(bytes: number): string {
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GB`;
  return `${Math.round(bytes / MIB)} MB`;
}

export async function buildDoctorReport(options: BuildDoctorReportOptions): Promise<SystemDoctorReport> {
  const env = options.env ?? options.runtimeManager.resolveEnv();

  const runtimes = await options.runtimeManager.inspectAll({
    ...(options.fresh !== undefined ? { fresh: options.fresh } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  const diskFreeBytes = readDiskFreeBytes(options.dataDir);
  const checks: DoctorCheckItem[] = [];

  for (const rt of runtimes) {
    if (rt.status === "ready") {
      checks.push({
        id: `runtime.${rt.id}`,
        category: "runtime",
        status: "ok",
        code: "runtime.ready",
        detail: `${rt.source}${rt.version ? ` · ${rt.version}` : ""}${rt.path ? ` (${rt.path})` : ""}`,
        action: null,
        runtimeId: rt.id,
      });
    } else if (rt.status === "installing") {
      checks.push({
        id: `runtime.${rt.id}`,
        category: "runtime",
        status: "warn",
        code: "runtime.installing",
        detail: rt.command,
        action: "refresh",
        runtimeId: rt.id,
      });
    } else if (rt.status === "error") {
      checks.push({
        id: `runtime.${rt.id}`,
        category: "runtime",
        status: "error",
        code: "runtime.error",
        detail: rt.error ?? rt.path ?? rt.command,
        action: rt.installable ? "install_runtime" : "refresh",
        runtimeId: rt.id,
      });
    } else {
      checks.push({
        id: `runtime.${rt.id}`,
        category: "runtime",
        status: rt.required ? "error" : "warn",
        code: rt.required ? "runtime.missing" : "runtime.optional_missing",
        detail: rt.command,
        action: rt.installable ? "install_runtime" : "refresh",
        runtimeId: rt.id,
      });
    }
  }

  // Vault security backend check
  const vaultStrong =
    options.vaultSecurityLevel === "os_keychain" ||
    options.vaultSecurityLevel === "os_keyring" ||
    options.vaultSecurityLevel === "os_dpapi" ||
    options.vaultSecurityLevel === "external_env_key";
  checks.push({
    id: "security.vault",
    category: "security",
    status: vaultStrong ? "ok" : "warn",
    code: vaultStrong ? "security.vault.protected" : "security.vault.file_fallback",
    detail: options.vaultSecurityLevel,
    action: vaultStrong ? null : "open_settings",
    runtimeId: null,
  });

  // Disk free space check
  if (diskFreeBytes === null) {
    checks.push({
      id: "storage.disk_free",
      category: "storage",
      status: "warn",
      code: "storage.disk_unknown",
      detail: null,
      action: null,
      runtimeId: null,
    });
  } else if (diskFreeBytes < DISK_CRITICAL_BYTES) {
    checks.push({
      id: "storage.disk_free",
      category: "storage",
      status: "error",
      code: "storage.disk_critical",
      detail: `${formatBytesGiB(diskFreeBytes)} free`,
      action: null,
      runtimeId: null,
    });
  } else if (diskFreeBytes < DISK_LOW_BYTES) {
    checks.push({
      id: "storage.disk_free",
      category: "storage",
      status: "warn",
      code: "storage.disk_low",
      detail: `${formatBytesGiB(diskFreeBytes)} free`,
      action: null,
      runtimeId: null,
    });
  } else {
    checks.push({
      id: "storage.disk_free",
      category: "storage",
      status: "ok",
      code: "storage.disk_ok",
      detail: `${formatBytesGiB(diskFreeBytes)} free`,
      action: null,
      runtimeId: null,
    });
  }

  // CLI PATH & built-in capabilities check
  const cli =
    options.cliStatus ??
    inspectCliInstallStatus({
      dataDir: options.dataDir,
      env,
      platform: options.runtimeManager.platform,
      ...(options.home ? { home: options.home } : {}),
      ...(options.cliInstallDir ? { installDir: options.cliInstallDir } : {}),
      ...(options.profileCatalog ? { profileCatalog: options.profileCatalog } : {}),
    });
  if (cli.ramulus.status === "installed" && cli.installDirOnPath) {
    checks.push({
      id: "cli.ramulus",
      category: "cli",
      status: "ok",
      code: "cli_installed",
      detail: `${cli.ramulus.targetPath}${cli.computer.status === "installed" ? ` · ${cli.computer.command} ready` : ""}`,
      action: null,
      runtimeId: null,
    });
  } else if (cli.ramulus.status === "installed" && !cli.installDirOnPath) {
    checks.push({
      id: "cli.ramulus",
      category: "cli",
      status: "warn",
      code: "cli_path_missing",
      detail: cli.pathHint ?? cli.installDir,
      action: null,
      runtimeId: null,
    });
  } else if (cli.ramulus.status === "outdated") {
    checks.push({
      id: "cli.ramulus",
      category: "cli",
      status: "warn",
      code: "cli_outdated",
      detail: cli.ramulus.detail ?? cli.ramulus.targetPath,
      action: "install_cli",
      runtimeId: null,
    });
  } else if (cli.ramulus.status === "shadowed") {
    checks.push({
      id: "cli.ramulus",
      category: "cli",
      status: "warn",
      code: "cli_shadowed",
      detail: cli.ramulus.detail ?? cli.ramulus.resolvedPath,
      action: null,
      runtimeId: null,
    });
  } else if (cli.ramulus.status === "conflict") {
    checks.push({
      id: "cli.ramulus",
      category: "cli",
      status: "warn",
      code: "cli_conflict",
      detail: cli.ramulus.detail ?? cli.ramulus.targetPath,
      action: "install_cli",
      runtimeId: null,
    });
  } else {
    checks.push({
      id: "cli.ramulus",
      category: "cli",
      status: "ok",
      code: "cli_missing",
      detail: cli.ramulus.targetPath,
      action: "install_cli",
      runtimeId: null,
    });
  }

  if (options.extraChecks?.length) {
    checks.push(...options.extraChecks);
  }

  return {
    checkedAt: Math.trunc((options.now ?? Date.now)()),
    platform: options.runtimeManager.platform,
    arch: options.runtimeManager.arch,
    nodeVersion: process.version,
    electronAsNode: isElectronAsNode(env),
    vaultSecurityLevel: options.vaultSecurityLevel,
    managedBinDir: options.runtimeManager.managedBinDir,
    bundledRuntimesDir: options.runtimeManager.bundledRuntimesDir,
    diskFreeBytes,
    runtimes,
    cli,
    checks,
  };
}
