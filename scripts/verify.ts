// Tiered local verification runner (`pnpm verify:fast`, `pnpm verify:changed`, `pnpm verify`).
// - `--fast`    (Optional local): fast Biome on changed files (~0.3s) + direct package typecheck +
//               file-level `vitest --related` + targeted side-checks (docs/CI/licenses/Rust).
// - `--changed` (Optional offline): incremental Biome + architecture check (+ Knip on manifest/delete
//               changes or `--with-deadcode`) + Turbo affected `typecheck` & `test` + auto side-checks.
// - default     (full fallback): full workspace `pnpm check` + all workspace `typecheck` & `test`.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reserve } from "./ci/local-budget.mjs";
import { loadWorkspacePackages, planLocalVerification } from "./ci/verify-plan.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const TURBO_BIN = require.resolve("turbo/bin/turbo");
const BIOME_BIN = resolve(REPO_ROOT, "node_modules/.bin/biome");
const CI_CONTRACT_TESTS = [
  "scripts/ci/*.test.mjs",
  "scripts/release*.test.mjs",
  "scripts/distribution-notices.test.mjs",
  "scripts/npm/*/*.test.mjs",
];

interface CliOptions {
  mode: "fast" | "changed" | "full";
  base: string | null;
  staged: boolean;
  direct: boolean;
  fullCheck: boolean;
  withDeadcode: boolean;
  noRust: boolean;
  dryRun: boolean;
  dryJson: boolean;
  json: boolean;
  turboArgs: string[];
}

interface PlannedStep {
  label: string;
  cmd: string;
  args: string[];
}

function usage(): string {
  return [
    "Ramulus tiered local verification runner",
    "",
    "Usage:",
    "  pnpm verify:local               Default edit check. Use verify:remote plan for CI coverage.",
    "  pnpm verify:fast [options]      Optional local: changed-file fast Biome, direct typecheck, vitest --related",
    "  pnpm verify:changed [options]   Optional offline: branch-diff incremental checks, affected Turbo, auto side-checks",
    "  pnpm verify [turbo-options]     Full local workspace check + typecheck + test (rare; online CI covers full matrix)",
    "",
    "Options:",
    "  --fast                Run L1 focused edit-loop checks",
    "  --changed             Run L1.5 branch-diff focused checks",
    "  --base <ref>          Compare against a specific Git ref (or set TURBO_SCM_BASE)",
    "  --staged              Inspect only staged Git changes",
    "  --direct              With --changed, skip transitive consumers (let PR CI fan out)",
    "  --full-check          Run full-repo Biome + arch + Knip (`pnpm check`) instead of incremental checks",
    "  --with-deadcode       Include full-repo Knip (`pnpm lint:deadcode`) in --changed mode",
    "  --no-rust             Skip automatic scoped `computer:test --changed` when native/computer/ changed",
    "  --dry-run             Print planned commands without executing them",
    "  --dry=json            Forward --dry=json to Turbo (or print JSON plan in --fast mode)",
    "  --json                Print JSON plan summary",
    "  -h, --help            Show this help",
  ].join("\n");
}

function parseCli(argv: string[]): CliOptions {
  const opts: CliOptions = {
    mode: "full",
    base: null,
    staged: false,
    direct: false,
    fullCheck: false,
    withDeadcode: false,
    noRust: false,
    dryRun: false,
    dryJson: false,
    json: false,
    turboArgs: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      console.log(usage());
      process.exit(0);
    } else if (arg === "--fast") {
      opts.mode = "fast";
    } else if (arg === "--changed") {
      opts.mode = "changed";
    } else if (arg === "--base") {
      opts.base = argv[++i] ?? null;
    } else if (arg === "--staged") {
      opts.staged = true;
    } else if (arg === "--direct") {
      opts.direct = true;
    } else if (arg === "--full-check") {
      opts.fullCheck = true;
    } else if (arg === "--with-deadcode") {
      opts.withDeadcode = true;
    } else if (arg === "--no-rust") {
      opts.noRust = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--dry=json") {
      opts.dryJson = true;
      opts.turboArgs.push(arg);
    } else if (arg === "--json") {
      opts.json = true;
    } else {
      opts.turboArgs.push(arg);
    }
  }
  return opts;
}

