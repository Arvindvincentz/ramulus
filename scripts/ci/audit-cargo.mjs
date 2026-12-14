#!/usr/bin/env node
// Nightly RustSec vulnerability audit for native/computer/Cargo.lock via OSV.dev.
// Fails on unignored security vulnerabilities; reports informational advisories (unmaintained/unsound) as warnings.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const OSV_API = "https://api.osv.dev/v1";
const BATCH_SIZE = 500;

export function parseCargoLock(raw) {
  const crates = [];
  for (const block of raw.split(/\r?\n\[\[package\]\]\r?\n/).slice(1)) {
    const name = /^name = "([^"]+)"/m.exec(block)?.[1];
    const version = /^version = "([^"]+)"/m.exec(block)?.[1];
    const source = /^source = "([^"]+)"/m.exec(block)?.[1] ?? "";
    if (name && version && source.startsWith("registry+")) {
      crates.push({ name, version });
    }
  }
  return crates;
}

export function parseIgnoredAdvisories(denyToml) {
  const ignored = new Set();
  const section = /\[advisories\]([\s\S]*?)(?:\n\[|$)/.exec(denyToml)?.[1];
  if (!section) return ignored;
  const arrayBody = /\bignore\s*=\s*\[([\s\S]*?)\]/.exec(section)?.[1];
  if (!arrayBody) return ignored;
  for (const match of arrayBody.matchAll(/"(RUSTSEC-[0-9-]+)"/g)) {
    if (match[1]) ignored.add(match[1]);
  }
  return ignored;
}

export function classifyAdvisory(detail, pkgName) {
  const matchedAffected =
    (detail.affected ?? []).find((entry) => entry.package?.name === pkgName) ?? detail.affected?.[0];
  const informational = matchedAffected?.database_specific?.informational ?? null;
  return {
    id: detail.id,
    informational: typeof informational === "string" && informational.length > 0 ? informational : null,
    summary: detail.summary ?? "",
    aliases: Array.isArray(detail.aliases) ? detail.aliases : [],
  };
}

export function formatCargoAuditSummary(report) {
  const lines = [
    "### Cargo RustSec/OSV Audit",
    "",
    `Audited **${report.auditedCrates}** crates: **${report.vulnerabilities.length}** vulnerabilities, **${report.warnings.length}** informational notices, **${report.skipped.length}** ignored.`,
    "",
  ];
  if (report.vulnerabilities.length > 0) {
    lines.push("| Crate | Advisory | Summary |", "| --- | --- | --- |");
    for (const vuln of report.vulnerabilities) {
      const aliases = vuln.aliases.length > 0 ? ` (${vuln.aliases.join(", ")})` : "";
      lines.push(`| \`${vuln.crate}@${vuln.version}\` | \`${vuln.id}\`${aliases} | ${vuln.summary} |`);
    }
    lines.push("");
  }
  if (report.warnings.length > 0) {
    lines.push(
      "<details>",
      `<summary>Informational notices (${report.warnings.length})</summary>`,
      "",
      "| Kind | Crate | Advisory | Summary |",
      "| --- | --- | --- | --- |",
    );
    for (const notice of report.warnings) {
      lines.push(
        `| ${notice.informational} | \`${notice.crate}@${notice.version}\` | \`${notice.id}\` | ${notice.summary} |`,
      );
    }
    lines.push("", "</details>", "");
  }
  return lines.join("\n");
}

export async function auditCargoLock({
  lockPath = resolve("native/computer/Cargo.lock"),
  denyPath = resolve("native/computer/deny.toml"),
  fetchImpl = fetch,
} = {}) {
  const crates = parseCargoLock(readFileSync(lockPath, "utf8"));
  const ignored = existsSync(denyPath) ? parseIgnoredAdvisories(readFileSync(denyPath, "utf8")) : new Set();

  const candidateHits = [];
  for (let offset = 0; offset < crates.length; offset += BATCH_SIZE) {
    const slice = crates.slice(offset, offset + BATCH_SIZE);
    const res = await fetchImpl(`${OSV_API}/querybatch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        queries: slice.map((pkg) => ({
          package: { name: pkg.name, ecosystem: "crates.io" },
          version: pkg.version,
        })),
      }),
    });
    if (!res.ok) throw new Error(`OSV querybatch failed with HTTP ${res.status}`);
    const payload = await res.json();
    const results = payload.results ?? [];
    for (let i = 0; i < slice.length; i += 1) {
      const vulns = results[i]?.vulns ?? [];
      for (const vuln of vulns) {
        if (vuln?.id) candidateHits.push({ pkg: slice[i], id: vuln.id });
      }
    }
  }

  const uniqueIds = [...new Set(candidateHits.map((hit) => hit.id))];
  const detailsById = new Map();
  await Promise.all(
    uniqueIds.map(async (id) => {
      const res = await fetchImpl(`${OSV_API}/vulns/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(`OSV vuln lookup failed for ${id} (HTTP ${res.status})`);
      detailsById.set(id, await res.json());
    }),
  );

  const vulnerabilities = [];
  const warnings = [];
  const skipped = [];
  for (const hit of candidateHits) {
    const detail = detailsById.get(hit.id);
    if (!detail) continue;
    const classified = classifyAdvisory(detail, hit.pkg.name);
    const record = { ...classified, crate: hit.pkg.name, version: hit.pkg.version };
    if (ignored.has(record.id)) {
      skipped.push(record);
    } else if (record.informational) {
      warnings.push(record);
    } else {
      vulnerabilities.push(record);
    }
  }

  return { auditedCrates: crates.length, vulnerabilities, warnings, skipped };
}

if (import.meta.main) {
  const report = await auditCargoLock();
  console.log(
    `Audited ${report.auditedCrates} Cargo crates via RustSec/OSV: ${report.vulnerabilities.length} vulnerabilities, ${report.warnings.length} informational notices, ${report.skipped.length} ignored.`,
  );
  for (const notice of report.warnings) {
    console.log(`  [notice:${notice.informational}] ${notice.crate}@${notice.version} ${notice.id}: ${notice.summary}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatCargoAuditSummary(report));
  }
  if (report.vulnerabilities.length > 0) {
    console.error("Unresolved Rust security vulnerabilities:");
    for (const vuln of report.vulnerabilities) {
      const aliases = vuln.aliases.length > 0 ? ` (${vuln.aliases.join(", ")})` : "";
      console.error(`  - ${vuln.crate}@${vuln.version} ${vuln.id}${aliases}: ${vuln.summary}`);
    }
    process.exitCode = 1;
  }
}
