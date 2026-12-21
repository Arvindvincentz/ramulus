#!/usr/bin/env node
// Reproducible Android APK builder for @ramulus/mobile.
// Builds the fresh web bundle with git SHA metadata, syncs official Capacitor 9 Android plugins directly
// from workspace dependencies, runs Gradle assembleDebug/assembleRelease, and optionally copies the APK
// to an external output directory (`--out-dir <path>` or `RAMULUS_ANDROID_OUT_DIR`).
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseNightlyVersionCode } from "../src/build-metadata.ts";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const mobileDir = resolve(scriptDir, "..");
const androidDir = resolve(mobileDir, "android");

const args = process.argv.slice(2);
const isNightly = args.includes("--nightly");
const isRelease = args.includes("--release") || isNightly;
const splitAbi = args.includes("--split-abi");
const skipWebBuild = args.includes("--skip-web-build");
const outDirFlagIdx = args.indexOf("--out-dir");
const outDirArg = outDirFlagIdx >= 0 ? args[outDirFlagIdx + 1] : undefined;
const outDir = outDirArg?.trim() || process.env.RAMULUS_ANDROID_OUT_DIR?.trim() || "";

function run(cmd: string, cmdArgs: string[], cwd: string, extraEnv?: Record<string, string>): void {
  console.log(`\n[mobile:android] $ ${cmd} ${cmdArgs.join(" ")} (cwd: ${cwd})`);
  execFileSync(cmd, cmdArgs, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
  });
}

function resolveBuildSha(): string {
  const envSha = process.env.RAMULUS_BUILD_SHA?.trim() || process.env.VITE_RAMULUS_BUILD_SHA?.trim();
  if (envSha) return envSha;
  try {
    const sha = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], {
      cwd: mobileDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], {
      cwd: mobileDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return "dev";
  }
}

