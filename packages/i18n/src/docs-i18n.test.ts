// Static documentation i18n governance gate:
// Enforces the bilingual parity, bidirectional first-line cross-links, same-locale internal links,
// relative file/anchor integrity, and single-prose-language rules defined in
// `docs/en/engineering/documentation.md`.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const HAN_RE = /[\u4e00-\u9fff]/;

/** Required bilingual root & directory README pairs (EN path relative to repo root -> ZH path). */
const REQUIRED_README_PAIRS: readonly [string, string][] = [
  ["README.md", "README.zh-CN.md"],
  ["ARCHITECTURE.md", "ARCHITECTURE.zh-CN.md"],
  ["DESIGN.md", "DESIGN.zh-CN.md"],
  ["apps/cli/README.md", "apps/cli/README.zh-CN.md"],
  ["apps/desktop/README.md", "apps/desktop/README.zh-CN.md"],
  ["apps/host/README.md", "apps/host/README.zh-CN.md"],
  ["apps/mobile/README.md", "apps/mobile/README.zh-CN.md"],
  ["apps/relay/README.md", "apps/relay/README.zh-CN.md"],
  ["apps/web/README.md", "apps/web/README.zh-CN.md"],
  ["packages/agents/README.md", "packages/agents/README.zh-CN.md"],
  ["packages/client/README.md", "packages/client/README.zh-CN.md"],
  ["packages/core/README.md", "packages/core/README.zh-CN.md"],
  ["packages/documents/README.md", "packages/documents/README.zh-CN.md"],
  ["packages/engine/README.md", "packages/engine/README.zh-CN.md"],
  ["packages/extensions/README.md", "packages/extensions/README.zh-CN.md"],
  ["packages/host-service/README.md", "packages/host-service/README.zh-CN.md"],
  ["packages/i18n/README.md", "packages/i18n/README.zh-CN.md"],
  ["packages/mcp-client/README.md", "packages/mcp-client/README.zh-CN.md"],
  ["packages/companion/README.md", "packages/companion/README.zh-CN.md"],
  ["packages/profile/README.md", "packages/profile/README.zh-CN.md"],
  ["packages/relay-transport/README.md", "packages/relay-transport/README.zh-CN.md"],
  ["packages/spec/README.md", "packages/spec/README.zh-CN.md"],
  ["packages/workbench-ui/README.md", "packages/workbench-ui/README.zh-CN.md"],
  ["builtins/README.md", "builtins/README.zh-CN.md"],
  ["builtins/native/ramulus-computer-mcp/README.md", "builtins/native/ramulus-computer-mcp/README.zh-CN.md"],
  ["fixtures/README.md", "fixtures/README.zh-CN.md"],
  ["native/computer/README.md", "native/computer/README.zh-CN.md"],
  ["scripts/README.md", "scripts/README.zh-CN.md"],
];

function listMarkdownFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

function stripYamlFrontmatter(md: string): string {
  const m = md.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  return m ? md.slice(m[0].length) : md;
}

