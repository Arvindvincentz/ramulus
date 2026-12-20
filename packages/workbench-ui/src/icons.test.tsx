import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentState } from "@ramulus/core";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ICON_PATHS, type IconName } from "./icon-paths.ts";
import { FileIcon, Glyph, Icon, SafeFavicon } from "./icons.tsx";
import { InlineTokenIcon } from "./workbench/inline-token-icons.tsx";

afterEach(cleanup);

const ALL_ICONS = Object.keys(ICON_PATHS) as IconName[];

const DUOTONE_ICONS: IconName[] = [
  "companion",
  "panels",
  "design",
  "history",
  "goal",
  "calendarClock",
  "spec",
  "wiki",
  "context",
  "puzzle",
  "panelL",
  "panelR",
  "splitR",
  "splitD",
  "file",
  "commit",
  "tree",
  "search",
  "trash",
  "copy",
  "lock",
  "unlock",
  "checks",
  "shield",
  "spark",
  "sparkles",
  "gear",
  "sun",
  "moon",
  "sunMoon",
  "palette",
  "play",
  "pause",
  "stop",
  "at",
  "image",
];

const AGENT_STATES: AgentState[] = [
  "running",
  "idle",
  "unknown",
  "pending",
  "waiting",
  "interrupted",
  "paused",
  "failed",
  "done",
];

