// Desktop protocol parser, argv extractor, and cold-launch/live event queue.
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRamulusUri } from "@ramulus/core";
import type { DesktopDeepLinkPayload, DesktopOpenFilePayload } from "@ramulus/workbench-ui";

const MAX_PENDING_ITEMS = 32;

/**
 * Parses supported Desktop deep links via `@ramulus/core`'s unified `parseRamulusUri`. The Nightly
 * protocol is normalized to `ramulus://` in the payload before it reaches Workbench. Supported
 * targets include pairs, invites, Hosts, Agents, Companions, plans, runs, sessions, workspaces,
 * projects, coordination, assignments, reports, questions, worktree operations, matters, designs,
 * specs, Computer, files, diffs and artifacts. Returns `null` for another scheme, malformed input,
 * or an unrecognized target.
 */
export function parseDesktopDeepLink(rawUrl: string, protocolScheme = "ramulus"): DesktopDeepLinkPayload | null {
  if (typeof rawUrl !== "string" || !/^[a-z][a-z0-9+.-]*$/i.test(protocolScheme)) return null;
  const inputUrl = rawUrl.trim();
  const expectedPrefix = `${protocolScheme.toLowerCase()}://`;
  if (!inputUrl.toLowerCase().startsWith(expectedPrefix)) return null;
  const trimmed =
    protocolScheme.toLowerCase() === "ramulus" ? inputUrl : inputUrl.replace(/^[^:]+:\/\//i, "ramulus://");
  const coreUrl = trimmed;

  // Reserved OAuth 2.1 + PKCE callback & device-code deep links:
  // `ramulus://auth/callback?code=...&state=...` / `?linked=...` and `ramulus://device?code=...`
  try {
    const parsedUrl = new URL(coreUrl);
    const hostLower = parsedUrl.hostname.toLowerCase();
    const cleanPath = parsedUrl.pathname.replace(/^\/+|\/+$/g, "").toLowerCase();
    if (hostLower === "auth" && cleanPath === "callback") {
      const code = parsedUrl.searchParams.get("code")?.trim() || undefined;
      const state = parsedUrl.searchParams.get("state")?.trim() || undefined;
      const error = parsedUrl.searchParams.get("error")?.trim() || undefined;
      const linked = parsedUrl.searchParams.get("linked")?.trim() || undefined;
      if (code || error || linked) {
        return {
          url: trimmed,
          ...(code ? { cloudAuthCode: code } : {}),
          ...(state ? { cloudAuthState: state } : {}),
          ...(error ? { cloudAuthError: error } : {}),
          ...(linked ? { cloudAuthLinked: linked } : {}),
        };
      }
      return null;
    }
    if (hostLower === "device") {
      const deviceCode = parsedUrl.searchParams.get("code")?.trim() || cleanPath.toUpperCase() || undefined;
      if (deviceCode) {
        return { url: trimmed, cloudDeviceCode: deviceCode };
      }
      return null;
    }
  } catch {
    // Fall through to unified parseRamulusUri
  }

  const target = parseRamulusUri(coreUrl);
  if (!target) return null;

  switch (target.kind) {
    case "pair":
      return { url: trimmed, pairCode: target.code };
    case "invite":
      return { url: trimmed, invite: target.invite };
    case "host":
      return {
        url: trimmed,
        hostId: target.hostId,
        ...(target.agentId ? { agentId: target.agentId } : {}),
        ...(target.companionId ? { companionId: target.companionId } : {}),
      };
    case "agent":
      return {
        url: trimmed,
        ...(target.hostId ? { hostId: target.hostId } : {}),
        agentId: target.agentId,
      };
    case "companion":
      return {
        url: trimmed,
        ...(target.hostId ? { hostId: target.hostId } : {}),
        companionId: target.companionId || "primary",
      };
    case "plan":
      return target.scheduleId ? { url: trimmed, scheduleId: target.scheduleId } : { url: trimmed };
    default:
      return { url: trimmed };
  }
}

function isAbsoluteFileCandidate(arg: string): boolean {
  if (!arg || arg.startsWith("-")) return false;
  if (isAbsolute(arg)) return true;
  // Recognize Windows drive-letter or UNC paths even when evaluated on POSIX.
  return /^[a-zA-Z]:[\\/]/.test(arg) || /^\\\\[^\\]+\\[^\\]+/.test(arg);
}

export interface ExtractedArgvItems {
  deepLinks: DesktopDeepLinkPayload[];
  filePaths: string[];
}

export interface ExtractArgvOptions {
  /** Skip `argv[1]` when Electron is launched unpackaged (`electron <appPath> ...`). */
  skipScriptArg?: boolean;
  protocolScheme?: string;
}

/**
 * Extracts `ramulus://` deep links and file/directory paths from Electron process `argv`
 * (cold-launch or `second-instance` arguments), ignoring flags and the executable path.
 */
export function extractDeepLinksAndFilesFromArgv(
  argv: readonly string[],
  options: ExtractArgvOptions = {},
): ExtractedArgvItems {
  const deepLinks: DesktopDeepLinkPayload[] = [];
  const filePaths: string[] = [];
  if (!Array.isArray(argv) || argv.length <= 1) {
    return { deepLinks, filePaths };
  }

  const protocolPrefix = `${(options.protocolScheme ?? "ramulus").toLowerCase()}://`;
  const startIndex = options.skipScriptArg && argv[1] && !argv[1].toLowerCase().startsWith(protocolPrefix) ? 2 : 1;

  for (let i = startIndex; i < argv.length; i += 1) {
    const raw = argv[i];
    if (typeof raw !== "string") continue;
    const arg = raw.trim();
    if (!arg || arg.startsWith("-")) continue;

    if (arg.toLowerCase().startsWith(`${(options.protocolScheme ?? "ramulus").toLowerCase()}://`)) {
      const parsed = parseDesktopDeepLink(arg, options.protocolScheme);
      if (parsed) deepLinks.push(parsed);
      continue;
    }

    if (arg.toLowerCase().startsWith("file://")) {
      try {
        const fsPath = fileURLToPath(arg);
        if (fsPath) filePaths.push(fsPath);
      } catch {
        // Ignore malformed file:// URLs.
      }
      continue;
    }

    if (isAbsoluteFileCandidate(arg)) {
      filePaths.push(arg);
    }
  }

  return { deepLinks, filePaths };
}

export interface DesktopDeepLinkManagerOptions {
  protocolScheme?: string;
  maxBuffered?: number;
  /** Attempts live delivery to the main renderer. Return `true` if delivered, `false` to buffer. */
  onDeepLink?: (payload: DesktopDeepLinkPayload) => boolean;
  /** Attempts live delivery to the main renderer. Return `true` if delivered, `false` to buffer. */
  onOpenFile?: (payload: DesktopOpenFilePayload) => boolean;
}

export interface DesktopDeepLinkManager {
  enqueueDeepLink(rawUrl: string): DesktopDeepLinkPayload | null;
  enqueueParsedDeepLink(payload: DesktopDeepLinkPayload): void;
  enqueueOpenFile(filePath: string, isDirectory: boolean): DesktopOpenFilePayload | null;
  consumePendingDeepLinks(): DesktopDeepLinkPayload[];
  consumePendingOpenFiles(): DesktopOpenFilePayload[];
  markNotReady(): void;
  isReady(): boolean;
  pendingCounts(): { deepLinks: number; openFiles: number };
}

export function createDesktopDeepLinkManager(options: DesktopDeepLinkManagerOptions = {}): DesktopDeepLinkManager {
  const maxBuffered = options.maxBuffered ?? MAX_PENDING_ITEMS;
  const protocolScheme = options.protocolScheme ?? "ramulus";
  const pendingDeepLinks: DesktopDeepLinkPayload[] = [];
  const pendingOpenFiles: DesktopOpenFilePayload[] = [];
  let ready = false;

  function pushBounded<T>(queue: T[], item: T): void {
    queue.push(item);
    while (queue.length > maxBuffered) {
      queue.shift();
    }
  }

  function enqueueParsedDeepLink(payload: DesktopDeepLinkPayload): void {
    if (ready && options.onDeepLink?.(payload) === true) {
      return;
    }
    pushBounded(pendingDeepLinks, payload);
  }

  function enqueueDeepLink(rawUrl: string): DesktopDeepLinkPayload | null {
    const parsed = parseDesktopDeepLink(rawUrl, protocolScheme);
    if (!parsed) return null;
    enqueueParsedDeepLink(parsed);
    return parsed;
  }

  function enqueueOpenFile(filePath: string, isDirectory: boolean): DesktopOpenFilePayload | null {
    if (typeof filePath !== "string") return null;
    const trimmed = filePath.trim();
    if (!trimmed || !isAbsoluteFileCandidate(trimmed)) return null;
    const payload: DesktopOpenFilePayload = { path: trimmed, isDirectory: Boolean(isDirectory) };
    if (ready && options.onOpenFile?.(payload) === true) {
      return payload;
    }
    pushBounded(pendingOpenFiles, payload);
    return payload;
  }

  function consumePendingDeepLinks(): DesktopDeepLinkPayload[] {
    ready = true;
    return pendingDeepLinks.splice(0);
  }

  function consumePendingOpenFiles(): DesktopOpenFilePayload[] {
    return pendingOpenFiles.splice(0);
  }

  function markNotReady(): void {
    ready = false;
  }

  return {
    enqueueDeepLink,
    enqueueParsedDeepLink,
    enqueueOpenFile,
    consumePendingDeepLinks,
    consumePendingOpenFiles,
    markNotReady,
    isReady: () => ready,
    pendingCounts: () => ({ deepLinks: pendingDeepLinks.length, openFiles: pendingOpenFiles.length }),
  };
}
