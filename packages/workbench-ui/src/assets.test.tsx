import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import ramulusMarkSvgRaw from "./assets/brand/ramulus-mark.svg?raw";
import { agentLogo, fileIcon, fileIconSources } from "./assets.ts";
import {
  BRAND_MARK_BRANCH_PATH,
  BRAND_MARK_RIM_PATH,
  BRAND_MARK_SQUIRCLE_PATH,
  BRAND_MARK_VIEWBOX,
  PALETTE_BRAND_MARK_COLORS,
} from "./brand-mark.ts";
import { BrandMark, ExecLogo, FileIcon } from "./icons.tsx";
import { PALETTES } from "./state/ui-store.ts";

const palettesCssRaw = readFileSync(resolve(import.meta.dirname, "styles/palettes.css"), "utf8");
const baseCssRaw = readFileSync(resolve(import.meta.dirname, "styles/base.css"), "utf8");

const agentSvgRaw = import.meta.glob<string>("./assets/agents/*.svg", {
  query: "?raw",
  eager: true,
  import: "default",
});

const fileSvgRaw = import.meta.glob<string>("./assets/file-icons/*.svg", {
  query: "?raw",
  eager: true,
  import: "default",
});

const ACTIVE_EXECUTORS = [
  "ramulus",
  "codex",
  "claude",
  "opencode",
  "gemini",
  "pi",
  "copilot",
  "kiro",
  "kimi",
  "codebuddy",
  "hermes",
  "cline",
  "grok",
  "qoder",
  "goose",
  "omp",
  "deepseek-harness",
  "kilo",
  "factory-droid",
  "minimax-code",
  "devin",
  "agy",
] as const;

afterEach(cleanup);

describe("agent logo assets and resolution", () => {
  it("resolves every built-in and external executor adapter without falling back", () => {
    for (const id of ACTIVE_EXECUTORS) {
      const logo = agentLogo(id);
      expect(logo, `missing logo for ${id}`).not.toBeNull();
      expect(logo?.src).toMatch(/\.svg$|data:image\/svg\+xml/);
    }
  });

  it("keeps every bundled agent SVG valid and aligned with its mono flag", () => {
    const entries = Object.entries(agentSvgRaw);
    expect(entries.length).toBeGreaterThanOrEqual(46);
    for (const [path, raw] of entries) {
      const slug =
        path
          .split("/")
          .pop()
          ?.replace(/\.svg$/, "") ?? "";
      expect(raw, `${path} missing xmlns`).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(raw, `${path} missing viewBox`).toContain("viewBox=");
      expect(raw, `${path} should avoid costly SVG blur filters`).not.toContain("<feGaussianBlur");
      const rootTag = raw.match(/<svg\b[^>]*>/)?.[0] ?? "";
      expect(rootTag, `${path} should not pin width/height on root <svg>`).not.toMatch(/\b(?:width|height)=/);
      const logo = agentLogo(slug);
      expect(logo, `unmapped bundled SVG ${slug}`).not.toBeNull();
      expect(Boolean(logo?.mono), `mono mismatch for ${slug}`).toBe(raw.includes("currentColor"));
    }
  });

  it("resolves aliases, case variations, and remote host-prefixed executor IDs", () => {
    expect(agentLogo("studio-mac~ramulus")).toMatchObject({ ramulus: true });
    expect(agentLogo("studio-mac~agy")).toEqual(agentLogo("antigravity"));
    expect(agentLogo("studio-mac~deepseek-harness")).toEqual(agentLogo("deepseek"));
    expect(agentLogo("studio-mac~copilot")).toMatchObject({ mono: true });
    expect(agentLogo("GitHub-Copilot")).toEqual(agentLogo("copilot"));
    expect(agentLogo("Grok-Build")).toEqual(agentLogo("grok"));
    expect(agentLogo("Cursor-Agent")).toEqual(agentLogo("grok"));
    expect(agentLogo("cursor")).toEqual(agentLogo("grok"));
    expect(agentLogo("oh-my-pi")).toEqual(agentLogo("omp"));
    expect(agentLogo("pi")?.mono).toBeUndefined();
    expect(agentLogo("studio-mac~pi")).toEqual(agentLogo("pi"));
    expect(agentLogo("pi-acp")).toEqual(agentLogo("pi"));
    expect(agentLogo("pi-agent")).toEqual(agentLogo("pi"));
    expect(agentLogo("pi-coding-agent")).toEqual(agentLogo("pi"));
    expect(agentLogo("claude-code")).toEqual(agentLogo("claude"));
    expect(agentLogo("gemini-cli")).toEqual(agentLogo("gemini"));
    expect(agentLogo("host~%E0%A4%A")).toBeNull();
    expect(agentLogo("unknown-custom-agent")).toBeNull();
  });

  it("renders ExecLogo with ramulus, mono, color, and fallback classes accurately", () => {
    const ramulus = render(<ExecLogo executor="remote-host~ramulus" />);
    const mark = ramulus.container.querySelector(".logo.ramulus svg.brand-mark");
    expect(mark).toBeTruthy();
    expect(mark?.querySelector(".brand-mark-bg")?.getAttribute("fill")).toContain("--brand-mark-bg");
    expect(mark?.querySelector(".brand-mark-fg")?.getAttribute("fill")).toContain("--brand-mark-fg");
    cleanup();

    const copilot = render(<ExecLogo executor="copilot" />);
    expect(copilot.container.querySelector(".logo.ext.mono img")).toBeTruthy();
    cleanup();

    const agy = render(<ExecLogo executor="agy" />);
    const agySpan = agy.container.querySelector(".logo.ext");
    expect(agySpan).toBeTruthy();
    expect(agySpan?.classList.contains("mono")).toBe(false);
    expect(agySpan?.querySelector("img")).toBeTruthy();
    cleanup();

    const pi = render(<ExecLogo executor="pi" />);
    const piSpan = pi.container.querySelector(".logo.ext");
    expect(piSpan).toBeTruthy();
    expect(piSpan?.classList.contains("mono")).toBe(false);
    expect(piSpan?.querySelector("img")).toBeTruthy();
    cleanup();

    const unknown = render(<ExecLogo executor="nonexistent-agent" />);
    expect(unknown.container.querySelector(".logo.ext.mono svg.i")).toBeTruthy();
  });
});

