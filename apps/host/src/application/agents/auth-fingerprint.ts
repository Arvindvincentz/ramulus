// Fast, zero-process launch & native credential-store fingerprinting for AgentRuntime.
// Detects both Host-side auth/binding/Vault changes and external account switches (CLI login,
// external switchers, config edits) before reusing an idle child process, without ever reading
// or retaining secret values in logs or memory.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { miniMaxConfigDir } from "@ramulus/agents";
import type { Agent, ExecutorId } from "@ramulus/core";
import type { ResolvedAgentLaunchAuth } from "./auth-resolver.ts";

function statSig(path: string): string {
  try {
    const info = statSync(path);
    return `${info.size}:${Math.trunc(info.mtimeMs)}`;
  } catch {
    return "-";
  }
}

/**
 * Returns the small set of native auth/gateway config paths whose modification indicates
 * that an external tool or CLI login switched accounts or gateways for `executor`.
 */
export function nativeAuthWatchPaths(executor: ExecutorId, env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  const xdgData = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");

  switch (executor) {
    case "codex": {
      const codexHome = env.CODEX_HOME?.trim() || join(home, ".codex");
      return [join(codexHome, "auth.json"), join(codexHome, "config.toml")];
    }
    case "claude": {
      const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
      return [
        join(claudeDir, ".credentials.json"),
        join(claudeDir, "settings.json"),
        join(claudeDir, "settings.local.json"),
        join(home, ".claude.json"),
      ];
    }
    case "gemini": {
      const geminiHome = env.GEMINI_CLI_HOME?.trim() || home;
      const dir = join(geminiHome, ".gemini");
      return [
        join(dir, "oauth_creds.json"),
        join(dir, "google_accounts.json"),
        join(dir, "settings.json"),
        join(dir, ".env"),
      ];
    }
    case "agy": {
      const appData = env.ANTIGRAVITY_APP_DATA_DIR?.trim() || join(home, ".gemini", "antigravity-cli");
      return [
        join(appData, "antigravity-oauth-token"),
        join(appData, "auth.json"),
        join(appData, "user_settings.pb"),
        join(appData, "settings.json"),
        join(home, ".gemini", "jetski-standalone-oauth-token"),
        join(home, ".gemini", "oauth_creds.json"),
      ];
    }
    case "opencode":
      return [join(xdgData, "opencode", "auth.json"), join(xdgConfig, "opencode", "opencode.json")];
    case "pi": {
      const piDir = env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent");
      return [join(piDir, "auth.json"), join(piDir, "models.json"), join(piDir, "settings.json")];
    }
    case "omp": {
      const ompDir = env.OMP_AGENT_DIR?.trim() || join(home, ".omp", "agent");
      return [
        join(ompDir, "agent.db"),
        join(ompDir, "agent.db-wal"),
        join(ompDir, "auth.json"),
        join(ompDir, "models.yml"),
        join(ompDir, "config.yml"),
      ];
    }
    case "goose": {
      const gooseDir = join(xdgConfig, "goose");
      return [join(gooseDir, "config.yaml"), join(gooseDir, "secrets.yaml"), join(gooseDir, "custom_providers")];
    }
    case "grok": {
      const grokHome = env.GROK_HOME?.trim() || join(home, ".grok");
      return [join(grokHome, "auth.json"), join(grokHome, "config.toml")];
    }
    case "copilot": {
      const copilotHome = env.COPILOT_HOME?.trim() || join(home, ".copilot");
      return [
        join(copilotHome, "hosts.json"),
        join(copilotHome, "oauth.json"),
        join(copilotHome, "config.json"),
        join(copilotHome, "providers.json"),
        join(xdgConfig, "github-copilot", "hosts.json"),
      ];
    }
    case "cline": {
      const clineDir = env.CLINE_DIR?.trim() || join(home, ".cline");
      return [
        join(clineDir, "data", "secrets.json"),
        join(clineDir, "secrets.json"),
        join(clineDir, "data", "globalState.json"),
        join(clineDir, "data", "settings", "providers.json"),
      ];
    }
    case "kilo": {
      const config = env.KILO_CONFIG_DIR || join(xdgConfig, "kilo");
      return [
        join(xdgData, "kilo", "auth.json"),
        env.KILO_CONFIG || join(config, "kilo.json"),
        join(config, "kilo.jsonc"),
      ];
    }
    case "factory-droid":
      return ["auth.json", "auth.json.encrypted", "settings.json", "settings.local.json"].map((name) =>
        join(home, ".factory", name),
      );
    case "minimax-code": {
      const root = miniMaxConfigDir(home, env);
      return [join(root, "local-runtime.auth.json"), join(root, "auth"), join(root, "config.yaml")];
    }
    case "kimi": {
      const kimiHome = env.KIMI_CODE_HOME?.trim() || join(home, ".kimi-code");
      return [
        join(kimiHome, "config.toml"),
        join(kimiHome, "auth.json"),
        join(kimiHome, "credentials.json"),
        join(kimiHome, "oauth"),
        join(kimiHome, "credentials"),
      ];
    }
    case "deepseek-harness": {
      const dshHome = env.DSH_HOME?.trim() || join(home, ".dsh");
      return [
        join(dshHome, "auth.json"),
        join(dshHome, "credentials.json"),
        join(dshHome, "config.json"),
        join(dshHome, "settings.yaml"),
        join(dshHome, ".env"),
      ];
    }
    case "devin":
      return [join(xdgConfig, "devin", "config.json"), join(home, ".devin", "config.json")];
    case "kiro": {
      const kiroHome = env.KIRO_HOME?.trim() || join(home, ".kiro");
      const kiroDataDir =
        env.KIRO_DATA_DIR?.trim() ||
        (process.platform === "darwin"
          ? join(home, "Library", "Application Support", "kiro-cli")
          : process.platform === "win32"
            ? join(env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local"), "kiro-cli")
            : join(xdgData, "kiro-cli"));
      return [
        join(kiroHome, "auth"),
        join(kiroHome, "credentials"),
        join(kiroHome, "settings.json"),
        join(kiroHome, "settings", "cli.json"),
        join(kiroDataDir, "data.sqlite3"),
        join(kiroDataDir, "data.sqlite3-wal"),
      ];
    }
    case "qoder":
      return [join(home, ".qoder", "settings.json"), join(home, ".qoder", "auth.json")];
    case "codebuddy": {
      const cbDir = env.CODEBUDDY_CONFIG_DIR?.trim() || join(home, ".codebuddy");
      const explicitDir = env.CODEBUDDY_CONFIG_DIR?.trim();
      const sharedAuthDir =
        explicitDir && resolve(explicitDir) !== resolve(join(home, ".codebuddy"))
          ? null
          : process.platform === "darwin"
            ? join(home, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth")
            : process.platform === "win32"
              ? join(
                  env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local"),
                  "CodeBuddyExtension",
                  "Data",
                  "Public",
                  "auth",
                )
              : join(xdgData, "CodeBuddyExtension", "Data", "Public", "auth");
      return [
        join(cbDir, "auth.json"),
        join(cbDir, "credentials.json"),
        join(cbDir, ".credentials.json"),
        join(cbDir, "models.json"),
        join(cbDir, "settings.json"),
        ...(sharedAuthDir ? [sharedAuthDir] : []),
      ];
    }
    case "hermes": {
      const hermesHome = env.HERMES_HOME?.trim() || join(home, ".hermes");
      return [
        join(hermesHome, "portal_auth.json"),
        join(hermesHome, "auth.json"),
        join(hermesHome, ".env"),
        join(hermesHome, "config.yaml"),
      ];
    }
    default:
      return [];
  }
}

/**
 * Computes a short, secret-free digest covering:
 * 1. Host auth/binding epoch for this executor
 * 2. Effective Agent authBindingOverride + resolved launch env/args/binary
 * 3. Lightweight `statSync` mtime/size signatures of native auth/gateway files on disk
 */
export function computeAuthSessionFingerprint(input: {
  executor: ExecutorId;
  authBindingOverride: Agent["authBindingOverride"] | undefined;
  launchAuth: ResolvedAgentLaunchAuth;
  baseEnv: NodeJS.ProcessEnv;
  authEpoch: number;
}): string {
  const hash = createHash("sha256");
  hash.update(`v1\0${input.executor}\0${input.authEpoch}\0`);
  hash.update(JSON.stringify(input.authBindingOverride ?? null));
  hash.update("\0");
  hash.update(input.launchAuth.binaryOverride ?? "");
  hash.update("\0");
  hash.update(JSON.stringify(input.launchAuth.extraArgs));
  hash.update("\0");
  const envKeys = Object.keys(input.launchAuth.env).sort();
  for (const key of envKeys) {
    hash.update(key);
    hash.update("=");
    hash.update(input.launchAuth.env[key] ?? "");
    hash.update("\0");
  }
  const mergedEnv: NodeJS.ProcessEnv = { ...input.baseEnv, ...input.launchAuth.env };
  const watchPaths = nativeAuthWatchPaths(input.executor, mergedEnv);
  for (const p of watchPaths) {
    hash.update(p);
    hash.update(":");
    hash.update(statSig(p));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 24);
}

/**
 * Whether an error should immediately close the live child process so the next turn
 * starts fresh and picks up updated credentials, switched accounts, refreshed models, or new gateway routes.
 */
export function shouldRecycleSessionOnError(code: string): boolean {
  return (
    code === "transport_lost" ||
    code === "session_expired" ||
    code === "protocol_error" ||
    code === "model_unavailable" ||
    code === "auth_required" ||
    code === "rate_limited" ||
    code === "billing_required" ||
    code === "overloaded"
  );
}

/**
 * Whether an error on a resumed native session can be caused by stale account/org-bound
 * thread state (e.g. account-scoped rate-limit bucket, cross-account thinking/encrypted
 * reasoning signatures, or session owned by the previous account).
 */
export function isCrossAccountResumeFailure(code: string, message: string): boolean {
  if (
    code === "session_expired" ||
    code === "auth_required" ||
    code === "rate_limited" ||
    code === "billing_required"
  ) {
    return true;
  }
  if (code === "invalid_request") {
    return /\b(signature|encrypted|previous_response_id|org|organization|account|session|thread|rollout|unauthorized|forbidden|permission|mismatch|invalid_thinking)\b/i.test(
      message,
    );
  }
  return false;
}

/** Whether a turn failure is auth/quota/rate-limit related (indicating the user may switch accounts before retrying). */
export function isAccountRecoveryErrorCode(code: string): boolean {
  return code === "rate_limited" || code === "billing_required" || code === "auth_required";
}
