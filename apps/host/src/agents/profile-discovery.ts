// Allowlisted, zero-secret local multi-account discovery for Codex, Claude Code, and Antigravity (agy).
// Auto-scans only well-known file paths under $HOME (1 MiB cap, symlink containment);
// macOS Keychain presence for `agy` checks attributes only (never `-w`) so it never raises a prompt.
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runCommand } from "@ramulus/agents";
import type {
  AccountImportWarning,
  AgentProfile,
  DiscoveredAccountCandidate,
  ImportSupportedExecutor,
  ProfileDiscoverResponse,
} from "@ramulus/core";
import type { Repo } from "../storage/repo.ts";
import {
  extractClaudeDirMetadata,
  extractCodexAuthMetadata,
  parseAgyImportPayload,
  parseClaudeImportPayload,
  parseCodexImportPayload,
} from "./profile-import.ts";

const MAX_DISCOVERY_FILE_BYTES = 1024 * 1024;
const MAX_DIR_ENTRIES = 64;

export interface InternalDiscoveredCandidate {
  candidate: DiscoveredAccountCandidate;
  /** Host-private absolute directory or file path (never serialized over HTTP). */
  absPath: string | null;
  /** Optional raw serialized credential payload for multi-account export files (codexbar / cswap). */
  rawEntryJson?: string;
}

