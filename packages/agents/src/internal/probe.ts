// Bounded discovery: installed binary, version, provenance, native environment,
// the Agent's own structured login report, and model catalog.
import {
  type AgentCapabilities,
  type ExecutorAuthInfo,
  type ExecutorId,
  type ModelOption,
  type Readiness,
  stripAnsiEscapes,
} from "@ramulus/core";
import { inspectBinaryProvenanceAndVersion, inspectNativeEnvironment } from "../software/provenance.ts";
import type { AdapterOptions } from "../types.ts";
import { AgentError, errorMessage } from "./errors.ts";
import { IsolationError } from "./isolation-links.ts";
import { redact } from "./json.ts";
import { resolveAgentLaunch, runCommand } from "./process.ts";

type LoginState = "ready" | "partial" | "needs-login" | "unknown" | "error";

export interface ProbeLoginReport {
  state: LoginState;
  probeFailure?: Readiness["probeFailure"];
  auth?: ExecutorAuthInfo;
  message?: string | null;
  /** Optional version reported directly by the runtime's protocol handshake (e.g. ACP `agentInfo.version`). */
  version?: string | null;
  /** Optional models already fetched during a single-handshake probe (e.g. Codex app-server). */
  models?: ModelOption[];
  /** Optional dynamic capabilities discovered from protocol handshake. */
  capabilities?: AgentCapabilities;
}

