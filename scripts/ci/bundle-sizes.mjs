#!/usr/bin/env node
// Measure built client output sizes and append a compact breakdown to GITHUB_STEP_SUMMARY.
import { appendFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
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

export function formatBundleSizeSummary(label, stats) {
  const lines = [
    `### Bundle Size · \`${label}\``,
    "",
    `Total: **${formatBytes(stats.totalBytes)}** across ${stats.fileCount} files (JS: ${formatBytes(stats.jsBytes)} · CSS: ${formatBytes(stats.cssBytes)})`,
    "",
    "| Largest files | Size |",
    "| --- | --- |",
    ...stats.largest.map((file) => `| \`${file.path}\` | ${formatBytes(file.size)} |`),
    "",
  ];
  return lines.join("\n");
}

if (import.meta.main) {
  const [label, dir] = process.argv.slice(2);
  if (!label || !dir) {
    throw new Error("Usage: node scripts/ci/bundle-sizes.mjs <label> <dir>");
  }
  const stats = measureDirectory(dir);
  console.log(
    `[bundle-sizes] ${label}: total=${formatBytes(stats.totalBytes)} (${stats.fileCount} files, js=${formatBytes(stats.jsBytes)}, css=${formatBytes(stats.cssBytes)})`,
  );
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatBundleSizeSummary(label, stats));
  }
}