export interface ProfileDiscoveryDeps {
  repo: Repo;
  baseEnv?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  /** Optional test seam overriding macOS `agy` Keychain attribute presence probe. */
  probeAgyKeychainPresence?: (env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<boolean>;
  now?: () => number;
}

function isWithinOrEqual(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function candidateHash(parts: readonly string[]): string {
  return `cand_${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 20)}`;
}

function toHomeHint(home: string, targetPath: string): string {
  const rel = relative(home, targetPath).replaceAll("\\", "/");
  if (!rel || rel.startsWith("..")) return basename(targetPath);
  return `~/${rel}`;
}

async function resolveSafePathUnderHome(homeReal: string, targetPath: string): Promise<string | null> {
  try {
    const ls = await lstat(targetPath);
    if (!ls.isFile() && !ls.isDirectory() && !ls.isSymbolicLink()) return null;
    const real = await realpath(targetPath);
    if (!isWithinOrEqual(homeReal, real)) return null;
    return real;
  } catch {
    return null;
  }
}

async function readBoundedTextUnderHome(homeReal: string, filePath: string): Promise<string | null> {
  const real = await resolveSafePathUnderHome(homeReal, filePath);
  if (!real) return null;
  try {
    const st = await stat(real);
    if (!st.isFile() || st.size === 0 || st.size > MAX_DISCOVERY_FILE_BYTES) return null;
    return await readFile(real, "utf8");
  } catch {
    return null;
  }
}

async function defaultProbeAgyKeychainPresence(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  if (env.RAMULUS_VAULT_FILE_ONLY === "1" || process.env.RAMULUS_VAULT_FILE_ONLY === "1") return false;
  if (env.SSH_TTY || env.SSH_CLIENT || env.SSH_CONNECTION) return false;
  // Only check OS Keychain when scanning the real host user's HOME (never leak host keychain into isolated test HOME).
  const effectiveHome = resolve(env.HOME || env.USERPROFILE || homedir());
  if (effectiveHome !== resolve(homedir())) return false;
  try {
    // Attributes only (no `-w`): zero Keychain unlock prompt on macOS.
    const res = await runCommand("/usr/bin/security", ["find-generic-password", "-s", "gemini", "-a", "antigravity"], {
      env,
      timeoutMs: 2_500,
      ...(signal ? { signal } : {}),
    });
    return res.code === 0;
  } catch {
    return false;
  }
}

function findExistingProfileMatch(
  existing: readonly AgentProfile[],
  executor: ImportSupportedExecutor,
  opts: { canonicalDir?: string | null; email?: string | null; sourceHint?: string | null },
): AgentProfile | null {
  const sameExec = existing.filter((p) => p.executor === executor);
  if (opts.canonicalDir) {
    const resolvedTarget = resolve(opts.canonicalDir);
    const byDir = sameExec.find((p) => resolve(p.directory) === resolvedTarget);
    if (byDir) return byDir;
  }
  const normalizedEmail = opts.email?.trim().toLowerCase();
  if (normalizedEmail) {
    const byEmail = sameExec.find((p) => p.lastAccountSummary?.email?.trim().toLowerCase() === normalizedEmail);
    if (byEmail) return byEmail;
  }
  if (opts.sourceHint) {
    const byHint = sameExec.find((p) => p.sourceHint && p.sourceHint === opts.sourceHint);
    if (byHint) return byHint;
  }
  return null;
}

function formatDirSuggestedName(executor: ImportSupportedExecutor, dirName: string): string {
  const cleaned = dirName
    .replace(/^\.(?:codex|claude)[-_]?/i, "")
    .replace(/[-_]+/g, " ")
    .trim();
  if (cleaned) {
    const title = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
    return title.slice(0, 80);
  }
  return executor === "codex" ? "Codex" : executor === "claude" ? "Claude" : "Antigravity";
}

function asObj(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readStr(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function collectCodexbarEntries(rawJson: string): Array<{
  key: string;
  label: string | null;
  executor: ImportSupportedExecutor;
  payloadJson: string;
}> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  const out: Array<{ key: string; label: string | null; executor: ImportSupportedExecutor; payloadJson: string }> = [];
  const pushEntry = (
    key: string,
    item: Record<string, unknown>,
    hintExecutor: ImportSupportedExecutor | null,
  ): void => {
    const rawProvider = (
      readStr(item.provider) ??
      readStr(item.executor) ??
      readStr(item.service) ??
      readStr(item.kind) ??
      hintExecutor ??
      ""
    ).toLowerCase();
    const label = readStr(item.label) ?? readStr(item.name) ?? readStr(item.accountName) ?? null;
    const authPayload =
      asObj(item.auth) ?? asObj(item.credentials) ?? asObj(item.oauth) ?? asObj(item.claudeAiOauth) ?? item;

    const payloadJson = JSON.stringify(
      item.claudeAiOauth ? { claudeAiOauth: item.claudeAiOauth, oauthAccount: item.oauthAccount } : authPayload,
    );

    if (rawProvider.includes("claude") || rawProvider.includes("anthropic") || item.claudeAiOauth) {
      const check = parseClaudeImportPayload(payloadJson, "auto");
      if (check.ok) {
        out.push({ key, label, executor: "claude", payloadJson });
      }
      return;
    }
    if (rawProvider.includes("agy") || rawProvider.includes("antigravity") || rawProvider.includes("google")) {
      const check = parseAgyImportPayload(payloadJson);
      if (check.ok) {
        out.push({ key, label, executor: "agy", payloadJson });
      }
      return;
    }
    const codexCheck = parseCodexImportPayload(payloadJson);
    if (codexCheck.ok) {
      out.push({ key, label, executor: "codex", payloadJson });
      return;
    }
    const claudeFallback = parseClaudeImportPayload(payloadJson, "auto");
    if (claudeFallback.ok) {
      out.push({ key, label, executor: "claude", payloadJson });
    }
  };

  if (Array.isArray(parsed)) {
    parsed.slice(0, MAX_DIR_ENTRIES).forEach((entry, idx) => {
      const obj = asObj(entry);
      if (obj) pushEntry(`arr:${idx}`, obj, null);
    });
    return out;
  }

  const root = asObj(parsed);
  if (!root) return out;

  const listKeys: Array<[string, ImportSupportedExecutor | null]> = [
    ["accounts", null],
    ["profiles", null],
    ["codex", "codex"],
    ["codexAccounts", "codex"],
    ["claude", "claude"],
    ["claudeAccounts", "claude"],
    ["antigravity", "agy"],
    ["agy", "agy"],
  ];

  for (const [k, execHint] of listKeys) {
    const val = root[k];
    if (Array.isArray(val)) {
      val.slice(0, MAX_DIR_ENTRIES).forEach((entry, idx) => {
        const obj = asObj(entry);
        if (obj) pushEntry(`${k}:${idx}`, obj, execHint);
      });
    } else {
      const mapObj = asObj(val);
      if (mapObj) {
        // Distinguish a single credential object from a map of named entries.
        if (mapObj.tokens || mapObj.refresh_token || mapObj.refreshToken || mapObj.claudeAiOauth) {
          pushEntry(k, mapObj, execHint);
        } else {
          Object.entries(mapObj)
            .slice(0, MAX_DIR_ENTRIES)
            .forEach(([subKey, subVal]) => {
              const obj = asObj(subVal);
              if (obj) pushEntry(`${k}:${subKey}`, { label: subKey, ...obj }, execHint);
            });
        }
      }
    }
  }
  return out;
}

export class ProfileDiscoveryService {
  readonly #repo: Repo;
  readonly #getBaseEnv: () => NodeJS.ProcessEnv;
  readonly #probeAgyKeychainPresence: (env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<boolean>;
  readonly #now: () => number;
  readonly #cache = new Map<string, InternalDiscoveredCandidate>();

  constructor(deps: ProfileDiscoveryDeps) {
    this.#repo = deps.repo;
    const envOpt = deps.baseEnv;
    this.#getBaseEnv = typeof envOpt === "function" ? envOpt : () => envOpt ?? process.env;
    this.#probeAgyKeychainPresence = deps.probeAgyKeychainPresence ?? defaultProbeAgyKeychainPresence;
    this.#now = deps.now ?? Date.now;
  }

  async discover(signal?: AbortSignal): Promise<ProfileDiscoverResponse> {
    const env = this.#getBaseEnv();
    const rawHome = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
    const now = this.#now();

    let homeReal: string;
    try {
      homeReal = await realpath(rawHome);
    } catch {
      return { candidates: [], scannedAt: now };
    }

    const existingProfiles = this.#repo.agentProfiles();
    const found: InternalDiscoveredCandidate[] = [];
    const seenIds = new Set<string>();

    const register = (entry: InternalDiscoveredCandidate) => {
      if (seenIds.has(entry.candidate.id)) return;
      seenIds.add(entry.candidate.id);
      found.push(entry);
    };

    // 1. Scan direct children of $HOME for ~/.codex-* and ~/.claude-*
    const homeEntries = await readdir(homeReal, { withFileTypes: true }).catch(() => []);
    const codexDirs: Array<{ abs: string; label: string }> = [];
    const claudeDirs: Array<{ abs: string; label: string }> = [];

    for (const entry of homeEntries.slice(0, 512)) {
      if (signal?.aborted) break;
      const name = entry.name;
      if (name === ".codex-profiles") {
        const containerReal = await resolveSafePathUnderHome(homeReal, join(homeReal, name));
        if (containerReal) {
          const subEntries = await readdir(containerReal, { withFileTypes: true }).catch(() => []);
          for (const sub of subEntries.slice(0, MAX_DIR_ENTRIES)) {
            const subReal = await resolveSafePathUnderHome(homeReal, join(containerReal, sub.name));
            if (subReal && (await stat(subReal).catch(() => null))?.isDirectory()) {
              codexDirs.push({ abs: subReal, label: sub.name });
            }
          }
        }
        continue;
      }
      if (/^\.codex-.+/.test(name)) {
        const dirReal = await resolveSafePathUnderHome(homeReal, join(homeReal, name));
        if (dirReal && (await stat(dirReal).catch(() => null))?.isDirectory()) {
          codexDirs.push({ abs: dirReal, label: name });
        }
        continue;
      }
      if (/^\.claude-.+/.test(name)) {
        const dirReal = await resolveSafePathUnderHome(homeReal, join(homeReal, name));
        if (dirReal && (await stat(dirReal).catch(() => null))?.isDirectory()) {
          claudeDirs.push({ abs: dirReal, label: name });
        }
      }
    }

    // 1a. Codex isolated directories
    for (const dir of codexDirs.slice(0, MAX_DIR_ENTRIES)) {
      if (signal?.aborted) break;
      const rawAuth = await readBoundedTextUnderHome(homeReal, join(dir.abs, "auth.json"));
      if (!rawAuth) continue;
      const meta = extractCodexAuthMetadata(rawAuth);
      if (!meta) continue;
      const pathHint = toHomeHint(homeReal, dir.abs);
      const match = findExistingProfileMatch(existingProfiles, "codex", {
        canonicalDir: dir.abs,
        email: meta.email,
      });
      const warnings: AccountImportWarning[] = [];
      if (!meta.hasRefreshToken) warnings.push("missing_refresh_token");
      if (meta.expiresAt !== null && meta.expiresAt < now && !meta.hasRefreshToken) warnings.push("expired");

      const suggestedName = meta.email
        ? `${formatDirSuggestedName("codex", dir.label)} (${meta.email.split("@")[0]})`.slice(0, 80)
        : formatDirSuggestedName("codex", dir.label);

      register({
        absPath: dir.abs,
        candidate: {
          id: candidateHash(["codex", "external_dir", dir.abs]),
          executor: "codex",
          sourceKind: "external_dir",
          suggestedName,
          recommendedMode: "external",
          pathHint,
          email: meta.email,
          displayName: meta.displayName ?? meta.email,
          orgOrWorkspace: meta.orgOrWorkspace,
          plan: meta.plan,
          expiresAt: meta.expiresAt,
          hasRefreshToken: meta.hasRefreshToken,
          alreadyManagedProfileId: match?.id ?? null,
          warnings,
        },
      });
    }

    // 1b. Claude isolated directories
    for (const dir of claudeDirs.slice(0, MAX_DIR_ENTRIES)) {
      if (signal?.aborted) break;
      const meta = await extractClaudeDirMetadata(dir.abs, homeReal);
      if (!meta) continue;
      const pathHint = toHomeHint(homeReal, dir.abs);
      const match = findExistingProfileMatch(existingProfiles, "claude", {
        canonicalDir: dir.abs,
        email: meta.email,
      });
      const warnings: AccountImportWarning[] = [];
      if (!meta.hasRefreshToken) warnings.push("missing_refresh_token");
      if (meta.expiresAt !== null && meta.expiresAt < now && !meta.hasRefreshToken) warnings.push("expired");

      const suggestedName = meta.email
        ? `${formatDirSuggestedName("claude", dir.label)} (${meta.email.split("@")[0]})`.slice(0, 80)
        : formatDirSuggestedName("claude", dir.label);

      register({
        absPath: dir.abs,
        candidate: {
          id: candidateHash(["claude", "external_dir", dir.abs]),
          executor: "claude",
          sourceKind: "external_dir",
          suggestedName,
          recommendedMode: "external",
          pathHint,
          email: meta.email,
          displayName: meta.displayName ?? meta.email,
          orgOrWorkspace: meta.orgOrWorkspace,
          plan: meta.plan,
          expiresAt: meta.expiresAt,
          hasRefreshToken: meta.hasRefreshToken,
          alreadyManagedProfileId: match?.id ?? null,
          warnings,
        },
      });
    }

    // 2. CodexBar export (~/.codexbar/config.json)
    const codexbarPath = join(homeReal, ".codexbar", "config.json");
    const codexbarRaw = await readBoundedTextUnderHome(homeReal, codexbarPath);
    if (codexbarRaw) {
      const entries = collectCodexbarEntries(codexbarRaw);
      for (const item of entries) {
        if (signal?.aborted) break;
        const parsed =
          item.executor === "codex"
            ? parseCodexImportPayload(item.payloadJson)
            : item.executor === "claude"
              ? parseClaudeImportPayload(item.payloadJson, "auto")
              : parseAgyImportPayload(item.payloadJson);
        if (!parsed.ok) continue;
        const pathHint = `~/.codexbar/config.json (${item.label ?? item.key})`;
        const match = findExistingProfileMatch(existingProfiles, item.executor, {
          email: parsed.email,
          sourceHint: pathHint,
        });
        const warnings: AccountImportWarning[] = ["single_use_rt_shared"];
        if (parsed.expiresAt !== null && parsed.expiresAt < now && !parsed.hasRefreshToken) {
          warnings.push("expired");
        }
        register({
          absPath: codexbarPath,
          rawEntryJson: item.payloadJson,
          candidate: {
            id: candidateHash([item.executor, "codexbar_export", item.key, parsed.email ?? ""]),
            executor: item.executor,
            sourceKind: "codexbar_export",
            suggestedName: (item.label || parsed.suggestedName).slice(0, 80),
            recommendedMode: "managed",
            pathHint,
            email: parsed.email,
            displayName: parsed.displayName ?? parsed.email,
            orgOrWorkspace: parsed.orgOrWorkspace,
            plan: parsed.plan,
            expiresAt: parsed.expiresAt,
            hasRefreshToken: parsed.hasRefreshToken,
            alreadyManagedProfileId: match?.id ?? null,
            warnings,
          },
        });
      }
    }

    // 3. Claude cswap / claude-swap exports (~/.cswap, ~/.config/cswap, ~/.claude-swap)
    const cswapRoots = [
      join(homeReal, ".cswap"),
      join(homeReal, ".config", "cswap"),
      join(homeReal, ".claude-swap"),
      join(homeReal, ".config", "claude-swap"),
    ];
    for (const root of cswapRoots) {
      if (signal?.aborted) break;
      const rootReal = await resolveSafePathUnderHome(homeReal, root);
      if (!rootReal || !(await stat(rootReal).catch(() => null))?.isDirectory()) continue;
      const files = await readdir(rootReal, { withFileTypes: true }).catch(() => []);
      for (const f of files.slice(0, 32)) {
        if (!f.name.endsWith(".json")) continue;
        const filePath = join(rootReal, f.name);
        const raw = await readBoundedTextUnderHome(homeReal, filePath);
        if (!raw) continue;
        const parsed = parseClaudeImportPayload(raw, "claude_oauth_json");
        if (!parsed.ok) continue;
        const label = f.name.replace(/\.json$/i, "");
        const pathHint = toHomeHint(homeReal, filePath);
        const match = findExistingProfileMatch(existingProfiles, "claude", {
          email: parsed.email,
          sourceHint: pathHint,
        });
        register({
          absPath: filePath,
          rawEntryJson: raw,
          candidate: {
            id: candidateHash(["claude", "cswap_export", filePath]),
            executor: "claude",
            sourceKind: "cswap_export",
            suggestedName: (parsed.email ? `${label} (${parsed.email.split("@")[0]})` : label).slice(0, 80),
            recommendedMode: "managed",
            pathHint,
            email: parsed.email,
            displayName: parsed.displayName ?? parsed.email,
            orgOrWorkspace: parsed.orgOrWorkspace,
            plan: parsed.plan,
            expiresAt: parsed.expiresAt,
            hasRefreshToken: parsed.hasRefreshToken,
            alreadyManagedProfileId: match?.id ?? null,
            warnings: ["single_use_rt_shared"],
          },
        });
      }
    }

    // 4. Current Antigravity (agy) login state (file-first, non-prompting macOS Keychain presence fallback)
    const agyFileCandidates = [
      join(homeReal, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      join(homeReal, ".gemini", "jetski-standalone-oauth-token"),
      join(homeReal, ".gemini", "antigravity-cli", "auth.json"),
      join(homeReal, ".gemini", "oauth_creds.json"),
    ];
    let foundAgyFile = false;
    for (const filePath of agyFileCandidates) {
      if (signal?.aborted) break;
      const raw = await readBoundedTextUnderHome(homeReal, filePath);
      if (!raw) continue;
      const parsed = parseAgyImportPayload(raw, { allowOpaqueTokenBlob: true });
      if (!parsed.ok) continue;
      foundAgyFile = true;
      const pathHint = toHomeHint(homeReal, filePath);
      const match = findExistingProfileMatch(existingProfiles, "agy", {
        email: parsed.email,
        sourceHint: pathHint,
      });
      register({
        absPath: filePath,
        rawEntryJson: raw,
        candidate: {
          id: candidateHash(["agy", "agy_current_file", filePath]),
          executor: "agy",
          sourceKind: "agy_current_file",
          suggestedName: parsed.email ? `Antigravity (${parsed.email.split("@")[0]})` : "Antigravity (Current)",
          recommendedMode: "managed",
          pathHint,
          email: parsed.email,
          displayName: parsed.displayName ?? parsed.email ?? "Antigravity Account",
          orgOrWorkspace: parsed.orgOrWorkspace,
          plan: parsed.plan,
          expiresAt: parsed.expiresAt,
          hasRefreshToken: parsed.hasRefreshToken,
          alreadyManagedProfileId: match?.id ?? null,
          warnings: ["single_use_rt_shared"],
        },
      });
      break;
    }

    if (!foundAgyFile && !signal?.aborted) {
      const hasKeychain = await this.#probeAgyKeychainPresence(env, signal);
      if (hasKeychain) {
        const pathHint = "macOS Keychain (gemini / antigravity)";
        const match = findExistingProfileMatch(existingProfiles, "agy", { sourceHint: pathHint });
        register({
          absPath: null,
          candidate: {
            id: candidateHash(["agy", "agy_current_keychain", homeReal]),
            executor: "agy",
            sourceKind: "agy_current_keychain",
            suggestedName: "Antigravity (Keychain)",
            recommendedMode: "managed",
            pathHint,
            email: null,
            displayName: "Antigravity (macOS Keychain)",
            orgOrWorkspace: null,
            plan: null,
            expiresAt: null,
            hasRefreshToken: true,
            alreadyManagedProfileId: match?.id ?? null,
            warnings: ["keychain_requires_consent", "single_use_rt_shared"],
          },
        });
      }
    }

    this.#cache.clear();
    for (const item of found) {
      this.#cache.set(item.candidate.id, item);
    }

    return {
      candidates: found.map((f) => f.candidate),
      scannedAt: now,
    };
  }

  async resolveCandidate(candidateId: string, signal?: AbortSignal): Promise<InternalDiscoveredCandidate | null> {
    const cached = this.#cache.get(candidateId);
    if (cached) return cached;
    await this.discover(signal);
    return this.#cache.get(candidateId) ?? null;
  }
}
