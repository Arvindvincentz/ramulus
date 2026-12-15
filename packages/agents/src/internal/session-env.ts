import type { StartOptions } from "@ramulus/core";
import { isLoopbackUrl } from "./native-gateways.ts";

// HTTP clients differ on whether an IPv6 literal retains its URL brackets.
const LOOPBACK = "127.0.0.1,localhost,::1,[::1]";

function proxyExclusions(source: NodeJS.ProcessEnv | undefined) {
  if (!source) return;
  let upper = source.NO_PROXY;
  const lower = source.no_proxy;
  if (process.platform === "win32" && upper === undefined && lower === undefined) {
    upper = Object.entries(source).find(([key]) => key.toLowerCase() === "no_proxy")?.[1];
  }
  if (upper === undefined && lower === undefined) return;
  // A lower-priority alias must not shadow the chosen layer. Empty strings are explicit.
  return { NO_PROXY: upper ?? lower, no_proxy: lower ?? upper };
}

/** Compose the environment for a native session. Probes and ordinary commands stay independent. */
export function sessionEnv(
  base: NodeJS.ProcessEnv,
  overrides: StartOptions["env"],
  defaults?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const env = { ...base, ...overrides };
  if (!isLoopbackUrl(overrides?.RAMULUS_HOST_URL)) return env;

  // Local sessions need the Host and local gateways even when the CLI loads
  // its HTTP proxy from disk. Only supply a default when no layer set a rule.
  const exclusions = proxyExclusions(overrides) ?? proxyExclusions(base) ?? proxyExclusions(defaults);
  return Object.assign(env, exclusions ?? { NO_PROXY: LOOPBACK, no_proxy: LOOPBACK });
}
