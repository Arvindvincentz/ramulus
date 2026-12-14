import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Disclosure } from "./Disclosure.tsx";

afterEach(cleanup);

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Approved components that own custom <details> markup with explicit rotating outline <Icon name="chev" />. */
const APPROVED_CUSTOM_DETAILS = new Set([
  "ui/Disclosure.tsx",
  "workbench/Thread.tsx",
  "destinations/history/HistoryPreview.tsx",
  "companion/CompanionTurnDetailView.tsx",
]);

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkSourceFiles(full, out);
      continue;
    }
    if (name.includes(".test.") || name.endsWith(".d.ts")) continue;
    if (name.endsWith(".tsx") || name.endsWith(".css")) out.push(full);
  }
  return out;
}

/** Strips block and single-line comments so explanatory comments never trigger glyph lint failures. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

describe("Disclosure", () => {
  it("renders semantic <details>/<summary> with Ramulus outline chevron and variant classes", () => {
    const { container } = render(
      <Disclosure variant="pill" summary="5 个原生路径" trailing={<span className="tag">5</span>}>
        <p>Body content</p>
      </Disclosure>,
    );
    const details = container.querySelector("details.rm-disc.is-pill");
    expect(details).not.toBeNull();
    expect(details?.hasAttribute("open")).toBe(false);
    const summary = details?.querySelector("summary.rm-disc-sum");
    expect(summary?.textContent).toContain("5 个原生路径");
    expect(summary?.querySelector("svg.rm-disc-chev")).not.toBeNull();
    expect(summary?.querySelector(".rm-disc-trail")?.textContent).toBe("5");
    expect(details?.querySelector(".rm-disc-body")?.textContent).toBe("Body content");
  });

  it("supports open, mono, section, and card variants", () => {
    const { container } = render(
      <Disclosure variant="card" open mono summary="references/api.md" className="custom-cls">
        <pre>spec</pre>
      </Disclosure>,
    );
    const details = container.querySelector("details.rm-disc.is-card.custom-cls");
    expect(details).not.toBeNull();
    expect(details?.hasAttribute("open")).toBe(true);
    expect(details?.querySelector(".rm-disc-label.mono")?.textContent).toBe("references/api.md");
  });
});

describe("Anti-pattern guard: no browser-default black triangles in Workbench UI", () => {
  const files = walkSourceFiles(SRC_ROOT);

  it("keeps global :where(summary) marker suppression and Markdown <details> outline chevron intact", () => {
    const baseCss = readFileSync(join(SRC_ROOT, "styles/base.css"), "utf8");
    expect(baseCss).toMatch(/:where\(summary\)\s*\{[^}]*list-style:\s*none;/);
    expect(baseCss).toContain(":where(summary)::-webkit-details-marker");
    expect(baseCss).toContain(".rm-disc > .rm-disc-sum");

    const richCss = readFileSync(join(SRC_ROOT, "styles/rich.css"), "utf8");
    expect(richCss).toContain(".md details > summary::before");
  });

  it("forbids unstyled raw <details> elements outside <Disclosure> and approved chevron components", () => {
    const violations: string[] = [];
    for (const file of files) {
      if (!file.endsWith(".tsx")) continue;
      const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
      const code = stripComments(readFileSync(file, "utf8"));
      if (!/<details\b/.test(code)) continue;
      if (!APPROVED_CUSTOM_DETAILS.has(rel)) {
        violations.push(`${rel}: use <Disclosure> from ui/Disclosure.tsx instead of raw <details>`);
        continue;
      }
      if (!/name="chev"/.test(code)) {
        violations.push(`${rel}: approved custom <details> must render outline <Icon name="chev" />`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids unstyled native <select> elements missing outline chevron styling", () => {
    const violations: string[] = [];
    for (const file of files) {
      if (!file.endsWith(".tsx")) continue;
      const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
      const code = stripComments(readFileSync(file, "utf8"));
      for (const match of code.matchAll(/<select\b[^>]*>/g)) {
        const tag = match[0];
        const hasStyledClass =
          /className=(?:"[^"]*\b(?:input|voice-select)\b[^"]*"|\{[^}]*\b(?:input|voice-select)\b[^}]*\})/.test(tag);
        if (!hasStyledClass) {
          violations.push(
            `${rel}: raw <select> missing styled className ("input" or "voice-select"): ${tag.slice(0, 80)}`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids filled Unicode triangle disclosure glyphs in UI code and CSS", () => {
    const triangleRe = /[\u25b6\u25b8\u25be\u25bc\u25ba\u25c4\u25b4\u25c2]|\\25[bBcC][468aAeE]/;
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
      const code = stripComments(readFileSync(file, "utf8"));
      if (triangleRe.test(code)) {
        violations.push(`${rel}: contains filled Unicode triangle glyph — use outline <Icon name="chev" /> instead`);
      }
    }
    expect(violations).toEqual([]);
  });
});
