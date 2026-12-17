import { execFile } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { basename, join, resolve } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import type {
  LocalHostDiagnostics,
  LocalHostIssueCode,
  LocalHostPortOccupant,
  LocalHostRecoveryOption,
  LocalHostStatus,
} from "./index.ts";
import { ramulusHostPort, ramulusProductName } from "./paths.ts";
import {
  type Discovery,
  discoveryPath,
  type Journal,
  type ListenOverride,
  type Observation,
  portOfUrl,
  readJson,
  type ServiceConfig,
  serviceDir,
} from "./private-state.ts";

const execFileAsync = promisify(execFile);
// Cold PowerShell + CIM probes on Windows routinely take 2-4s under load, whereas POSIX lsof/ps complete well under 1.5s.
const PROBE_TIMEOUT_MS = process.platform === "win32" ? 6_000 : 1_500;
const LOG_TAIL_BYTES = 12_288;

export function redactSensitiveText(input: string): string {
  return stripVTControlCharacters(input)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, "Bearer [REDACTED]")
    .replace(/(--?(?:token|api-?key|secret|password)\s+)(["']?)[^\s"']+\2/gi, "$1[REDACTED]")
    .replace(/(\b(?:token|api_?key|secret|password|authorization)\s*[:=]\s*)(["']?)[^\s"',;)}]+\2/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|[a-f0-9]{48,})\b/gi, "[REDACTED]");
}

function normalizePath(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return resolve(value);
  }
}

function readTailLines(filePath: string, maxLines: number): string[] {
  try {
    const size = statSync(filePath).size;
    if (size <= 0) return [];
    const len = Math.min(size, LOG_TAIL_BYTES);
    const start = size - len;
    const buf = Buffer.alloc(len);
    const fd = openSync(filePath, "r");
    try {
      readSync(fd, buf, 0, len, start);
    } finally {
      closeSync(fd);
    }
    const raw = redactSensitiveText(buf.toString("utf8"));
    const lines = raw
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0);
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}

function readRedactedLogTail(home: string, maxLines = 20): string[] {
  const dir = serviceDir(home);
  const hostLines = readTailLines(join(dir, "host.log"), maxLines);
  const supLines = readTailLines(join(dir, "supervisor.log"), Math.max(6, Math.floor(maxLines / 2)));
  if (hostLines.length > 0 && supLines.length === 0) return hostLines.slice(-maxLines);
  if (supLines.length > 0 && hostLines.length === 0) return supLines.slice(-maxLines);
  if (hostLines.length === 0 && supLines.length === 0) return [];
  const merged = [
    ...supLines.slice(-Math.min(6, supLines.length)).map((line) => `[supervisor] ${line}`),
    ...hostLines.slice(-Math.max(1, maxLines - Math.min(6, supLines.length))).map((line) => `[host] ${line}`),
  ];
  return merged.slice(-maxLines);
}

function tryBindPort(host: string, port: number): Promise<number | null> {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.unref();
    server.once("error", () => {
      resolvePort(null);
    });
    server.listen({ host, port, exclusive: true }, () => {
      const addr = server.address();
      const boundPort = addr && typeof addr !== "string" ? addr.port : null;
      server.close(() => resolvePort(boundPort));
    });
  });
}

export async function findFreeLoopbackPort(
  host = "127.0.0.1",
  preferredStart = 4318,
  attempts = 24,
): Promise<number | null> {
  const bindHost = host === "[::1]" ? "::1" : host === "localhost" ? "127.0.0.1" : host;
  const start = Math.max(1025, Math.min(65000, Math.floor(preferredStart)));
  for (let offset = 0; offset < attempts; offset += 1) {
    const candidate = start + offset;
    if (candidate > 65535) break;
    const bound = await tryBindPort(bindHost, candidate);
    if (bound !== null) return bound;
  }
  return tryBindPort(bindHost, 0);
}

async function runProbe(command: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return null;
  }
}

export function parseSupervisorHomeFromArgs(args: string): string | null {
  if (
    !args ||
    (!args.includes("supervisor.mjs") && !args.includes("supervisor.js") && !args.includes("supervisor.ts"))
  ) {
    return null;
  }
  const start = args.indexOf("{");
  const end = args.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  const raw = args.slice(start, end + 1);
  // On Windows, Win32_Process.CommandLine preserves CreateProcessW argv quoting where `"` is escaped as `\"`
  // and N preceding backslashes become `2N+1` backslashes before `"`.
  const unescapedWin32 = raw.replace(
    /(\\+)"/g,
    (_match, slashes: string) => `${"\\".repeat(Math.floor(slashes.length / 2))}"`,
  );
  for (const candidate of unescapedWin32 === raw ? [raw] : [raw, unescapedWin32]) {
    try {
      const parsed = JSON.parse(candidate) as { home?: unknown };
      if (typeof parsed?.home === "string" && parsed.home.trim()) return parsed.home.trim();
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function looksLikeRamulusHostCommand(args: string): boolean {
  if (!args) return false;
  return (
    /ramulus[\\/](?:apps[\\/])?host\b/i.test(args) ||
    /@ramulus[\\/]host\b/i.test(args) ||
    /host-service[\\/]src[\\/]testing[\\/]host\.ts\b/i.test(args) ||
    /ramulus-host(?:\.(?:m?js|cjs|ts))?\b/i.test(args) ||
    (/(?:host\.mjs|host\/dist\/cli\.js|host\/src\/cli\.ts)/i.test(args) && /--listen\b/.test(args))
  );
}

interface PosixProcessInfo {
  pid: number;
  ppid: number;
  uid: number;
  comm: string;
  args: string;
}

async function readPosixProcess(pid: number): Promise<PosixProcessInfo | null> {
  const out = await runProbe("ps", ["-ww", "-o", "pid=,ppid=,uid=,comm=,args=", "-p", String(pid)]);
  if (!out) return null;
  const line = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return null;
  const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
  if (!match) return null;
  const args = (match[5] ?? "").trim();
  const argv0 = args.split(/\s+/)[0] ?? "";
  const comm = basename(argv0 || match[4] || "") || "process";
  return {
    pid: Number(match[1]),
    ppid: Number(match[2]),
    uid: Number(match[3]),
    comm,
    args,
  };
}

async function findListeningPidPosix(port: number): Promise<number | null> {
  const lsofOut = await runProbe("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"]);
  if (lsofOut) {
    for (const line of lsofOut.split(/\r?\n/)) {
      if (line.startsWith("p")) {
        const pid = Number(line.slice(1).trim());
        if (Number.isSafeInteger(pid) && pid > 0) return pid;
      }
    }
  }
  if (process.platform === "linux") {
    const ssOut = await runProbe("ss", ["-ltnp", `sport = :${port}`]);
    if (ssOut) {
      const m = /pid=(\d+)/.exec(ssOut);
      if (m?.[1]) {
        const pid = Number(m[1]);
        if (Number.isSafeInteger(pid) && pid > 0) return pid;
      }
    }
  }
  return null;
}

async function readPosixProcessHome(pid: number): Promise<string | null> {
  if (process.platform === "linux") {
    try {
      const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
      for (const entry of raw.split("\0")) {
        if (entry.startsWith("RAMULUS_HOME=")) {
          const val = entry.slice("RAMULUS_HOME=".length).trim();
          if (val) return val;
        }
      }
    } catch {
      // Ignore permission errors on other users' processes.
    }
  }
  const cwdOut = await runProbe("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
  if (cwdOut) {
    for (const line of cwdOut.split(/\r?\n/)) {
      if (line.startsWith("n") && line.length > 1) {
        const cwd = line.slice(1).trim();
        if (cwd && cwd !== "/") return cwd;
      }
    }
  }
  return null;
}

async function inspectPortOccupantWindows(
  port: number,
  currentHome: string,
  observation?: Observation,
): Promise<LocalHostPortOccupant | null> {
  const script = [
    `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1;`,
    `if (-not $c) { exit 0 };`,
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue;`,
    `$pp = if ($p -and $p.ParentProcessId) { Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)" -ErrorAction SilentlyContinue } else { $null };`,
    `[pscustomobject]@{ pid=$c.OwningProcess; name=$p.Name; cmd=$p.CommandLine; ppid=$p.ParentProcessId; pcmd=$pp.CommandLine } | ConvertTo-Json -Compress`,
  ].join(" ");
  const out = await runProbe("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
  if (!out?.trim()) return null;
  try {
    const parsed = JSON.parse(out.trim()) as {
      pid?: number;
      name?: string;
      cmd?: string;
      ppid?: number;
      pcmd?: string;
    };
    if (!parsed.pid || !Number.isSafeInteger(parsed.pid)) return null;
    const args = typeof parsed.cmd === "string" ? parsed.cmd : "";
    const parentArgs = typeof parsed.pcmd === "string" ? parsed.pcmd : "";
    const supervisorHome = parseSupervisorHomeFromArgs(parentArgs);
    const supervisorPid = supervisorHome && parsed.ppid ? parsed.ppid : null;
    const observedRamulus = observation?.kind === "unconfirmed" && observation.reason === "ramulus_other_home";
    const isRamulusHost = Boolean(observedRamulus || supervisorHome || looksLikeRamulusHostCommand(args));
    const ramulusHome = isRamulusHost ? supervisorHome : null;
    const sameHome = Boolean(ramulusHome && normalizePath(ramulusHome) === normalizePath(currentHome));
    return {
      pid: parsed.pid,
      processName: parsed.name || "process",
      command: args ? redactSensitiveText(args).slice(0, 260) : null,
      isRamulusHost,
      ramulusHome,
      supervisorPid,
      sameHome,
      sameUser: true,
    };
  } catch {
    return null;
  }
}

export async function inspectPortOccupant(
  port: number,
  currentHome: string,
  observation?: Observation,
): Promise<LocalHostPortOccupant | null> {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  if (process.platform === "win32") {
    return inspectPortOccupantWindows(port, currentHome, observation);
  }
  const pid = await findListeningPidPosix(port);
  if (!pid) return null;
  const info = await readPosixProcess(pid);
  if (!info) return null;
  const parent = info.ppid > 1 ? await readPosixProcess(info.ppid) : null;
  const supervisorHome = parent ? parseSupervisorHomeFromArgs(parent.args) : null;
  const supervisorPid = supervisorHome && parent ? parent.pid : null;
  const observedRamulus = observation?.kind === "unconfirmed" && observation.reason === "ramulus_other_home";
  const isRamulusHost = Boolean(observedRamulus || supervisorHome || looksLikeRamulusHostCommand(info.args));
  let ramulusHome = supervisorHome;
  if (isRamulusHost && !ramulusHome) {
    ramulusHome = await readPosixProcessHome(pid);
  }
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  const sameUser = currentUid === null ? true : info.uid === currentUid;
  const sameHome = Boolean(ramulusHome && normalizePath(ramulusHome) === normalizePath(currentHome));
  return {
    pid: info.pid,
    processName: info.comm || "process",
    command: info.args ? redactSensitiveText(info.args).slice(0, 260) : null,
    isRamulusHost,
    ramulusHome,
    supervisorPid,
    sameHome,
    sameUser,
  };
}

/** Only a verified same-channel supervisor can be displaced by explicit recovery.
 * Older supervisors predate Nightly and belong to the official application. */
export function canTakeOverPort(config: ServiceConfig, occupant: LocalHostPortOccupant): boolean {
  if (!occupant.sameUser || !occupant.isRamulusHost || !occupant.ramulusHome || !occupant.supervisorPid) return false;
  try {
    const owner = readJson<Discovery>(discoveryPath(occupant.ramulusHome));
    return (
      owner?.pid === occupant.supervisorPid &&
      owner.target === config.baseUrl &&
      (owner.distribution === "nightly") === (config.distribution === "nightly")
    );
  } catch {
    return false;
  }
}

export interface BuildDiagnosticsParams {
  config: ServiceConfig;
  status: LocalHostStatus;
  observation: Observation;
  journal: Journal;
  listenOverride: ListenOverride | null;
  deepProbe: boolean;
  supervisorOutdated?: boolean;
  supervisorSessionMismatch?: boolean;
  entryChanged?: boolean;
}

export async function buildLocalHostDiagnostics(params: BuildDiagnosticsParams): Promise<LocalHostDiagnostics> {
  const {
    config,
    status,
    observation,
    journal,
    listenOverride,
    deepProbe,
    supervisorOutdated,
    supervisorSessionMismatch,
    entryChanged,
  } = params;
  const port = portOfUrl(config.baseUrl);
  const defaultPort = portOfUrl(
    config.defaultBaseUrl ?? `http://127.0.0.1:${ramulusHostPort(config.distribution ?? "stable")}`,
  );
  const portPinnedByEnv = Boolean(config.pinnedByEnv);
  const autoFallbackFromPort = listenOverride?.autoFallbackFrom ?? null;
  const hostBuildOutdated = Boolean(
    status.state === "running" &&
      status.instance?.managed &&
      status.instance.entryRevision &&
      status.candidate?.revision &&
      status.instance.entryRevision !== status.candidate.revision,
  );
  const buildOutdated = Boolean(
    hostBuildOutdated ||
      (status.state === "running" &&
        status.instance?.managed &&
        (supervisorOutdated || supervisorSessionMismatch || entryChanged)),
  );

  const shouldProbePort =
    deepProbe ||
    status.state === "unconfirmed" ||
    status.state === "cleanup_failed" ||
    Boolean(status.operation && !status.operation.settled);

  let occupant: LocalHostPortOccupant | null = null;
  if (shouldProbePort && status.connection !== "connected") {
    occupant = await inspectPortOccupant(port, config.home, observation);
  }

  let issue: LocalHostIssueCode = "none";
  if (!status.candidate && (status.state === "absent" || status.state === "closed")) {
    issue = "runtime_missing";
  } else if (status.state === "cleanup_failed") {
    issue = "cleanup_failed";
  } else if (status.operation && !status.operation.settled) {
    issue = "unresolved_operation";
  } else if (status.state === "unconfirmed") {
    if (occupant) {
      if (occupant.sameHome) {
        issue = "stale_lock";
      } else if (occupant.isRamulusHost) {
        issue = "port_conflict_ramulus";
      } else {
        issue = "port_conflict_foreign";
      }
    } else if (observation.kind === "unconfirmed" && observation.reason === "ramulus_other_home") {
      issue = "port_conflict_ramulus";
    } else if (observation.kind === "unconfirmed" && observation.reason === "non_ramulus_service") {
      issue = "port_conflict_foreign";
    } else if (journal.managed) {
      issue = "stale_lock";
    } else {
      issue = "unresponsive";
    }
  } else if ((status.state === "absent" || status.state === "closed") && status.startup === "suppressed") {
    issue = "startup_suppressed";
  } else if (buildOutdated) {
    issue = "build_outdated";
  }

  let suggestedPort: number | null = null;
  const isConflict = issue === "port_conflict_ramulus" || issue === "port_conflict_foreign";
  if (!portPinnedByEnv && (isConflict || (deepProbe && status.connection !== "connected"))) {
    const hostname = new URL(config.baseUrl).hostname;
    suggestedPort = await findFreeLoopbackPort(hostname, Math.max(defaultPort + 1, port + 1));
  }

  const recoveryOptions: LocalHostRecoveryOption[] = [];
  if (issue === "port_conflict_ramulus") {
    if (!portPinnedByEnv && suggestedPort !== null) {
      recoveryOptions.push({ strategy: "switch_port", recommended: true, port: suggestedPort });
    }
    if (occupant && canTakeOverPort(config, occupant)) {
      recoveryOptions.push({
        strategy: "takeover_port",
        requiresConfirm: true,
        targetPid: occupant.supervisorPid ?? occupant.pid,
      });
    }
  } else if (issue === "port_conflict_foreign") {
    if (!portPinnedByEnv && suggestedPort !== null) {
      recoveryOptions.push({ strategy: "switch_port", recommended: true, port: suggestedPort });
    }
  } else if (
    issue === "cleanup_failed" ||
    issue === "stale_lock" ||
    issue === "unresolved_operation" ||
    issue === "unresponsive"
  ) {
    recoveryOptions.push({
      strategy: "reset_and_start",
      recommended: true,
      requiresConfirm: issue === "cleanup_failed" || issue === "unresolved_operation",
    });
    if (!portPinnedByEnv && suggestedPort !== null && occupant && !occupant.sameHome) {
      recoveryOptions.push({ strategy: "switch_port", port: suggestedPort });
    }
  }

  const recentLogs = deepProbe || issue !== "none" ? readRedactedLogTail(config.home, 20) : [];
  const summary = summarizeDiagnostics(
    issue,
    port,
    occupant,
    suggestedPort,
    autoFallbackFromPort,
    Boolean(supervisorSessionMismatch),
    ramulusProductName(config.distribution ?? "stable"),
  );

  return {
    issue,
    checkedAt: Date.now(),
    port,
    defaultPort,
    portPinnedByEnv,
    autoFallbackFromPort,
    occupant,
    suggestedPort,
    buildOutdated,
    ...(supervisorOutdated ? { supervisorOutdated: true } : {}),
    ...(supervisorSessionMismatch ? { supervisorSessionMismatch: true } : {}),
    recentLogs,
    recoveryOptions,
    summary,
  };
}

function summarizeDiagnostics(
  issue: LocalHostIssueCode,
  port: number,
  occupant: LocalHostPortOccupant | null,
  suggestedPort: number | null,
  autoFallbackFromPort: number | null,
  supervisorSessionMismatch = false,
  productName = "Ramulus",
): string | null {
  switch (issue) {
    case "port_conflict_ramulus": {
      const homeLabel = occupant?.ramulusHome ? ` (${occupant.ramulusHome})` : "";
      const pidLabel = occupant ? ` PID ${occupant.pid}` : "";
      const hint = suggestedPort ? ` Switch to port ${suggestedPort} or stop the other instance.` : "";
      return `Port ${port} is used by another ${productName} Host${homeLabel}${pidLabel}.${hint}`;
    }
    case "port_conflict_foreign": {
      const procLabel = occupant ? ` ${occupant.processName} (PID ${occupant.pid})` : " another local service";
      const hint = suggestedPort ? ` Switch ${productName} to free port ${suggestedPort}.` : "";
      return `Port ${port} is occupied by${procLabel}.${hint}`;
    }
    case "cleanup_failed":
      return "Previous Host shutdown did not confirm cleanup. Reset local state to start cleanly.";
    case "stale_lock":
      return "A stale local Host lock or unresponsive instance is blocking startup.";
    case "unresolved_operation":
      return "A previous start or stop operation did not settle cleanly.";
    case "startup_suppressed":
      return "Automatic startup is paused because the local Host was stopped.";
    case "runtime_missing":
      return "Local Host runtime entry was not found.";
    case "unresponsive":
      return `Local Host at port ${port} did not answer observation checks.`;
    case "build_outdated":
      return supervisorSessionMismatch
        ? "Local Host supervisor belongs to a previous macOS login session. Restart to restore system and network access."
        : "A newer local Host build is ready. Restart to upgrade.";
    case "none":
      return autoFallbackFromPort !== null && autoFallbackFromPort !== port
        ? `Running on fallback port ${port} because default port ${autoFallbackFromPort} was busy.`
        : null;
  }
}
