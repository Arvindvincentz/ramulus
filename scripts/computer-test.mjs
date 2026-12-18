#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// Scoped Rust test & clippy runner for `native/computer/` backed by `cargo metadata`.
// - Local dev (`--changed` / `-p <crate>`): runs only touched crates (+ host-compatible
//   transitive workspace dependents unless `--direct` is set) plus `cargo check -p ramulus-computer`.
// - CI (`--ci`): discovers ALL workspace crates dynamically via `cargo metadata` and excludes
//   only non-host OS backend crates, preventing newly added crates from silently escaping CI.
//   Uses `cargo-nextest` automatically when installed, falling back to `cargo test`.
import { reserve } from "./ci/local-budget.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_REL = "native/computer/Cargo.toml";
const MANIFEST_PATH = resolve(REPO_ROOT, MANIFEST_REL);
const COMPUTER_PREFIX = "native/computer/";
const DAEMON_CRATE = "ramulus-computer";

export const OS_ONLY_CRATES = {
  linux: new Set(["ramulus-computer-linux"]),
  macos: new Set(["ramulus-computer-macos"]),
  windows: new Set(["ramulus-computer-windows", "ramulus-computer-uia"]),
};

// `ramulus-computer-uia` embeds a UIAccess manifest requiring elevation (os error 740) to execute
// its bin target; run its library unit tests while clippy compile-checks `--all-targets`.
export const LIB_ONLY_CRATES = new Set(["ramulus-computer-uia"]);

export function normalizeHostOs(platform = process.platform) {
  if (platform === "darwin" || platform === "macos") return "macos";
  if (platform === "win32" || platform === "windows") return "windows";
  if (platform === "linux") return "linux";
  throw new Error(`Unsupported host OS for native/computer: ${platform}`);
}

