// Regression guards for visual jump, jitter, micro-shift, and CLS optimizations across
// Markdown streaming, Thread/CompanionStream virtualization, File/Diff previews, and Shell UI chrome.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { marked } from "marked";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Markdown, stabilizeStreamingMarkdown } from "./markdown.tsx";
import { FlipList, SidebarCollapse } from "./shell/SidebarPrimitives.tsx";
import { place } from "./ui/overlays.tsx";
import { RangeSlider } from "./ui/RangeSlider.tsx";
import { useCompactComposer } from "./workbench/use-compact-composer.ts";

const SRC = resolve(import.meta.dirname);
const read = (rel: string) => readFileSync(resolve(SRC, rel), "utf8");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Markdown & streaming stability", () => {
  it("closes bold/strike delimiters before trailing spaces so CommonMark never flashes raw ** or ~~", () => {
    const boldSpace = stabilizeStreamingMarkdown("Hello **world ");
    expect(boldSpace).toBe("Hello **world** ");
    expect(marked.parse(boldSpace, { async: false })).toContain("<strong>world</strong>");

    const strikeSpace = stabilizeStreamingMarkdown("Remove ~~legacy ");
    expect(strikeSpace).toBe("Remove ~~legacy~~ ");
    expect(marked.parse(strikeSpace, { async: false })).toContain("<del>legacy</del>");

    const cjkBoldSpace = stabilizeStreamingMarkdown("这是 **测试 ");
    expect(cjkBoldSpace).toBe("这是 **测试** ");
    expect(marked.parse(cjkBoldSpace, { async: false })).toContain("<strong>测试</strong>");
  });

  it("keeps outer bold/strike spans closed when inline code or markdown links stream inside them", () => {
    expect(stabilizeStreamingMarkdown("**Update `markdown")).toBe("**Update `markdown`**");
    expect(stabilizeStreamingMarkdown("**See [guide](https://example.com")).toBe(
      "**See [guide](https://example.com)**",
    );
    expect(stabilizeStreamingMarkdown("~~Old `fn")).toBe("~~Old `fn`~~");
  });

  it("suppresses Setext heading explosions, empty headings, HR prefixes, and single-newline fence prefixes", () => {
    for (const sample of [
      "Here are the fixes:\n-",
      "Here are the fixes:\n- ",
      "Here are the fixes:\n=",
      "Here are the fixes:\n---",
    ]) {
      const html = marked.parse(stabilizeStreamingMarkdown(sample), { async: false }) as string;
      expect(html).not.toMatch(/<h[12]>/);
      expect(html).toContain("<p>Here are the fixes:</p>");
    }
    expect(stabilizeStreamingMarkdown("Here is code:\n``")).toBe("Here is code:\n");
    expect(stabilizeStreamingMarkdown("Intro\n\n~~")).toBe("Intro\n\n");
    expect(stabilizeStreamingMarkdown("Intro\n\n#")).toBe("Intro\n\n");
    expect(stabilizeStreamingMarkdown("Intro\n\n## ")).toBe("Intro\n\n");
    expect(stabilizeStreamingMarkdown("Intro\n\n--")).toBe("Intro\n\n");
  });

  it("does not re-trigger .stream-ink blink animations on post-stream knownFiles hydration", () => {
    const onOpenFile = vi.fn();
    const { container, rerender } = render(
      <Markdown text="Inspect `README.md` for details." streaming knownFiles={null} onOpenFile={onOpenFile} />,
    );
    // Finish streaming
    rerender(
      <Markdown text="Inspect `README.md` for details." streaming={false} knownFiles={null} onOpenFile={onOpenFile} />,
    );
    // Clear any settled ink spans so we observe strictly what post-stream hydration creates
    for (const el of container.querySelectorAll(".stream-ink, .stream-ink-el")) {
      el.classList.remove("stream-ink", "stream-ink-el");
    }
    // Hydrate knownFiles later -> upgrades `README.md` to `.md-file-ref` silently without re-fading text
    rerender(
      <Markdown
        text="Inspect `README.md` for details."
        streaming={false}
        workspaceId="w-1"
        knownFiles={new Set(["README.md"])}
        onOpenFile={onOpenFile}
      />,
    );
    expect(container.querySelector(".md-file-ref")).not.toBeNull();
    expect(container.querySelectorAll(".stream-ink, .stream-ink-el")).toHaveLength(0);
  });

  it("keeps .md-file-ref pills in the prose flow, wraps long paths, and stabilizes rich-seg weights", () => {
    const rich = read("styles/rich.css");
    expect(rich).toMatch(/\.md\s+\.md-file-ref\s+code\s*\{[^}]*display:\s*inline;/);
    expect(rich).toMatch(/\.md\s+\.md-file-ref\s+code\s*\{[^}]*overflow-wrap:\s*anywhere;/);
    expect(rich).toMatch(/\.md\s+\.md-file-ref\s+code\s*\{[^}]*box-shadow:\s*inset\s+0\s+0\s+0\s+1px/);
    expect(rich).not.toMatch(/\.md\s+\.md-file-ref\s+code\s*\{[^}]*border:\s*1px/);
    expect(rich).toMatch(/\.rich-seg\s*>\s*button\s*\{[^}]*font-weight:\s*500;/);
    expect(rich).not.toMatch(
      /\.rich-seg\s*>\s*button\[aria-pressed="true"\],\s*\.rich-seg\s*>\s*button\.is-active\s*\{[^}]*font-weight:\s*600;/,
    );

    const thread = read("styles/thread.css");
    expect(thread).toMatch(/\.prose-a\s+:is\(h1,\s*h2,\s*h3,\s*h4\)\s*\{\s*text-wrap:\s*wrap;\s*\}/);
    expect(thread).toMatch(/\.thread-vrow\s*\{\s*display:\s*flow-root;\s*\}/);
  });
});

