import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { computeSeats, resolveFormTier } from "../shell/context.ts";
import { resolveCornerClearance, resolveFormFactor } from "../shell/environment.ts";
import { createGroup, fitStage, splitWith } from "../state/layout.ts";
import { BOOT_PALETTES, generateWorkbenchBootScript, PALETTE_CHROME_COLORS } from "../theme-chrome.ts";
import { Workbench } from "../Workbench.tsx";

const SRC_ROOT = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(SRC_ROOT, "../../..");

afterEach(cleanup);

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

/**
 * Permanent regression & anti-drift guardrail for Landscape Tablet H5/PWA (`1180×820`, `1024×640`, `860×640`)
 * and Portrait Tablet (`820×1180`). Ensures bottom-left AvatarMenu compactness, lazy-CSS isolation,
 * coarse-pointer touch ergonomics, safe-area hygiene, PWA boot chrome, and verification docs never regress.
 */
describe("Landscape & Portrait Tablet H5/PWA contract audit", () => {
  const baseCss = readFileSync(resolve(SRC_ROOT, "styles/base.css"), "utf8");
  const shellCss = readFileSync(resolve(SRC_ROOT, "styles/shell.css"), "utf8");
  const touchCss = readFileSync(resolve(SRC_ROOT, "styles/touch.css"), "utf8");
  const settingsCss = readFileSync(resolve(SRC_ROOT, "styles/settings.css"), "utf8");
  const overlaysTsx = readFileSync(resolve(SRC_ROOT, "ui/overlays.tsx"), "utf8");
  const envTs = readFileSync(resolve(SRC_ROOT, "shell/environment.ts"), "utf8");

  it("maps canonical landscape & portrait tablet viewports monotonically and resists soft-keyboard tier flips", () => {
    // Representative tablet matrix (CSS px)
    const matrix = [
      { name: "iPad Air landscape PWA", w: 1180, h: 820, tier: "wide" },
      { name: "iPad classic landscape PWA", w: 1024, h: 768, tier: "medium-dock" },
      { name: "Android landscape tablet H5", w: 1024, h: 640, tier: "medium-dock" },
      { name: "Compact landscape tablet H5", w: 860, h: 640, tier: "medium-dock" },
      { name: "Portrait tablet", w: 820, h: 1180, tier: "medium-sheet" },
    ] as const;

    for (const vp of matrix) {
      expect(resolveFormTier(vp.w, vp.h), vp.name).toBe(vp.tier);
      const seats = computeSeats(vp.w, vp.h, { sbw: 288, rbw: 308, left: true, right: false, railVisible: false });
      expect(seats.tier, vp.name).toBe(vp.tier);
      expect(seats.compact, vp.name).toBe(false);
    }

    // Soft keyboard shrinking landscape H5 height below 500px must NOT flip tablet into mobile tier
    expect(resolveFormTier(1024, 380, "medium-dock", { keyboardOpen: true, stableHeight: 640 })).toBe("medium-dock");
    expect(resolveFormTier(860, 340, "medium-dock", { keyboardOpen: true, stableHeight: 640 })).toBe("medium-dock");
    expect(resolveFormTier(1180, 440, "wide", { keyboardOpen: true, stableHeight: 820 })).toBe("wide");
  });

  it("scopes the WebKit 16px focus-zoom floor strictly to iOS/iPadOS and keeps composer/tray proportions balanced", () => {
    const mobileCss = readFileSync(resolve(SRC_ROOT, "styles/mobile.css"), "utf8");
    const specCss = readFileSync(resolve(SRC_ROOT, "destinations/spec/spec.css"), "utf8");
    const libraryCss = readFileSync(resolve(SRC_ROOT, "destinations/library.css"), "utf8");
    const previewCss = readFileSync(resolve(SRC_ROOT, "workbench/preview/preview.css"), "utf8");

    // Base stylesheet defines --ios-input-min: 0px and must never inflate coarse-pointer inputs to 16px/zoom.
    expect(baseCss).toContain("--ios-input-min: 0px;");
    expect(baseCss).not.toContain("16px / min(1, var(--css-zoom, 1))");

    // WebKit focus-zoom guard is scoped exclusively to iOS/iPadOS, never generic [data-pointer="coarse"].
    const iosBlock = /^:root:is\(\[data-os="ios"\], \[data-os="ipados"\]\) \{[\s\S]*?^\}/m.exec(mobileCss)?.[0] ?? "";
    expect(iosBlock).toContain("--ios-input-min: calc(16px / min(1, var(--css-zoom, 1)));");
    expect(iosBlock).toContain("font-size: max(var(--text-body), var(--ios-input-min));");
    expect(iosBlock).toContain("font-size: var(--text-body);");
    expect(iosBlock).toContain("font-size: var(--text-control);");
    expect(iosBlock).toContain("font-size: var(--text-caption);");
    expect(mobileCss).not.toMatch(/\[data-pointer="coarse"\][^{]*\{[^}]*16px \/ min/);

    // Tablet search & draft inputs consume the WebKit-only token without overriding Android/coarse display zoom.
    const tablet = /^:root\[data-form-factor="tablet"\] \{[\s\S]*?^\}/m.exec(mobileCss)?.[0] ?? "";
    const search = /\.sb-filter, \.mv-search\) input\s*\{[^}]*\}/.exec(tablet)?.[0];
    const draft = /\.composer :is\(textarea, \.composer-editor\)\s*\{[^}]*\}/.exec(tablet)?.[0];
    expect(search).toContain("font-size: max(var(--text-nav), var(--ios-input-min, 0px))");
    expect(draft).toContain("font-size: max(var(--text-body), var(--ios-input-min, 0px))");

    // Secondary surfaces also defer to --ios-input-min rather than forcing hardcoded 16px floors.
    expect(mobileCss).not.toMatch(/font-size:\s*max\(16px,/);
    expect(specCss).not.toMatch(/font-size:\s*max\(16px,/);
    expect(libraryCss).not.toMatch(/font-size:\s*max\(16px,/);
    expect(previewCss).not.toMatch(/font-size:\s*max\(16px,/);

    // Portrait tablet New Agent preserves the calm 600px measure, poised 2-line editor, and slim attached tray.
    expect(mobileCss).not.toContain("clamp(600px, 100cqi - 96px, 704px)");
    expect(mobileCss).not.toContain("min(3lh, var(--composer-editor-limit, 3lh))");
    expect(mobileCss).not.toMatch(/\.new-composer-tray[^{]*\{[^}]*height:\s*44px/);
    expect(touchCss).toContain(
      ".new-composer-tray :is(.new-orch-chip, .new-orch-aux, .new-target-wt, .new-target-history)",
    );
  });

  it("keeps coarse-pointer visual controls proportional via ::after hit pads and preserves absolute overlay pins", () => {
    const threadCss = readFileSync(resolve(SRC_ROOT, "styles/thread.css"), "utf8");
    const sidebarCss = readFileSync(resolve(SRC_ROOT, "styles/sidebar.css"), "utf8");
    const browserCss = readFileSync(resolve(SRC_ROOT, "workbench/browser/browser.css"), "utf8");
    const libraryCss = readFileSync(resolve(SRC_ROOT, "destinations/library.css"), "utf8");

    // Base coarse primitives keep refined visual sizes with explicit .ibtn.xs override and ::after >=44px hit pads.
    expect(baseCss).toMatch(/\.ibtn\.xs\s*\{\s*min-width:\s*26px;\s*min-height:\s*26px;/);
    expect(baseCss).toMatch(/\.seg button\s*\{\s*min-height:\s*30px;/);
    expect(baseCss).toContain(".seg button::after");
    expect(baseCss).toContain(".btn::after");

    // Queue Dock action buttons override base .ibtn min-size and hide mouse drag grip under both coarse selectors.
    expect(threadCss).toMatch(/\.q-acts \.ibtn\s*\{[^}]*min-width:\s*28px;\s*min-height:\s*28px;/);
    expect(threadCss.match(/\.q-grip\s*\{\s*display:\s*none;\s*\}/g)?.length ?? 0).toBeGreaterThanOrEqual(2);

    // Sidebar section & row icons stay compact under both @media (pointer: coarse) and :root[data-pointer="coarse"].
    expect(sidebarCss).toContain(':root[data-pointer="coarse"]');
    expect(sidebarCss.match(/\.sb \.sbb\[data-tree\] \.sh \.ibtn\s*\{[^}]*min-width:\s*26px;/g)?.length).toBe(2);
    expect(
      sidebarCss.match(/\.sbb\[data-tree\] \.row \.hov :is\(\.ibtn, \.ic\)\s*\{[^}]*min-width:\s*26px;/g)?.length,
    ).toBe(2);

    // Overlay dismiss / annotation pins must NEVER override position: absolute with position: relative.
    expect(touchCss).not.toMatch(/\.wbb-tile-dismiss\s*\{[^}]*position:\s*relative/);
    expect(touchCss).not.toMatch(/\.comp-annot-pin\s*\{[^}]*position:\s*relative/);
    expect(browserCss).not.toMatch(/\.wbb-ann-pin\s*\{[^}]*position:\s*relative/);
    expect(touchCss.match(/\.wbb-tile-dismiss\s*\{[^}]*position:\s*absolute/g)?.length).toBe(2);

    // Inactive keep-alive browser tabs must suppress descendant visibility/pointer-events so coarse hover-reveal controls never bleed through.
    expect(shellCss).toMatch(
      /\.pane-body > \[data-tab-panel\^="browser:"\]\[data-inactive="true"\]\s*\{[^}]*opacity:\s*0;/,
    );
    expect(touchCss).toContain('.pane-body > [data-tab-panel^="browser:"][data-inactive="true"] *');

    // Browser toolbar, Settings push header, and Library toolbar share balanced 34–36px visual heights.
    expect(browserCss.match(/\.wbb-omnibox\s*\{\s*height:\s*36px;\s*min-height:\s*36px;/g)?.length).toBe(2);
    expect(
      settingsCss.match(
        /\.set-veil\[data-seat="push"\] \.set-tabs button,\s*\.set-veil\[data-seat="push"\] \.set-grp-pick\s*\{[^}]*height:\s*34px;/g,
      )?.length,
    ).toBe(2);
    expect(libraryCss.match(/\.lib-seg-btn,\s*\.seg\.lib-seg > \.lib-seg-btn\s*\{[^}]*height:\s*30px;/g)?.length).toBe(
      2,
    );
  });

  it("keeps the picker compact and aligns a single row of non-wrapping stop labels with the slider", () => {
    const threadCss = readFileSync(resolve(SRC_ROOT, "styles/thread.css"), "utf8");
    const effortCss = readFileSync(resolve(SRC_ROOT, "styles/effort-tiers.css"), "utf8");
    const stops = /^\.effort-stops\s*\{[^}]*\}/m.exec(effortCss)?.[0];
    const stop = /^\.effort-stop\s*\{[^}]*\}/m.exec(effortCss)?.[0];
    const stopLbl = /^\.effort-stop-lbl\s*\{[^}]*\}/m.exec(effortCss)?.[0];
    expect(threadCss).toContain("calc(28 * var(--effort-label-size) + 24px)");
    expect(stops).toContain("display: none");
    expect(effortCss).toContain("@container effort (min-width: 26em)");
    expect(stop).toContain("min-height: var(--effort-stop-height, var(--effort-target))");
    expect(stop).not.toMatch(/position:\s*absolute|translateX|\bleft:/);
    expect(stopLbl).toContain("white-space: nowrap;");
    expect(stopLbl).toContain("text-overflow: ellipsis;");
    expect(effortCss).toContain("grid-template-columns: repeat(var(--effort-count), var(--effort-cell))");
  });

  it("keeps .pstep/.display-zoom out of lazy settings.css and preserves tight landscape AvatarMenu & footer wrap CSS", () => {
    // Shared stepper styles must live in eager base.css so AvatarMenu never shifts layout after Settings preloads
    expect(baseCss).toContain(".pstep {");
    expect(baseCss).toContain(".display-zoom .nstep-v {");
    expect(settingsCss).not.toMatch(/^\.pstep\s*\{/m);
    expect(settingsCss).not.toMatch(/^\.display-zoom\s*\{/m);

    // Compact landscape H5 vertical rhythm and non-truncating English footer wrap
    expect(baseCss).toContain(':root[data-vh-band="tight"] .pop.avatar-menu');
    expect(baseCss).toContain("@media (max-height: 660px)");
    const footBlock = /\.avatar-foot\s*\{[^}]*\}/.exec(baseCss)?.[0] ?? "";
    expect(footBlock).toContain("flex-wrap: wrap;");
    expect(baseCss).toContain(".avatar-web-acts {");
  });

  it("blends tablet theme-color across the entire header without covering controls or the immersive viewer", () => {
    const tablet = /^:root\[data-form-factor="tablet"\]:not\(\[data-runtime="electron"\]\) \{[\s\S]*?^\}/m.exec(
      shellCss,
    )?.[0];
    expect(tablet).toMatch(/--tablet-status-fade:\s*linear-gradient\(\s*to bottom,\s*var\(--sidebar\)/);
    expect(tablet).toContain('.app:not([data-computer-immersive="true"])::after');
    expect(tablet).toContain("grid-area: 1 / 1 / 2 / -1");
    expect(tablet).toContain("pointer-events: none");
    expect(tablet).toContain("background: var(--tablet-status-fade)");
    expect(tablet).toMatch(/\.drawer-scrim\s*\{[^}]*var\(--tablet-status-fade\)[^}]*var\(--overlay-backdrop\)/);
  });

  it("enforces tablet safe-area corner clearance, zero double --sal padding, and coarse-pointer header/dock targets", () => {
    // .sb-dock and .rail must clear physical rounded tablet corners via --sab-eff / --corner-bl-x
    const dockBlock = /\.sb-dock\s*\{[^}]*\}/.exec(shellCss)?.[0] ?? "";
    expect(dockBlock).toContain("var(--sab-eff)");
    expect(dockBlock).toContain("var(--corner-bl-x)");
    expect(shellCss).toContain("padding: 4px 0 calc(12px + var(--sab-eff)) var(--sal);");

    // Column 1 already owns var(--sal); docked .sb and .stage must never double-pad --sal when rail=off
    expect(shellCss).not.toMatch(
      /\.app\[data-rail="off"\]\[data-left-seat="dock"\]\s+\.sb:not\(\[data-peek\]\)\s*\{\s*padding-left:\s*var\(--sal\);/,
    );
    expect(shellCss).not.toMatch(
      /\.app\[data-left-seat="dock"\]\[data-rail="off"\]\s+\.sb\[data-dock-exiting="true"\]\s*\{\s*padding-left:\s*var\(--sal\);/,
    );
    expect(shellCss).not.toMatch(
      /\[data-has-sidebar="false"\]\s*\)\s*\.stage\s*\{\s*padding-left:\s*calc\(10px \+ var\(--sal\)\);/,
    );

    // Coarse-pointer targets for rail=off header buttons, destination switcher, and non-overlapping dock avatar
    expect(touchCss).toContain('.app[data-rail="off"] .hd-row .ibtn');
    expect(touchCss).toContain(".dest-switcher::after");
    expect(touchCss).toContain(".avatar:not(.is-dock)::after");
    expect(shellCss).toContain("@media (pointer: coarse)");
    expect(shellCss).toContain(".avatar.is-dock .i");
  });

  it("preserves overlay re-anchoring, toggle-on-reclick, visualViewport clamping, and tablet PWA detection/boot chrome", () => {
    expect(overlaysTsx).toContain("ramulus:reanchor");
    expect(overlaysTsx).toContain("resolveAnchor?:");
    expect(overlaysTsx).toContain("toggle?: boolean");
    expect(overlaysTsx).toContain("vv.offsetTop");
    expect(overlaysTsx).toContain('vv?.addEventListener("scroll"');

    // Wide Android Desktop-site tablet + PWA standalone display modes + corner clearance
    expect(envTs).toContain("(display-mode: minimal-ui)");
    expect(envTs).toContain("(display-mode: window-controls-overlay)");
    expect(resolveFormFactor("wide", "web", "linux", "coarse", false)).toBe("tablet");
    for (const os of ["ipados", "android", "linux"] as const) {
      const clearance = resolveCornerClearance({
        cornerFit: "auto",
        tier: "wide",
        runtime: "pwa-standalone",
        os,
        primaryPointer: "coarse",
        fullscreen: false,
        insets: { top: 0, right: 0, bottom: 0, left: 0 },
        viewport: { w: 1180, h: 820 },
        nativeCorners: null,
      });
      expect(clearance.bottomFloor, `${os} tablet PWA bottomFloor`).toBeGreaterThan(0);
      expect(clearance.bottomLeftX, `${os} tablet PWA bottomLeftX`).toBeGreaterThan(0);
    }

    // Boot script sets sidebar theme-color on every tablet viewport and surface color on phone across all 6 palettes
    const script = generateWorkbenchBootScript();
    for (const palette of BOOT_PALETTES) {
      for (const appearance of ["light", "dark"] as const) {
        const checkMeta = (w: number, h: number) => {
          const root = document.createElement("html");
          const meta = { content: "" };
          runInNewContext(script, {
            document: {
              documentElement: root,
              head: { appendChild: () => {} },
              getElementById: () => null,
              createElement: () => ({}),
              querySelector: (sel: string) => (sel === 'meta[name="theme-color"]' ? meta : null),
            },
            window: { innerWidth: w, innerHeight: h, matchMedia: () => ({ matches: appearance === "dark" }) },
            localStorage: {
              getItem: (key: string) =>
                key === "ramulus.custom-theme.boot.v1"
                  ? null
                  : JSON.stringify({ state: { prefs: { theme: palette, appearance } } }),
            },
            navigator: { language: "zh-CN", languages: ["zh-CN"] },
          });
          return meta.content;
        };
        expect(checkMeta(1180, 820), `${palette}/${appearance} 1180x820`).toBe(
          PALETTE_CHROME_COLORS[palette][appearance].sidebar,
        );
        expect(checkMeta(1024, 640), `${palette}/${appearance} 1024x640`).toBe(
          PALETTE_CHROME_COLORS[palette][appearance].sidebar,
        );
        expect(checkMeta(390, 844), `${palette}/${appearance} 390x844`).toBe(
          PALETTE_CHROME_COLORS[palette][appearance].surface,
        );
      }
    }
  });

  it("prevents AvatarMenu root bloat regressions across 860×640, 1024×640, and 1180×820", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      for (const [w, h, expectedBand] of [
        [860, 640, "tight"],
        [1024, 640, "tight"],
        [1180, 820, "tall"],
      ] as const) {
        cleanup();
        setViewport(w, h);
        render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
        await waitFor(() => expect(store.getState().connection).toBe("live"));
        expect(document.documentElement.dataset.vhBand).toBe(expectedBand);

        const dockAvatar = document.querySelector<HTMLButtonElement>(".sb-dock .avatar.is-dock");
        expect(dockAvatar).toBeTruthy();
        fireEvent.click(dockAvatar as HTMLButtonElement);

        const pop = document.querySelector<HTMLElement>(".pop.avatar-menu");
        expect(pop).toBeTruthy();
        // Keep translucency with the palette and reserve the Display subview for sizing.
        expect(pop?.querySelector(".display-zoom")).toBeNull();
        expect(pop?.querySelector(".stage-scale-ctl")).toBeNull();
        expect(within(pop as HTMLElement).getByRole("slider", { name: "透明度" })).toBeTruthy();
        expect(pop?.querySelector(".avatar-text-scale")).toBeNull();
        // Root must keep compact drill-in triggers for Language and Display & scale
        expect(within(pop as HTMLElement).getByRole("menuitem", { name: "语言" })).toBeTruthy();
        expect(within(pop as HTMLElement).getByRole("menuitem", { name: "显示与缩放" })).toBeTruthy();
        // Re-clicking avatar must dismiss cleanly
        fireEvent.click(dockAvatar as HTMLButtonElement);
        expect(document.querySelector(".pop.avatar-menu")).toBeNull();
      }
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("enforces full-surface tablet layout, overlay, lazy-CSS, and split-stacking invariants", () => {
    const shellTsx = readFileSync(resolve(SRC_ROOT, "shell/Shell.tsx"), "utf8");
    const paletteTsx = readFileSync(resolve(SRC_ROOT, "shell/Palette.tsx"), "utf8");
    const mobileCss = readFileSync(resolve(SRC_ROOT, "styles/mobile.css"), "utf8");
    const threadCss = readFileSync(resolve(SRC_ROOT, "styles/thread.css"), "utf8");
    const workbenchCss = readFileSync(resolve(SRC_ROOT, "styles/workbench.css"), "utf8");
    const historyPreviewTsx = readFileSync(resolve(SRC_ROOT, "destinations/history/HistoryPreview.tsx"), "utf8");
    const historyCss = readFileSync(resolve(SRC_ROOT, "destinations/history/history.css"), "utf8");
    const browserCss = readFileSync(resolve(SRC_ROOT, "workbench/browser/browser.css"), "utf8");
    const browserCanvasTsx = readFileSync(resolve(SRC_ROOT, "workbench/browser/BrowserRemoteCanvas.tsx"), "utf8");
    const computerCss = readFileSync(resolve(SRC_ROOT, "computer/computer.css"), "utf8");
    const computerStageTsx = readFileSync(resolve(SRC_ROOT, "computer/ComputerStageView.tsx"), "utf8");
    const libraryCss = readFileSync(resolve(SRC_ROOT, "destinations/library.css"), "utf8");
    const libraryOrchCss = readFileSync(resolve(SRC_ROOT, "destinations/library-orchestration.css"), "utf8");
    const plansCss = readFileSync(resolve(SRC_ROOT, "destinations/plans.css"), "utf8");
    const specCss = readFileSync(resolve(SRC_ROOT, "destinations/spec/spec.css"), "utf8");
    const specViewsTsx = readFileSync(resolve(SRC_ROOT, "destinations/SpecViews.tsx"), "utf8");
    const onboardingCss = readFileSync(resolve(SRC_ROOT, "onboarding/onboarding.css"), "utf8");
    const companionPanelCss = readFileSync(resolve(SRC_ROOT, "companion/companion-panel.css"), "utf8");
    const companionStreamCss = readFileSync(resolve(SRC_ROOT, "companion/companion-stream.css"), "utf8");

    // 1. Keyboard-viewport shells must preserve --sab-eff rounded-corner clearance (never zeroed to raw --sab)
    const kbVpBlock = /\.app\[data-keyboard-viewport\]\s*\{[^}]*\}/.exec(shellCss)?.[0] ?? "";
    expect(kbVpBlock).toContain("--inset-bottom: var(--sab-eff);");
    // Landscape tablet (640px height) row splits must NOT collapse vertically into tiny slits
    const group = splitWith(createGroup(["agent:a"]), "file:w:f", "right", "p1", (prefix) => `${prefix}2`, {
      keepSource: true,
    });
    expect(fitStage(group, 560, 640, new Map()).folded.size).toBe(1);
    expect(fitStage(group, 560, 740, new Map()).root).toMatchObject({ kind: "split", dir: "col" });
    expect(fitStage(group, 640, 640, new Map()).root).toMatchObject({ kind: "split", dir: "row" });
    expect(shellCss).not.toContain("@container stage (max-width: 600px) and (min-height: 460px)");
    // Right Inspector sheet track must avoid <fieldset> Chromium overflow bug and Settings must hide dest HeaderAction
    expect(shellTsx).toContain('role="toolbar" className="rtab-track"');
    expect(shellTsx).toContain("!settingsOpen && dest.HeaderAction");
    // Tab strip actions must stay full-opacity on touch (fixing [data-act="new-tab"] typo -> tab-new)
    expect(shellCss).toContain('[data-act="tab-new"]');
    expect(shellCss).not.toContain('[data-act="new-tab"]');

    // 2. Command Palette must not override tight-height CSS with inline 12dvh padding
    expect(paletteTsx).not.toContain('paddingTop: "12dvh"');
    expect(baseCss).toContain(".veil.pal:not(.is-mobile)");

    // 3. Settings header spacer must not steal flex: 1 from Settings breadcrumb, and medium-dock narrows sidebar
    const setSpacerBlock = /\.set-hd-spacer\s*\{[^}]*\}/.exec(settingsCss)?.[0] ?? "";
    expect(setSpacerBlock).not.toContain("flex: 1;");
    expect(shellCss).toMatch(/\.app\[data-tier="medium-dock"\]\s*\{[^}]*--setnav:\s*228px;/);
    expect(settingsCss).not.toContain("var(--sab) + var(--kb-inset");

    // 4. ModelPicker & PermPicker must stay flex-column scroll containers (never hard-clipping bottom controls)
    expect(threadCss).toMatch(/^\.pop\.model-pop\s*\{[^}]*display:\s*flex;/m);
    const ppListBlock = /\.pp-list\s*\{[^}]*\}/.exec(threadCss)?.[0] ?? "";
    expect(ppListBlock).toContain("overflow-y: auto;");
    expect(workbenchCss).toContain("flex-wrap: wrap;");

    // 5. Lazy-CSS isolation: History sheet & Browser remote dot must never depend on lazy Settings / Computer CSS
    expect(historyPreviewTsx).not.toContain("set-sheet-backdrop");
    expect(historyPreviewTsx).not.toContain("set-sheet wide");
    expect(historyCss).toContain("background: var(--glass-sheen-sheet), var(--glass-sheet);");
    expect(browserCanvasTsx).not.toContain("comp-status-dot");
    expect(browserCss).toContain(".wbb-remote-dot");

    // 6. Computer & Browser Co-Pilot drawers overlay on tablet panes rather than crushing canvases to <300px
    expect(computerCss).toContain("@container comp-pane (max-width: 820px)");
    expect(browserCss).toContain("@container (max-width: 820px)");
    expect(computerStageTsx).toContain("data-touch-input={enableTouchInput");
    expect(computerCss).toContain('data-touch-input="true"');

    // 7. Destinations & Onboarding responsive tablet hygiene
    expect(libraryCss).toContain("container-name: librev;");
    expect(libraryOrchCss).toContain("var(--sat-eff)");
    expect(libraryOrchCss).toContain("var(--sab-eff)");
    expect(plansCss).toContain("container-name: plansed;");
    expect(specCss).toContain(':root[data-vh-band="tight"]:not([data-tier="mobile"]) .sp-header');
    expect(specViewsTsx).not.toContain('<div className="dlg-b"');
    expect(onboardingCss).toContain("var(--vv-offset-top, 0px)");

    // 8. Hybrid tablet :root[data-pointer="coarse"] parity & zoom-compensated iPadOS input font guard
    expect(mobileCss).toContain("16px / min(1, var(--css-zoom, 1))");
    for (const [label, css] of [
      ["base.css", baseCss],
      ["settings.css", settingsCss],
      ["plans.css", plansCss],
      ["computer.css", computerCss],
      ["browser.css", browserCss],
      ["history.css", historyCss],
      ["spec.css", specCss],
      ["companion-panel.css", companionPanelCss],
      ["companion-stream.css", companionStreamCss],
    ] as const) {
      expect(css, `${label} must mirror coarse-pointer rules under :root[data-pointer="coarse"]`).toContain(
        ':root[data-pointer="coarse"]',
      );
    }

    const globalSpinner = /\.spin\s*\{[\s\S]*?\}/.exec(baseCss)?.[0] ?? "";
    expect(globalSpinner).toMatch(/display:\s*inline-block/);
    expect(globalSpinner).toMatch(/box-sizing:\s*border-box/);
    expect(globalSpinner).toMatch(/flex:\s*0 0 auto/);
    expect(globalSpinner).toMatch(/vertical-align:\s*middle/);
    expect(globalSpinner).toMatch(/align-self:\s*center/);

    const companionRowSpinner = /\.companion-orow-spin\s*\{[\s\S]*?\}/.exec(companionPanelCss)?.[0] ?? "";
    expect(companionRowSpinner).toMatch(/display:\s*inline-block/);
    expect(companionRowSpinner).toMatch(/box-sizing:\s*border-box/);
    expect(companionRowSpinner).toMatch(/flex:\s*0 0 auto/);

    const previewCss = readFileSync(resolve(SRC_ROOT, "workbench/preview/preview.css"), "utf8");
    const siblingSpinner = /\.preview-sibling-spin\s*\{[\s\S]*?\}/.exec(previewCss)?.[0] ?? "";
    expect(siblingSpinner).toMatch(/position:\s*absolute/);
    expect(siblingSpinner).toMatch(/inset-block-start:\s*50%/);
    expect(siblingSpinner).toMatch(/margin-block-start:\s*-5px/);
  });

  it("keeps docked tablet seams distinct and connector rails legible on high-density screens", () => {
    const sidebarCss = readFileSync(resolve(SRC_ROOT, "styles/sidebar.css"), "utf8");

    expect(shellCss).toContain(
      ':root[data-form-factor="tablet"] .app[data-left-seat="dock"][data-left="on"]:not([data-tier="mobile"])',
    );
    expect(shellCss).toContain("--stage-left: 8px;");
    expect(shellCss).toContain(':root[data-form-factor="tablet"] .app[data-left-seat="dock"] .sb');
    expect(shellCss).toContain("box-shadow: inset -1px 0 var(--glass-divider);");

    expect(sidebarCss).toContain(':root[data-form-factor="tablet"] .sbb[data-tree="rails"]');
    expect(sidebarCss).toContain("--tree-line: color-mix(in oklab, var(--text) 18%, transparent);");
    expect(sidebarCss).toContain("stroke-width: 1.2;");
    expect(sidebarCss).toContain('.sbb[data-tree="rails"] .row > .row-pill');
    expect(sidebarCss).toContain(':root[data-form-factor="tablet"][data-pointer="coarse"]');
    expect(sidebarCss).toContain("max-width: 34%;");
    expect(sidebarCss).toContain("margin-top: 8px;");
    expect(sidebarCss).toContain(".sbb[data-tree] .row.agent.is-child > .row-pill");
    expect(sidebarCss).toContain("min-height: 36px;");
    expect(sidebarCss).toContain("min-height: 34px;");
    expect(sidebarCss).toContain(".ws-two .l2 > .ws-host");
    expect(sidebarCss).toContain(".ws-two .l2 > .br");
  });

  it("keeps landscape tablet viewports documented across AGENTS.md, verification docs, and acceptance skill", () => {
    const requiredDocs = [
      "AGENTS.md",
      "docs/en/engineering/verification.md",
      "docs/zh-CN/engineering/verification.md",
      ".agents/skills/ramulus-acceptance/SKILL.md",
      ".agents/skills/ramulus-acceptance/references/visual-checklist.md",
    ];
    for (const rel of requiredDocs) {
      const content = readFileSync(resolve(REPO_ROOT, rel), "utf8");
      expect(content, `${rel} must document landscape tablet PWA (1180×820)`).toMatch(/1180\s*×\s*820/);
      expect(content, `${rel} must document landscape tablet H5 (1024×640 / 860×640)`).toMatch(/1024\s*×\s*640/);
      expect(content, `${rel} must document compact landscape tablet H5 (860×640)`).toMatch(/860\s*×\s*640/);
    }
  });
});