function resolveJava21Home(): string | undefined {
  const envJava = process.env.JAVA_HOME?.trim();
  if (envJava && existsSync(envJava)) return envJava;
  if (process.platform === "darwin") {
    try {
      const home = execFileSync("/usr/libexec/java_home", ["-v", "21"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (home && existsSync(home)) return home;
    } catch {
      // Fall back to system Java on PATH
    }
  }
  return undefined;
}

function resolveAndroidSdkHome(): string | undefined {
  const envSdk = process.env.ANDROID_HOME?.trim() || process.env.ANDROID_SDK_ROOT?.trim();
  if (envSdk && existsSync(envSdk)) return envSdk;
  const macDefault = join(homedir(), "Library", "Android", "sdk");
  if (existsSync(macDefault)) return macDefault;
  const linuxDefault = join(homedir(), "Android", "Sdk");
  if (existsSync(linuxDefault)) return linuxDefault;
  return undefined;
}

function findCachedGradle9(): string | null {
  const distsDir = join(homedir(), ".gradle", "wrapper", "dists");
  if (!existsSync(distsDir)) return null;
  const dirs = readdirSync(distsDir)
    .filter((d) => /^gradle-9\.8\.2-/.test(d))
    .sort()
    .reverse();
  for (const dist of dirs) {
    const distPath = join(distsDir, dist);
    for (const hashDir of readdirSync(distPath)) {
      const hashPath = join(distPath, hashDir);
      if (!existsSync(hashPath) || !statSync(hashPath).isDirectory()) continue;
      for (const inner of readdirSync(hashPath)) {
        const bin = join(hashPath, inner, "bin", process.platform === "win32" ? "gradle.bat" : "gradle");
        if (existsSync(bin)) return bin;
      }
    }
  }
  return null;
}

function resolveGradleCommand(): string {
  const gradlew = join(androidDir, process.platform === "win32" ? "gradlew.bat" : "gradlew");
  if (existsSync(gradlew)) return gradlew;
  const envGradle = process.env.GRADLE_BIN?.trim();
  if (envGradle && existsSync(envGradle)) return envGradle;
  try {
    const whichCmd = process.platform === "win32" ? "where" : "which";
    const found = execFileSync(whichCmd, ["gradle"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .split(/\r?\n/)[0];
    if (found && existsSync(found)) return found;
  } catch {
    // Fall through to cached Gradle 9 wrapper distribution
  }
  const cached = findCachedGradle9();
  if (cached) return cached;
  throw new Error("Gradle not found. Install Gradle 9.8.2, provide ./gradlew, or set GRADLE_BIN.");
}

function findBuiltApks(variantDir: string): string[] {
  if (!existsSync(variantDir)) return [];
  return readdirSync(variantDir)
    .filter((name) => name.endsWith(".apk"))
    .map((name) => join(variantDir, name))
    .sort();
}

const buildSha = resolveBuildSha();
const releaseVersion = process.env.RAMULUS_RELEASE_VERSION?.trim() || process.env.VITE_RAMULUS_RELEASE_VERSION?.trim();
const buildDate =
  process.env.RAMULUS_BUILD_DATE?.trim() ||
  process.env.VITE_RAMULUS_BUILD_DATE?.trim() ||
  process.env.VITE_RAMULUS_BUILD_TIME?.trim() ||
  new Date().toISOString();
const releaseSummary =
  process.env.RAMULUS_RELEASE_SUMMARY?.trim() || process.env.VITE_RAMULUS_RELEASE_SUMMARY?.trim() || "";
const variant = isNightly ? "nightly" : isRelease ? "release" : "debug";

if (isNightly) {
  if (process.env.RAMULUS_DISTRIBUTION !== "nightly" || process.env.VITE_RAMULUS_DISTRIBUTION !== "nightly") {
    throw new Error("Nightly Android builds require RAMULUS_DISTRIBUTION and VITE_RAMULUS_DISTRIBUTION=nightly.");
  }
  if (!releaseVersion) throw new Error("Nightly Android builds require RAMULUS_RELEASE_VERSION.");
  if (!/^[0-9a-f]{40}$/.test(buildSha)) throw new Error("Nightly Android builds require a full lowercase Git SHA.");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(buildDate) || Number.isNaN(Date.parse(buildDate))) {
    throw new Error("Nightly Android builds require an ISO UTC RAMULUS_BUILD_DATE.");
  }
  if (!releaseSummary || /[\r\n]/.test(releaseSummary)) {
    throw new Error("Nightly Android builds require a non-empty, single-line RAMULUS_RELEASE_SUMMARY.");
  }
  if (splitAbi) throw new Error("Nightly Android artifacts must use a single universal APK.");
  parseNightlyVersionCode(releaseVersion);
}

console.log(`[mobile:android] Variant: ${variant} | SHA: ${buildSha} | Built at: ${buildDate}`);

if (!skipWebBuild) {
  run("pnpm", ["run", "build"], mobileDir, {
    VITE_RAMULUS_BUILD_SHA: buildSha,
    VITE_RAMULUS_BUILD_DATE: buildDate,
    VITE_RAMULUS_BUILD_TIME: buildDate,
    ...(isNightly
      ? {
          RAMULUS_DISTRIBUTION: "nightly",
          RAMULUS_RELEASE_VERSION: releaseVersion ?? "",
          RAMULUS_BUILD_SHA: buildSha,
          RAMULUS_BUILD_DATE: buildDate,
          RAMULUS_RELEASE_SUMMARY: releaseSummary,
          VITE_RAMULUS_DISTRIBUTION: "nightly",
          VITE_RAMULUS_RELEASE_VERSION: releaseVersion ?? "",
          VITE_RAMULUS_RELEASE_SUMMARY: releaseSummary,
        }
      : {}),
  });
}

run("pnpm", ["exec", "cap", "sync", "android"], mobileDir);

const gradleCmd = resolveGradleCommand();
const gradleTask = isNightly ? "assembleNightlyRelease" : isRelease ? "assembleRelease" : "assembleDebug";
const gradleArgs = [gradleTask, "--no-daemon"];
if (isNightly) gradleArgs.push("-PramulusDistribution=nightly");
if (splitAbi) {
  gradleArgs.push("-PsplitAbi=true");
}

const javaHome = resolveJava21Home();
const androidHome = resolveAndroidSdkHome();
const gradleEnv: Record<string, string> = {};
if (javaHome) {
  gradleEnv.JAVA_HOME = javaHome;
  gradleEnv.PATH = `${join(javaHome, "bin")}:${process.env.PATH ?? ""}`;
}
if (androidHome) {
  gradleEnv.ANDROID_HOME = androidHome;
  gradleEnv.ANDROID_SDK_ROOT = androidHome;
}

run(gradleCmd, gradleArgs, androidDir, gradleEnv);

const apkDir = isNightly
  ? join(androidDir, "app", "build", "outputs", "apk", "nightly", "release")
  : join(androidDir, "app", "build", "outputs", "apk", variant);
const apks = findBuiltApks(apkDir);
if (apks.length === 0) {
  throw new Error(`No APK produced under ${apkDir}`);
}

for (const apkPath of apks) {
  const sizeMb = (statSync(apkPath).size / (1024 * 1024)).toFixed(2);
  console.log(`[mobile:android] Built APK: ${apkPath} (${sizeMb} MB)`);

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    const suffix = apks.length > 1 ? `-${apkPath.split("/").at(-1)}` : `-${variant}.apk`;
    const targetName = isNightly
      ? `Ramulus-Nightly-${releaseVersion}-android.apk`
      : apks.length > 1
        ? `Ramulus-Android-${buildSha}${suffix}`
        : `Ramulus-Android-${buildSha}-${variant}.apk`;
    const dest = join(outDir, targetName);
    copyFileSync(apkPath, dest);
    console.log(`[mobile:android] Exported APK: ${dest} (${sizeMb} MB)`);
  }
}
