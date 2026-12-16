// Unified cross-platform pre-packaging staging script invoked before electron-builder.
// Builds @ramulus/web and @ramulus/desktop (unless --skip-build), then stages ramulus-computer
// (+ ramulus-computer-uia.exe on Windows), bundled Host/CLI, builtins, managed runtimes,
// and brand icons into apps/desktop/resources/ by delegating to bundle-computer.ts.
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { buildMacPermissionGuide } from "./build-permission-guide.ts";
import {
  bundleHostRuntime,
  runPnpm,
  type StageManagedRuntimesOptions,
  stageBrandIcons,
  stageComputerBinaries,
} from "./bundle-computer.ts";
import { verifyPackagedResources, verifySelfContainedElectronEntries } from "./verify-packaged-host.mjs";

const desktopRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(desktopRoot, "../..");

export interface PrepareBundleOptions {
  skipBuild?: boolean | undefined;
  skipCargo?: boolean | undefined;
  skipComputer?: boolean | undefined;
  resourcesDir?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  managedRuntimes?: StageManagedRuntimesOptions | undefined;
}

export interface PrepareBundleResult {
  resourcesDir: string;
  computerBinary: string | null;
  computerUiaBinary: string | null;
  hostEntry: string;
  brandIcons: string[];
}

export function prepareDesktopBundle(options: PrepareBundleOptions = {}): PrepareBundleResult {
  const resourcesDir = options.resourcesDir ? resolve(options.resourcesDir) : resolve(desktopRoot, "resources");

  if (!options.skipBuild) {
    console.log("[prepare-bundle] building @ramulus/web and @ramulus/desktop...");
    runPnpm(["--filter", "@ramulus/web", "build"], repoRoot);
    runPnpm(["--filter", "@ramulus/desktop", "build"], repoRoot);
  }

  const desktopOutDir = resolve(desktopRoot, "out");
  if (existsSync(desktopOutDir)) {
    verifySelfContainedElectronEntries(desktopOutDir);
  }

  mkdirSync(resourcesDir, { recursive: true });

  let computerBinary: string | null = null;
  let computerUiaBinary: string | null = null;
  if (!options.skipComputer) {
    const staged = stageComputerBinaries({
      resourcesDir,
      skipCargo: options.skipCargo,
      platform: options.platform,
      env: options.env,
    });
    computerBinary = staged.primary;
    computerUiaBinary = staged.uia;
  }

  const hostEntry = bundleHostRuntime(resourcesDir, {
    managedRuntimes: {
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...options.managedRuntimes,
    },
  });
  const brandIcons = stageBrandIcons(resourcesDir);
  if ((options.platform ?? process.platform) === "darwin") {
    buildMacPermissionGuide({
      resourcesDir,
      arch: options.managedRuntimes?.arch ?? process.arch,
      platform: options.platform ?? process.platform,
    });
  }
  verifyPackagedResources(resourcesDir, {
    platform: options.platform ?? process.platform,
    arch: options.managedRuntimes?.arch ?? process.arch,
    requireComputer: !options.skipComputer,
    requireRuntimes: Boolean(
      options.managedRuntimes?.requireBundled ?? (options.env ?? process.env).RAMULUS_REQUIRE_BUNDLED_RUNTIMES === "1",
    ),
    requireWeb: existsSync(resolve(repoRoot, "apps/web/dist/index.html")),
    requireCli: true,
    requireSupervisor: true,
    requireBuiltins: true,
    allowScriptRuntimes: options.managedRuntimes?.allowScriptBinaries,
  });

  console.log(`[prepare-bundle] desktop resources staged at ${resourcesDir}`);
  return {
    resourcesDir,
    computerBinary,
    computerUiaBinary,
    hostEntry,
    brandIcons,
  };
}

function parseCliArgs(argv: readonly string[]): PrepareBundleOptions {
  const options: PrepareBundleOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-build") {
      options.skipBuild = true;
    } else if (arg === "--skip-cargo") {
      options.skipCargo = true;
    } else if (arg === "--skip-computer") {
      options.skipComputer = true;
    } else if (arg === "--resources-dir" && argv[i + 1]) {
      options.resourcesDir = argv[i + 1];
      i += 1;
    } else if (arg?.startsWith("--resources-dir=")) {
      options.resourcesDir = arg.slice("--resources-dir=".length);
    }
  }
  return options;
}

if (import.meta.main) {
  prepareDesktopBundle(parseCliArgs(process.argv.slice(2)));
}
