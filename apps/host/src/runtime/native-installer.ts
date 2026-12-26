import { createHash } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { basename, join } from "node:path";
import type { NativeInstallId, NativeInstallPlan, NativeResult } from "@ramulus/core";
import { androidSdkRoot } from "./android-sdk.ts";
import { nativeBinary, nativeRun } from "./native-tools.ts";
import { verifyAxe } from "./simulator-input.ts";

type Env = NodeJS.ProcessEnv;
type Package = NativeInstallPlan["packages"][number];
type Method = NativeInstallPlan["method"];

function canDownload() {
  try {
    accessSync("/usr/bin/curl", constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function installPlans(
  env: Env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): NativeInstallPlan[] {
  const plans: NativeInstallPlan[] = [];
  const find = (id: Parameters<typeof nativeBinary>[0]) => nativeBinary(id, env, platform);
  const winget = platform === "win32" && find("winget");
  const google =
    (platform === "darwin" && (arch === "arm64" || arch === "x64")) ||
    (platform === "linux" && arch === "x64" && canDownload());
  const gh = winget ? "winget" : platform !== "win32" && find("brew") ? "brew" : null;
  if (!find("gh") && gh) plans.push({ id: "gh", method: gh, packages: ["gh"] });
  if (platform === "darwin" && google && !find("axe")) plans.push({ id: "axe", method: "axe", packages: ["axe"] });
  const android = find("android");
  const bootstrap = google ? "google" : winget && arch === "x64" ? "winget" : null;
  const missing: Package[] = [];
  if (!android && bootstrap) {
    plans.push({ id: "android", method: bootstrap, packages: ["android"] });
    missing.push("android");
  }
  const sdk: Method | null = android ? "sdk" : find("sdkmanager") ? "sdkmanager" : bootstrap;
  if (sdk) {
    for (const id of ["adb", "emulator"] as const) {
      if (find(id)) continue;
      plans.push({ id, method: sdk, packages: sdk === "google" || sdk === "winget" ? ["android", id] : [id] });
      missing.push(id);
    }
    if (missing.length > 1)
      plans.push({
        id: "androidKit",
        method: missing.includes("android") && bootstrap ? bootstrap : sdk,
        packages: missing,
      });
  }
  return plans;
}

// Install only the vendor launcher in the Host-managed bin directory. No shell
// profile edits, elevated permissions, arbitrary installer scripts or overwrites.
async function googleLauncher(env: Env, bin: string) {
  const variant = `${process.platform}_${process.arch === "arm64" ? "arm64" : "x86_64"}`;
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(bin, ".android-"));
  try {
    const file = join(stage, "android");
    const url = `https://dl.google.com/android/cli/latest/${variant}/android`;
    await nativeRun(
      env,
      "/usr/bin/curl",
      [
        "-q",
        "--fail",
        "--silent",
        "--show-error",
        "--proto",
        "=https",
        "--max-filesize",
        "33554432",
        "--output",
        file,
        url,
      ],
      { timeout: 120000 },
    );
    if (process.platform === "darwin") {
      await nativeRun(env, "/usr/bin/codesign", [
        "--verify",
        "--strict",
        "-R=anchor apple generic and certificate leaf[subject.OU] = EQHXZ8M8AV",
        file,
      ]);
    }
    await chmod(file, 0o755);
    await nativeRun(env, file, ["--no-metrics", "--version"], { timeout: 240000 });
    await link(file, join(bin, "android"));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

// The upstream universal archive includes frameworks adjacent to the executable.
// Pin the complete distribution before extracting and publish a single link
// only after checking its signature and CLI. Never replace an existing tool.
async function installAxe(env: Env, bin: string) {
  const url = "https://github.com/cameroncooke/AXe/releases/download/v2.3.0/AXe-macOS-v2.3.0-universal.tar.gz";
  const digest = "30ce35792b98bf65374383ff68c764a55241402b4948f8bf660b156ddcb0357a";
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(bin, ".axe-"));
  try {
    const file = join(dir, "archive.tar.gz");
    await nativeRun(
      env,
      "/usr/bin/curl",
      [
        "-q",
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--proto",
        "=https",
        "--max-filesize",
        "33554432",
        "--output",
        file,
        url,
      ],
      { timeout: 120000 },
    );
    if (
      createHash("sha256")
        .update(await readFile(file))
        .digest("hex") !== digest
    )
      throw new Error("invalid");
    await nativeRun(env, "/usr/bin/tar", ["-xzf", file, "-C", dir], { timeout: 30000 });
    await rm(file);
    await verifyAxe(env, join(dir, "axe"), "use");
    await symlink(join(basename(dir), "axe"), join(bin, "axe"));
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function installPackage(env: Env, bin: string, id: Package, method: Method) {
  if (nativeBinary(id, env)) return;
  if (id === "axe") return installAxe(env, bin);
  const opts = { timeout: 480000, limit: 4 * 1024 * 1024 };
  if (method === "winget" && (id === "gh" || id === "android")) {
    const exe = nativeBinary("winget", env);
    if (!exe) throw new Error("manual");
    await nativeRun(
      env,
      exe.file,
      [
        "install",
        "--id",
        id === "gh" ? "GitHub.cli" : "Google.AndroidCLI",
        "--exact",
        "--source",
        "winget",
        "--disable-interactivity",
        "--silent",
      ],
      opts,
    );
  } else if (id === "gh") {
    const brew = nativeBinary("brew", env);
    if (!brew) throw new Error("manual");
    await nativeRun(
      { ...env, HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1" },
      brew.file,
      ["install", "gh"],
      opts,
    );
  } else if (id === "android") {
    await googleLauncher(env, bin);
  } else {
    const android = nativeBinary("android", env);
    const legacy = nativeBinary("sdkmanager", env);
    const root = androidSdkRoot(env);
    const pkg = id === "adb" ? "platform-tools" : "emulator";
    if (android)
      await nativeRun(
        env,
        android.file,
        ["--no-metrics", `--sdk=${root}`, "sdk", "install", "--no-downgrade", pkg],
        opts,
      );
    else if (legacy) await nativeRun(env, legacy.file, [`--sdk_root=${root}`, "--install", pkg], opts);
    else throw new Error("manual");
  }
  const resolved = nativeBinary(id, env);
  if (!resolved) throw new Error("manual");
  // -version boots the emulator's QEMU binary. Exercise the actual inventory
  // command instead, including on a fresh SDK without any saved devices.
  const check = {
    android: ["--no-metrics", "--version"],
    gh: ["--version"],
    adb: ["version"],
    emulator: ["-list-avds"],
  };
  await nativeRun(env, resolved.file, check[id], { timeout: id === "android" ? 240000 : 60000 });
}

export async function installNative(
  id: NativeInstallId,
  env: Env,
  bin: string,
  progress?: (component: Package) => void,
): Promise<NativeResult["state"]> {
  const plan = installPlans(env).find((p) => p.id === id);
  if (!plan) return "unavailable";
  for (const pkg of plan.packages) {
    try {
      progress?.(pkg);
      await installPackage(env, bin, pkg, plan.method);
    } catch (e) {
      if (e instanceof Error && e.message === "interrupted") return "unknown";
      if (
        (e instanceof Error && e.message === "manual") ||
        pkg === "adb" ||
        pkg === "emulator" ||
        plan.method === "winget"
      )
        return "manual";
      return "failed";
    }
  }
  return "ok";
}
