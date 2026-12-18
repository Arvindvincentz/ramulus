#!/usr/bin/env node
// Local development environment readiness check (`pnpm doctor:dev`).
// Verifies required baseline (Node, pnpm, Git) and reports optional surface toolchains
// (Rust/cargo-nextest, headless Chrome/Chromium, Android SDK, Xcode/simctl, Desktop dev roots).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function runProbe(cmd, args) {
  try {
    return execFileSync(cmd, args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 8_000,
      stdio: ["ignore", "pipe", "pipe"],
    })
      .trim()
      .split("\n")[0];
  } catch {
    return null;
  }
}

function findChromeBinary() {
  const envBin = process.env.RAMULUS_BROWSER_BIN?.trim();
  if (envBin && existsSync(envBin)) return envBin;
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : process.platform === "win32"
        ? [
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          ]
        : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  for (const cmd of ["google-chrome", "chromium", "chromium-browser"]) {
    const found = runProbe("which", [cmd]);
    if (found) return found;
  }
  return null;
}

export function collectDoctorReport() {
  const expectedNode = readFileSync(resolve(REPO_ROOT, ".node-version"), "utf8").trim();
  const rootPkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
  const expectedPnpm = String(rootPkg.packageManager ?? "").replace(/^pnpm@/, "");
  const actualNode = process.version.replace(/^v/, "");
  const actualPnpm = runProbe("pnpm", ["--version"]);
  const gitVersion = runProbe("git", ["--version"]);
  const gitBranch = runProbe("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  const rustc = runProbe("rustc", ["--version"]);
  const cargo = runProbe("cargo", ["--version"]);
  const nextest = runProbe("cargo", ["nextest", "--version"]);
  const chromeBin = findChromeBinary();
  const adb = runProbe("adb", ["version"]);
  const simctl = process.platform === "darwin" ? runProbe("xcrun", ["simctl", "help"]) : null;

  const parseSemver = (v) => v.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [expMaj, expMin, expPatch] = parseSemver(expectedNode);
  const [actMaj, actMin, actPatch] = parseSemver(actualNode);
  const nodeOk = actMaj === expMaj && (actMin > expMin || (actMin === expMin && actPatch >= expPatch));
  const pnpmOk = Boolean(actualPnpm);
  const gitOk = Boolean(gitVersion);

  const checks = [
    {
      name: "node",
      required: true,
      ok: nodeOk,
      detail: nodeOk
        ? `${actualNode} (pinned ${expectedNode})`
        : `${actualNode} — expected Node ${expectedNode} (see .node-version)`,
    },
    {
      name: "pnpm",
      required: true,
      ok: pnpmOk,
      detail: actualPnpm ? `${actualPnpm} (pinned ${expectedPnpm})` : `missing — expected pnpm ${expectedPnpm}`,
    },
    {
      name: "git",
      required: true,
      ok: gitOk,
      detail: gitOk ? `${gitVersion} (branch: ${gitBranch ?? "detached"})` : "missing",
    },
    {
      name: "rust",
      required: false,
      ok: Boolean(rustc && cargo),
      detail: rustc
        ? `${rustc}${nextest ? ` · ${nextest}` : " · cargo-nextest not installed (optional, speeds up computer:test)"}`
        : "not installed (only needed for native/computer/)",
    },
    {
      name: "chrome",
      required: false,
      ok: Boolean(chromeBin),
      detail: chromeBin ?? "not found (set RAMULUS_BROWSER_BIN for --browser-smoke / accept:tablet --driver cdp)",
    },
    {
      name: "android-sdk",
      required: false,
      ok: Boolean(adb),
      detail: adb ?? "not installed (only needed for T3 apps/mobile Android)",
    },
    {
      name: "ios-simctl",
      required: false,
      ok: Boolean(simctl),
      detail:
        process.platform !== "darwin"
          ? "macOS only"
          : simctl
            ? "available (Xcode simctl)"
            : "not installed (only needed for T3 apps/mobile iOS)",
    },
  ];

  return {
    ok: checks.filter((c) => c.required).every((c) => c.ok),
    platform: `${process.platform}-${process.arch}`,
    repoRoot: REPO_ROOT,
    desktopDevRoots: {
      runtimeRoot: process.env.ELECTRON_DESKTOP_DEV_RUNTIME_ROOT ?? null,
      generationRoot: process.env.ELECTRON_DESKTOP_DEV_GENERATION_ROOT ?? null,
    },
    checks,
  };
}

if (import.meta.main) {
  const json = process.argv.includes("--json");
  const report = collectDoctorReport();
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Ramulus Dev Doctor (${report.platform})`);
    for (const c of report.checks) {
      const tag = c.ok ? "OK  " : c.required ? "FAIL" : "OPT ";
      console.log(`  [${tag}] ${c.name.padEnd(12)} ${c.detail}`);
    }
    if (report.desktopDevRoots.runtimeRoot || report.desktopDevRoots.generationRoot) {
      console.log(
        `  [INFO] desktop-dev  runtime=${report.desktopDevRoots.runtimeRoot ?? "(default)"} generation=${report.desktopDevRoots.generationRoot ?? "(default)"}`,
      );
    }
    console.log("");
    console.log("Verification commands:");
    console.log("  Edit loop:        pnpm verify:local");
    console.log("  Remote coverage:  pnpm verify:remote plan --json (use existing PR CI first)");
    console.log("  Local capacity:   pnpm verify:budget");
    console.log("  Local fallback:   pnpm verify:changed --direct (optional offline reproduction)");
    console.log("  L2 Acceptance:    pnpm accept:env up --name <t> (isolated Host + Dev H5)");
    console.log("  Rust scoped:      pnpm computer:test --changed  (touched crates only)");
    console.log("  Full fallback:    pnpm verify                   (rare locally; online CI runs full matrix)");
  }
  if (!report.ok) process.exit(1);
}