export interface ProbeSpec extends AdapterOptions {
  executor: ExecutorId;
  name: string;
  command: string;
  loginCommand: string | null;
  signal?: AbortSignal;
  explicitBinary?: string | null;
  /** Ask the Agent for its login state (and optionally structured accounts, models, capabilities). */
  login?: (binary: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<LoginState | ProbeLoginReport>;
  /** Explicit version override (skips `<binary> --version`, e.g. for `npx`/`uvx` wrappers). */
  staticVersion?: string | null;
  /** Inventory may use installed metadata but must not start the CLI just for its version. */
  skipVersionCommand?: boolean;
  /** Defer an expensive second cold start if the protocol reports the installed CLI version. */
  preferHandshakeVersion?: boolean;
  versionTimeoutMs?: number;
  loginTimeoutMs?: number;
  /** Read the model catalog (handshake only, no model calls). */
  models?: (binary: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<ModelOption[]>;
}

const VERSION_PATTERN = /(?<!\d)\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/;

export function parseVersion(output: string): string | null {
  const line = output.trim().split(/\r?\n/)[0] ?? "";
  return line.match(VERSION_PATTERN)?.[0] ?? (line || null);
}

function compareSemverStrings(a: string, b: string): number {
  const parse = (raw: string) => {
    const [core = "", pre = ""] = raw.split("-", 2);
    const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { major: nums[0] ?? 0, minor: nums[1] ?? 0, patch: nums[2] ?? 0, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

function normalizeLoginReport(raw: LoginState | ProbeLoginReport): ProbeLoginReport {
  if (typeof raw === "string") return { state: raw };
  return raw;
}

function discoveryFailure(executor: ExecutorId, detail: string): string {
  if (executor === "hermes" && detail.includes("ramulus-acp-discovery-") && detail.includes("No such file")) {
    return "Hermes Agent points to a deleted temporary Python runtime. Repair the native Hermes installation and retry.";
  }
  return redact(stripAnsiEscapes(detail)).slice(0, 240);
}

function withScopedTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  ms: number,
  what: string,
  outer?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (outer?.aborted) controller.abort();
  else outer?.addEventListener("abort", onOuterAbort, { once: true });

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, fail) => {
    timer = setTimeout(() => {
      controller.abort();
      fail(new Error(`${what} timed out after ${ms} ms`));
    }, ms);
    timer.unref?.();
  });

  return Promise.race([fn(controller.signal), timeout]).finally(() => {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuterAbort);
  });
}

/** Never throws; every step is time-bounded. */
export async function probeCli(spec: ProbeSpec): Promise<Readiness> {
  const signal = spec.signal;
  // Overlap native-env fs checks with PATH/managed binary lookup in parallel.
  const envPromise = inspectNativeEnvironment(spec.executor, spec.env).catch(() => undefined);

  let launch: Awaited<ReturnType<typeof resolveAgentLaunch>>;
  try {
    launch = await resolveAgentLaunch(spec.executor, spec.command, spec, spec.explicitBinary);
  } catch (error) {
    const environment = await envPromise;
    return {
      status: "error",
      version: null,
      binary: null,
      message: errorMessage(error),
      loginCommand: spec.loginCommand,
      models: [],
      provenance: null,
      environment,
    };
  }
  const environment = await envPromise;
  const base: Readiness = {
    status: "not-installed",
    version: null,
    binary: null,
    message: `${spec.name} (${spec.command}) was not found. Install it from the Agent Store or make sure it is on PATH.`,
    loginCommand: spec.loginCommand,
    models: [],
    provenance: null,
    environment,
  };
  if (signal?.aborted) return { ...base, status: "error", message: "Probe cancelled" };
  if (!launch) return base;

  const { binary, env } = launch;
  const provenanceOptions = {
    managedRoot: spec.managedRoot,
    managedVersion: launch.version,
    source: launch.overridden ? "override" : launch.source === "managed" ? "managed" : "path",
    env,
  } as const;
  const inspected = await inspectBinaryProvenanceAndVersion(spec.executor, binary, provenanceOptions).catch(() => ({
    provenance: null,
    version: null,
  }));
  const provenance = inspected.provenance;
  const metadataVersion = inspected.version;

  if (signal?.aborted) return { ...base, status: "error", binary, provenance, message: "Probe cancelled" };

  const knownVersion =
    spec.staticVersion !== undefined
      ? spec.staticVersion
      : (metadataVersion ?? (launch.source === "managed" && launch.version ? launch.version : null));
  const needsVersionExec = !spec.skipVersionCommand && spec.staticVersion === undefined && !knownVersion;

  const versionTimeoutMs = spec.versionTimeoutMs ?? 15_000;
  const loginTimeoutMs = spec.loginTimeoutMs ?? 12_000;
  const deadline = Date.now() + Math.max(versionTimeoutMs, loginTimeoutMs);
  const checkVersion = (timeoutMs: number) =>
    runCommand(binary, ["--version"], { env, timeoutMs, ...(signal ? { signal } : {}) });
  const concurrentVersion = needsVersionExec && !spec.preferHandshakeVersion ? checkVersion(versionTimeoutMs) : null;

  const loginFn = spec.login;
  const report: ProbeLoginReport = loginFn
    ? await withScopedTimeout((stepSignal) => loginFn(binary, env, stepSignal), loginTimeoutMs, "login status", signal)
        .then(normalizeLoginReport)
        .catch((error: unknown): ProbeLoginReport => {
          // Older clients validate a closed probeFailure enum. Like a binary
          // lookup failure, preflight has no protocol failure to report.
          if (error instanceof IsolationError) return { state: "error", message: error.message };
          if (error instanceof AgentError && error.code === "auth_required") return { state: "needs-login" };
          return {
            state: "error",
            probeFailure: "handshake",
            message: `${spec.name} readiness handshake failed: ${redact(errorMessage(error)).slice(0, 240)}`,
          };
        })
    : { state: "unknown" };

  // Only fall back for a missing version. Re-launching a failed runtime would
  // hide the original handshake error behind another timeout.
  const handshakeVersion = report.version ? parseVersion(report.version) : null;
  const remaining = Math.min(versionTimeoutMs, deadline - Date.now());
  const fallback =
    needsVersionExec &&
    spec.preferHandshakeVersion &&
    !handshakeVersion &&
    report.state !== "error" &&
    !report.probeFailure &&
    remaining > 0;
  const versionResult = await (concurrentVersion ?? (fallback ? checkVersion(remaining) : null));

  if (signal?.aborted) return { ...base, status: "error", binary, provenance, message: "Probe cancelled" };

  let parsedVersion: string | null = knownVersion;
  if (versionResult) {
    if (!versionResult.ok) {
      const timedOut = versionResult.failure === "timed out";
      if (
        timedOut &&
        (handshakeVersion || report.capabilities || report.models?.length || report.state === "needs-login")
      ) {
        // The protocol itself proved that the binary runs. Keep its auth and catalog.
        parsedVersion = null;
      } else {
        const detail = versionResult.failure || versionResult.stderr.trim() || `exit code ${versionResult.code}`;
        return {
          ...base,
          status: "error",
          ...(timedOut ? { probeFailure: "version-timeout" as const } : {}),
          binary,
          provenance,
          message: `${spec.name} could not report its version: ${discoveryFailure(spec.executor, detail)}`,
        };
      }
    } else {
      parsedVersion = parseVersion(versionResult.stdout || versionResult.stderr);
    }
  }

  if (handshakeVersion && (!parsedVersion || compareSemverStrings(handshakeVersion, parsedVersion) > 0)) {
    parsedVersion = handshakeVersion;
  }

  const resolvedProvenance =
    provenance?.kind === "ramulus_managed" && parsedVersion ? { ...provenance, version: parsedVersion } : provenance;

  const ready: Readiness = {
    ...base,
    status: "ready",
    binary,
    version: parsedVersion,
    provenance: resolvedProvenance,
    message: null,
  };

  if (report.auth) ready.auth = report.auth;
  if (report.probeFailure) ready.probeFailure = report.probeFailure;
  if (report.capabilities) ready.capabilities = report.capabilities;
  if (report.models && report.models.length > 0) ready.models = report.models;

  if (report.state === "error") {
    return {
      ...ready,
      status: "error",
      models: [],
      message: report.message
        ? discoveryFailure(spec.executor, report.message)
        : `${spec.name} failed readiness verification.`,
    };
  }

  if (report.state === "needs-login") {
    return {
      ...ready,
      status: "needs-login",
      message: report.message ?? `${spec.name} is not signed in.`,
    };
  }

  if (report.state === "partial") {
    ready.status = "partial";
    ready.message = report.message ?? `${spec.name} has some providers configured. Add more providers as needed.`;
  }

  if (spec.models && ready.models.length === 0) {
    const modelsFn = spec.models;
    try {
      ready.models = await withScopedTimeout(
        (stepSignal) => modelsFn(binary, env, stepSignal),
        20_000,
        "model catalog",
        signal,
      );
    } catch (error) {
      if (error instanceof AgentError && error.code === "auth_required") {
        return { ...ready, status: "needs-login", message: `${spec.name} is not signed in.` };
      }
      ready.status = "partial";
      ready.probeFailure = "catalog";
      ready.message = `${spec.name} model discovery failed: ${redact(errorMessage(error)).slice(0, 240)}`;
    }
  }
  return ready;
}