describe("file icon assets and light/dark variants", () => {
  it("bundles valid SVGs for every file icon", () => {
    const entries = Object.entries(fileSvgRaw);
    expect(entries.length).toBeGreaterThanOrEqual(48);
    for (const [path, raw] of entries) {
      expect(raw, `${path} missing xmlns`).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(raw, `${path} missing viewBox`).toContain("viewBox=");
    }
  });

  it("supplies light/dark pairs for pnpm and toml and resolves extended file types", () => {
    const iconUrl = (id: string) => new URL(`./assets/file-icons/${id}.svg`, import.meta.url).href;
    const pnpm = fileIconSources("pnpm-lock.yaml");
    expect(pnpm.dark).toBe(iconUrl("pnpm"));
    expect(pnpm.light).toBe(iconUrl("pnpm_light"));
    expect(pnpm.dark).not.toBe(pnpm.light);

    const toml = fileIconSources("Cargo.toml");
    expect(toml.dark).toBe(iconUrl("toml"));
    expect(toml.light).toBe(iconUrl("toml_light"));
    expect(toml.dark).not.toBe(toml.light);

    expect(fileIcon("types/index.d.ts")).toBe(iconUrl("typescript-def"));
    expect(fileIcon("go.mod")).toBe(iconUrl("go-mod"));
    expect(fileIcon("skills/demo/SKILL.md")).toBe(iconUrl("robot"));
    expect(fileIcon("module.wasm")).toBe(iconUrl("webassembly"));
    expect(fileIcon("deploy.ps1")).toBe(iconUrl("powershell"));
    expect(fileIcon(".env.local")).toBe(iconUrl("settings"));
    expect(fileIcon("go")).toBe(iconUrl("file"));
  });

  it("renders dual .dk/.lt images in FileIcon only when a light variant exists", () => {
    const pnpm = render(<FileIcon name="pnpm-workspace.yaml" />);
    expect(pnpm.container.querySelector("img.dk")).toBeTruthy();
    expect(pnpm.container.querySelector("img.lt")).toBeTruthy();
    cleanup();

    const ts = render(<FileIcon name="index.ts" />);
    expect(ts.container.querySelectorAll("img").length).toBe(1);
    expect(ts.container.querySelector("img.lt")).toBeNull();
  });
});

describe("theme-adaptive BrandMark geometry and palette tokens", () => {
  it("matches ramulus-mark.svg geometry and renders CSS token fills", () => {
    expect(ramulusMarkSvgRaw).toContain(`viewBox="${BRAND_MARK_VIEWBOX}"`);
    expect(ramulusMarkSvgRaw).toContain(`d="${BRAND_MARK_SQUIRCLE_PATH}"`);
    expect(ramulusMarkSvgRaw).toContain(`d="${BRAND_MARK_RIM_PATH}"`);
    expect(ramulusMarkSvgRaw).toContain(`d="${BRAND_MARK_BRANCH_PATH}"`);

    const view = render(<BrandMark size={24} className="pair-mark" />);
    const svg = view.container.querySelector("svg.brand-mark.pair-mark");
    expect(svg?.getAttribute("width")).toBe("24");
    expect(svg?.getAttribute("height")).toBe("24");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
  });

  it("keeps PALETTE_BRAND_MARK_COLORS aligned with palettes.css for all 6 palettes in light and dark", () => {
    for (const theme of PALETTES) {
      for (const appearance of ["light", "dark"] as const) {
        const header = `:root[data-theme="${theme}"][data-appearance="${appearance}"]`;
        const start = palettesCssRaw.indexOf(header);
        expect(start, `missing palette block ${header}`).toBeGreaterThanOrEqual(0);
        const end = palettesCssRaw.indexOf("}", start);
        const block = palettesCssRaw.slice(start, end);
        const readVar = (name: string) => block.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1]?.trim();
        expect(PALETTE_BRAND_MARK_COLORS[theme][appearance]).toEqual({
          bg: readVar("--brand-accent"),
          fg: readVar(appearance === "light" ? "--surface" : "--button-text"),
        });
      }
    }
  });

  it("enables persistent link underlines for monochrome neutral and achromatic custom accent themes via zero-specificity anchor rules", () => {
    expect(baseCssRaw).toContain(':root[data-theme][data-accent-custom="true"]');
    expect(baseCssRaw).toContain(':root[data-theme="neutral"]:not([data-accent-custom="true"])');
    expect(baseCssRaw).toContain(':root[data-accent-mono="true"]');
    expect(baseCssRaw).toContain("--link-decoration-line: underline;");
    expect(baseCssRaw).toContain(":where(a) {");
    expect(baseCssRaw).toContain("text-decoration-line: var(--link-decoration-line);");
  });
});
