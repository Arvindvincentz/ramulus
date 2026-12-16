// First-class macOS LaunchServices dev launcher for a locally packaged signed `Ramulus.app`.
// Launches via `open -n --env ... <Ramulus.app>` so macOS sets `Ramulus.app` as its OWN
// Responsible Process and automatically inherits existing Developer ID (`dev.ramulus.desktop`)
// Screen Recording & Accessibility TCC grants rather than attributing checks to the parent terminal.
// Always isolates RAMULUS_HOME and RAMULUS_HOST_PORT (default 14317), never touching ~/.ramulus or port 4317.
import { execFileSync } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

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
  if (isSameOrInsidePath(home, productionHome, platform)) {
    throw new Error(
      `Refusing to target production RAMULUS_HOME (${productionHome}); pass an isolated --home directory instead`,
    );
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

export function buildLaunchOpenArgs(config: ResolvedLaunchLocalConfig): string[] {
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
    "in a 100% isolated RAMULUS_HOME and Host port so Ramulus.app runs as its own Responsible Process",
    "and inherits existing Developer ID (`dev.ramulus.desktop`) Screen Recording & Accessibility TCC grants.",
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

  const openArgs = buildLaunchOpenArgs(config);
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

  mkdirSync(config.home, { recursive: true, mode: 0o700 });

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
      execFileSync("open", [...args], { stdio: "inherit" });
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

if (import.meta.main) {
  try {
    const parsed = parseLaunchLocalArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log(formatLaunchLocalUsage());
      process.exit(0);
    }
    launchLocalMacApp(parsed);
  } catch (err) {
    console.error(`[launch-local] ${(err as Error).message}`);
    process.exit(1);
  }
}
