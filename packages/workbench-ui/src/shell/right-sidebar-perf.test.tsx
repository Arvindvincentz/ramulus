import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHostStore } from "@ramulus/client";
import type { ChangedFile, FileEntry } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Profiler, useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { Workbench } from "../Workbench.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { ChangesPanel } from "../workbench/ChangesPanel.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { FilesPanel } from "../workbench/Right.tsx";
import { ImageLightboxProvider } from "../workbench/rich/ImageLightbox.tsx";
import { useCompactComposer } from "../workbench/use-compact-composer.ts";
import { createShellApi, type ShellApi } from "./api.ts";
import { FormTierContext, ShellContext } from "./context.ts";
import { beginShellResize, isShellResizing, subscribeShellResizing } from "./resize-phase.ts";
import { SIDEBAR_DOCK_EXIT_MS } from "./stage-motion.ts";
import { PEEK_RIGHT_OPEN_DELAY_MS } from "./use-sidebar-peek.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  cleanup();
});

const testI18n = createI18n("en");

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

function PanelHarness({
  client: customClient,
  children,
  onReady,
}: {
  client?: ReturnType<typeof createFixtureClient>;
  children: React.ReactNode;
  onReady?: (ctx: { store: ReturnType<typeof createHostStore> }) => void;
}) {
  const client = customClient ?? createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(client, { reconnectDelayMs: 10 });
  const ui = createUiStore(null);

  useEffect(() => {
    store.start();
    return () => {
      store.stop();
      if (!customClient) client.dispose();
    };
  }, [client, customClient, store]);

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform: webPlatform(),
      dests: { workbench: workbenchDest() } as ShellApi["dests"],
      t: (k, values) => translate(testI18n, k, values),
      actions: createWorkbenchActions,
    });
    onReady?.({ store });
    return (
      <ShellContext.Provider value={api}>
        <ImageLightboxProvider>
          {children}
          <OverlayLayer />
        </ImageLightboxProvider>
      </ShellContext.Provider>
    );
  }

  return (
    <I18nProvider i18n={testI18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
}

describe("shell resize-phase coordination", () => {
  it("reference-counts overlapping shell drag resizes and releases idempotently", () => {
    const events: boolean[] = [];
    const unsub = subscribeShellResizing((v) => events.push(v));
    try {
      expect(isShellResizing()).toBe(false);
      const endA = beginShellResize();
      expect(isShellResizing()).toBe(true);
      const endB = beginShellResize();
      expect(isShellResizing()).toBe(true);
      endA();
      endA(); // idempotent second release must not decrement for endB
      expect(isShellResizing()).toBe(true);
      endB();
      expect(isShellResizing()).toBe(false);
      expect(events).toEqual([true, false]);
    } finally {
      unsub();
    }
  });
});

describe("useCompactComposer resize-phase deferral", () => {
  interface MockRO {
    callback: ResizeObserverCallback;
  }
  const observers: MockRO[] = [];
  const originalRO = globalThis.ResizeObserver;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    observers.length = 0;
    globalThis.ResizeObserver = class implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        observers.push({ callback });
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    document.documentElement.dataset.pointer = "fine";
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalRO;
    window.matchMedia = originalMatchMedia;
    delete document.documentElement.dataset.pointer;
  });

  function ComposerHarness() {
    const { box, compact } = useCompactComposer(true);
    return (
      <div className="app" data-tier="wide">
        <div className="pane-body">
          <div ref={box} className="composer" data-testid="composer" data-compact={compact ? "auto" : "off"} />
        </div>
      </div>
    );
  }

  it("defers compact flips while a shell drag resize is active and flushes once released", () => {
    const { getByTestId } = render(<ComposerHarness />);
    const composer = getByTestId("composer");
    const pane = composer.closest<HTMLElement>(".pane-body")!;
    Object.defineProperty(composer, "clientWidth", { configurable: true, value: 720 });
    Object.defineProperty(composer, "clientHeight", { configurable: true, value: 108 });
    Object.defineProperty(pane, "clientWidth", { configurable: true, value: 900 });
    Object.defineProperty(pane, "clientHeight", { configurable: true, value: 760 });
    act(() => {
      for (const o of observers) o.callback([], {} as ResizeObserver);
    });
    expect(composer.dataset.compact).toBe("off");

    const endResize = beginShellResize();
    try {
      Object.defineProperty(composer, "clientWidth", { configurable: true, value: 420 });
      Object.defineProperty(pane, "clientWidth", { configurable: true, value: 440 });
      act(() => {
        for (const o of observers) o.callback([], {} as ResizeObserver);
      });
      // Must stay deferred while actively dragging.
      expect(composer.dataset.compact).toBe("off");
    } finally {
      act(() => {
        endResize();
      });
    }
    // Flushes cleanly once the resize drag finishes.
    expect(composer.dataset.compact).toBe("auto");
  });
});

