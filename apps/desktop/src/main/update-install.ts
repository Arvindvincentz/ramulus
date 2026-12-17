import type {
  DesktopUpgradeAttempt,
  DesktopUpgradeChannel,
  DesktopUpgradeHostHealth,
  DesktopUpgradeIdentity,
  DesktopUpgradeResult,
} from "@ramulus/workbench-ui";

const SAFE_SHA256 = /^[a-f0-9]{64}$/;
const SAFE_SHA512 = /^[A-Za-z0-9+/]{86}==$/;
const SAFE_BUILD_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SAFE_ARCHITECTURES = new Set(["darwin-arm64", "darwin-x64", "win32-x64", "linux-x64-gnu", "linux-arm64-gnu"]);
const RESULTS = new Set<DesktopUpgradeResult>(["pending", "success", "unchanged", "unexpected", "unknown"]);
const CHANNELS = new Set<DesktopUpgradeChannel>(["stable", "beta", "nightly"]);
const HOST_HEALTH = new Set<DesktopUpgradeHostHealth>(["healthy", "unavailable", "not-applicable", "unknown"]);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseIdentity(value: unknown): DesktopUpgradeIdentity | null {
  const raw = record(value);
  if (
    !raw ||
    typeof raw.version !== "string" ||
    !raw.version.trim() ||
    raw.version.length > 128 ||
    typeof raw.sha !== "string" ||
    !SAFE_BUILD_SHA.test(raw.sha) ||
    typeof raw.channel !== "string" ||
    !CHANNELS.has(raw.channel as DesktopUpgradeChannel) ||
    typeof raw.architecture !== "string" ||
    !SAFE_ARCHITECTURES.has(raw.architecture)
  ) {
    return null;
  }
  return {
    version: raw.version,
    sha: raw.sha,
    channel: raw.channel as DesktopUpgradeChannel,
    architecture: raw.architecture,
  };
}

export function parseDesktopUpgradeAttempt(value: unknown): DesktopUpgradeAttempt | null {
  const raw = record(value);
  const source = parseIdentity(raw?.source);
  const target = parseIdentity(raw?.target);
  const digest = record(raw?.validatedDigest);
  if (
    !raw ||
    typeof raw.result !== "string" ||
    !RESULTS.has(raw.result as DesktopUpgradeResult) ||
    !source ||
    !target ||
    !digest ||
    typeof digest.sha256 !== "string" ||
    !SAFE_SHA256.test(digest.sha256) ||
    typeof digest.sha512 !== "string" ||
    !SAFE_SHA512.test(digest.sha512) ||
    !Number.isSafeInteger(raw.attemptedAt) ||
    Number(raw.attemptedAt) < 0 ||
    (raw.completedAt !== undefined &&
      (!Number.isSafeInteger(raw.completedAt) || Number(raw.completedAt) < Number(raw.attemptedAt))) ||
    (raw.hostHealth !== undefined &&
      (typeof raw.hostHealth !== "string" || !HOST_HEALTH.has(raw.hostHealth as DesktopUpgradeHostHealth)))
  ) {
    return null;
  }
  return {
    result: raw.result as DesktopUpgradeResult,
    source,
    target,
    validatedDigest: { sha256: digest.sha256, sha512: digest.sha512 },
    attemptedAt: Number(raw.attemptedAt),
    ...(raw.completedAt !== undefined ? { completedAt: Number(raw.completedAt) } : {}),
    ...(typeof raw.hostHealth === "string" ? { hostHealth: raw.hostHealth as DesktopUpgradeHostHealth } : {}),
  };
}

function sameIdentity(left: DesktopUpgradeIdentity, right: DesktopUpgradeIdentity): boolean {
  return (
    left.version === right.version &&
    left.sha === right.sha &&
    left.channel === right.channel &&
    left.architecture === right.architecture
  );
}

export function classifyDesktopUpgradeAttempt(
  attempt: DesktopUpgradeAttempt,
  current: Partial<DesktopUpgradeIdentity>,
  completedAt = Date.now(),
): DesktopUpgradeAttempt {
  if (
    typeof current.version !== "string" ||
    typeof current.sha !== "string" ||
    !SAFE_BUILD_SHA.test(current.sha) ||
    typeof current.channel !== "string" ||
    !CHANNELS.has(current.channel as DesktopUpgradeChannel) ||
    typeof current.architecture !== "string" ||
    !SAFE_ARCHITECTURES.has(current.architecture)
  ) {
    return { ...attempt, result: "unknown", completedAt };
  }
  const identity = current as DesktopUpgradeIdentity;
  const result = sameIdentity(identity, attempt.target)
    ? "success"
    : sameIdentity(identity, attempt.source)
      ? "unchanged"
      : "unexpected";
  return { ...attempt, result, completedAt };
}

export function desktopUpgradeAttemptFailed(attempt: DesktopUpgradeAttempt | undefined): boolean {
  return Boolean(attempt && ["unchanged", "unexpected", "unknown"].includes(attempt.result));
}

export function isSafeDesktopBuildSha(value: unknown): value is string {
  return typeof value === "string" && SAFE_BUILD_SHA.test(value);
}

export function isSafeDesktopUpdateDigest(value: { sha256: string; sha512: string }): boolean {
  return SAFE_SHA256.test(value.sha256) && SAFE_SHA512.test(value.sha512);
}
