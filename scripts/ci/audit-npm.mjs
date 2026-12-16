#!/usr/bin/env node
// Nightly npm dependency vulnerability audit wrapper that emits a Markdown step summary
// and fails on high/critical advisories.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const LEVELS = ["critical", "high", "moderate", "low", "info"];

export function summarizeNpmAudit(payload) {
  const counts = Object.fromEntries(LEVELS.map((level) => [level, 0]));
  const meta = payload?.metadata?.vulnerabilities;
  if (meta && typeof meta === "object") {
    for (const level of LEVELS) {
      if (typeof meta[level] === "number") counts[level] = meta[level];
    }
  }
  const advisories = Object.values(payload?.advisories ?? {})
    .filter((entry) => entry && typeof entry === "object")
    .map((entry) => ({
      id: entry.github_advisory_id || String(entry.id || "unknown"),
      module: entry.module_name || "unknown",
      severity: entry.severity || "unknown",
      title: entry.title || "",
      url: entry.url || "",
    }));
  const blocking = advisories.filter((item) => item.severity === "high" || item.severity === "critical");
  const blockingCount = Math.max(blocking.length, counts.high + counts.critical);
  return { counts, advisories, blocking, blockingCount };
}

export function hasNpmAuditReport(payload) {
  return Boolean(
    payload &&
      typeof payload === "object" &&
      !payload.error &&
      payload.metadata &&
      typeof payload.metadata === "object" &&
      payload.metadata.vulnerabilities &&
      typeof payload.metadata.vulnerabilities === "object",
  );
}

export function shouldFailNpmAudit(payload, summary, exitStatus) {
  if (!hasNpmAuditReport(payload)) return true;
  if (summary.blockingCount > 0) return true;
  if (exitStatus === 0) return false;
  // pnpm audit --json exits 1 on any vulnerability regardless of --audit-level.
  // Allow exit 1 only when the parsed report contains solely non-blocking advisories.
  const nonBlockingCount =
    summary.counts.moderate + summary.counts.low + summary.counts.info + summary.advisories.length;
  return !(exitStatus === 1 && nonBlockingCount > 0);
}

export function formatNpmAuditSummary(summary) {
  const lines = [
    "### npm Dependency Audit (`--audit-level=high`)",
    "",
    `Critical: **${summary.counts.critical}** · High: **${summary.counts.high}** · Moderate: **${summary.counts.moderate}** · Low: **${summary.counts.low}**`,
    "",
  ];
  if (summary.blocking.length > 0) {
    lines.push("| Severity | Package | Advisory | Title |", "| --- | --- | --- | --- |");
    for (const item of summary.blocking) {
      const ref = item.url ? `[${item.id}](${item.url})` : `\`${item.id}\``;
      lines.push(`| ${item.severity} | \`${item.module}\` | ${ref} | ${item.title} |`);
    }
    lines.push("");
  } else {
    lines.push("No high or critical npm vulnerabilities found.", "");
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const res = spawnSync("pnpm", ["audit", "--audit-level=high", "--json"], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    shell: process.platform === "win32",
  });
  if (res.error) throw res.error;
  const raw = (res.stdout || "").trim();
  if (!raw) {
    if (res.stderr) console.error(res.stderr.trim());
    throw new Error(`pnpm audit returned no JSON output (exit ${res.status ?? "unknown"})`);
  }
  const payload = JSON.parse(raw);
  if (!hasNpmAuditReport(payload)) {
    const detail =
      typeof payload?.error?.summary === "string"
        ? payload.error.summary
        : typeof payload?.message === "string"
          ? payload.message
          : "missing metadata.vulnerabilities";
    if (res.stderr) console.error(res.stderr.trim());
    throw new Error(`pnpm audit returned an invalid report (exit ${res.status ?? "unknown"}): ${detail}`);
  }
  const summary = summarizeNpmAudit(payload);
  console.log(
    `npm audit: critical=${summary.counts.critical} high=${summary.counts.high} moderate=${summary.counts.moderate} low=${summary.counts.low}`,
  );
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatNpmAuditSummary(summary));
  }
  if (shouldFailNpmAudit(payload, summary, res.status ?? null)) {
    for (const item of summary.blocking) {
      console.error(`  - [${item.severity}] ${item.module} (${item.id}): ${item.title}`);
    }
    if (summary.blockingCount === 0) {
      if (res.stderr) console.error(res.stderr.trim());
      console.error(`pnpm audit exited with unexpected status ${res.status ?? "unknown"}`);
    }
    process.exitCode = 1;
  } else if (summary.advisories.length > 0) {
    for (const item of summary.advisories) {
      console.log(`  - [non-blocking:${item.severity}] ${item.module} (${item.id}): ${item.title}`);
    }
  }
}
