// The `ramulus browser` CLI family: Host-authoritative Browser V1 automation & verification
// (Desktop Live Bridge primary + Headless CDP fallback), structured @e1 DOM/AX snapshots with
// incremental diffs, console/network telemetry, viewport emulation, dev-server discovery, and human handoff.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserClient } from "@ramulus/client";
import { HostRequestError } from "@ramulus/client/errors";
import {
  BrowserActOp,
  BrowserAppearanceOverride,
  BrowserBackendKind,
  type BrowserBatchStep,
  BrowserHandoffKind,
  type BrowserSession,
  type BrowserSnapshotNode,
  BrowserViewportPreset,
  BrowserWaitUntil,
} from "@ramulus/core";
import {
  flagBool,
  flagInt,
  flagStr,
  type ParsedArgs,
  parseDurationMs,
  readJsonInput,
  readPayloadText,
} from "../framework/args.ts";
import { isAgentMode, resolveSingleTarget, waitUntilHostEvent } from "../framework/client.ts";
import { CliError, EXIT_AUTH, EXIT_CONFLICT, EXIT_ERROR, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import { listing, preview } from "../framework/output.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { terminalText } from "../terminal-text.ts";

function nextActionHint(nextAction: Record<string, unknown> | string | undefined): string | null {
  if (typeof nextAction === "string") return nextAction;
  if (nextAction && typeof nextAction.command === "string") return `Run \`${nextAction.command}\`.`;
  return null;
}

function mapBrowserError(err: unknown): never {
  if (err instanceof CliError) throw err;
  if (err instanceof HostRequestError) {
    const extra = {
      ...(err.detail ? { detail: err.detail } : {}),
      ...(err.nextAction ? { nextAction: err.nextAction } : {}),
    };
    const autoHint = nextActionHint(err.nextAction);
    if (
      err.status === 401 ||
      err.status === 403 ||
      err.code.includes("forbidden") ||
      err.code.includes("origin_") ||
      err.code.includes("password") ||
      err.code === "not_owner" ||
      err.code === "eval_disabled"
    ) {
      throw new CliError({
        exitCode: EXIT_AUTH,
        code: err.code,
        message: err.message,
        hint:
          autoHint ??
          (err.code.includes("password")
            ? 'Request human login via `ramulus browser handoff <session> --kind login --reason "..." --wait --json`.'
            : null),
        ...extra,
      });
    }
    if (err.status === 404 || err.code === "not_found") {
      throw new CliError({ exitCode: EXIT_NOT_FOUND, code: err.code, message: err.message, hint: autoHint, ...extra });
    }
    if (err.status === 400 || err.code === "invalid_url" || err.code === "bad_request") {
      throw new CliError({ exitCode: EXIT_USAGE, code: err.code, message: err.message, hint: autoHint, ...extra });
    }
    if (
      err.status === 408 ||
      err.status === 409 ||
      err.status === 504 ||
      err.code === "timeout" ||
      err.code === "wait_timeout"
    ) {
      throw new CliError({
        exitCode: EXIT_CONFLICT,
        code: err.code,
        message: err.message,
        retryable: err.status !== 409,
        hint: autoHint,
        ...extra,
      });
    }
    throw new CliError({
      exitCode: EXIT_ERROR,
      code: err.code,
      message: err.message,
      retryable: err.status >= 500 || err.status === 429,
      hint: autoHint,
      ...extra,
    });
  }
  throw err;
}

async function runBrowser<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    return mapBrowserError(err);
  }
}

async function resolveBrowserTarget(parsed: ParsedArgs, env: NodeJS.ProcessEnv) {
  if (isAgentMode(env)) {
    const requestedHost = flagStr(parsed, "host");
    if ((requestedHost && requestedHost !== "local") || flagStr(parsed, "hosts") || flagBool(parsed, "all-hosts")) {
      throw new CliError({
        exitCode: EXIT_AUTH,
        code: "agent_mode_pinned",
        message: "Pinned Agent Mode (RAMULUS_AGENT_TOKEN) forbids switching Host targets (--host/--hosts/--all-hosts).",
      });
    }
  }
  const target = await resolveSingleTarget(parsed, env);
  if (!target.client.browser) {
    target.close();
    throw new CliError({
      exitCode: EXIT_ERROR,
      code: "browser_unsupported",
      message: "Browser API is not supported by this Host",
    });
  }
  return target as typeof target & { client: typeof target.client & { browser: BrowserClient } };
}

async function resolveBrowserSessionId(
  _browser: BrowserClient,
  idOrName: string,
  _workspaceId?: string | null,
): Promise<string> {
  // Host resolves both br-* IDs and human-friendly session names server-side in a single round trip.
  return idOrName;
}

const MAX_TEMP_BROWSER_SCREENSHOTS_PER_SESSION = 20;

function pruneDirFiles(dir: string, keep: number): void {
  try {
    const names = readdirSync(dir).sort();
    if (names.length <= keep) return;
    for (const stale of names.slice(0, names.length - keep)) {
      try {
        rmSync(join(dir, stale), { force: true });
      } catch {}
    }
  } catch {
    // best-effort temp pruning
  }
}

function needSessionArg(parsed: ParsedArgs, args: readonly string[], usage: string): string {
  const id = args[0] ?? flagStr(parsed, "session", "id");
  if (!id) {
    throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: `Usage: ${usage}` });
  }
  return id;
}

function writePrivateBrowserScreenshot(sessionId: string, base64: string, mime: string, outputPath?: string): string {
  if (outputPath) {
    writeFileSync(outputPath, Buffer.from(base64, "base64"), { mode: 0o600 });
    return outputPath;
  }
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "session";
  const dir = join(tmpdir(), "ramulus-browser-screenshots", safe);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ext = mime === "image/png" ? "png" : "jpg";
  const filePath = join(dir, `shot-${Date.now()}.${ext}`);
  writeFileSync(filePath, Buffer.from(base64, "base64"), { mode: 0o600 });
  pruneDirFiles(dir, MAX_TEMP_BROWSER_SCREENSHOTS_PER_SESSION);
  return filePath;
}

