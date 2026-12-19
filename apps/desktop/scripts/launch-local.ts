// Only macOS decides whether a privacy grant applies to a local build.
// Launch through LaunchServices and check the running driver.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ComputerStatus } from "@ramulus/client";

const desktopRoot = resolve(import.meta.dirname, "..");

export const DEFAULT_LOCAL_HOST_PORT = 14317;
export const PRODUCTION_HOST_PORT = 4317;
export const DEFAULT_LOCAL_HOST_NAME = "Ramulus Dev";
export const LIVE_CREDENTIALS_FILENAME = "computer-live-credentials.json";

export interface LaunchLocalCliOptions {
  home?: string | undefined;
  port?: number | string | undefined;
  name?: string | undefined;
  app?: string | undefined;
  inheritLiveCreds?: boolean | undefined;
  dryRun?: boolean | undefined;
  help?: boolean | undefined;
}

export interface ResolvedLaunchLocalConfig {
  home: string;
  port: number;
  hostUrl: string;
  hostName: string;
  appPath: string;
  inheritLiveCreds: boolean;
  dryRun: boolean;
}

export interface ResolveLaunchLocalContext {
  env?: NodeJS.ProcessEnv | undefined;
  platform?: NodeJS.Platform | undefined;
  arch?: string | undefined;
  userHome?: string | undefined;
  tempDir?: string | undefined;
  desktopDir?: string | undefined;
}

export interface InheritLiveCredentialsResult {
  status: "copied" | "already_exists" | "source_missing" | "skipped_dry_run";
  destPath: string;
}

export interface LaunchLocalResult {
  config: ResolvedLaunchLocalConfig;
  openArgs: string[];
  sanitizedOpenArgs: string[];
  launched: boolean;
  appExists: boolean;
  credsResult: InheritLiveCredentialsResult | null;
}

export interface LaunchLocalRunnerOptions extends LaunchLocalCliOptions, ResolveLaunchLocalContext {
  /** Override source home for `--inherit-live-creds` (defaults to `<userHome>/.ramulus`). */
  sourceHome?: string | undefined;
  /** Optional `open` command runner override for unit tests. */
  execOpen?: ((args: readonly string[]) => void) | undefined;
  /** Optional logger override for unit tests. */
  log?: ((line: string) => void) | undefined;
}

const SENSITIVE_ENV_KEY_RE = /(?:KEY|TOKEN|SECRET|PASS|CRED|AUTH)/iu;

function assertNoControlChars(label: string, value: string): void {
  if (/[\0\r\n]/u.test(value)) {
    throw new Error(`${label} must not contain control or newline characters`);
  }
}

function expandTilde(input: string, userHome: string): string {
  if (input === "~") return userHome;
  if (input.startsWith("~/")) return join(userHome, input.slice(2));
  return input;
}

function normalizeForCompare(pathValue: string, platform: NodeJS.Platform): string {
  const normalized = resolve(pathValue).replaceAll("\\", "/").replace(/\/+$/u, "");
  return platform === "darwin" || platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isSameOrInsidePath(candidate: string, parent: string, platform: NodeJS.Platform): boolean {
  const normCandidate = normalizeForCompare(candidate, platform);
  const normParent = normalizeForCompare(parent, platform);
  return normCandidate === normParent || normCandidate.startsWith(`${normParent}/`);
}

// Check the nearest existing ancestor before creating anything.
function physicalPath(path: string): string {
  const suffix: string[] = [];
  let parent = path;
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    suffix.unshift(basename(parent));
    parent = dirname(parent);
  }
  return join(realpathSync(parent), ...suffix);
}