describe("right sidebar warm keep-alive, peek hot-path, and CSS guardrails", () => {
  it("keeps the mounted right sidebar warm across close/reopen, toggles data-right-idle, and skips edge layout reads mid-stage", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    setViewport(1440, 900);
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      const app = document.querySelector<HTMLElement>(".app")!;
      const right = document.getElementById("right-sidebar")!;
      const toggle = document.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]')!;

      // Starts closed and idle; body is not yet mounted until first open.
      expect(app.dataset.right).toBe("off");
      expect(right.dataset.rightIdle).toBe("true");
      expect(right.querySelector(".rb-wb")).toBeNull();

      // Open right sidebar -> mounts body, clears data-right-idle.
      fireEvent.click(toggle);
      expect(app.dataset.right).toBe("on");
      expect(right.dataset.rightIdle).toBeUndefined();
      const panelNode = await waitFor(() => {
        const el = right.querySelector<HTMLElement>(".rb-wb");
        if (!el) throw new Error("expected .rb-wb");
        return el;
      });
      const filterInput = right.querySelector<HTMLInputElement>(".fsearch input");
      expect(filterInput).toBeTruthy();
      fireEvent.change(filterInput!, { target: { value: "keep-warm" } });
      expect(filterInput!.value).toBe("keep-warm");

      // Close right sidebar -> plays GPU dock exit glide, then enters idle/inert state WITHOUT unmounting .rb-wb or losing filter state.
      vi.useFakeTimers();
      fireEvent.click(toggle);
      expect(app.dataset.right).toBe("off");
      expect(right.hasAttribute("inert")).toBe(true);
      expect(right.dataset.dockExiting).toBe("true");
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_DOCK_EXIT_MS + 30);
      });
      expect(right.dataset.dockExiting).toBeUndefined();
      expect(right.dataset.rightIdle).toBe("true");
      expect(right.querySelector(".rb-wb")).toBe(panelNode);
      expect(filterInput!.value).toBe("keep-warm");

      // Hovering in the middle of the stage must not force getBoundingClientRect() on the right peek edge.
      const edge = document.querySelector<HTMLElement>('.sidebar-peek-zone[data-side="right"]');
      expect(edge).toBeTruthy();
      const rectSpy = vi.spyOn(edge!, "getBoundingClientRect").mockReturnValue(new DOMRect(1436, 60, 4, 824));
      const stage = document.querySelector<HTMLElement>(".stage")!;
      fireEvent.pointerMove(stage, { clientX: 500, clientY: 400, pointerType: "mouse" });
      fireEvent.pointerMove(stage, { clientX: 820, clientY: 420, pointerType: "mouse" });
      expect(rectSpy).not.toHaveBeenCalled();

      // Hover-peek opened from the rightmost window edge must stay open even if the sliding card's
      // outer 10px gap fires pointerleave while the cursor remains inside the edge hover band.
      act(() => {
        vi.advanceTimersByTime(600);
      });
      fireEvent.pointerMove(stage, { clientX: 1438, clientY: 420, pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(PEEK_RIGHT_OPEN_DELAY_MS + 20);
      });
      expect(app.dataset.rightPeek).toBe("on");
      fireEvent.pointerLeave(right, { clientX: 1438, clientY: 420, pointerType: "mouse", relatedTarget: stage });
      act(() => {
        vi.advanceTimersByTime(350);
      });
      expect(app.dataset.rightPeek).toBe("on");
      vi.useRealTimers();

      // Reopen right sidebar -> reuses exact same warm DOM node immediately.
      fireEvent.click(toggle);
      expect(app.dataset.right).toBe("on");
      expect(right.dataset.rightIdle).toBeUndefined();
      expect(right.querySelector(".rb-wb")).toBe(panelNode);
      expect(right.querySelector<HTMLInputElement>(".fsearch input")?.value).toBe("keep-warm");
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("enforces single-pass dock layout, idle content-visibility, and zero per-row backdrop-filter in CSS", () => {
    const stylesDir = resolve(import.meta.dirname, "../styles");
    const shellCss = readFileSync(resolve(stylesDir, "shell.css"), "utf8");
    const inspectorCss = readFileSync(resolve(stylesDir, "inspector.css"), "utf8");
    const inspectorBodyCss = readFileSync(resolve(import.meta.dirname, "../workbench/inspector-body.css"), "utf8");

    expect(shellCss).not.toContain("grid-template-columns 200ms");
    expect(inspectorCss).not.toContain("grid-template-columns 200ms");
    expect(inspectorCss).toMatch(/\.rb\[data-right-idle="true"\]\s+\.rb-in\s*\{[^}]*content-visibility:\s*hidden;/);
    expect(inspectorBodyCss).toMatch(
      /\.rb-wb\s+\.ftree\s+\.row\.frow\s+\.frow-acts\s*\{(?![^}]*backdrop-filter)[^}]*background:\s*var\(--(?:raised|chrome-float)\);/,
    );
    expect(shellCss).toMatch(
      /\.sidebar-peek-zone\[data-side="right"\]\s*\{[^}]*--peek-trigger-w:\s*100%;[^}]*width:\s*4px;/,
    );
    expect(shellCss).not.toMatch(/\.app\[data-rail="off"\]\s+\.sidebar-peek-zone\s*,/);
  });
});