function writePrivateBrowserHar(sessionId: string, har: unknown, outputPath?: string): string {
  const payload = JSON.stringify(har, null, 2);
  if (outputPath) {
    writeFileSync(outputPath, payload, { mode: 0o600 });
    return outputPath;
  }
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "session";
  const dir = join(tmpdir(), "ramulus-browser-har", safe);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = join(dir, `network-${Date.now()}.har`);
  writeFileSync(filePath, payload, { mode: 0o600 });
  return filePath;
}

function snapshotField(n: BrowserSnapshotNode) {
  return {
    ref: n.ref,
    role: n.role,
    name: n.sensitive ? "[sensitive]" : preview(n.name || n.selector, 100),
    disabled: n.disabled,
    checked: n.checked,
    focused: n.focused,
  };
}
function snapshotLine(n: BrowserSnapshotNode) {
  const item = snapshotField(n);
  return [
    item.ref.startsWith("@") ? item.ref : `@${item.ref}`,
    `[${preview(item.role)}]`,
    item.name,
    item.disabled ? "disabled" : "",
    item.checked !== undefined ? `checked=${item.checked}` : "",
    item.focused ? "focused" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function formatSessionRow(s: BrowserSession): string {
  const label = s.customTitle || s.title || s.url || "New Tab";
  const nameTag = s.name ? ` [${s.name}]` : "";
  const ownerTag = s.ownerKind !== "user" ? ` (${s.ownerKind})` : "";
  return `${s.id}  ${s.state}  ${label}${nameTag}${ownerTag}${s.url ? `  ${s.url}` : ""}`;
}

function parseRefOrSelector(token: string): { ref?: string; selector?: string } {
  if (/^@?e\d+$/.test(token)) {
    return { ref: token.startsWith("@") ? token : `@${token}` };
  }
  return { selector: token };
}

function parseSettleFlag(parsed: ParsedArgs): number | undefined {
  if (!parsed.flags.has("settle")) return undefined;
  const raw = parsed.flags.get("settle")?.at(-1);
  if (raw === true || raw === "") return 250;
  if (typeof raw === "string") {
    const ms = Number.parseInt(raw, 10);
    if (!Number.isFinite(ms) || ms < 0 || ms > 5_000) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_flag",
        message: "--settle must be an integer between 0 and 5000 (ms)",
      });
    }
    return ms;
  }
  return undefined;
}