function runGit(args: string[]): string | null {
  const res = spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return res.status === 0 ? res.stdout : null;
}

function resolveMergeBase(preferredRef: string | null): { ref: string; commit: string } | null {
  const configured = preferredRef ?? process.env.TURBO_SCM_BASE ?? null;
  const refs = configured ? [configured] : ["origin/main", "main"];
  for (const ref of refs) {
    const out = runGit(["merge-base", "--", "HEAD", ref]);
    if (out?.trim()) {
      return { ref, commit: out.trim() };
    }
  }
  return null;
}

function collectGitChanges(opts: CliOptions): {
  baseLabel: string;
  baseCommit: string | null;
  changedFiles: string[];
  deletedFiles: string[];
} {
  const files = new Set<string>();
  const deleted = new Set<string>();

  const ingestNameStatus = (raw: string | null) => {
    if (!raw) return;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const status = parts[0] ?? "";
      const path = parts[1]?.trim();
      if (!path) continue;
      files.add(path);
      if (status.startsWith("D")) deleted.add(path);
    }
  };

  const ingestUntracked = () => {
    const untracked = runGit(["ls-files", "--others", "--exclude-standard"]);
    if (!untracked) return;
    for (const line of untracked.split("\n")) {
      if (line.trim()) files.add(line.trim());
    }
  };

  if (opts.staged) {
    ingestNameStatus(runGit(["diff", "--cached", "--name-status", "--no-renames"]));
    return {
      baseLabel: "staged index",
      baseCommit: "HEAD",
      changedFiles: [...files].sort(),
      deletedFiles: [...deleted].sort(),
    };
  }

  if (opts.mode === "fast" && !opts.base && !process.env.TURBO_SCM_BASE) {
    // Prefer uncommitted + untracked edits for instant edit-loop feedback.
    ingestNameStatus(runGit(["diff", "--name-status", "--no-renames", "HEAD"]));
    ingestUntracked();
    if (files.size > 0) {
      return {
        baseLabel: "working tree vs HEAD",
        baseCommit: "HEAD",
        changedFiles: [...files].sort(),
        deletedFiles: [...deleted].sort(),
      };
    }
    // Clean working tree: fall back to branch diff against main so post-commit runs remain useful.
    const mergeBase = resolveMergeBase(null);
    if (mergeBase) {
      ingestNameStatus(runGit(["diff", "--name-status", "--no-renames", mergeBase.commit]));
      return {
        baseLabel: `${mergeBase.ref} (${mergeBase.commit.slice(0, 12)})`,
        baseCommit: mergeBase.commit,
        changedFiles: [...files].sort(),
        deletedFiles: [...deleted].sort(),
      };
    }
    return { baseLabel: "HEAD", baseCommit: "HEAD", changedFiles: [], deletedFiles: [] };
  }

  const mergeBase = resolveMergeBase(opts.base);
  if (!mergeBase) {
    return { baseLabel: "full workspace (no merge base)", baseCommit: null, changedFiles: [], deletedFiles: [] };
  }
  ingestNameStatus(runGit(["diff", "--name-status", "--no-renames", mergeBase.commit]));
  ingestUntracked();
  return {
    baseLabel: `${mergeBase.ref} (${mergeBase.commit.slice(0, 12)})`,
    baseCommit: mergeBase.commit,
    changedFiles: [...files].sort(),
    deletedFiles: [...deleted].sort(),
  };
}

function expandContractTestGlobs(): string[] {
  const expanded: string[] = [];
  for (const pattern of CI_CONTRACT_TESTS) {
    const out = runGit(["ls-files", "--cached", "--others", "--exclude-standard", "--", pattern]);
    if (!out) continue;
    for (const line of out.split("\n")) {
      if (line.trim() && existsSync(resolve(REPO_ROOT, line.trim()))) {
        expanded.push(line.trim());
      }
    }
  }
  return [...new Set(expanded)].sort();
}