export function loadRustWorkspace(root = REPO_ROOT, runCargo = execFileSync) {
  const manifest = resolve(root, MANIFEST_REL);
  const raw = runCargo("cargo", ["metadata", "--manifest-path", manifest, "--no-deps", "--format-version", "1"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const parsed = JSON.parse(raw);
  const memberIds = new Set(parsed.workspace_members ?? []);
  const packages = [];
  for (const pkg of parsed.packages ?? []) {
    if (memberIds.size > 0 && !memberIds.has(pkg.id)) continue;
    const dirRel = relative(root, dirname(pkg.manifest_path)).replaceAll("\\", "/");
    const internalDeps = (pkg.dependencies ?? [])
      .filter((dep) => Boolean(dep.path))
      .map((dep) => dep.name)
      .filter((name, idx, arr) => arr.indexOf(name) === idx)
      .sort();
    packages.push({ name: pkg.name, dir: dirRel, internalDeps });
  }
  packages.sort((a, b) => a.name.localeCompare(b.name));
  return { packages };
}

export function selectHostCrates(workspace, hostOs = normalizeHostOs()) {
  const os = normalizeHostOs(hostOs);
  const otherOsCrates = new Set();
  for (const [targetOs, crates] of Object.entries(OS_ONLY_CRATES)) {
    if (targetOs === os) continue;
    for (const name of crates) otherOsCrates.add(name);
  }
  const all = [];
  const standard = [];
  const libOnly = [];
  const excluded = [];
  for (const pkg of workspace.packages) {
    if (otherOsCrates.has(pkg.name)) {
      excluded.push(pkg.name);
      continue;
    }
    all.push(pkg.name);
    if (LIB_ONLY_CRATES.has(pkg.name)) {
      libOnly.push(pkg.name);
    } else {
      standard.push(pkg.name);
    }
  }
  return { hostOs: os, all, standard, libOnly, excluded };
}

export function selectChangedCrates(workspace, changedFiles, hostOs = normalizeHostOs(), options = {}) {
  const transitive = options.transitive !== false;
  const host = selectHostCrates(workspace, hostOs);
  const hostSet = new Set(host.all);
  const rustFiles = (changedFiles ?? [])
    .map((file) => String(file).replaceAll("\\", "/"))
    .filter((file) => file.startsWith(COMPUTER_PREFIX));

  if (rustFiles.length === 0) {
    return {
      hostOs: host.hostOs,
      rustFiles: [],
      fullHost: false,
      direct: [],
      all: [],
      standard: [],
      libOnly: [],
      excluded: host.excluded,
    };
  }

  const workspaceWideTrigger = rustFiles.some(
    (file) =>
      file === "native/computer/Cargo.toml" ||
      file === "native/computer/Cargo.lock" ||
      file === "native/computer/.config/nextest.toml",
  );
  if (workspaceWideTrigger) {
    return {
      hostOs: host.hostOs,
      rustFiles,
      fullHost: true,
      direct: [...host.all],
      all: [...host.all],
      standard: [...host.standard],
      libOnly: [...host.libOnly],
      excluded: host.excluded,
    };
  }

  const dependents = new Map();
  for (const pkg of workspace.packages) {
    for (const dep of pkg.internalDeps) {
      let list = dependents.get(dep);
      if (!list) {
        list = [];
        dependents.set(dep, list);
      }
      list.push(pkg.name);
    }
  }

  const directSet = new Set();
  for (const file of rustFiles) {
    for (const pkg of workspace.packages) {
      if (file === pkg.dir || file.startsWith(`${pkg.dir}/`)) {
        directSet.add(pkg.name);
      }
    }
  }

  const selected = new Set();
  const queue = [];
  for (const name of directSet) {
    if (hostSet.has(name)) {
      selected.add(name);
      if (transitive) queue.push(name);
    }
  }

  const expanded = new Set();
  while (queue.length > 0) {
    const current = queue.pop();
    if (expanded.has(current)) continue;
    expanded.add(current);
    for (const consumer of dependents.get(current) ?? []) {
      if (!hostSet.has(consumer)) continue;
      selected.add(consumer);
      if (!expanded.has(consumer)) queue.push(consumer);
    }
  }

  const all = [...selected].sort();
  return {
    hostOs: host.hostOs,
    rustFiles,
    fullHost: false,
    direct: [...directSet].filter((name) => hostSet.has(name)).sort(),
    all,
    standard: all.filter((name) => !LIB_ONLY_CRATES.has(name)),
    libOnly: all.filter((name) => LIB_ONLY_CRATES.has(name)),
    excluded: host.excluded,
  };
}

export function buildCargoCommands({
  mode,
  selection,
  runner = "cargo",
  locked = false,
  profile = null,
  clippy = false,
  checkDaemon = false,
  extraArgs = [],
}) {
  const commands = [];
  const manifestArgs = ["--manifest-path", MANIFEST_REL];
  const lockArgs = locked ? ["--locked"] : [];

  if (clippy) {
    if (mode === "ci") {
      commands.push({
        label: "clippy",
        cmd: "cargo",
        args: [
          "clippy",
          ...lockArgs,
          ...manifestArgs,
          "--workspace",
          ...selection.excluded.flatMap((name) => ["--exclude", name]),
          "--all-targets",
          "--",
          "-D",
          "warnings",
        ],
      });
    } else if (selection.all.length > 0) {
      commands.push({
        label: "clippy",
        cmd: "cargo",
        args: [
          "clippy",
          ...lockArgs,
          ...manifestArgs,
          ...selection.all.flatMap((name) => ["-p", name]),
          "--all-targets",
          "--",
          "-D",
          "warnings",
        ],
      });
    }
  }

  const pushTestCommand = (crates, libOnlyFlag) => {
    if (crates.length === 0) return;
    const pkgArgs = crates.flatMap((name) => ["-p", name]);
    if (runner === "nextest") {
      const args = [
        "nextest",
        "run",
        ...lockArgs,
        ...manifestArgs,
        ...(profile ? ["--profile", profile] : []),
        ...(mode === "ci" ? ["--no-fail-fast"] : []),
        "--no-tests=warn",
        ...pkgArgs,
        ...(libOnlyFlag ? ["--lib"] : []),
        ...extraArgs,
      ];
      commands.push({ label: libOnlyFlag ? "nextest-lib" : "nextest", cmd: "cargo", args });
    } else {
      const args = [
        "test",
        ...lockArgs,
        ...manifestArgs,
        ...pkgArgs,
        ...(libOnlyFlag ? ["--lib"] : []),
        ...(extraArgs.length > 0 ? ["--", ...extraArgs] : []),
      ];
      commands.push({ label: libOnlyFlag ? "cargo-test-lib" : "cargo-test", cmd: "cargo", args });
    }
  };

  pushTestCommand(selection.standard, false);
  pushTestCommand(selection.libOnly, true);

  if (checkDaemon && selection.all.length > 0 && !selection.all.includes(DAEMON_CRATE)) {
    commands.push({
      label: "check-daemon",
      cmd: "cargo",
      args: ["check", ...lockArgs, ...manifestArgs, "-p", DAEMON_CRATE],
    });
  }

  return commands;
}

function hasCargoNextest() {
  const probe = spawnSync("cargo", ["nextest", "--version"], { stdio: "ignore" });
  return probe.status === 0;
}

function detectChangedRustFiles(baseRef) {
  const files = new Set();
  if (baseRef) {
    const mergeBase = spawnSync("git", ["merge-base", "--", "HEAD", baseRef], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const compare = mergeBase.status === 0 ? mergeBase.stdout.trim() : baseRef;
    const committed = spawnSync("git", ["diff", "--name-only", "--no-renames", compare, "--", "native/computer"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    if (committed.status === 0) {
      for (const line of committed.stdout.split("\n")) {
        if (line.trim()) files.add(line.trim());
      }
    }
  } else {
    for (const args of [
      ["diff", "--name-only", "--no-renames", "HEAD", "--", "native/computer"],
      ["ls-files", "--others", "--exclude-standard", "--", "native/computer"],
    ]) {
      const res = spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });
      if (res.status === 0) {
        for (const line of res.stdout.split("\n")) {
          if (line.trim()) files.add(line.trim());
        }
      }
    }
  }
  return [...files].sort();
}

function resolveDefaultBase() {
  for (const ref of ["origin/main", "main"]) {
    const res = spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: REPO_ROOT, stdio: "ignore" });
    if (res.status === 0) return ref;
  }
  return null;
}

function parseCli(argv) {
  const opts = {
    mode: "changed",
    base: undefined,
    direct: false,
    os: normalizeHostOs(),
    crates: [],
    runner: "auto",
    locked: false,
    profile: null,
    clippy: false,
    noCheckDaemon: false,
    dryRun: false,
    json: false,
    list: false,
    extraArgs: [],
  };

  const sepIdx = argv.indexOf("--");
  const mainArgs = sepIdx >= 0 ? argv.slice(0, sepIdx) : argv;
  if (sepIdx >= 0) opts.extraArgs = argv.slice(sepIdx + 1);

  for (let i = 0; i < mainArgs.length; i += 1) {
    const arg = mainArgs[i];
    if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "pnpm computer:test — Scoped Rust test & clippy runner for native/computer/",
          "",
          "Usage:",
          "  pnpm computer:test [--changed] [--base <ref>] [--direct] [--clippy]",
          "  pnpm computer:test --ci [--os linux|macos|windows] [--locked] [--clippy] [--profile ci]",
          "  pnpm computer:test -p <crate> [-p <crate2>] [-- <test_filter>]",
          "",
          "Options:",
          "  --changed               Test only changed crates (+ host-compatible dependents); default mode",
          "  --ci                    Test all host-OS-compatible workspace crates (auto-discovered via cargo metadata)",
          "  --base <ref>            Git comparison base for --changed (default: origin/main, or HEAD with --base HEAD)",
          "  --direct                With --changed, test only directly edited crates (skip transitive consumers)",
          "  -p, --package <crate>   Explicitly select crate(s) to test",
          "  --os <os>               Override host OS (linux | macos | windows) for selection or --dry-run",
          "  --runner <mode>         auto (prefer cargo-nextest) | nextest | cargo",
          "  --profile <name>        Nextest profile name (defaults to 'ci' under --ci when using nextest)",
          "  --locked                Pass --locked to cargo commands",
          "  --clippy                Run cargo clippy -D warnings on selected crates before testing",
          "  --no-check-daemon       Skip trailing `cargo check -p ramulus-computer` in local scoped mode",
          "  --list                  Print workspace crate classification for the target OS and exit",
          "  --dry-run               Print planned commands without executing them",
          "  --json                  Output JSON plan/summary",
        ].join("\n"),
      );
      process.exit(0);
    } else if (arg === "--ci") {
      opts.mode = "ci";
    } else if (arg === "--changed") {
      opts.mode = "changed";
    } else if (arg === "--base") {
      opts.base = mainArgs[++i];
    } else if (arg === "--direct") {
      opts.direct = true;
    } else if (arg === "-p" || arg === "--package") {
      const name = mainArgs[++i];
      if (!name) throw new Error(`Missing crate name after ${arg}`);
      opts.crates.push(name);
      opts.mode = "explicit";
    } else if (arg === "--os") {
      opts.os = normalizeHostOs(mainArgs[++i]);
    } else if (arg === "--runner") {
      const next = mainArgs[++i];
      if (!["auto", "nextest", "cargo"].includes(next)) {
        throw new Error(`Invalid --runner "${next}". Expected auto, nextest, or cargo.`);
      }
      opts.runner = next;
    } else if (arg === "--profile") {
      opts.profile = mainArgs[++i] ?? null;
    } else if (arg === "--locked") {
      opts.locked = true;
    } else if (arg === "--clippy") {
      opts.clippy = true;
    } else if (arg === "--no-check-daemon") {
      opts.noCheckDaemon = true;
    } else if (arg === "--list") {
      opts.list = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

if (import.meta.main) {
  const opts = parseCli(process.argv.slice(2));
  if (!existsSync(MANIFEST_PATH)) {
    throw new Error(`Rust workspace manifest not found at ${MANIFEST_PATH}`);
  }
  const workspace = loadRustWorkspace(REPO_ROOT);

  if (opts.list) {
    const host = selectHostCrates(workspace, opts.os);
    if (opts.json) {
      console.log(JSON.stringify(host, null, 2));
    } else {
      console.log(`Host OS: ${host.hostOs} (${host.all.length}/${workspace.packages.length} crates)`);
      console.log(`  standard (${host.standard.length}): ${host.standard.join(", ")}`);
      if (host.libOnly.length > 0) console.log(`  lib-only (${host.libOnly.length}): ${host.libOnly.join(", ")}`);
      console.log(`  excluded (${host.excluded.length}): ${host.excluded.join(", ")}`);
    }
    process.exit(0);
  }

  let selection;
  if (opts.mode === "ci") {
    selection = selectHostCrates(workspace, opts.os);
  } else if (opts.mode === "explicit") {
    const known = new Set(workspace.packages.map((p) => p.name));
    for (const c of opts.crates) {
      if (!known.has(c)) throw new Error(`Unknown Rust crate "${c}". Known crates: ${[...known].join(", ")}`);
    }
    const all = [...new Set(opts.crates)].sort();
    selection = {
      hostOs: opts.os,
      all,
      standard: all.filter((name) => !LIB_ONLY_CRATES.has(name)),
      libOnly: all.filter((name) => LIB_ONLY_CRATES.has(name)),
      excluded: [],
    };
  } else {
    const base = opts.base === "HEAD" ? null : (opts.base ?? resolveDefaultBase());
    const changed = detectChangedRustFiles(base);
    selection = selectChangedCrates(workspace, changed, opts.os, { transitive: !opts.direct });
  }

  const resolvedRunner = opts.runner === "auto" ? (hasCargoNextest() ? "nextest" : "cargo") : opts.runner;
  const profile = opts.profile ?? (resolvedRunner === "nextest" && opts.mode === "ci" ? "ci" : null);
  const commands = buildCargoCommands({
    mode: opts.mode,
    selection,
    runner: resolvedRunner,
    locked: opts.locked,
    profile,
    clippy: opts.clippy,
    checkDaemon: opts.mode !== "ci" && !opts.noCheckDaemon,
    extraArgs: opts.extraArgs,
  });

  if (opts.dryRun || opts.json) {
    const payload = {
      mode: opts.mode,
      hostOs: opts.os,
      runner: resolvedRunner,
      profile,
      selection,
      commands: commands.map((c) => `${c.cmd} ${c.args.join(" ")}`),
    };
    if (opts.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(
        `[computer-test] mode=${opts.mode} os=${opts.os} runner=${resolvedRunner} crates=${selection.all.length}`,
      );
      for (const cmd of payload.commands) console.log(`  $ ${cmd}`);
    }
    if (opts.dryRun) process.exit(0);
  }

  if (commands.length === 0) {
    console.error(`[computer-test] No host-compatible native/computer crate changes for ${opts.os}; skipping.`);
    process.exit(0);
  }

  await reserve("computer:test");
  for (const step of commands) {
    console.error(`[computer-test] (${step.label}) $ ${step.cmd} ${step.args.join(" ")}`);
    const result = spawnSync(step.cmd, step.args, { cwd: REPO_ROOT, stdio: "inherit" });
    if (result.error) throw result.error;
    if ((result.status ?? 1) !== 0) {
      process.exit(result.status ?? 1);
    }
  }
}
