// Design token ratchet audit: prevents regressions in hardcoded border-radius pixels,
// raw hex colors outside palettes.css/base.css, and !important overrides outside base.css.
// Lower these baselines as legacy stylesheets migrate to design tokens in styles/base.css & palettes.css.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC_ROOT = resolve(import.meta.dirname, "..");

const MAX_RAW_RADIUS_PX = 140;
const MAX_RAW_HEX_COLORS = 543;
const MAX_NON_BASE_IMPORTANT = 19;

function collectSourceFiles(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSourceFiles(full, exts));
    else if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out.sort();
}

function collectCssFiles(dir: string): string[] {
  return collectSourceFiles(dir, [".css"]);
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

describe("Design System token ratchet audit", () => {
  const cssFiles = collectCssFiles(SRC_ROOT);

  it("paints one reading tint across each code frame and keeps file previews on the same stage", () => {
    const read = (file: string) => readFileSync(join(SRC_ROOT, file), "utf8");
    const base = read("styles/base.css");
    const rich = read("styles/rich.css");
    const preview = read("workbench/preview/preview.css");
    const thread = read("styles/thread.css");
    expect(base).toMatch(/--code-fill:[^;]*var\(--reading-floor,[^;]*var\(--stage-opacity\)/);
    expect(base).toMatch(/--code-header-fill:[^;]*var\(--stage-tl-curve\)[^;]*transparent/);
    expect(thread).toMatch(/\.prose-a pre:not\(\.rich-code-pre\)\s*\{[^}]*background: var\(--code-fill/);
    expect(rich).toMatch(/\.rich-code\s*\{[^}]*background: var\(--code-fill/);
    expect(rich).toMatch(/\.rich-code-pre\s*\{[^}]*background: transparent/);
    expect(rich).toMatch(/\.composer-editor p\.cm-fence-line\s*\{[^}]*background: var\(--code-fill/);
    expect(rich).toMatch(/\.md \.md-file-ref code\s*\{[^}]*background:[^;]*var\(--stage-inset\)/);
    expect(preview).toMatch(/\.doc-code-frame\s*\{[^}]*background: var\(--code-fill/);
    expect(preview).toMatch(/\.doc-code-frame pre\s*\{[^}]*background: transparent/);
    expect(preview).toMatch(/\.preview-json\s*\{[^}]*background: var\(--stage-panel/);
    expect(preview).toMatch(/\.preview-grid\s*\{[^}]*background: var\(--stage-panel/);
  });

  it("keeps diff line numbers on the same adaptive tint as their code", () => {
    const base = readFileSync(join(SRC_ROOT, "styles/base.css"), "utf8");
    const changes = readFileSync(join(SRC_ROOT, "workbench/changes.css"), "utf8");
    const thread = readFileSync(join(SRC_ROOT, "styles/thread.css"), "utf8");
    expect(base).toMatch(/--stage-inset:[^;]*var\(--stage-tl-curve\)[^;]*transparent/);
    expect(base).toMatch(/--diff-density:[^;]*var\(--reading-floor,[^;]*var\(--stage-tl-curve\)/);
    expect(changes).not.toMatch(/\.(?:change-diff|diff-split-row|diff-ln)\s*\{[^}]*background:/);
    expect(changes).toMatch(/\.diff-ln\s*\{[^}]*align-items: flex-start;[^}]*line-height: 1lh/);
    expect(changes).toMatch(/\.diff-row,\s*\.diff-split-cell\s*\{[^}]*background: var\(--stage-fill\)/);
    for (const tone of ["added", "removed"]) {
      const fill = `background: var(--diff-${tone}-fill);`;
      expect(changes).toContain(`${fill}\n  color: var(--diff-${tone}-text);`);
      expect(thread).toContain(fill);
    }
  });

  it("does not introduce new hardcoded non-zero px border-radius declarations outside styles/base.css", () => {
    let count = 0;
    for (const file of cssFiles) {
      const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
      if (rel === "styles/base.css") continue;
      const clean = stripCssComments(readFileSync(file, "utf8"));
      for (const match of clean.matchAll(/border-radius\s*:\s*([^;{}]+)/g)) {
        const value = (match[1] ?? "").trim();
        if (/\b[1-9]\d*(?:\.\d+)?px\b/.test(value)) count += 1;
      }
    }
    expect(
      count,
      `Hardcoded border-radius px count (${count}) exceeded baseline (${MAX_RAW_RADIUS_PX}). Use --radius-* tokens from styles/base.css.`,
    ).toBeLessThanOrEqual(MAX_RAW_RADIUS_PX);
  });

  it("does not introduce new hardcoded hex colors outside styles/palettes.css and styles/base.css", () => {
    let count = 0;
    for (const file of cssFiles) {
      const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
      if (rel === "styles/palettes.css" || rel === "styles/base.css") continue;
      const clean = stripCssComments(readFileSync(file, "utf8"));
      for (const _ of clean.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
        count += 1;
      }
    }
    expect(
      count,
      `Hardcoded hex color count (${count}) exceeded baseline (${MAX_RAW_HEX_COLORS}). Use palette/surface tokens from styles/palettes.css and styles/base.css.`,
    ).toBeLessThanOrEqual(MAX_RAW_HEX_COLORS);
  });

  it("does not introduce new !important declarations outside styles/base.css", () => {
    let count = 0;
    for (const file of cssFiles) {
      const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
      if (rel === "styles/base.css") continue;
      const clean = stripCssComments(readFileSync(file, "utf8"));
      for (const _ of clean.matchAll(/!important\b/g)) {
        count += 1;
      }
    }
    expect(
      count,
      `!important override count (${count}) exceeded baseline (${MAX_NON_BASE_IMPORTANT}). Resolve cascade specificity cleanly instead of adding !important.`,
    ).toBeLessThanOrEqual(MAX_NON_BASE_IMPORTANT);
  });

  it("keeps overscroll-behavior unconstrained on nested scrollable containers inside vertical pages", () => {
    // Nested cards/strips inside vertical page scrollers (.scroll, .mob-hub-scroll, Plans/Library)
    // must keep default `overscroll-behavior: auto` so Chromium/Electron vertical and diagonal trackpad
    // scrolling always chains to the outer scroller (which already owns overscroll containment).
    const nestedSelectors = [
      ".rich-table-scroll",
      ".rich-code-body",
      ".ctx-doc",
      ".plans-capacity-strip",
      ".lib-agent-strip",
      ".mob-ws-rail",
      ".mob-host-strip",
      ".mob-chips",
    ];
    const violations: string[] = [];
    for (const file of cssFiles) {
      const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
      const clean = stripCssComments(readFileSync(file, "utf8"));
      for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selector = (match[1] ?? "").trim();
        const body = match[2] ?? "";
        if (!/overscroll-behavior(?:-[xy])?\s*:\s*(?:contain|none)\b/i.test(body)) continue;
        for (const target of nestedSelectors) {
          if (selector.includes(target)) {
            violations.push(`${rel}: ${selector}`);
          }
        }
      }
    }
    expect(
      violations,
      `Nested scrollable containers must not set overscroll-behavior(-x/-y): contain|none:\n${violations.join("\n")}`,
    ).toEqual([]);
  });

  it("forbids color-mix(in oklch, ...) to prevent Chromium low-chroma hue-to-pink collapse", () => {
    // Chromium/Electron marks sRGB inputs with OKLCH chroma C < 0.02 as powerless hue `none`
    // while retaining non-zero C, causing `color-mix(in oklch, ...)` on subtle tinted surfaces
    // (--surface, --inset, --sidebar, --border) to paint as H=0° dusty pink across all palettes.
    // Use Cartesian `color-mix(in oklab, ...)` (same perceptual space without polar hue loss) or `in srgb`.
    const sourceFiles = collectSourceFiles(SRC_ROOT, [".css", ".ts", ".tsx"]).filter(
      (file) => !/\.test\.tsx?$/.test(file),
    );
    const violations: string[] = [];
    for (const file of sourceFiles) {
      const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
      const raw = readFileSync(file, "utf8");
      const clean = file.endsWith(".css") ? stripCssComments(raw) : raw;
      if (/color-mix\(\s*in\s+oklch\b/i.test(clean)) {
        violations.push(rel);
      }
    }
    expect(
      violations,
      `Replace color-mix(in oklch, ...) with color-mix(in oklab, ...) in:\n${violations.join("\n")}`,
    ).toEqual([]);
  });
});