function parsePort(raw: number | string | undefined): number {
  if (raw === undefined) return DEFAULT_LOCAL_HOST_PORT;
  const text = typeof raw === "number" ? String(raw) : raw.trim();
  if (!/^\d+$/u.test(text)) {
    throw new Error(`Invalid --port value "${text}": must be an integer between 1024 and 65535`);
  }
  const parsed = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1024 || parsed > 65535) {
    throw new Error(`Invalid --port value "${text}": must be an integer between 1024 and 65535`);
  }
  if (parsed === PRODUCTION_HOST_PORT) {
    throw new Error(
      `Refusing to use production Host port ${PRODUCTION_HOST_PORT}; pick an isolated port (default ${DEFAULT_LOCAL_HOST_PORT})`,
    );
  }
  return parsed;
}

function parseHostName(raw: string | undefined): string {
  if (raw === undefined) return DEFAULT_LOCAL_HOST_NAME;
  assertNoControlChars("--name", raw);
  const trimmed = raw.trim().slice(0, 120);
  if (!trimmed) {
    throw new Error("--name must not be empty");
  }
  return trimmed;
}

function resolveDefaultAppPath(env: NodeJS.ProcessEnv, desktopDir: string, arch: string, userHome: string): string {
  const bundleOut = env.RAMULUS_DESKTOP_BUNDLE_OUT?.trim();
  if (bundleOut) {
    assertNoControlChars("RAMULUS_DESKTOP_BUNDLE_OUT", bundleOut);
    const resolvedOut = resolve(expandTilde(bundleOut, userHome));
    return /\.app$/iu.test(resolvedOut) ? resolvedOut : join(resolvedOut, "Ramulus.app");
  }
  return join(desktopDir, "dist", `mac-${arch}`, "Ramulus.app");
}