function runStep(step: PlannedStep): number {
  console.error(`[verify] (${step.label}) $ ${step.cmd} ${step.args.join(" ")}`);
  const result = spawnSync(step.cmd, step.args, { cwd: REPO_ROOT, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

async function main(): Promise<void> {
  const opts = parseCli(process.argv.slice(2));

  if (!opts.dryRun && !opts.dryJson && (!opts.json || opts.mode === "full")) {
    await reserve(`verify:${opts.mode}`);
    if (process.env.GITHUB_ACTIONS !== "true" && !opts.turboArgs.some((a) => a.startsWith("--concurrency")))
      opts.turboArgs.push(`--concurrency=${process.env.RAMULUS_VERIFY_TURBO ?? "1"}`);
  }
  // Full local workspace verification: unchanged full-repo semantics.
  if (opts.mode === "full") {
    const args = [
      TURBO_BIN,
      "run",
      "check",
      "typecheck",
      "test",
      "--continue=dependencies-successful",
      ...opts.turboArgs,
    ];
    if (opts.dryRun) {
      console.log(`[verify] mode=full`);
      console.log(`  $ ${process.execPath} ${args.join(" ")}`);
      return;
    }
    const status = runStep({ label: "full-workspace", cmd: process.execPath, args });
    process.exitCode = status;
    return;
  }

  // Pure `--dry=json` in `--changed` mode preserves Turbo JSON inspection directly.
  if (opts.mode === "changed" && opts.dryJson) {
    const mergeBase = resolveMergeBase(opts.base);
    const filterArg = mergeBase
      ? opts.direct
        ? `--filter=[${mergeBase.commit}]`
        : `--filter=...[${mergeBase.commit}]`
      : null;
    const args = [
      TURBO_BIN,
      "run",
      "typecheck",
      "test",
      "--continue=dependencies-successful",
      ...(filterArg ? [filterArg] : []),
      ...opts.turboArgs,
    ];
    const result = spawnSync(process.execPath, args, { cwd: REPO_ROOT, stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    return;
  }

  const gitChanges = collectGitChanges(opts);
  const packagesByDir = loadWorkspacePackages(REPO_ROOT);
  const existingFiles = gitChanges.changedFiles.filter((f) => existsSync(resolve(REPO_ROOT, f)));

  const plan = planLocalVerification({
    mode: opts.mode,
    changedFiles: gitChanges.changedFiles,
    existingFiles,
    deletedFiles: gitChanges.deletedFiles,
    baseCommit: gitChanges.baseCommit,
    direct: opts.direct,
    fullCheck: opts.fullCheck,
    withDeadcode: opts.withDeadcode,
    noRust: opts.noRust,
    packagesByDir,
    root: REPO_ROOT,
  });

  // No merge base in `--changed` mode falls back cleanly to full workspace verification.
  if (opts.mode === "changed" && !gitChanges.baseCommit) {
    console.error("[verify] No merge base found. Falling back to full workspace verification.");
    const status = runStep({
      label: "full-workspace-fallback",
      cmd: process.execPath,
      args: [TURBO_BIN, "run", "check", "typecheck", "test", "--continue=dependencies-successful", ...opts.turboArgs],
    });
    process.exitCode = status;
    return;
  }

  const steps: PlannedStep[] = [];

  if (plan.checks.fullRootCheck) {
    steps.push({ label: "check:full", cmd: "pnpm", args: ["check"] });
  } else {
    if (plan.checks.fastBiome) {
      steps.push({
        label: "biome:fast",
        cmd: BIOME_BIN,
        args: [
          "check",
          "--config-path=biome.fast.json",
          "--error-on-warnings",
          "--no-errors-on-unmatched",
          ...plan.biomeFiles,
        ],
      });
    }
    if (plan.checks.arch) {
      steps.push({ label: "lint:arch", cmd: "pnpm", args: ["lint:arch"] });
    }
    if (plan.checks.deadcode) {
      steps.push({ label: "lint:deadcode", cmd: "pnpm", args: ["lint:deadcode"] });
    }
  }

  if (opts.mode === "fast") {
    const typecheckPkgs = plan.packages.filter((p) => p.hasTypecheck);
    if (typecheckPkgs.length > 0) {
      steps.push({
        label: `typecheck (${typecheckPkgs.length} direct pkg)`,
        cmd: process.execPath,
        args: [
          TURBO_BIN,
          "run",
          "typecheck",
          "--continue=dependencies-successful",
          ...typecheckPkgs.map((p) => `--filter=${p.name}`),
          ...opts.turboArgs,
        ],
      });
    }
    for (const pkg of plan.packages) {
      if (!pkg.hasTest) continue;
      if (pkg.relatedInputs.length > 0) {
        steps.push({
          label: `vitest:related (${pkg.name})`,
          cmd: "pnpm",
          args: ["--filter", pkg.name, "exec", "vitest", "related", "--run", ...pkg.relatedInputs, "--passWithNoTests"],
        });
      }
      if (pkg.testFiles.length > 0) {
        steps.push({
          label: `vitest:files (${pkg.name})`,
          cmd: "pnpm",
          args: ["--filter", pkg.name, "exec", "vitest", "run", ...pkg.testFiles],
        });
      }
    }
  } else if (plan.packages.length > 0 || !gitChanges.baseCommit) {
    const turboFilters = opts.staged
      ? plan.packages.map((p) => `--filter=${opts.direct ? p.name : `...${p.name}`}`)
      : [opts.direct ? `--filter=[${gitChanges.baseCommit}]` : `--filter=...[${gitChanges.baseCommit}]`];
    steps.push({
      label: opts.direct ? "turbo:direct" : "turbo:affected",
      cmd: process.execPath,
      args: [
        TURBO_BIN,
        "run",
        "typecheck",
        "test",
        "--continue=dependencies-successful",
        ...turboFilters,
        ...opts.turboArgs,
      ],
    });
  }

  if (plan.checks.docsI18n) {
    steps.push({
      label: "docs-i18n",
      cmd: "pnpm",
      args: ["--filter", "@ramulus/i18n", "test", "src/docs-i18n.test.ts"],
    });
  }
  if (plan.checks.ciContracts) {
    const testFiles = expandContractTestGlobs();
    if (testFiles.length > 0) {
      steps.push({
        label: "ci-contracts",
        cmd: process.execPath,
        args: ["--test", ...testFiles],
      });
    }
  }
  if (plan.checks.licenses) {
    steps.push({ label: "check:licenses", cmd: "pnpm", args: ["check:licenses"] });
  }
  if (plan.checks.rust) {
    const rustArgs = [
      "scripts/computer-test.mjs",
      "--changed",
      ...(opts.mode === "fast" ? ["--direct"] : []),
      ...(gitChanges.baseCommit ? ["--base", gitChanges.baseCommit] : []),
    ];
    steps.push({ label: "computer:test", cmd: process.execPath, args: rustArgs });
  }

  if (opts.dryRun || opts.json || opts.dryJson) {
    const summary = {
      mode: opts.mode,
      base: gitChanges.baseLabel,
      changedFileCount: plan.changedFileCount,
      directPackages: plan.packages.map((p) => p.name),
      checks: plan.checks,
      deferredToCi: plan.deferredToCi,
      steps: steps.map((s) => ({ label: s.label, command: `${s.cmd} ${s.args.join(" ")}` })),
    };
    if (opts.json || opts.dryJson) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`[verify] mode=${opts.mode} base=${gitChanges.baseLabel} changedFiles=${plan.changedFileCount}`);
      for (const s of summary.steps) console.log(`  [${s.label}] $ ${s.command}`);
      if (plan.deferredToCi.length > 0) {
        console.log(`  (deferred to PR CI or --full-check: ${plan.deferredToCi.join("; ")})`);
      }
    }
    return;
  }

  console.error(
    `[verify] mode=${opts.mode} · base=${gitChanges.baseLabel} · ${plan.changedFileCount} changed file(s) · ${steps.length} step(s)`,
  );
  if (steps.length === 0) {
    console.error("[verify] No verifiable changes detected.");
    return;
  }

  for (const step of steps) {
    const status = runStep(step);
    if (status !== 0) {
      process.exitCode = status;
      return;
    }
  }

  if (plan.deferredToCi.length > 0) {
    console.error(`[verify] PASS (deferred to PR CI or --full-check: ${plan.deferredToCi.join("; ")})`);
  } else {
    console.error("[verify] PASS");
  }
}

await main();