describe("Files, Previews, and Shell UI jitter guards", () => {
  it("skips idle disclosure timers and reuses the branch while its entrance advances", () => {
    vi.useFakeTimers();
    try {
      const branch = vi.fn(() => <span>Nested</span>);
      const { container, rerender } = render(<SidebarCollapse open={false}>{branch}</SidebarCollapse>);
      expect(branch).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      rerender(<SidebarCollapse open>{branch}</SidebarCollapse>);
      act(() => {
        vi.advanceTimersByTime(80);
      });
      expect(container.querySelector(".sb-collapse")?.getAttribute("data-open")).toBe("true");
      expect(branch).toHaveBeenCalledTimes(1);
      rerender(<SidebarCollapse open={false}>{branch}</SidebarCollapse>);
      rerender(<SidebarCollapse open>{branch}</SidebarCollapse>);
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(container.textContent).toBe("Nested");
      rerender(<SidebarCollapse open={false}>{branch}</SidebarCollapse>);
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(container.textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the last branch inert during exit and picks up new children when the fold is reversed", () => {
    const pending = vi.fn(() => <span>Pending</span>);
    const { container, rerender } = render(<SidebarCollapse open>{() => <span>Before</span>}</SidebarCollapse>);
    rerender(<SidebarCollapse open={false}>{pending}</SidebarCollapse>);
    expect(pending).not.toHaveBeenCalled();
    expect(container.textContent).toBe("Before");
    expect(container.querySelector(".sb-collapse")?.hasAttribute("inert")).toBe(true);
    rerender(<SidebarCollapse open>{() => <span>After</span>}</SidebarCollapse>);
    expect(container.textContent).toBe("After");
    expect(container.querySelector(".sb-collapse")?.hasAttribute("inert")).toBe(false);
  });

  function stubFlipLayout() {
    const pending = new Set<ResizeObserverCallback>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        callback: ResizeObserverCallback;
        observe() {
          pending.add(this.callback);
        }
        disconnect() {
          pending.delete(this.callback);
        }
      },
    );
    const layout = () => {
      expect(pending.size).toBe(1);
      for (const callback of pending) callback([], {} as ResizeObserver);
      expect(pending.size).toBe(0);
    };
    return { pending, layout };
  }

  it("reads FLIP positions only for reorders and animates rows crossing the viewport", () => {
    const { pending, layout } = stubFlipLayout();
    const original = Element.prototype.animate;
    const animate = vi.fn(() => ({ cancel: vi.fn() }) as unknown as Animation);
    Element.prototype.animate = animate;
    let spacing = 36;
    const offsets = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return [...this.parentElement!.children].indexOf(this) * spacing;
    });
    const list = (keys: string[]) => (
      <div className="sbb">
        <FlipList orderKey={keys.join("|")}>
          {keys.map((key) => (
            <div key={key} data-flip-key={key} />
          ))}
        </FlipList>
      </div>
    );
    try {
      const { container, rerender, unmount } = render(list(["a", "b", "c", "d"]));
      rerender(list(["a", "b", "c", "d"]));
      expect(offsets).not.toHaveBeenCalled();
      vi.spyOn(container.querySelector(".sbb")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 32));
      for (const node of container.querySelectorAll<HTMLElement>("[data-flip-key]")) {
        vi.spyOn(node, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, node.offsetTop, 200, 32));
      }
      expect(pending.size).toBe(0);
      rerender(list(["b", "a", "c", "d"]));
      rerender(list(["b", "a", "d", "c"]));
      expect(offsets).toHaveBeenCalledTimes(4);
      expect(animate).not.toHaveBeenCalled();
      layout();
      expect(animate).toHaveBeenCalledTimes(2);
      expect(animate).toHaveBeenCalledWith(
        [{ transform: "translateY(36px)" }, { transform: "translateY(0)" }],
        expect.anything(),
      );
      expect(animate).toHaveBeenCalledWith(
        [{ transform: "translateY(-36px)" }, { transform: "translateY(0)" }],
        expect.anything(),
      );
      // An expanded branch changes the pitch without changing order. A
      // distant item must arrive by fading in, not obscure the old row.
      spacing = 600;
      animate.mockClear();
      rerender(list(["a", "b", "d", "c"]));
      layout();
      expect(animate).toHaveBeenCalledTimes(1);
      expect(animate).toHaveBeenCalledWith(
        [{ opacity: 0 }, expect.objectContaining({ opacity: 0 }), { opacity: 1 }],
        expect.anything(),
      );
      rerender(list(["b", "a", "d", "c"]));
      expect(pending.size).toBe(1);
      unmount();
      expect(pending.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      Element.prototype.animate = original;
    }
  });

  it("limits short split focus rules to pane and draft controls during desktop text updates", () => {
    const css = read("styles/mobile.css");
    const split = css.split("@container split-panes (height < 136px) {")[1]?.split("\n}")[0];
    expect(split).toContain(".composer:focus-within");
    expect(split).not.toMatch(/>\s*:not\(/);
  });

  it("keeps FlipList deltas scroll-invariant by measuring container-relative offsetTop", () => {
    const { layout } = stubFlipLayout();
    const animateCalls: Array<{ key: string; keyframes: Keyframe[] }> = [];
    const origAnimate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, keyframes: Keyframe[] | PropertyIndexedKeyframes | null) {
      animateCalls.push({
        key: (this as HTMLElement).dataset.flipKey ?? "",
        keyframes: Array.isArray(keyframes) ? keyframes : [],
      });
      return { cancel: vi.fn() } as unknown as Animation;
    };

    try {
      let scrollOffset = 0;
      const { container, rerender } = render(
        <FlipList orderKey="a|b">
          <div data-flip-key="a">A</div>
          <div data-flip-key="b">B</div>
        </FlipList>,
      );

      const getNodes = () => [...container.querySelectorAll<HTMLElement>("[data-flip-key]")];
      const stubGeometry = (positions: Record<string, number>) => {
        for (const node of getNodes()) {
          const k = node.dataset.flipKey!;
          const top = positions[k]!;
          Object.defineProperty(node, "offsetTop", { configurable: true, get: () => top });
          vi.spyOn(node, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, top - scrollOffset, 200, 32));
        }
      };

      stubGeometry({ a: 0, b: 36 });

      // User scrolls sidebar 300px down, then only orderKey updates while item 'a' stays at offsetTop 0
      scrollOffset = 300;
      stubGeometry({ a: 0, b: 36 });
      rerender(
        <FlipList orderKey="a|b|after-scroll">
          <div data-flip-key="a">A</div>
          <div data-flip-key="b">B</div>
        </FlipList>,
      );
      layout();
      // Scroll changed viewport rect by 300px, but offsetTop did not move -> ZERO bogus FLIP leap!
      expect(animateCalls).toHaveLength(0);

      rerender(
        <FlipList orderKey="b|a">
          <div data-flip-key="b">B</div>
          <div data-flip-key="a">A</div>
        </FlipList>,
      );
      expect(animateCalls).toHaveLength(0);
      stubGeometry({ b: 0, a: 36 });
      layout();
      expect(animateCalls.map((call) => call.key)).toEqual(["b", "a"]);
    } finally {
      vi.unstubAllGlobals();
      Element.prototype.animate = origAnimate;
    }
  });

  it("applies hysteresis deadband in useCompactComposer so pane widths near 480px never oscillate", () => {
    const observers: ResizeObserverCallback[] = [];
    const origRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observers.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };

    try {
      const { result } = renderHook(() => useCompactComposer(true));
      const pane = document.createElement("div");
      pane.className = "pane-body";
      const composer = document.createElement("div");
      pane.appendChild(composer);
      document.body.appendChild(pane);
      let width = 520;
      Object.defineProperty(composer, "clientWidth", { configurable: true, get: () => width });
      Object.defineProperty(pane, "clientHeight", { configurable: true, get: () => 700 });
      (result.current.box as { current: HTMLDivElement | null }).current = composer;

      const { rerender } = renderHook(({ enabled }) => useCompactComposer(enabled), {
        initialProps: { enabled: false },
      });
      void rerender;

      // Verify directly via a tiny host component so useLayoutEffect sees the ref
      let latestCompact = false;
      function Harness() {
        const { box, compact } = useCompactComposer(true);
        latestCompact = compact;
        return (
          <div
            className="pane-body"
            ref={(el) => {
              if (el) Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 700 });
            }}
          >
            <div
              ref={(el) => {
                (box as { current: HTMLDivElement | null }).current = el;
                if (el) Object.defineProperty(el, "clientWidth", { configurable: true, get: () => width });
              }}
            />
          </div>
        );
      }
      observers.length = 0;
      render(<Harness />);
      expect(latestCompact).toBe(false);

      // Crossing <= 480 enters compact mode
      width = 478;
      act(() => {
        for (const cb of observers) cb([], {} as ResizeObserver);
      });
      expect(latestCompact).toBe(true);

      // Slight resize up to 495 stays compact inside the 28px deadband (no oscillation)
      width = 495;
      act(() => {
        for (const cb of observers) cb([], {} as ResizeObserver);
      });
      expect(latestCompact).toBe(true);

      // Crossing >= 508 cleanly exits compact mode
      width = 512;
      act(() => {
        for (const cb of observers) cb([], {} as ResizeObserver);
      });
      expect(latestCompact).toBe(false);

      pane.remove();
    } finally {
      globalThis.ResizeObserver = origRO;
    }
  });

  it("keeps popover locked to its initial vertical side while dynamic height shrinks/grows", () => {
    const el = document.createElement("div");
    let offsetH = 260;
    Object.defineProperty(el, "offsetWidth", { configurable: true, get: () => 220 });
    Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => offsetH });
    const prevH = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 600 });
    try {
      // Anchor at y=360: spaceAbove=346, spaceBelow=190 -> initial side with naturalH=260 chooses "top"
      const anchorRect = new DOMRect(100, 360, 120, 36);
      const firstSide = place(el, anchorRect, "start", "bottom", null);
      expect(firstSide).toBe("top");

      // Filtering shrinks popover to 100px (which would fit below): lockedSide keeps it calmly on "top"
      offsetH = 100;
      const secondSide = place(el, anchorRect, "start", "bottom", firstSide as "top" | "bottom");
      expect(secondSide).toBe("top");
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: prevH });
    }
  });

  it("enforces overlay .swr-bar, scrollbar-free single-row tabs, uniform tab/pill weights, and clean dock exit", () => {
    const base = read("styles/base.css");
    expect(base).toMatch(/\.swr-bar\s*\{[\s\S]*?position:\s*absolute;/);
    expect(base).toMatch(/\.dtabs\s+button\s*\{[\s\S]*?font-weight:\s*500;/);

    const shellCss = read("styles/shell.css");
    expect(shellCss).toContain(".tabs .strip::-webkit-scrollbar");
    expect(shellCss).toMatch(/\.tab\s*\{[\s\S]*?font-weight:\s*500;/);
    expect(shellCss).not.toMatch(/\.rail-guide:hover\s*\{[^}]*translateY\(/);

    const shellTsx = read("shell/Shell.tsx");
    expect(shellTsx).not.toMatch(/const finish = \(\) => \{\s*cancelStageMotion\(el\);\s*setLeftDockExiting\(false\);/);
    expect(shellTsx).not.toMatch(
      /const finish = \(\) => \{\s*cancelStageMotion\(el\);\s*setRightDockExiting\(false\);/,
    );

    const previewCss = read("workbench/preview/preview.css");
    expect(previewCss).not.toContain("contain-intrinsic-size: auto 72px");
    expect(previewCss).not.toContain("transition: max-width");
    expect(previewCss).toMatch(/\.preview-grid-edit\s*\{[^}]*padding:\s*6px\s+10px;/);
    expect(previewCss).toMatch(/\.fv-slot\s*\{[^}]*flex-wrap:\s*nowrap;/);

    const touchCss = read("styles/touch.css");
    expect(touchCss).toMatch(/\.rsheet\s*\{[\s\S]*?backdrop-filter:\s*var\(--glass-blur-sheet\);/);
  });
});

describe("Settings, Destinations, Companion & repo-wide visual stability guards", () => {
  it("computes deterministic --sl-val-w on RangeSlider across varying digit widths so track stays stationary", () => {
    const { container, rerender } = render(
      <RangeSlider
        label="Delay"
        min={50}
        max={1000}
        step={50}
        value={50}
        defaultValue={250}
        unit="ms"
        onChange={() => {}}
      />,
    );
    const wShort = (container.querySelector(".sl") as HTMLElement).style.getPropertyValue("--sl-val-w");
    rerender(
      <RangeSlider
        label="Delay"
        min={50}
        max={1000}
        step={50}
        value={1000}
        defaultValue={250}
        unit="ms"
        onChange={() => {}}
      />,
    );
    const wLong = (container.querySelector(".sl") as HTMLElement).style.getPropertyValue("--sl-val-w");
    expect(wShort).toBe(wLong);
    expect(Number.parseFloat(wShort)).toBeGreaterThanOrEqual(6.5);
  });

  it("keeps Settings controls and section headers stable without transient save badges", () => {
    const base = read("styles/base.css");
    expect(base).toMatch(/\.seg\s+button\s*\{[\s\S]*?font-weight:\s*500;/);
    expect(base).toContain('.seg button:is([aria-pressed="true"], [aria-selected="true"], .on)');
    expect(base).toMatch(/\.dlg-b\s*\{[\s\S]*?overflow-x:\s*hidden;/);

    const settings = read("styles/settings.css");
    expect(read("settings/controls.tsx")).not.toContain('t("set.saved")');
    expect(settings).toMatch(/\.auth-relay-note\s*\{[^}]*color:\s*var\(--status-accepted\)/);
    expect(read("settings/agents/AuthPtyView.tsx")).toContain('className="auth-relay-note" role="status"');
    expect(settings).toMatch(/\.set-section\s+\.sec-h\s*\{[\s\S]*?min-height:\s*26px;/);
    expect(settings).toMatch(/\.set-veil\s+\.seg\s+button\s*\{[\s\S]*?font-weight:\s*500;/);
    expect(settings).toMatch(/\.kb-cap\.rec\s*\{[\s\S]*?min-height:\s*30px;/);
    expect(settings).toContain(".set-quiet-range");

    const settingsPages = read("styles/settings-pages.css");
    for (const css of [settings, settingsPages, read("settings/typography.css")]) {
      expect(css).not.toContain(".set-save");
    }
    expect(settingsPages).not.toMatch(/^\.ag-toolbar\s*\{/m);
    expect(settingsPages).toMatch(/\.usage-chart-meta\s*\{[\s\S]*?min-height:\s*36px;/);

    const agentStore = read("settings/agents/agent-store.css");
    expect(agentStore).toMatch(/\.ag-pill\s*\{[^}]*height:\s*32px;/);
    expect(agentStore).not.toMatch(/\.ag-pill\s*\{[^}]*transition:[^;]*\bwidth\b/);

    const fontPicker = read("settings/FontPickerSheet.tsx");
    expect(fontPicker).toContain('closest<HTMLElement>(".set-stage")');
    expect(fontPicker).toContain("createPortal");

    const keysPage = read("settings/KeysPage.tsx");
    expect(keysPage).toContain('className="kb-capture-bar"');
    expect(keysPage).not.toContain('className="kb-rec-bar"');
  });

  it("removes self-hover translateY flicker across Companion/Onboarding and eliminates Resizer pointerup snap-back", () => {
    for (const cssPath of ["companion/companion-workspace.css", "onboarding/onboarding.css"]) {
      const css = read(cssPath);
      expect(css).not.toMatch(/:hover[^{]*\{[^}]*translateY\(-[12]px\)/);
    }

    const shellTsx = read("shell/Shell.tsx");
    expect(shellTsx).toMatch(/app\?\.style\.setProperty\(side === "left" \? "--sbw-v" : "--rbw-v"/);

    const pdfPreview = read("workbench/preview/PdfPreview.tsx");
    expect(pdfPreview).toContain("Synchronous pre-paint canvas blit from LRU bitmap cache");
  });
});