export function registerBrowserCommands(registry: CommandRegistry): void {
  // 1. status
  registry.register({
    family: "browser",
    subcommand: "status",
    summary: "Check Host Browser backend readiness (Desktop Live Bridge vs Headless CDP fallback)",
    usage: "ramulus browser status [--json]",
    requiredCapabilities: ["browser.observe"],
    handler: async ({ parsed, env }) => {
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const st = await runBrowser(() => target.client.browser.status());
        return {
          data: st,
          renderText: () =>
            `ready=${st.ready} backend=${st.backend} desktopBridge=${st.desktopBridgeConnected} headless=${st.headlessAvailable} activeSessions=${st.activeSessions}${st.message ? `\n${st.message}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  // 1b. profiles
  registry.register({
    family: "browser",
    subcommand: "profiles",
    summary: "List Host-managed named Browser profiles shared across Desktop, Headless, Web, and Mobile",
    usage: "ramulus browser profiles [--json]",
    requiredCapabilities: ["browser.observe"],
    handler: async ({ parsed, env }) => {
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const profiles = await runBrowser(async () =>
          target.client.browser.listProfiles ? target.client.browser.listProfiles() : [],
        );
        return {
          data: profiles,
          renderText: () =>
            profiles
              .map(
                (p) =>
                  `${p.id}  ${p.name}${p.color ? ` (${p.color})` : ""}${p.activeSessions > 0 ? ` [${p.activeSessions} active]` : ""}`,
              )
              .join("\n") || "No browser profiles.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "browser",
    subcommand: "profiles create",
    summary: "Create a named Browser profile on this Host (human operator only)",
    usage: "ramulus browser profiles create --name <label> [--id <slug>] [--color <hex>] [--json]",
    flags: [
      { name: "name", type: "string", required: true, description: "Display name for the profile" },
      { name: "id", type: "string", description: "Optional profile slug ID" },
      { name: "color", type: "string", description: "Optional badge hex color" },
    ],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, env }) => {
      const name = flagStr(parsed, "name")?.trim();
      if (!name) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide --name <label>" });
      }
      const id = flagStr(parsed, "id");
      const color = flagStr(parsed, "color");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const profile = await runBrowser(async () => {
          if (!target.client.browser.createProfile) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Browser profile creation is not supported by this Host",
            });
          }
          return target.client.browser.createProfile({
            name,
            ...(id ? { id } : {}),
            ...(color ? { color } : {}),
          });
        });
        return { data: profile, renderText: () => `Created profile ${profile.id} (${profile.name})` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "browser",
    subcommand: "profiles delete",
    flags: [{ name: "id", aliases: ["profile"], type: "string", description: "Resource ID" }],
    summary: "Delete a custom Browser profile on this Host (human operator only)",
    usage: "ramulus browser profiles delete <profileId> [--json]",
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const profileId = args[0] ?? flagStr(parsed, "id", "profile");
      if (!profileId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus browser profiles delete <profileId>",
        });
      }
      const target = await resolveBrowserTarget(parsed, env);
      try {
        await runBrowser(async () => {
          if (!target.client.browser.deleteProfile) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Browser profile deletion is not supported by this Host",
            });
          }
          await target.client.browser.deleteProfile(profileId);
        });
        return { data: { profileId, deleted: true }, renderText: () => `Deleted profile ${profileId}` };
      } finally {
        target.close();
      }
    },
  });

  // 2. servers
  registry.register({
    family: "browser",
    subcommand: "servers",
    summary: "Discover live local dev servers on this Host (prioritized for a Workspace)",
    usage: "ramulus browser servers [workspaceId] [--json]",
    flags: [{ name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" }],
    requiredCapabilities: ["browser.observe"],
    handler: async ({ parsed, args, env }) => {
      const wsId = args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      if (!wsId) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <workspaceId>" });
      }
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const servers = await runBrowser(async () =>
          target.client.discoverDevServers ? target.client.discoverDevServers(wsId) : [],
        );
        return {
          data: servers,
          renderText: () =>
            servers
              .map((s) => {
                const runtime = s.framework || s.process;
                const scope = s.workspaceMatch ? "[workspace]" : "[local]";
                const extra = [s.projectName, s.title].filter(Boolean).join(" · ");
                return `${s.url}  ${runtime}  ${scope}${extra ? `  ${extra}` : ""}`;
              })
              .join("\n") || "No local dev servers detected.",
        };
      } finally {
        target.close();
      }
    },
  });

  // 3. list
  registry.register({
    family: "browser",
    subcommand: "list",
    view: "list",
    summary: "List active Host Browser sessions (optionally filtered by Workspace)",
    usage: "ramulus browser list [workspaceId] [--all] [--json]",
    flags: [
      { name: "workspace", type: "string", description: "Filter to a specific Workspace ID" },
      { name: "all", type: "boolean", description: "List across all visible Workspaces" },
    ],
    requiredCapabilities: ["browser.observe"],
    handler: async ({ parsed, args, env }) => {
      const all = flagBool(parsed, "all");
      const wsId = all ? undefined : (args[0] ?? flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID);
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const sessions = await runBrowser(() => target.client.browser.listSessions(wsId));
        return {
          ...listing(
            sessions,
            parsed,
            env,
            wsId ?? target.label,
            (s) => ({ id: s.id, status: s.state, name: s.name, title: preview(s.customTitle || s.title || s.url) }),
            { line: (s) => [s.id, s.name, s.status, s.title].filter(Boolean).join("  ") },
          ),
          renderText: (data) =>
            (data as typeof sessions).map(formatSessionRow).join("\n") || "No active browser sessions.",
        };
      } finally {
        target.close();
      }
    },
  });

  // 4. open
  registry.register({
    family: "browser",
    subcommand: "open",
    summary: "Open (or reuse by --name --reuse) a Host-managed Browser session",
    usage:
      "ramulus browser open [url] [--workspace <id>] [--name <slug>] [--reuse] [--title <label>] [--profile <id>] [--backend auto|desktop_bridge|headless_cdp] [--viewport responsive|desktop|laptop|tablet|phone|custom] [--width <w>] [--height <h>] [--appearance system|light|dark] [--lifecycle task|workspace] [--json]",
    flags: [
      { name: "url", type: "string", description: "Initial URL to open (or pass as first positional argument)" },
      { name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      { name: "name", type: "string", description: "Logical session name (e.g. preview, docs)" },
      { name: "reuse", type: "boolean", description: "Reuse an existing session matching --name" },
      { name: "title", type: "string", description: "Custom display title" },
      { name: "profile", type: "string", description: "Browser profile ID (default: default)" },
      { name: "backend", type: "string", description: "auto | desktop_bridge | headless_cdp" },
      { name: "viewport", type: "string", description: "responsive | desktop | laptop | tablet | phone | custom" },
      { name: "width", type: "integer", description: "Custom viewport width" },
      { name: "height", type: "integer", description: "Custom viewport height" },
      { name: "appearance", type: "string", description: "system | light | dark" },
      { name: "lifecycle", type: "string", description: "task | workspace" },
    ],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const url = args[0] ?? flagStr(parsed, "url");
      const workspaceId = flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID ?? null;
      const name = flagStr(parsed, "name");
      const customTitle = flagStr(parsed, "title");
      const profileId = flagStr(parsed, "profile");
      const backendRaw = flagStr(parsed, "backend");
      const backend =
        backendRaw === undefined
          ? undefined
          : backendRaw === "auto"
            ? "auto"
            : (() => {
                const ok = BrowserBackendKind.safeParse(backendRaw);
                if (!ok.success || ok.data === "unavailable") {
                  throw new CliError({
                    exitCode: EXIT_USAGE,
                    code: "invalid_flag",
                    message: "--backend must be auto, desktop_bridge, or headless_cdp",
                  });
                }
                return ok.data;
              })();
      const vpRaw = flagStr(parsed, "viewport");
      const width = flagInt(parsed, "width");
      const height = flagInt(parsed, "height");
      const appRaw = flagStr(parsed, "appearance");
      const lcRaw = flagStr(parsed, "lifecycle");
      const viewport = vpRaw ? BrowserViewportPreset.parse(vpRaw) : undefined;
      const appearance = appRaw ? BrowserAppearanceOverride.parse(appRaw) : undefined;
      const lifecycle = lcRaw === "task" || lcRaw === "workspace" ? lcRaw : undefined;
      if (lcRaw && !lifecycle) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--lifecycle must be task or workspace",
        });
      }
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const sess = await runBrowser(() =>
          target.client.browser.openSession({
            workspaceId,
            ...(url !== undefined ? { url } : {}),
            ...(name !== undefined ? { name } : {}),
            ...(customTitle !== undefined ? { customTitle } : {}),
            ...(profileId !== undefined ? { profileId } : {}),
            ...(backend !== undefined ? { backend } : {}),
            ...(viewport !== undefined ? { viewport } : {}),
            ...(width && height ? { customViewport: { width, height }, viewport: viewport ?? "custom" } : {}),
            ...(appearance !== undefined ? { appearance } : {}),
            ...(lifecycle ? { lifecycle } : {}),
            ...(flagBool(parsed, "reuse") ? { reuse: true } : {}),
          }),
        );
        return { data: sess, renderText: () => formatSessionRow(sess) };
      } finally {
        target.close();
      }
    },
  });

  // 4b. update
  registry.register({
    family: "browser",
    subcommand: "update",
    summary: "Rename, retitle, or re-associate a Browser session",
    usage: "ramulus browser update <session> [--name <slug>] [--title <label>] [--workspace <id>] [--json]",
    flags: [
      { name: "name", type: "string", description: "Logical session name" },
      { name: "title", type: "string", description: "Custom display title" },
      { name: "workspace", type: "string", description: "Workspace ID" },
    ],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(
        parsed,
        args,
        "ramulus browser update <session> [--name <slug>] [--title <label>]",
      );
      const name = flagStr(parsed, "name");
      const customTitle = flagStr(parsed, "title");
      const workspaceId = flagStr(parsed, "workspace");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const sess = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.updateSession(sid, {
            ...(name !== undefined ? { name } : {}),
            ...(customTitle !== undefined ? { customTitle } : {}),
            ...(workspaceId !== undefined ? { workspaceId } : {}),
          });
        });
        return { data: sess, renderText: () => formatSessionRow(sess) };
      } finally {
        target.close();
      }
    },
  });

  // 5. navigate / back / forward / reload
  registry.register({
    family: "browser",
    subcommand: "navigate",
    summary: "Navigate a Browser session to a URL",
    usage: "ramulus browser navigate <session> <url> [--json]",
    flags: [{ name: "url", type: "string", description: "Target URL (or pass as second positional argument)" }],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser navigate <session> <url>");
      const url = args[1] ?? flagStr(parsed, "url");
      if (!url) throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <url>" });
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const sess = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.navigate(sid, url);
        });
        return { data: sess, renderText: () => formatSessionRow(sess) };
      } finally {
        target.close();
      }
    },
  });

  for (const dir of ["back", "forward"] as const) {
    registry.register({
      family: "browser",
      subcommand: dir,
      flags: [{ name: "session", aliases: ["id"], type: "string", description: "Session ID or target" }],
      summary: `Navigate ${dir} in a Browser session's history`,
      usage: `ramulus browser ${dir} <session> [--json]`,
      mutating: true,
      requiredCapabilities: ["browser.act"],
      handler: async ({ parsed, args, env }) => {
        const idOrName = needSessionArg(parsed, args, `ramulus browser ${dir} <session>`);
        const target = await resolveBrowserTarget(parsed, env);
        try {
          const sess = await runBrowser(async () => {
            const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
            return dir === "back" ? target.client.browser.back(sid) : target.client.browser.forward(sid);
          });
          return { data: sess, renderText: () => formatSessionRow(sess) };
        } finally {
          target.close();
        }
      },
    });
  }

  registry.register({
    family: "browser",
    subcommand: "reload",
    summary: "Reload a Browser session (pass --hard to bypass cache)",
    usage: "ramulus browser reload <session> [--hard] [--json]",
    flags: [{ name: "hard", type: "boolean", description: "Reload ignoring cache" }],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser reload <session> [--hard]");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const sess = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.reload(sid, { hard: flagBool(parsed, "hard") });
        });
        return { data: sess, renderText: () => formatSessionRow(sess) };
      } finally {
        target.close();
      }
    },
  });

  // 6. snapshot (writes screenshot to temp file; never dumps Base64!)
  registry.register({
    family: "browser",
    subcommand: "snapshot",
    view: "summary",
    examples: ["ramulus browser snapshot <session>", "ramulus browser snapshot <session> --since <revision>"],
    summary:
      "Capture structured DOM/AX snapshot with @e1 refs, optional incremental --since diff, and optional screenshotPath",
    usage:
      "ramulus browser snapshot <session> [--since <rev>] [--selector <css>] [--all] [--max-nodes 200] [--screenshot none|jpeg|png] [--full-page] [--json]",
    flags: [
      { name: "since", type: "integer", description: "Return compact diff since prior snapshot revision" },
      { name: "selector", type: "string", description: "Scope snapshot to a CSS container selector" },
      {
        name: "all",
        type: "boolean",
        description: "Include structural headings/sections in addition to interactive controls",
      },
      { name: "max-nodes", type: "integer", description: "Maximum element nodes to return (10-500, default 200)" },
      { name: "screenshot", type: "string", description: "none (default) | jpeg | png (written to temp file)" },
      { name: "full-page", type: "boolean", description: "Capture full scrollable page screenshot" },
    ],
    requiredCapabilities: ["browser.observe"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser snapshot <session>");
      const since = flagInt(parsed, "since");
      const selector = flagStr(parsed, "selector");
      const maxNodes = flagInt(parsed, "max-nodes");
      const shotRaw = (flagStr(parsed, "screenshot") ?? "none").toLowerCase();
      if (shotRaw !== "none" && shotRaw !== "jpeg" && shotRaw !== "png") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--screenshot must be none, jpeg, or png",
        });
      }
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const out = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          const snap = await target.client.browser.snapshot(sid, {
            interactiveOnly: !flagBool(parsed, "all"),
            ...(selector ? { selector } : {}),
            ...(maxNodes !== undefined ? { maxNodes } : {}),
            ...(since !== undefined ? { since } : {}),
            screenshot: shotRaw,
            fullPage: flagBool(parsed, "full-page"),
          });
          const { screenshotBase64, screenshotMime, ...rest } = snap;
          const screenshotPath = screenshotBase64
            ? writePrivateBrowserScreenshot(sid, screenshotBase64, screenshotMime ?? "image/jpeg")
            : null;
          return { ...rest, screenshotPath };
        });
        return {
          data: out,
          summary: () => {
            const { sessionId, revision, title, diff, viewport, screenshotPath, consoleErrorCount, networkErrorCount } =
              out;
            const data = {
              sessionId,
              revision,
              title: preview(title),
              viewport,
              screenshotPath,
              consoleErrorCount,
              networkErrorCount,
              ...(diff
                ? {
                    diff: {
                      since: diff.since,
                      added: diff.added.map(snapshotField),
                      changed: diff.changed.map(snapshotField),
                      removedRefs: diff.removedRefs,
                    },
                  }
                : { nodes: out.nodes.map(snapshotField) }),
            };
            const lines = diff
              ? [
                  ...diff.added.map((n) => `+ ${snapshotLine(n)}`),
                  ...diff.changed.map((n) => `~ ${snapshotLine(n)}`),
                  ...diff.removedRefs.map((ref) => `- ${ref}`),
                ]
              : out.nodes.map(snapshotLine);
            return {
              data,
              text: [
                sessionId +
                  " rev=" +
                  revision +
                  " " +
                  data.title +
                  (diff
                    ? " diff=" +
                      diff.since +
                      " +" +
                      diff.added.length +
                      " ~" +
                      diff.changed.length +
                      " -" +
                      diff.removedRefs.length
                    : ""),
                ...lines,
                ...(screenshotPath ? [screenshotPath] : []),
              ]
                .map(terminalText)
                .join("\n"),
            };
          },
          renderText: () => {
            const header = `${out.sessionId} rev=${out.revision} ${out.title || "(untitled)"} (${out.url}) [${out.viewport.width}x${out.viewport.height}]`;
            const body = out.diff
              ? `diff(since=${out.diff.since}): +${out.diff.added.length} ~${out.diff.changed.length} -${out.diff.removedRefs.length}`
              : out.nodes.map((n) => `  ${terminalText(snapshotLine(n))}`).join("\n");
            return [header, body, out.screenshotPath ? `screenshot: ${out.screenshotPath}` : ""]
              .filter(Boolean)
              .join("\n");
          },
        };
      } finally {
        target.close();
      }
    },
  });

  // 6b. screenshot
  registry.register({
    family: "browser",
    subcommand: "screenshot",
    summary: "Capture a Browser screenshot to a file (never dumps raw Base64 to stdout)",
    usage:
      "ramulus browser screenshot <session> [--format jpeg|png] [--full-page] [--settle [ms]] [--output <path>] [--json]",
    flags: [
      { name: "format", type: "string", description: "jpeg (default) | png" },
      { name: "full-page", type: "boolean", description: "Capture full scrollable page" },
      {
        name: "settle",
        type: "integer",
        description: "Wait for fonts + double rAF + quiet window before capture (0-5000 ms; bare --settle = 250ms)",
      },
      { name: "output", type: "string", description: "Optional destination file path" },
    ],
    requiredCapabilities: ["browser.observe"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser screenshot <session>");
      const fmtRaw = (flagStr(parsed, "format") ?? "jpeg").toLowerCase();
      if (fmtRaw !== "jpeg" && fmtRaw !== "png") {
        throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_flag", message: "--format must be jpeg or png" });
      }
      const settleMs = parseSettleFlag(parsed);
      const outputPath = flagStr(parsed, "output", "out");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const res = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          const shot = await target.client.browser.screenshot(sid, {
            format: fmtRaw,
            fullPage: flagBool(parsed, "full-page"),
            ...(settleMs !== undefined ? { settleMs } : {}),
          });
          const screenshotPath = writePrivateBrowserScreenshot(sid, shot.base64, shot.mime, outputPath);
          return { sessionId: sid, screenshotPath, mime: shot.mime };
        });
        return { data: res, renderText: () => `screenshot: ${res.screenshotPath}` };
      } finally {
        target.close();
      }
    },
  });

  // 7. act + batch + shortcuts (click, fill, type, press, scroll)
  registry.register({
    family: "browser",
    subcommand: "batch",
    summary: "Execute up to 64 browser steps in one round-trip (act, navigate, wait, eval, viewport)",
    usage: "ramulus browser batch <session> --input <steps.json|-> [--snapshot] [--json]",
    flags: [
      { name: "input", type: "string", required: true, description: "JSON file or '-' with steps array" },
      { name: "snapshot", type: "boolean", description: "Include a final DOM/AX snapshot after batch completes" },
    ],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser batch <session> --input <steps.json|->");
      const raw = readJsonInput(parsed);
      const steps = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object" && Array.isArray((raw as { steps?: unknown }).steps)
          ? (raw as { steps: unknown[] }).steps
          : null;
      if (!steps?.length || steps.length > 64) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_batch",
          message: "Provide --input <steps.json|-> containing 1..64 browser step objects",
        });
      }
      const includeSnapshot = flagBool(parsed, "snapshot");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const res = await runBrowser(async () => {
          if (!target.client.browser.batch) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Browser batch is not supported by this Host",
            });
          }
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.batch(sid, steps as BrowserBatchStep[], { includeSnapshot });
        });
        return {
          data: res,
          renderText: () => `batch ${res.completedSteps}/${res.totalSteps} ok=${res.ok} url=${res.url}`,
        };
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "browser",
    subcommand: "act",
    summary: "Execute a semantic DOM action by @e1 ref or CSS selector",
    usage:
      "ramulus browser act <session> --op <click|dblclick|fill|type|select|check|uncheck|press|hover|focus|scroll|scroll_into_view> [--ref <@e1>] [--selector <css>] [--value <v>] [--key <k>] [--dx <n>] [--dy <n>] [--json]",
    flags: [
      { name: "op", type: "string", required: true, description: "Action operation" },
      { name: "ref", type: "string", description: "Snapshot ref token (e.g. @e1)" },
      { name: "selector", type: "string", description: "CSS selector fallback" },
      { name: "value", type: "string", description: "Text or option value" },
      { name: "key", type: "string", description: "Keyboard key name for press" },
      { name: "dx", type: "integer", description: "Horizontal scroll delta" },
      { name: "dy", type: "integer", description: "Vertical scroll delta" },
    ],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser act <session> --op <op>");
      const opParsed = BrowserActOp.safeParse(flagStr(parsed, "op"));
      if (!opParsed.success) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_op", message: "Provide valid --op" });
      }
      const ref = flagStr(parsed, "ref");
      const selector = flagStr(parsed, "selector");
      const value = flagStr(parsed, "value");
      const key = flagStr(parsed, "key");
      const deltaX = flagInt(parsed, "dx");
      const deltaY = flagInt(parsed, "dy");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const res = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.act(sid, {
            op: opParsed.data,
            ...(ref ? { ref } : {}),
            ...(selector ? { selector } : {}),
            ...(value !== undefined ? { value } : {}),
            ...(key !== undefined ? { key } : {}),
            ...(deltaX !== undefined ? { deltaX } : {}),
            ...(deltaY !== undefined ? { deltaY } : {}),
          });
        });
        return { data: res, renderText: () => `ok=${res.ok} url=${res.url}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "browser",
    subcommand: "click",
    flags: [
      { name: "session", aliases: ["id"], type: "string", description: "Session ID or target" },
      { name: "ref", aliases: ["selector"], type: "string", description: "Element reference or selector" },
    ],
    summary: "Click an element by @e1 ref or CSS selector",
    usage: "ramulus browser click <session> <@e1|selector> [--json]",
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser click <session> <@e1|selector>");
      const el = args[1] ?? flagStr(parsed, "ref", "selector");
      if (!el)
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <@e1|selector>" });
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const res = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.act(sid, { op: "click", ...parseRefOrSelector(el) });
        });
        return {
          data: res,
          renderText: () => terminalText(`click ${el} ok=${res.ok} ${res.url}${res.note ? ` · ${res.note}` : ""}`),
        };
      } finally {
        target.close();
      }
    },
  });

  for (const op of ["fill", "type"] as const) {
    registry.register({
      family: "browser",
      subcommand: op,
      flags: [
        { name: "session", aliases: ["id"], type: "string", description: "Session ID or target" },
        { name: "ref", aliases: ["selector"], type: "string", description: "Element reference or selector" },
        { name: "value", type: "string", description: "Input text" },
      ],
      summary: `${op === "fill" ? "Replace input value" : "Append text"} on an element by @e1 ref or CSS selector`,
      usage: `ramulus browser ${op} <session> <@e1|selector> <value> [--json]`,
      mutating: true,
      requiredCapabilities: ["browser.act"],
      handler: async ({ parsed, args, env }) => {
        const idOrName = needSessionArg(parsed, args, `ramulus browser ${op} <session> <@e1|selector> <value>`);
        const el = args[1] ?? flagStr(parsed, "ref", "selector");
        const val = flagStr(parsed, "value") ?? args.slice(2).join(" ");
        if (!el)
          throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <@e1|selector>" });
        const target = await resolveBrowserTarget(parsed, env);
        try {
          const res = await runBrowser(async () => {
            const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
            return target.client.browser.act(sid, { op, ...parseRefOrSelector(el), value: val });
          });
          return { data: res, renderText: () => `${op} ${el} ok=${res.ok}` };
        } finally {
          target.close();
        }
      },
    });
  }

  registry.register({
    family: "browser",
    subcommand: "press",
    summary: "Press a keyboard key in a Browser session (optionally on an element)",
    usage: "ramulus browser press <session> <key> [--ref <@e1>] [--selector <css>] [--json]",
    flags: [
      { name: "ref", type: "string", description: "Optional element ref" },
      { name: "selector", type: "string", description: "Optional CSS selector" },
    ],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser press <session> <key>");
      const key = args[1] ?? flagStr(parsed, "key");
      if (!key) throw new CliError({ exitCode: EXIT_USAGE, code: "missing_argument", message: "Provide <key>" });
      const ref = flagStr(parsed, "ref");
      const selector = flagStr(parsed, "selector");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const res = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.act(sid, {
            op: "press",
            key,
            ...(ref ? { ref } : {}),
            ...(selector ? { selector } : {}),
          });
        });
        return { data: res, renderText: () => `pressed ${key} ok=${res.ok}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "browser",
    subcommand: "scroll",
    summary: "Scroll a Browser page or container element",
    usage: "ramulus browser scroll <session> [--dx 0] [--dy 400] [--ref <@e1>] [--selector <css>] [--json]",
    flags: [
      { name: "dx", type: "integer", description: "Horizontal scroll pixels" },
      { name: "dy", type: "integer", description: "Vertical scroll pixels (default 400)" },
      { name: "ref", type: "string", description: "Optional container ref" },
      { name: "selector", type: "string", description: "Optional container selector" },
    ],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser scroll <session> [--dy 400]");
      const deltaX = flagInt(parsed, "dx") ?? 0;
      const deltaY = flagInt(parsed, "dy") ?? 400;
      const ref = flagStr(parsed, "ref");
      const selector = flagStr(parsed, "selector");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const res = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.act(sid, {
            op: "scroll",
            deltaX,
            deltaY,
            ...(ref ? { ref } : {}),
            ...(selector ? { selector } : {}),
          });
        });
        return { data: res, renderText: () => `scrolled (${deltaX}, ${deltaY}) ok=${res.ok}` };
      } finally {
        target.close();
      }
    },
  });

  // 8. eval
  registry.register({
    family: "browser",
    subcommand: "eval",
    summary: "Evaluate a JavaScript expression inside the Browser session page",
    usage: "ramulus browser eval <session> [--expr <js> | --file <path|->] [--json]",
    flags: [
      { name: "expr", type: "string", description: "JavaScript expression to evaluate" },
      { name: "file", type: "string", description: "File path or '-' for stdin" },
    ],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser eval <session> --expr <js>");
      const file = flagStr(parsed, "file");
      const expression = file ? await readPayloadText(file) : (flagStr(parsed, "expr") ?? args.slice(1).join(" "));
      if (!expression.trim()) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide --expr <js> or --file",
        });
      }
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const res = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.eval(sid, expression);
        });
        return {
          data: res,
          renderText: () => (typeof res.value === "string" ? res.value : JSON.stringify(res.value, null, 2)),
        };
      } finally {
        target.close();
      }
    },
  });

  // 9. console, network & har
  registry.register({
    family: "browser",
    subcommand: "console",
    summary: "Read buffered console messages from a Browser session",
    usage:
      "ramulus browser console <session> [--level error|warn|info|log|debug] [--tail <n>] [--since <seq>] [--json]",
    flags: [
      { name: "level", type: "string", description: "Filter by console level: error | warn | info | log | debug" },
      { name: "tail", type: "integer", description: "Return only last N entries" },
      { name: "since", type: "integer", description: "Return entries with seq > since" },
    ],
    requiredCapabilities: ["browser.observe"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser console <session>");
      const levelRaw = flagStr(parsed, "level")?.toLowerCase();
      const level = levelRaw === "warning" ? "warn" : levelRaw;
      const tail = flagInt(parsed, "tail");
      const since = flagInt(parsed, "since");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const entries = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.console(sid, {
            ...(level ? { level } : {}),
            ...(tail !== undefined ? { tail } : {}),
            ...(since !== undefined ? { since } : {}),
          });
        });
        return {
          data: entries,
          renderText: () => entries.map((e) => `#${e.seq} [${e.level}] ${e.text}`).join("\n") || "No console messages.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "browser",
    subcommand: "network",
    summary: "Read buffered network requests from a Browser session",
    usage: "ramulus browser network <session> [--failed] [--tail <n>] [--since <seq>] [--json]",
    flags: [
      { name: "failed", type: "boolean", description: "Only show failed or >=400 requests" },
      { name: "tail", type: "integer", description: "Return only last N entries" },
      { name: "since", type: "integer", description: "Return entries with seq > since" },
    ],
    requiredCapabilities: ["browser.observe"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser network <session>");
      const failedOnly = flagBool(parsed, "failed");
      const tail = flagInt(parsed, "tail");
      const since = flagInt(parsed, "since");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const entries = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.network(sid, {
            failedOnly,
            ...(tail !== undefined ? { tail } : {}),
            ...(since !== undefined ? { since } : {}),
          });
        });
        return {
          data: entries,
          renderText: () =>
            entries
              .map(
                (e) => `#${e.seq} ${e.method} ${e.status ?? "ERR"} ${e.url}${e.errorText ? ` (${e.errorText})` : ""}`,
              )
              .join("\n") || "No network entries.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "browser",
    subcommand: "har",
    summary: "Export buffered network trace as HAR 1.2 JSON file",
    usage: "ramulus browser har <session> [--output <path>] [--json]",
    flags: [{ name: "output", type: "string", description: "Optional destination .har file path" }],
    requiredCapabilities: ["browser.observe"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser har <session> [--output <path>]");
      const outputPath = flagStr(parsed, "output", "out");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const res = await runBrowser(async () => {
          if (!target.client.browser.har) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "HAR export is not supported by this Host",
            });
          }
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          const har = await target.client.browser.har(sid);
          const harPath = writePrivateBrowserHar(sid, har.har, outputPath);
          return {
            sessionId: sid,
            harPath,
            entries: har.entryCount,
            capturedAt: har.capturedAt,
          };
        });
        return {
          data: res,
          renderText: () => `har: ${res.harPath} (${res.entries} entries)`,
        };
      } finally {
        target.close();
      }
    },
  });

  // 10. viewport
  registry.register({
    family: "browser",
    subcommand: "viewport",
    summary: "Change viewport preset, dimensions, rotation, appearance, or zoom on a Browser session",
    usage:
      "ramulus browser viewport <session> [--preset responsive|desktop|laptop|tablet|phone|custom] [--width <w>] [--height <h>] [--rotated] [--appearance system|light|dark] [--zoom <z>] [--settle [ms]] [--json]",
    flags: [
      { name: "preset", type: "string", description: "Viewport preset" },
      { name: "width", type: "integer", description: "Custom width in px" },
      { name: "height", type: "integer", description: "Custom height in px" },
      { name: "rotated", type: "boolean", description: "Swap width/height for landscape/portrait" },
      { name: "appearance", type: "string", description: "system | light | dark" },
      { name: "zoom", type: "string", description: "Zoom factor (0.25-3.0)" },
      {
        name: "settle",
        type: "integer",
        description: "Wait for fonts + double rAF + quiet window after resize (0-5000 ms; bare --settle = 250ms)",
      },
    ],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser viewport <session> --preset <p>");
      const presetRaw = flagStr(parsed, "preset");
      const width = flagInt(parsed, "width");
      const height = flagInt(parsed, "height");
      const appRaw = flagStr(parsed, "appearance");
      const zoomRaw = flagStr(parsed, "zoom");
      const zoom = zoomRaw ? Number(zoomRaw) : undefined;
      const settleMs = parseSettleFlag(parsed);
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const sess = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.setViewport(sid, {
            ...(presetRaw ? { viewport: BrowserViewportPreset.parse(presetRaw) } : {}),
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
            ...(width && height ? { customViewport: { width, height } } : {}),
            ...(parsed.flags.has("rotated") ? { rotated: flagBool(parsed, "rotated") } : {}),
            ...(appRaw ? { appearance: BrowserAppearanceOverride.parse(appRaw) } : {}),
            ...(zoom !== undefined && Number.isFinite(zoom) ? { zoom } : {}),
            ...(settleMs !== undefined ? { settleMs } : {}),
          });
        });
        return { data: sess, renderText: () => formatSessionRow(sess) };
      } finally {
        target.close();
      }
    },
  });

  // 11. wait
  registry.register({
    family: "browser",
    subcommand: "wait",
    summary: "Wait for load, networkidle, CSS selector, text, URL substring, or element disappearance",
    usage:
      "ramulus browser wait <session> --until <load|networkidle|selector|text|url|gone> [--selector <css>] [--text <str>] [--url <sub>] [--timeout 15s] [--json]",
    flags: [
      {
        name: "until",
        type: "string",
        description:
          "load | networkidle | selector | text | url | gone (inferred from --text/--selector/--url if omitted)",
      },
      { name: "selector", type: "string", description: "CSS selector for selector/gone" },
      { name: "text", type: "string", description: "Text substring for text/gone" },
      { name: "url", type: "string", description: "URL substring for url" },
      { name: "timeout", type: "string", description: "Timeout duration (default 15s)" },
    ],
    requiredCapabilities: ["browser.observe"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser wait <session> --until <cond>");
      const selector = flagStr(parsed, "selector");
      const text = flagStr(parsed, "text");
      const url = flagStr(parsed, "url");
      const explicitUntil = flagStr(parsed, "until");
      const inferredUntil = explicitUntil ?? (text ? "text" : selector ? "selector" : url ? "url" : "load");
      const untilParsed = BrowserWaitUntil.safeParse(inferredUntil);
      if (!untilParsed.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--until must be load, networkidle, selector, text, url, or gone",
        });
      }
      const timeoutMs = Math.max(100, Math.min(120_000, parseDurationMs(flagStr(parsed, "timeout"), 15_000)));
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const res = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.wait(sid, {
            until: untilParsed.data,
            ...(selector ? { selector } : {}),
            ...(text ? { text } : {}),
            ...(url ? { url } : {}),
            timeoutMs,
          });
        });
        if (!res.matched) {
          throw new CliError({
            exitCode: EXIT_CONFLICT,
            code: "wait_timeout",
            message: `Timed out waiting for ${untilParsed.data} after ${res.elapsedMs}ms`,
            retryable: true,
          });
        }
        return { data: res, renderText: () => `matched=${res.matched} elapsedMs=${res.elapsedMs} url=${res.url}` };
      } finally {
        target.close();
      }
    },
  });

  // 12. handoff
  registry.register({
    family: "browser",
    subcommand: "handoff",
    summary: "Request human takeover for login/captcha/sensitive page (optionally --wait via Host SSE)",
    usage:
      "ramulus browser handoff <session> --reason <text> [--kind captcha|login|sensitive_prompt|verification|custom] [--wait] [--timeout 300s] [--json]",
    flags: [
      { name: "reason", type: "string", required: true, description: "Reason displayed to the human operator" },
      { name: "kind", type: "string", description: "captcha | login | sensitive_prompt | verification | custom" },
      { name: "wait", type: "boolean", description: "Block via Host SSE until human resumes or cancels" },
      { name: "timeout", type: "string", description: "Wait timeout (default 300s)" },
    ],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser handoff <session> --reason <text>");
      const reason = flagStr(parsed, "reason");
      if (!reason)
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_reason", message: "Provide --reason <text>" });
      const kindParsed = BrowserHandoffKind.safeParse(flagStr(parsed, "kind") ?? "custom");
      if (!kindParsed.success) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_kind", message: "Invalid --kind" });
      }
      const wait = flagBool(parsed, "wait");
      const timeoutMs = parseDurationMs(flagStr(parsed, "timeout"), 300_000);
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const result = await runBrowser(async () => {
          let sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          if (wait && !sid.startsWith("br-")) {
            const resolved = await target.client.browser.getSession(sid);
            sid = resolved.id;
          }
          const snap = wait
            ? await target.client.snapshot(undefined, { compact: true, deferHeavy: true, archivedLimit: 0 })
            : null;
          const handoff = await target.client.browser.requestHandoff(sid, { reason, kind: kindParsed.data });
          if (!wait) return { sessionId: sid, handoff };
          const waited = await waitUntilHostEvent(target.client, {
            since: snap?.seq ?? 0,
            timeoutMs,
            check: (ev) => {
              if (ev.type === "browser.session.removed" && ev.sessionId === sid) {
                return { status: "closed" as const, handoff: { ...handoff, status: "cancelled" as const } };
              }
              if (ev.type === "browser.session.upserted" && ev.session.id === sid) {
                const hs = ev.session.handoff;
                if (hs && (hs.status === "resumed" || hs.status === "cancelled")) {
                  return { status: hs.status, handoff: hs };
                }
                if (hs === null && ev.session.state !== "handoff_waiting") {
                  return { status: "resumed" as const, handoff: { ...handoff, status: "resumed" as const } };
                }
              }
              return null;
            },
          });
          if (waited.timedOut) {
            throw new CliError({
              exitCode: EXIT_CONFLICT,
              code: "handoff_timeout",
              message: `Timed out waiting for human handoff on browser session ${sid}`,
              retryable: true,
            });
          }
          if (waited.result.status !== "resumed") {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "handoff_cancelled",
              message: "Browser handoff was cancelled or session was closed.",
            });
          }
          return { sessionId: sid, handoff: waited.result.handoff, resumed: true };
        });
        return {
          data: result,
          renderText: () =>
            `handoff ${result.handoff.handoffId} status=${result.handoff.status} (session=${result.sessionId})`,
        };
      } finally {
        target.close();
      }
    },
  });

  // 12b. handoff cancel, control take/release, emergency-stop
  registry.register({
    family: "browser",
    subcommand: "handoff cancel",
    summary: "Cancel a pending human handoff on a Browser session",
    usage: "ramulus browser handoff cancel <session> [--handoff-id <id>] [--note <text>] [--json]",
    flags: [
      { name: "handoff-id", type: "string", description: "Optional handoff ID" },
      { name: "note", type: "string", description: "Optional cancellation note" },
    ],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser handoff cancel <session>");
      const handoffId = flagStr(parsed, "handoff-id");
      const note = flagStr(parsed, "note");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const sess = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.cancelHandoff(sid, {
            ...(handoffId ? { handoffId } : {}),
            ...(note !== undefined ? { note } : {}),
          });
        });
        return { data: sess, renderText: () => formatSessionRow(sess) };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "browser",
    subcommand: "control take",
    flags: [{ name: "session", aliases: ["id"], type: "string", description: "Session ID or target" }],
    summary: "Acquire an operator input lease for a Browser session",
    usage: "ramulus browser control take <session> [--json]",
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser control take <session>");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const lease = await runBrowser(async () => {
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.takeControl(sid);
        });
        return { data: lease, renderText: () => `${lease.sessionId} ${lease.id}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "browser",
    subcommand: "control release",
    summary: "Release an operator input lease for a Browser session",
    usage: "ramulus browser control release <session> --lease-id <id> [--json]",
    flags: [{ name: "lease-id", type: "string", required: true, description: "Lease ID from control take" }],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser control release <session> --lease-id <id>");
      const leaseId = flagStr(parsed, "lease-id")?.trim();
      if (!leaseId) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "lease_required", message: "Provide --lease-id to release." });
      }
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const sid = await runBrowser(async () => {
          const resolved = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          await target.client.browser.releaseControl(resolved, leaseId);
          return resolved;
        });
        return { data: { sessionId: sid, leaseId }, renderText: () => `Released browser lease ${leaseId}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "browser",
    subcommand: "emergency-stop",
    summary: "Immediately stop Agent automation on a Browser session (human operator only)",
    usage: "ramulus browser emergency-stop <session> [--reason <text>] [--json]",
    flags: [{ name: "reason", type: "string", description: "Optional stop reason" }],
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser emergency-stop <session>");
      const reason = flagStr(parsed, "reason");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const sess = await runBrowser(async () => {
          if (!target.client.browser.emergencyStop) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Browser emergency-stop is not supported by this Host",
            });
          }
          const sid = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          return target.client.browser.emergencyStop(sid, reason);
        });
        return { data: sess, renderText: () => formatSessionRow(sess) };
      } finally {
        target.close();
      }
    },
  });

  // 13. close
  registry.register({
    family: "browser",
    subcommand: "close",
    flags: [{ name: "session", aliases: ["id"], type: "string", description: "Session ID or target" }],
    summary: "Close a Host-managed Browser session",
    usage: "ramulus browser close <session> [--json]",
    mutating: true,
    requiredCapabilities: ["browser.act"],
    handler: async ({ parsed, args, env }) => {
      const idOrName = needSessionArg(parsed, args, "ramulus browser close <session>");
      const target = await resolveBrowserTarget(parsed, env);
      try {
        const sid = await runBrowser(async () => {
          const resolved = await resolveBrowserSessionId(target.client.browser, idOrName, env.RAMULUS_WORKSPACE_ID);
          await target.client.browser.closeSession(resolved);
          return resolved;
        });
        return { data: { sessionId: sid, closed: true }, renderText: () => `Closed browser session ${sid}` };
      } finally {
        target.close();
      }
    },
  });
}