describe("FilesPanel and ChangesPanel virtualization & silent-refresh stability", () => {
  beforeEach(() => {
    // happy-dom has no layout. Zero-height measurements would collapse the
    // virtual rows above the viewport and trigger spurious scroll corrections.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("ftree-virt-item") ? 33 : 0;
    });
  });

  it.each(["wide", "mobile"] as const)("keeps the Files scroll position across 60 rows on %s", async (tier) => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const folders: FileEntry[] = Array.from({ length: 45 }, (_, i) => ({
      name: `folder-${i}`,
      path: `folder-${i}`,
      kind: "dir",
      size: null,
    }));
    const entries: FileEntry[] = Array.from({ length: 120 }, (_, i) => ({
      name: `file-${String(i).padStart(3, "0")}.ts`,
      path: `folder-30/file-${String(i).padStart(3, "0")}.ts`,
      kind: "file",
      size: 512,
    }));
    vi.spyOn(client, "listFiles").mockImplementation(async (_ws, path) => (path ? entries : folders));

    try {
      const { findByRole } = render(
        <PanelHarness client={client}>
          <FormTierContext.Provider value={tier}>
            <FilesPanel
              wsId="w-main"
              wsPath="/repo"
              archived={false}
              unavailable={null}
              activeFilePath={null}
              overlay={false}
              visible
            />
          </FormTierContext.Provider>
        </PanelHarness>,
      );

      const folder = await findByRole("treeitem", { name: "folder-30" });
      const scroller = folder.closest<HTMLElement>(".ftree")!;
      Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
      expect(scroller.querySelector(".ftree-virt")).toBeNull();
      scroller.scrollTop = 600;
      fireEvent.scroll(scroller);
      // The last wheel movement can precede the browser's next scroll event.
      scroller.scrollTop = 632;
      folder.focus();
      fireEvent.keyDown(folder, { key: "ArrowRight" });
      const virt = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".ftree-virt");
        if (!el) throw new Error("expected virtualized .ftree-virt container");
        return el;
      });
      expect(scroller.scrollTop).toBe(632);
      expect(document.activeElement).toBe(folder);
      // A narrow window with a fine pointer still uses standard 33px rows.
      expect(Number.parseFloat(virt.style.height)).toBe((folders.length + entries.length) * 33);
      expect(document.querySelectorAll(".rb-wb .row.frow, .fpanel .row.frow").length).toBeLessThan(60);
      fireEvent.keyDown(folder, { key: "ArrowLeft" });
      expect(scroller.querySelector(".ftree-virt")).toBeNull();
      expect(document.activeElement).toBe(folder);
      expect(scroller.scrollTop).toBe(632);
      fireEvent.scroll(scroller);

      const search = document.querySelector<HTMLInputElement>(".fsearch input")!;
      fireEvent.change(search, { target: { value: "unmatched-file-name" } });
      await waitFor(() => expect(scroller.scrollTop).toBe(0));
      fireEvent.scroll(scroller);
      fireEvent.keyDown(search, { key: "Escape" });
      await waitFor(() => expect(scroller.scrollTop).toBe(632));
    } finally {
      client.dispose();
    }
  });

  it("virtualizes large ChangesPanel sections and avoids re-rendering on silent no-op refreshes", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const manyFiles: ChangedFile[] = Array.from({ length: 100 }, (_, i) => ({
      path: `src/mod-${String(i).padStart(3, "0")}.ts`,
      area: "unstaged",
      status: "M",
      additions: 3,
      deletions: 1,
    }));
    const changesSpy = vi
      .spyOn(client, "workspaceChanges")
      .mockResolvedValueOnce({ branch: "main", files: manyFiles.slice(1, 46) })
      .mockResolvedValue({ branch: "main", files: manyFiles });

    let storeRef: ReturnType<typeof createHostStore> | null = null;
    let renderCount = 0;

    try {
      render(
        <PanelHarness
          client={client}
          onReady={({ store }) => {
            storeRef = store;
          }}
        >
          <Profiler
            id="changes-panel"
            onRender={() => {
              renderCount += 1;
            }}
          >
            <ChangesPanel
              workspace={{
                id: "w-main",
                projectId: "p-1",
                hostId: "h-local",
                name: "main",
                path: "/repo",
                branch: "main",
                primary: true,
                worktree: false,
                role: null,
                archived: false,
                unavailable: null,
                createdAt: 1,
              }}
              activeKey={null}
              overlay={false}
              visible
            />
          </Profiler>
        </PanelHarness>,
      );

      await waitFor(() => expect(storeRef?.getState().connection).toBe("live"));
      act(() => {
        storeRef?.loadWorkspaceChanges("w-main");
      });
      const list = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".clist");
        if (!el) throw new Error("expected unified changes list");
        return el;
      });
      const scroller = list.closest<HTMLElement>(".ctree")!;
      Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
      expect(list.querySelector(".ftree-virt")).toBeNull();
      scroller.scrollTop = 450;
      fireEvent.scroll(scroller);
      act(() => {
        storeRef?.loadWorkspaceChanges("w-main", { force: true, silent: true });
      });
      await waitFor(() => expect(list.querySelector(".ftree-virt")).toBeTruthy());
      // The refresh enabled virtualization and added one row above the viewport.
      expect(scroller.scrollTop).toBe(483);
      fireEvent.scroll(scroller);
      expect(list.querySelectorAll(".row.frow").length).toBeLessThan(60);

      // Wait for initial load to settle, then trigger a silent no-op refresh with identical payload.
      await waitFor(() => expect(storeRef?.getState().changesByWorkspace["w-main"]?.refreshing).toBe(false));
      const callsBefore = changesSpy.mock.calls.length;
      const countBefore = renderCount;
      act(() => {
        storeRef?.loadWorkspaceChanges("w-main", { force: true, silent: true });
      });
      await waitFor(() => expect(changesSpy.mock.calls.length).toBeGreaterThan(callsBefore));
      await waitFor(() => expect(storeRef?.getState().changesByWorkspace["w-main"]?.refreshing).toBe(false));
      expect(renderCount).toBe(countBefore);

      const tabs = document.querySelectorAll<HTMLButtonElement>(".cseg button");
      fireEvent.click(tabs[1]!);
      expect(scroller.scrollTop).toBe(0);
      fireEvent.scroll(scroller);
      fireEvent.click(tabs[0]!);
      expect(scroller.scrollTop).toBe(483);

      // A background insertion above the viewport must not displace the file being read.
      changesSpy.mockResolvedValue({
        branch: "main",
        files: [{ ...manyFiles[0]!, path: "src/added.ts" }, ...manyFiles],
      });
      act(() => {
        storeRef?.loadWorkspaceChanges("w-main", { force: true, silent: true });
      });
      await waitFor(() => expect(scroller.scrollTop).toBe(516));
      fireEvent.scroll(scroller);

      // Renaming it to sort after the viewport leaves the row count unchanged.
      changesSpy.mockResolvedValue({ branch: "main", files: [...manyFiles, { ...manyFiles[0]!, path: "src/z.ts" }] });
      act(() => {
        storeRef?.loadWorkspaceChanges("w-main", { force: true, silent: true });
      });
      await waitFor(() => expect(scroller.scrollTop).toBe(483));
    } finally {
      client.dispose();
    }
  });
});