describe("Icon system & semantic anatomy", () => {
  it("renders every icon name with data-ic, aria-hidden, and valid SVG geometry", () => {
    for (const name of ALL_ICONS) {
      const { container, unmount } = render(<Icon name={name} cls="sm" />);
      const svg = container.querySelector("svg.i.sm");
      expect(svg, `missing svg for ${name}`).not.toBeNull();
      expect(svg?.getAttribute("data-ic")).toBe(name);
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
      expect(svg?.getAttribute("viewBox")).toBe("0 0 24 24");
      expect(svg?.querySelectorAll("path, rect, circle, g").length, `empty svg for ${name}`).toBeGreaterThan(0);
      unmount();
    }
  });

  it("keeps shared icons block-level so inline SVG baselines cannot move neighboring content", () => {
    const baseCss = readFileSync(resolve(import.meta.dirname, "styles/base.css"), "utf8");
    expect(baseCss).toMatch(/\.i\s*\{\s*display:\s*block;/);
  });

  it("provides duotone wash chambers on rail, chrome, and inspector icons", () => {
    for (const name of DUOTONE_ICONS) {
      const { container, unmount } = render(<Icon name={name} />);
      expect(container.querySelector(".ic-wash"), `missing .ic-wash on ${name}`).not.toBeNull();
      unmount();
    }
  });

  it("exposes semantic articulating parts for interactive micro-motion", () => {
    const cases: [IconName, string][] = [
      ["companion", ".ic-eyes"],
      ["plus", ".ic-plus"],
      ["x", ".ic-close"],
      ["reload", ".ic-sweep-cw"],
      ["reset", ".ic-sweep-ccw"],
      ["gear", ".ic-gear"],
      ["trash", ".ic-lid"],
      ["copy", ".ic-front"],
      ["copy", ".ic-back"],
      ["edit", ".ic-nib"],
      ["lock", ".ic-shackle"],
      ["goal", ".ic-dart"],
      ["up", ".ic-nudge-up"],
      ["back", ".ic-nudge-left"],
      ["fwd", ".ic-nudge-right"],
      ["externalLink", ".ic-nudge-diag"],
      ["more", ".ic-dot-2"],
      ["sliders", ".ic-knob-2"],
      ["check", ".ic-check"],
      ["play", ".ic-play"],
      ["pause", ".ic-pause-l"],
      ["pause", ".ic-pause-r"],
      ["stop", ".ic-stop"],
    ];
    for (const [name, selector] of cases) {
      const { container, unmount } = render(<Icon name={name} />);
      expect(container.querySelector(selector), `missing ${selector} on ${name}`).not.toBeNull();
      unmount();
    }
  });

  it("renders play, pause, and stop as clean solid transport glyphs without extra stroked outlines", () => {
    for (const name of ["play", "pause", "stop"] as const) {
      const { container, unmount } = render(<Icon name={name} cls="xs" />);
      const shapes = [...container.querySelectorAll("path, rect")];
      expect(shapes.length, `expected solid shapes for ${name}`).toBeGreaterThan(0);
      for (const el of shapes) {
        expect(el.classList.contains("ic-wash"), `unexpected stroked outline inside ${name}`).toBe(true);
      }
      unmount();
    }
  });

  it("renders all 9 agent status glyphs with accessible metadata and check draw-in hook", () => {
    for (const state of AGENT_STATES) {
      const { container, unmount } = render(<Glyph state={state} label={`State: ${state}`} />);
      const root = container.querySelector(`.st[data-s="${state}"]`);
      expect(root, `missing glyph for ${state}`).not.toBeNull();
      expect(root?.getAttribute("role")).toBe("img");
      expect(root?.getAttribute("aria-label")).toBe(`State: ${state}`);
      if (state === "done") {
        expect(root?.querySelector("path.ink.chk")).not.toBeNull();
      }
      if (state === "running") {
        expect(root?.querySelectorAll("svg > circle.arc")).toHaveLength(2);
        expect(root?.querySelector('span.arc-tail[aria-hidden="true"] > svg')).not.toBeNull();
      } else {
        expect(root?.querySelector(".arc-tail")).toBeNull();
      }
      unmount();
    }
  });

  it("keeps panelL and panelR wash fills flush to the outer frame and symmetric across toggle-left and toggle-right", () => {
    const left = render(<Icon name="panelL" cls="sm" />);
    const leftWash = left.container.querySelector("path.ic-wash.ic-pane-l-wash");
    const leftDivider = left.container.querySelector("path.ic-pane-l");
    expect(leftWash).not.toBeNull();
    expect(leftWash?.classList.contains("ic-pane-l")).toBe(false);
    expect(leftDivider).not.toBeNull();
    left.unmount();

    const right = render(<Icon name="panelR" cls="sm" />);
    const rightWash = right.container.querySelector("path.ic-wash.ic-pane-r-wash");
    const rightDivider = right.container.querySelector("path.ic-pane-r");
    expect(rightWash).not.toBeNull();
    expect(rightWash?.classList.contains("ic-pane-r")).toBe(false);
    expect(rightDivider).not.toBeNull();
    right.unmount();

    const shellCss = readFileSync(resolve(import.meta.dirname, "styles/shell.css"), "utf8");
    const controlsCss = readFileSync(resolve(import.meta.dirname, "styles/controls.css"), "utf8");
    expect(shellCss).toContain(
      '.tb-cluster > .ibtn[aria-pressed="true"]:not([data-act="toggle-left"], [data-act="toggle-right"])',
    );
    expect(controlsCss).toContain(
      '.ibtn[aria-pressed="true"]:not([data-act="toggle-left"], [data-act="toggle-right"])::before',
    );
    expect(controlsCss).toMatch(
      /:is\(\.hd-row,\s*\.topbar\)\s+\.ibtn:is\(\[data-act="toggle-left"\],\s*\[data-act="toggle-right"\]\)\[aria-pressed\]\s*\{[^}]*box-shadow:\s*none;/,
    );
    expect(controlsCss).toContain(".i .ic-pane-l-wash {\n  transform-origin: 0% 50%;\n}");
    expect(controlsCss).toContain(".i .ic-pane-r-wash {\n  transform-origin: 100% 50%;\n}");
  });

  it("SafeFavicon falls back to an outline icon on image error and auto-recovers when src changes", () => {
    const { container, rerender } = render(<SafeFavicon src="https://broken.example/favicon.ico" size={14} />);
    const img1 = container.querySelector("img");
    expect(img1).not.toBeNull();
    fireEvent.error(img1!);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('svg[data-ic="globe"]')).not.toBeNull();

    // Updating src to a new URL clears the URL-keyed failure latch automatically.
    rerender(<SafeFavicon src="https://working.example/favicon.ico" size={14} />);
    const img2 = container.querySelector("img");
    expect(img2?.getAttribute("src")).toBe("https://working.example/favicon.ico");
  });

  it("preserves circle stroke attributes on InlineTokenIcon and tags FileIcon assets for universal dark/light switching", () => {
    for (const kind of ["goal", "question", "plan"] as const) {
      const { container, unmount } = render(<InlineTokenIcon kind={kind} />);
      const strokedCircle = container.querySelector("circle[stroke='currentColor']");
      expect(strokedCircle, `missing stroked circle on InlineTokenIcon(${kind})`).not.toBeNull();
      expect(strokedCircle?.getAttribute("stroke-width")).toBeTruthy();
      unmount();
    }

    const { container: tomlBox, unmount: unmountToml } = render(<FileIcon name="Cargo.toml" />);
    expect(tomlBox.querySelector("img.rm-ficon.dk")).not.toBeNull();
    expect(tomlBox.querySelector("img.rm-ficon.lt")).not.toBeNull();
    unmountToml();

    for (const name of [
      "copyPath",
      "copyFullPath",
      "copyContext",
      "copyId",
      "duplicate",
      "paste",
      "quote",
      "annotate",
      "fork",
      "newChat",
      "revealFolder",
      "redo",
      "rotateCcw",
      "closeOthers",
      "formatCode",
      "minifyCode",
      "zoom",
    ] as const) {
      const { container, unmount } = render(<Icon name={name} cls="sm" />);
      expect(container.querySelector(`svg[data-ic="${name}"]`), `missing icon ${name}`).not.toBeNull();
      unmount();
    }
  });
});
