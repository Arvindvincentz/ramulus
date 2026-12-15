// Compiles the native macOS floating Drag-to-Authorize guide (`ramulus-permission-guide`)
// from `apps/desktop/native/macos/permission-guide/main.swift` into `apps/desktop/out/bin/`
// (and optionally stages a copy into a packaged Desktop resources directory).
// No-ops cleanly on non-macOS hosts.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const desktopRoot = resolve(import.meta.dirname, "..");
const swiftSourcePath = join(desktopRoot, "native", "macos", "permission-guide", "main.swift");
const defaultOutputPath = join(desktopRoot, "out", "bin", "ramulus-permission-guide");

export interface BuildPermissionGuideOptions {
  outputPath?: string | undefined;
  resourcesDir?: string | undefined;
  arch?: string | undefined;
  force?: boolean | undefined;
  platform?: NodeJS.Platform | undefined;
}

function resolveTargetTriple(arch: string): string {
  const cpu = arch === "x64" || arch === "x86_64" ? "x86_64" : "arm64";
  return `${cpu}-apple-macos13.0`;
}

export function buildMacPermissionGuide(options: BuildPermissionGuideOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" || process.platform !== "darwin") return null;
  if (!existsSync(swiftSourcePath)) {
    throw new Error(`Missing Swift source for ramulus-permission-guide at ${swiftSourcePath}`);
  }

  const outputPath = resolve(options.outputPath ?? defaultOutputPath);
  const arch = options.arch ?? process.arch;
  mkdirSync(dirname(outputPath), { recursive: true });

  const needsCompile = (() => {
    if (options.force || !existsSync(outputPath)) return true;
    try {
      const srcMtime = statSync(swiftSourcePath).mtimeMs;
      const binMtime = statSync(outputPath).mtimeMs;
      return srcMtime > binMtime;
    } catch {
      return true;
    }
  })();

  if (needsCompile) {
    const target = resolveTargetTriple(arch);
    execFileSync(
      "swiftc",
      [
        "-O",
        "-target",
        target,
        "-framework",
        "AppKit",
        "-framework",
        "SwiftUI",
        "-framework",
        "CoreGraphics",
        "-framework",
        "QuartzCore",
        swiftSourcePath,
        "-o",
        outputPath,
      ],
      { stdio: "inherit" },
    );
    chmodSync(outputPath, 0o755);
  }

  if (options.resourcesDir) {
    const stagedPath = join(resolve(options.resourcesDir), "bin", "ramulus-permission-guide");
    mkdirSync(dirname(stagedPath), { recursive: true });
    copyFileSync(outputPath, stagedPath);
    chmodSync(stagedPath, 0o755);
    return stagedPath;
  }

  return outputPath;
}

function parseArgs(argv: readonly string[]): BuildPermissionGuideOptions {
  const opts: BuildPermissionGuideOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--resources-dir" && argv[i + 1]) {
      opts.resourcesDir = argv[i + 1];
      i += 1;
    } else if (arg?.startsWith("--resources-dir=")) {
      opts.resourcesDir = arg.slice("--resources-dir=".length);
    } else if (arg === "--arch" && argv[i + 1]) {
      opts.arch = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

if (import.meta.main) {
  const built = buildMacPermissionGuide(parseArgs(process.argv.slice(2)));
  if (built) {
    console.log(`[permission-guide] ready: ${built}`);
  }
}