function stripFencedCodeAndInlineCode(md: string): string {
  const lines = stripYamlFrontmatter(md).split("\n");
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push("");
      continue;
    }
    if (inFence) {
      out.push("");
      continue;
    }
    out.push(line.replace(/`[^`]*`/g, ""));
  }
  return out.join("\n");
}

function firstBodyLine(md: string): string {
  const lines = stripYamlFrontmatter(md).split("\n");
  let sawH1 = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!sawH1 && line.startsWith("# ")) {
      sawH1 = true;
      continue;
    }
    return line;
  }
  return "";
}

/** GitHub-style heading slugifier supporting Latin + CJK headings. */
function githubSlug(heading: string): string {
  return heading
    .trim()
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-")
    .replace(/-+$/g, "");
}

function collectHeadingSlugs(md: string): Set<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  let inFence = false;
  for (const line of md.split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (!m?.[1]) continue;
    const base = githubSlug(m[1]);
    if (!base) continue;
    const prev = counts.get(base) ?? 0;
    counts.set(base, prev + 1);
    slugs.add(prev === 0 ? base : `${base}-${prev}`);
  }
  return slugs;
}

function extractMarkdownLinks(md: string): { target: string; line: number }[] {
  const cleaned = stripFencedCodeAndInlineCode(md);
  const links: { target: string; line: number }[] = [];
  const lines = cleaned.split("\n");
  const re = /(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  lines.forEach((line, idx) => {
    for (const m of line.matchAll(re)) {
      if (m[1]) links.push({ target: m[1], line: idx + 1 });
    }
  });
  return links;
}

function allBilingualPairs(): [string, string][] {
  const enDocsDir = join(REPO_ROOT, "docs/en");
  const docPairs: [string, string][] = listMarkdownFiles(enDocsDir).map((abs) => {
    const relFromEn = relative(enDocsDir, abs).replace(/\\/g, "/");
    return [`docs/en/${relFromEn}`, `docs/zh-CN/${relFromEn}`];
  });
  const enSiteDocsDir = join(REPO_ROOT, "docs/site/en");
  const siteDocPairs: [string, string][] = existsSync(enSiteDocsDir)
    ? listMarkdownFiles(enSiteDocsDir).map((abs) => {
        const relFromEn = relative(enSiteDocsDir, abs).replace(/\\/g, "/");
        return [`docs/site/en/${relFromEn}`, `docs/site/zh-CN/${relFromEn}`];
      })
    : [];
  return [...REQUIRED_README_PAIRS, ...docPairs, ...siteDocPairs];
}

describe("documentation i18n parity and link integrity", () => {
  it("keeps exact 1-to-1 file parity between docs/en and docs/zh-CN", () => {
    const enFiles = listMarkdownFiles(join(REPO_ROOT, "docs/en")).map((f) =>
      relative(join(REPO_ROOT, "docs/en"), f).replace(/\\/g, "/"),
    );
    const zhFiles = listMarkdownFiles(join(REPO_ROOT, "docs/zh-CN")).map((f) =>
      relative(join(REPO_ROOT, "docs/zh-CN"), f).replace(/\\/g, "/"),
    );
    expect(zhFiles).toEqual(enFiles);
  });

  it("keeps exact 1-to-1 file parity between docs/site/en and docs/site/zh-CN", () => {
    const enSiteDir = join(REPO_ROOT, "docs/site/en");
    const zhSiteDir = join(REPO_ROOT, "docs/site/zh-CN");
    if (!existsSync(enSiteDir) && !existsSync(zhSiteDir)) return;
    const enFiles = listMarkdownFiles(enSiteDir).map((f) => relative(enSiteDir, f).replace(/\\/g, "/"));
    const zhFiles = listMarkdownFiles(zhSiteDir).map((f) => relative(zhSiteDir, f).replace(/\\/g, "/"));
    expect(zhFiles).toEqual(enFiles);
  });

  it("keeps installation instructions on the unified stable release channel across site locales and launcher guides", () => {
    const guides = ["README.md", "README.zh-CN.md", "scripts/npm/README.md", "scripts/npm/README.zh-CN.md"];
    for (const locale of readdirSync(join(REPO_ROOT, "docs/site"), { withFileTypes: true })) {
      if (locale.isDirectory()) guides.push(`docs/site/${locale.name}/getting-started/quickstart.md`);
    }
    for (const file of guides) {
      const guide = readFileSync(join(REPO_ROOT, file), "utf8");
      expect(guide, file).toContain("npx --yes --ignore-scripts ramulus-ai");
      expect(guide, file).not.toContain("npx --yes --ignore-scripts ramulus-ai@beta");
      expect(guide, file).not.toMatch(
        /(?:beta|bêta|베타|бета|β)[.\s-]*\d|\/releases\/(?:tag|download)\/|\/ramulus-ai\/v\/\d|npm-v\d/iu,
      );
    }
  });

  it("has all required bilingual root, app, package, and support README pairs", () => {
    const missing: string[] = [];
    for (const [enRel, zhRel] of REQUIRED_README_PAIRS) {
      if (!existsSync(join(REPO_ROOT, enRel))) missing.push(enRel);
      if (!existsSync(join(REPO_ROOT, zhRel))) missing.push(zhRel);
    }
    expect(missing).toEqual([]);
  });

  it("includes bidirectional first-line cross-links on every bilingual document pair", () => {
    const violations: string[] = [];
    for (const [enRel, zhRel] of allBilingualPairs()) {
      const enAbs = join(REPO_ROOT, enRel);
      const zhAbs = join(REPO_ROOT, zhRel);
      if (!existsSync(enAbs) || !existsSync(zhAbs)) continue;

      const enLine = firstBodyLine(readFileSync(enAbs, "utf8"));
      const zhLine = firstBodyLine(readFileSync(zhAbs, "utf8"));
      const expectedEnToZh = relative(dirname(enAbs), zhAbs).replace(/\\/g, "/");
      const expectedZhToEn = relative(dirname(zhAbs), enAbs).replace(/\\/g, "/");

      if (!enLine.includes(`(${expectedEnToZh})`)) {
        violations.push(`${enRel}: first body line missing link to (${expectedEnToZh}) -> "${enLine}"`);
      }
      if (!zhLine.includes(`(${expectedZhToEn})`)) {
        violations.push(`${zhRel}: first body line missing link to (${expectedZhToEn}) -> "${zhLine}"`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("contains zero stray Chinese prose in English bilingual docs (outside the [简体中文] switcher link)", () => {
    const violations: string[] = [];
    for (const [enRel] of allBilingualPairs()) {
      const enAbs = join(REPO_ROOT, enRel);
      if (!existsSync(enAbs)) continue;
      const cleaned = stripFencedCodeAndInlineCode(readFileSync(enAbs, "utf8"));
      const lines = cleaned.split("\n");
      lines.forEach((raw, idx) => {
        // Ignore the bidirectional [简体中文](...) switch link and explicit language autonym examples in i18n/documentation guides.
        const withoutSwitch = raw.replace(/\[简体中文\]\([^)]+\)/g, "");
        if (enRel === "docs/en/engineering/i18n.md" || enRel === "docs/en/engineering/documentation.md") return;
        if (HAN_RE.test(withoutSwitch)) {
          violations.push(`${enRel}:${idx + 1}: ${withoutSwitch.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("keeps relative file and heading links valid across AGENTS.md and all bilingual docs", () => {
    const filesToCheck = ["AGENTS.md", ...allBilingualPairs().flat()];
    const headingCache = new Map<string, Set<string>>();
    const broken: string[] = [];

    for (const rel of filesToCheck) {
      const abs = join(REPO_ROOT, rel);
      if (!existsSync(abs)) continue;
      const md = readFileSync(abs, "utf8");
      for (const { target, line } of extractMarkdownLinks(md)) {
        if (/^(?:https?:|mailto:|ramulus:|data:|#)/i.test(target) || target.startsWith("file://")) {
          continue;
        }
        const [rawPath = "", rawHash = ""] = target.split("#", 2);
        const resolvedPath = rawPath ? resolve(dirname(abs), decodeURIComponent(rawPath)) : abs;
        if (!existsSync(resolvedPath)) {
          broken.push(`${rel}:${line} -> broken target "${target}"`);
          continue;
        }
        if (rawHash && statSync(resolvedPath).isFile() && resolvedPath.endsWith(".md")) {
          let slugs = headingCache.get(resolvedPath);
          if (!slugs) {
            slugs = collectHeadingSlugs(readFileSync(resolvedPath, "utf8"));
            headingCache.set(resolvedPath, slugs);
          }
          const decodedHash = decodeURIComponent(rawHash).toLowerCase();
          if (!slugs.has(decodedHash)) {
            broken.push(`${rel}:${line} -> missing anchor "#${rawHash}" in ${relative(REPO_ROOT, resolvedPath)}`);
          }
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it("avoids wrong-locale doc links inside Chinese documents (outside the [English] first-line switcher)", () => {
    const violations: string[] = [];
    const bilingualEnSet = new Set(allBilingualPairs().map(([enRel]) => enRel));

    for (const [enRel, zhRel] of allBilingualPairs()) {
      const zhAbs = join(REPO_ROOT, zhRel);
      if (!existsSync(zhAbs)) continue;
      const md = readFileSync(zhAbs, "utf8");
      const firstSwitch = relative(dirname(zhAbs), join(REPO_ROOT, enRel)).replace(/\\/g, "/");
      for (const { target, line } of extractMarkdownLinks(md)) {
        if (/^(?:https?:|mailto:|ramulus:|data:|#)/i.test(target)) continue;
        const [rawPath = ""] = target.split("#", 2);
        if (!rawPath) continue;
        if (line <= 14 && rawPath === firstSwitch) continue;
        const resolvedRel = relative(REPO_ROOT, resolve(dirname(zhAbs), decodeURIComponent(rawPath))).replace(
          /\\/g,
          "/",
        );
        if (bilingualEnSet.has(resolvedRel)) {
          violations.push(`${zhRel}:${line} links to English "${resolvedRel}" instead of its zh-CN sibling`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
