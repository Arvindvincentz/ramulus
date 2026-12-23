#!/usr/bin/env node
// Measure built client output sizes, evaluate configured bundle budgets, and append a compact
// breakdown to GITHUB_STEP_SUMMARY.
import { appendFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

const MIB = 1024 * 1024;

// Calibrated from green main CI baselines (desktop ~39 MiB, web ~32 MiB, mobile ~32 MiB)
// with generous organic headroom while blocking accidental unshaken deps / sourcemap leaks.
export const BUNDLE_BUDGETS = {
  web: { warnTotalBytes: 38 * MIB, maxTotalBytes: 45 * MIB, maxJsBytes: 36 * MIB, maxCssBytes: 4 * MIB },
  mobile: { warnTotalBytes: 38 * MIB, maxTotalBytes: 45 * MIB, maxJsBytes: 36 * MIB, maxCssBytes: 4 * MIB },
  desktop: { warnTotalBytes: 48 * MIB, maxTotalBytes: 56 * MIB, maxJsBytes: 45 * MIB, maxCssBytes: 4 * MIB },
};

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MIB) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / MIB).toFixed(2)} MiB`;
}

export function measureDirectory(dir) {
  const root = resolve(dir);
  if (!existsSync(root)) {
    throw new Error(`Build output directory not found: ${root}`);
  }
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const size = statSync(full).size;
        files.push({ path: relative(root, full).replaceAll("\\", "/"), size, ext: extname(entry.name).toLowerCase() });
      }
    }
  };
  walk(root);
  files.sort((a, b) => b.size - a.size);
  let totalBytes = 0;
  let jsBytes = 0;
  let cssBytes = 0;
  for (const file of files) {
    totalBytes += file.size;
    if (file.ext === ".js" || file.ext === ".mjs" || file.ext === ".cjs") jsBytes += file.size;
    else if (file.ext === ".css") cssBytes += file.size;
  }
  return {
    fileCount: files.length,
    totalBytes,
    jsBytes,
    cssBytes,
    largest: files.slice(0, 5),
  };
}

export function evaluateBudget(label, stats, budgets = BUNDLE_BUDGETS) {
  const budget = budgets[label];
  if (!budget) return { ok: true, warnings: [], violations: [], budget: null };
  const warnings = [];
  const violations = [];
  if (stats.totalBytes > budget.maxTotalBytes) {
    violations.push(`total ${formatBytes(stats.totalBytes)} exceeds budget ${formatBytes(budget.maxTotalBytes)}`);
  } else if (stats.totalBytes > budget.warnTotalBytes) {
    warnings.push(
      `total ${formatBytes(stats.totalBytes)} exceeds soft threshold ${formatBytes(budget.warnTotalBytes)}`,
    );
  }
  if (stats.jsBytes > budget.maxJsBytes) {
    violations.push(`JS ${formatBytes(stats.jsBytes)} exceeds budget ${formatBytes(budget.maxJsBytes)}`);
  }
  if (stats.cssBytes > budget.maxCssBytes) {
    violations.push(`CSS ${formatBytes(stats.cssBytes)} exceeds budget ${formatBytes(budget.maxCssBytes)}`);
  }
  return { ok: violations.length === 0, warnings, violations, budget };
}

export function formatBundleSizeSummary(label, stats, evaluation = evaluateBudget(label, stats)) {
  const budgetNote = evaluation.budget
    ? ` · Budget: ${((stats.totalBytes / evaluation.budget.maxTotalBytes) * 100).toFixed(1)}% of ${formatBytes(evaluation.budget.maxTotalBytes)}`
    : "";
  const lines = [
    `### Bundle Size · \`${label}\``,
    "",
    `Total: **${formatBytes(stats.totalBytes)}** across ${stats.fileCount} files (JS: ${formatBytes(stats.jsBytes)} · CSS: ${formatBytes(stats.cssBytes)})${budgetNote}`,
  ];
  if (evaluation.violations.length > 0) {
    lines.push("", `> [!CAUTION]`, `> Budget exceeded: ${evaluation.violations.join("; ")}`);
  } else if (evaluation.warnings.length > 0) {
    lines.push("", `> [!WARNING]`, `> Approaching budget: ${evaluation.warnings.join("; ")}`);
  }
  lines.push(
    "",
    "| Largest files | Size |",
    "| --- | --- |",
    ...stats.largest.map((file) => `| \`${file.path}\` | ${formatBytes(file.size)} |`),
    "",
  );
  return lines.join("\n");
}

if (import.meta.main) {
  const positional = [];
  let enforceBudget = false;
  for (const arg of process.argv.slice(2)) {
    if (arg === "--enforce-budget") enforceBudget = true;
    else positional.push(arg);
  }
  const [label, dir] = positional;
  if (!label || !dir) {
    throw new Error("Usage: node scripts/ci/bundle-sizes.mjs <label> <dir> [--enforce-budget]");
  }
  const stats = measureDirectory(dir);
  const evaluation = evaluateBudget(label, stats);
  console.log(
    `[bundle-sizes] ${label}: total=${formatBytes(stats.totalBytes)} (${stats.fileCount} files, js=${formatBytes(stats.jsBytes)}, css=${formatBytes(stats.cssBytes)})`,
  );
  for (const w of evaluation.warnings) {
    console.warn(`::warning title=Bundle size (${label})::${w}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatBundleSizeSummary(label, stats, evaluation));
  }
  if (!evaluation.ok) {
    for (const v of evaluation.violations) {
      console.error(`::${enforceBudget ? "error" : "warning"} title=Bundle budget exceeded (${label})::${v}`);
    }
    if (enforceBudget) process.exit(1);
  }
}