export function parseLaunchLocalArgs(argv: readonly string[]): LaunchLocalCliOptions {
  const options: LaunchLocalCliOptions = {};

  const requireValue = (flag: string, idx: number): string => {
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg || arg === "--") continue;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--inherit-live-creds") {
      options.inheritLiveCreds = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--home") {
      options.home = requireValue("--home", i);
      i += 1;
    } else if (arg.startsWith("--home=")) {
      options.home = arg.slice("--home=".length);
    } else if (arg === "--port") {
      options.port = requireValue("--port", i);
      i += 1;
    } else if (arg.startsWith("--port=")) {
      options.port = arg.slice("--port=".length);
    } else if (arg === "--name") {
      options.name = requireValue("--name", i);
      i += 1;
    } else if (arg.startsWith("--name=")) {
      options.name = arg.slice("--name=".length);
    } else if (arg === "--app") {
      options.app = requireValue("--app", i);
      i += 1;
    } else if (arg.startsWith("--app=")) {
      options.app = arg.slice("--app=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

export function resolveLaunchLocalConfig(
  options: LaunchLocalCliOptions = {},
  context: ResolveLaunchLocalContext = {},
): ResolvedLaunchLocalConfig {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  const arch = context.arch ?? process.arch;
  const userHome = resolve(context.userHome ?? homedir());
  const tempRoot = resolve(context.tempDir ?? tmpdir());
  const desktopDir = resolve(context.desktopDir ?? desktopRoot);
  const productionHome = resolve(userHome, ".ramulus");

  const rawHome = options.home?.trim();
  if (rawHome !== undefined) {
    assertNoControlChars("--home", rawHome);
  }
  if (options.home !== undefined && !rawHome) {
    throw new Error("--home must not be empty");
  }
  const home = resolve(rawHome ? expandTilde(rawHome, userHome) : join(tempRoot, "ramulus-local-dev"));
  if (
    isSameOrInsidePath(home, productionHome, platform) ||
    isSameOrInsidePath(physicalPath(home), physicalPath(productionHome), platform)
  ) {
    throw new Error(
      `Refusing to target production RAMULUS_HOME (${productionHome}); pass an isolated --home directory instead`,
    );
  }

  for (const child of ["host", "host/token", "desktop", "host-service", "spaces", "tmp"]) {
    if (lstatSync(join(home, child), { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Refusing to launch with a linked ${child} in the isolated home`);
    }
  }
  const port = parsePort(options.port);
  const hostUrl = `http://127.0.0.1:${port}`;
  const hostName = parseHostName(options.name);

  let appPath: string;
  if (options.app !== undefined) {
    const trimmedApp = options.app.trim();
    if (!trimmedApp) {
      throw new Error("--app must not be empty");
    }
    assertNoControlChars("--app", trimmedApp);
    appPath = resolve(expandTilde(trimmedApp, userHome));
  } else {
    appPath = resolveDefaultAppPath(env, desktopDir, arch, userHome);
  }

  return {
    home,
    port,
    hostUrl,
    hostName,
    appPath,
    inheritLiveCreds: Boolean(options.inheritLiveCreds),
    dryRun: Boolean(options.dryRun),
  };
}

export function buildLaunchOpenArgs(config: ResolvedLaunchLocalConfig, env: NodeJS.ProcessEnv = {}): string[] {
  return [
    "-n",
    "--env",
    `RAMULUS_HOME=${config.home}`,
    "--env",
    `RAMULUS_HOST_PORT=${config.port}`,
    "--env",
    `RAMULUS_HOST_URL=${config.hostUrl}`,
    "--env",
    `RAMULUS_HOST_NAME=${config.hostName}`,
    "--env",
    "RAMULUS_LOCAL_PREVIEW=1",
    ...(env.RAMULUS_SUPERVISOR_WATCH_PARENT_PID?.trim() === "0"
      ? ["--env", "RAMULUS_SUPERVISOR_WATCH_PARENT_PID=0"]
      : []),
    "--env",
    "RAMULUS_HOST_LISTEN=127.0.0.1",
    "--env",
    "RAMULUS_VAULT_FILE_ONLY=1",
    "--env",
    "RAMULUS_SKIP_SHELL_ENV=1",
    "--env",
    `TMPDIR=${join(config.home, "tmp")}`,
    config.appPath,
  ];
}

export function sanitizeOpenArgvForDisplay(args: readonly string[]): string[] {
  const sanitized: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (i > 0 && args[i - 1] === "--env") {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const key = arg.slice(0, eqIdx);
        if (SENSITIVE_ENV_KEY_RE.test(key)) {
          sanitized.push(`${key}=<redacted>`);
          continue;
        }
      }
    }
    sanitized.push(arg);
  }
  return sanitized;
}

export function inheritLiveCredentialsIfNeeded(options: {
  sourceHome: string;
  isolatedHome: string;
  dryRun?: boolean | undefined;
}): InheritLiveCredentialsResult {
  const srcPath = join(resolve(options.sourceHome), "host", LIVE_CREDENTIALS_FILENAME);
  const destPath = join(resolve(options.isolatedHome), "host", LIVE_CREDENTIALS_FILENAME);

  if (existsSync(destPath)) {
    return { status: "already_exists", destPath };
  }
  if (!existsSync(srcPath)) {
    return { status: "source_missing", destPath };
  }
  try {
    if (!statSync(srcPath).isFile()) {
      return { status: "source_missing", destPath };
    }
  } catch {
    return { status: "source_missing", destPath };
  }
  if (options.dryRun) {
    return { status: "skipped_dry_run", destPath };
  }

  mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
  try {
    copyFileSync(srcPath, destPath, constants.COPYFILE_EXCL);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      return { status: "already_exists", destPath };
    }
    throw err;
  }
  chmodSync(destPath, 0o600);
  return { status: "copied", destPath };
}

export function formatLaunchLocalUsage(): string {
  return [
    "Usage: pnpm --filter @ramulus/desktop launch:local [options]",
    "",
    "Launches a locally built signed Ramulus.app via macOS LaunchServices (`open -n --env ...`)",
    "with its own home and loopback port. Verifies Host authentication and reports the driver's",
    "Screen Recording and Accessibility permissions. macOS may require your approval.",
    "",
    "Options:",
    "  --home <dir>          Isolated RAMULUS_HOME directory (never ~/.ramulus)",
    `  --port <port>         Isolated RAMULUS_HOST_PORT (default: ${DEFAULT_LOCAL_HOST_PORT}; refuses ${PRODUCTION_HOST_PORT})`,
    `  --name <hostName>     Isolated RAMULUS_HOST_NAME (default: "${DEFAULT_LOCAL_HOST_NAME}")`,
    "  --app <path>          Path to Ramulus.app (default: $RAMULUS_DESKTOP_BUNDLE_OUT or dist/mac-<arch>/Ramulus.app)",
    "  --inherit-live-creds  Copy ~/.ramulus/host/computer-live-credentials.json into isolated home (0600) if missing",
    "  --dry-run             Print sanitized `open` argv without launching or modifying files",
    "  -h, --help            Show this help message",
  ].join("\n");
}

export function launchLocalMacApp(options: LaunchLocalRunnerOptions = {}): LaunchLocalResult {
  const platform = options.platform ?? process.platform;
  const userHome = resolve(options.userHome ?? homedir());
  const log = options.log ?? ((line: string) => console.log(line));
  const config = resolveLaunchLocalConfig(options, {
    env: options.env,
    platform,
    arch: options.arch,
    userHome,
    tempDir: options.tempDir,
    desktopDir: options.desktopDir,
  });

  const openArgs = buildLaunchOpenArgs(config, options.env ?? process.env);
  const sanitizedOpenArgs = sanitizeOpenArgvForDisplay(openArgs);
  const appExists = existsSync(config.appPath);

  if (config.dryRun) {
    const credsResult = config.inheritLiveCreds
      ? inheritLiveCredentialsIfNeeded({
          sourceHome: options.sourceHome ?? resolve(userHome, ".ramulus"),
          isolatedHome: config.home,
          dryRun: true,
        })
      : null;
    log(`[launch-local] dry-run open argv: ${JSON.stringify(["open", ...sanitizedOpenArgs])}`);
    if (!appExists) {
      log(
        `[launch-local] note: bundle not found yet at ${config.appPath} (build via \`pnpm --filter @ramulus/desktop package:local\`)`,
      );
    }
    if (credsResult) {
      log(`[launch-local] live credentials check: ${credsResult.status}`);
    }
    return {
      config,
      openArgs,
      sanitizedOpenArgs,
      launched: false,
      appExists,
      credsResult,
    };
  }

  if (platform !== "darwin") {
    throw new Error("launch:local uses macOS LaunchServices (`open -n --env`) and is only supported on macOS (darwin)");
  }

  if (!appExists) {
    throw new Error(
      `Local Ramulus.app bundle not found at ${config.appPath}; build it first with \`pnpm --filter @ramulus/desktop package:local\` or pass --app <path>`,
    );
  }

  mkdirSync(join(config.home, "tmp"), { recursive: true, mode: 0o700 });

  let credsResult: InheritLiveCredentialsResult | null = null;
  if (config.inheritLiveCreds) {
    credsResult = inheritLiveCredentialsIfNeeded({
      sourceHome: options.sourceHome ?? resolve(userHome, ".ramulus"),
      isolatedHome: config.home,
      dryRun: false,
    });
    if (credsResult.status === "copied") {
      log(`[launch-local] inherited ${LIVE_CREDENTIALS_FILENAME} into isolated home (0600)`);
    } else if (credsResult.status === "already_exists") {
      log(`[launch-local] isolated ${LIVE_CREDENTIALS_FILENAME} already exists; preserved`);
    }
  }

  const runOpen =
    options.execOpen ??
    ((args: readonly string[]) => {
      // The build command may use an external driver. A signed local app
      // must run its own bundled helper, just like a Finder launch.
      const env = { ...process.env };
      delete env.RAMULUS_COMPUTER_BIN;
      delete env.RAMULUS_COMPUTER_SOCKET;
      delete env.RAMULUS_COMPUTER_MEDIA_SOCKET;
      delete env.RAMULUS_COMPUTER_OWNER_PID;
      execFileSync("/usr/bin/open", [...args], { stdio: "inherit", env });
    });

  log(`[launch-local] launching ${config.appPath} (home=${config.home}, port=${config.port}, name=${config.hostName})`);
  runOpen(openArgs);

  return {
    config,
    openArgs,
    sanitizedOpenArgs,
    launched: true,
    appExists: true,
    credsResult,
  };
}

type PreviewStatus = Pick<ComputerStatus, "ready" | "connected" | "status" | "permissions">;

async function createPreviewProbe(config: ResolvedLaunchLocalConfig) {
  const { createLocalHostControl } = await import("@ramulus/host-service/client");
  const { createHostClient } = await import("@ramulus/client/host-client");
  const control = createLocalHostControl(join(config.appPath, "Contents/Resources/host/main.mjs"), {
    RAMULUS_HOME: config.home,
    RAMULUS_HOST_URL: config.hostUrl,
  });
  const executable = join(config.appPath, "Contents/MacOS/Ramulus");
  return async (): Promise<PreviewStatus | null> => {
    const owner = join(config.home, "desktop/computer-owner.pid");
    if (!existsSync(owner)) return null;
    const pid = readFileSync(owner, "utf8").trim();
    if (!/^[1-9]\d*$/u.test(pid)) return null;
    const running = execFileSync("/bin/ps", ["-p", pid, "-o", "comm="], { encoding: "utf8" }).trim();
    if (realpathSync(running) !== realpathSync(executable)) return null;
    // Verify the loopback listener's proof for this home before using its token.
    const connection = await control.connection(true);
    if (!connection.token || connection.baseUrl !== config.hostUrl) return null;
    const client = createHostClient({ baseUrl: connection.baseUrl, token: connection.token });
    return client.computer.status(AbortSignal.timeout(2000), { fresh: true });
  };
}

export async function confirmLocalPreview(
  probe: () => Promise<PreviewStatus | null>,
  timeoutMs = 90_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: PreviewStatus | null = null;
  do {
    const status = await probe().catch(() => null);
    if (status) lastStatus = status;
    if (
      status?.connected &&
      status.ready &&
      status.status === "ready" &&
      status.permissions?.accessibility &&
      status.permissions.screenRecording &&
      !status.permissions.restartRequired
    ) {
      return "Host authenticated. Computer ready. Accessibility and Screen Recording are available.";
    }
    if (status?.connected && (status.status === "permissions-required" || status.status === "ready")) {
      if (!status.permissions)
        return "Host authenticated. Computer permissions could not be confirmed. Open Live to recheck.";
      const missing = [
        !status.permissions?.accessibility && "Accessibility",
        !status.permissions?.screenRecording && "Screen Recording",
      ].filter(Boolean);
      const action = missing.length
        ? `Review ${missing.join(" and ")} in System Settings → Privacy & Security.`
        : "Refresh the Computer runtime in Ramulus.";
      return `Host authenticated. Computer needs permission. ${action} Open Live to recheck.`;
    }
    if (Date.now() >= deadline) break;
    await delay(350);
  } while (Date.now() < deadline);
  throw new Error(
    lastStatus
      ? `Host authenticated, but Computer is ${lastStatus.status}. Check the bundled driver.`
      : "Could not confirm the preview process and authenticated Host. Check the isolated home, bundle and port.",
  );
}

if (import.meta.main) {
  try {
    const parsed = parseLaunchLocalArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log(formatLaunchLocalUsage());
      process.exit(0);
    }
    const result = launchLocalMacApp(parsed);
    if (result.launched) {
      const probe = await createPreviewProbe(result.config);
      console.log(`[launch-local] ${await confirmLocalPreview(probe)}`);
    }
  } catch (err) {
    console.error(`[launch-local] ${(err as Error).message}`);
    process.exit(1);
  }
}
