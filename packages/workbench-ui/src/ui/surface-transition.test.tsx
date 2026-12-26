// Regression guards for zero-flash keep-alive panels, delayed pending indicators,
// exit presence retention, zero-drift sliding thumbs, and SWR keepPreviousData.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createResourceCache, type HostStore } from "@ramulus/client";
import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { StrictMode, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHostResource } from "../model/use-host-resource.ts";
import { TabVisibilityContext, useTabHidden } from "../shell/context.ts";
import { useNow } from "../workbench/use-now.ts";
import { KeepAlivePanels, usePanelVisible, useSelectionReveal } from "./KeepAlivePanels.tsx";
import { MotionLabel } from "./MotionLabel.tsx";
import { useDelayedPending } from "./use-delayed-pending.ts";
import { usePresence } from "./use-presence.ts";
import { useSlidingThumb } from "./use-sliding-thumb.ts";

const SRC = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(SRC, rel), "utf8");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("retargets a changing label from its painted width without replaying on identical or hidden updates", () => {
  const original = Element.prototype.animate;
  const cancel = vi.fn();
  const animate = vi.fn(() => ({ cancel }) as unknown as Animation);
  Element.prototype.animate = animate;
  try {
    const chip = (value: string) => <MotionLabel className="mn" value={value} />;
    const { container, rerender } = render(chip("A"));
    const el = container.querySelector<HTMLElement>(".mn")!;
    const width = vi.spyOn(el, "offsetWidth", "get");
    width.mockReturnValueOnce(30).mockReturnValueOnce(80);
    rerender(chip("B"));
    expect(animate).toHaveBeenCalledWith(
      [expect.objectContaining({ width: "30px" }), expect.objectContaining({ width: "80px" })],
      expect.anything(),
    );
    rerender(chip("B"));
    expect(animate).toHaveBeenCalledOnce();
    width.mockReturnValueOnce(48).mockReturnValueOnce(65);
    rerender(chip("C"));
    expect(cancel).toHaveBeenCalledOnce();
    expect(animate).toHaveBeenLastCalledWith(
      [expect.objectContaining({ width: "48px" }), expect.objectContaining({ width: "65px" })],
      expect.anything(),
    );
    container.setAttribute("inert", "");
    rerender(chip("D"));
    expect(animate).toHaveBeenCalledTimes(2);
    expect(el.textContent).toBe("D");
  } finally {
    Element.prototype.animate = original;
  }
});

it("moves the incoming selection once, cancelling when hidden or interrupted", () => {
  const original = Element.prototype.animate;
  const cancel = vi.fn();
  const animate = vi.fn(() => ({ cancel }) as unknown as Animation);
  Element.prototype.animate = animate;
  try {
    function Inspector({ id }: { id: string | null }) {
      const ref = useRef<HTMLDivElement>(null);
      useSelectionReveal(ref, id);
      return <div ref={ref}>{id}</div>;
    }
    const { rerender } = render(<Inspector id="main" />);
    expect(animate).not.toHaveBeenCalled();
    rerender(<Inspector id="topic" />);
    rerender(<Inspector id="topic" />);
    expect(animate).toHaveBeenCalledOnce();
    rerender(<Inspector id="main" />);
    expect(cancel).toHaveBeenCalledOnce();
    rerender(<Inspector id={null} />);
    expect(cancel).toHaveBeenCalledTimes(2);
    rerender(<Inspector id="main" />);
    expect(animate).toHaveBeenCalledTimes(2);
  } finally {
    Element.prototype.animate = original;
  }
});

describe("KeepAlivePanels", () => {
  it("keeps nested selected slots asleep under hidden tabs and resynchronizes one shared clock on reveal", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10000);
    function Clock() {
      const visible = usePanelVisible();
      const hidden = useTabHidden();
      const now = useNow(true, 250);
      return (
        <time data-visible={visible} data-hidden={hidden}>
          {now}
        </time>
      );
    }
    function Stack({ hidden = false, selected = true, visible = true }) {
      return (
        <TabVisibilityContext.Provider value={hidden}>
          <KeepAlivePanels
            activeKey={selected ? "a" : "b"}
            visible={visible}
            motion="none"
            entries={[
              {
                key: "a",
                render: () => (
                  <KeepAlivePanels activeKey="child" entries={[{ key: "child", render: () => <Clock /> }]} />
                ),
              },
              { key: "b", render: () => null },
            ]}
          />
        </TabVisibilityContext.Provider>
      );
    }
    const { container, rerender } = render(<Stack />);
    const clock = container.querySelector("time")!;
    expect(clock.dataset.visible).toBe("true");
    const timers = vi.getTimerCount();
    for (const props of [{ hidden: true }, { selected: false }, { visible: false }]) {
      rerender(<Stack {...props} />);
      expect(clock.dataset.hidden).toBe("true");
      expect(clock.dataset.visible).toBe("false");
      expect(vi.getTimerCount()).toBe(timers - 1);
    }
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(clock.textContent).toBe("10000");
    rerender(<Stack />);
    expect(container.querySelector("time")).toBe(clock);
    expect(clock.textContent).toBe("12000");
    expect(vi.getTimerCount()).toBe(timers);
  });

  it("cancels a reveal when an outer surface hides it and skips subsequent hidden switches", () => {
    const cancel = vi.fn();
    const original = Element.prototype.animate;
    const animate = vi.fn(() => ({ cancel, finished: Promise.resolve() }) as unknown as Animation);
    Element.prototype.animate = animate;
    const entries = ["a", "b"].map((key) => ({ key, render: () => key }));
    try {
      const { rerender } = render(<KeepAlivePanels activeKey="a" entries={entries} />);
      rerender(<KeepAlivePanels activeKey="b" entries={entries} />);
      rerender(<KeepAlivePanels visible={false} activeKey="b" entries={entries} />);
      expect(cancel).toHaveBeenCalledTimes(1);
      rerender(<KeepAlivePanels visible={false} activeKey="a" entries={entries} />);
      rerender(<KeepAlivePanels activeKey="a" entries={entries} />);
      expect(animate).toHaveBeenCalledTimes(1);
    } finally {
      Element.prototype.animate = original;
    }
  });

  it("preserves visited panel state, hides inactive slots with data-panel-active, and evicts LRU beyond maxMounted", () => {
    const mounts: string[] = [];
    const unmounts: string[] = [];

    function CounterPanel({ id }: { id: string }) {
      const visible = usePanelVisible();
      const [count, setCount] = useState(0);
      const mountedRef = useRef(false);
      if (!mountedRef.current) {
        mountedRef.current = true;
        mounts.push(id);
      }
      return (
        <div data-testid={`panel-${id}`} data-visible={String(visible)}>
          <button type="button" onClick={() => setCount((n) => n + 1)}>
            {id}:{count}
          </button>
        </div>
      );
    }

    function Harness({ activeKey }: { activeKey: "a" | "b" | "c" }) {
      return (
        <KeepAlivePanels
          activeKey={activeKey}
          order={["a", "b", "c"]}
          maxMounted={2}
          motion="none"
          entries={[
            { key: "a", render: () => <CounterPanel id="a" /> },
            { key: "b", render: () => <CounterPanel id="b" /> },
            { key: "c", render: () => <CounterPanel id="c" /> },
          ]}
        />
      );
    }

    const { container, rerender, getByText } = render(<Harness activeKey="a" />);
    fireEvent.click(getByText("a:0"));
    expect(getByText("a:1")).toBeTruthy();

    // Switch to b: a stays mounted & preserves state, marked inactive without display:none
    rerender(<Harness activeKey="b" />);
    const panelA = container.querySelector('[data-keep-alive-panel="a"]');
    const panelB = container.querySelector('[data-keep-alive-panel="b"]');
    expect(panelA?.getAttribute("data-panel-active")).toBe("false");
    expect(panelA?.getAttribute("aria-hidden")).toBe("true");
    expect(panelB?.getAttribute("data-panel-active")).toBe("true");
    expect(container.querySelector('[data-testid="panel-a"]')?.getAttribute("data-visible")).toBe("false");
    expect(container.querySelector('[data-testid="panel-b"]')?.getAttribute("data-visible")).toBe("true");

    // Touch a again so b becomes LRU, then visit c -> b is evicted while a stays warm with count 1
    rerender(<Harness activeKey="a" />);
    expect(getByText("a:1")).toBeTruthy();
    rerender(<Harness activeKey="c" />);
    expect(container.querySelector('[data-keep-alive-panel="a"]')).not.toBeNull();
    expect(container.querySelector('[data-keep-alive-panel="b"]')).toBeNull();
    expect(container.querySelector('[data-keep-alive-panel="c"]')).not.toBeNull();
    expect(mounts).toEqual(["a", "b", "c"]);
    expect(unmounts).toEqual([]);
  });

  it("runs directional GPU WAAPI reveal and falls back to pure opacity when an iframe is embedded", () => {
    const animateCalls: Keyframe[][] = [];
    const origAnimate = Element.prototype.animate;
    Element.prototype.animate = (keyframes: Keyframe[] | PropertyIndexedKeyframes | null) => {
      if (Array.isArray(keyframes)) animateCalls.push(keyframes);
      return { cancel: vi.fn(), finished: Promise.resolve() } as unknown as Animation;
    };

    try {
      const { rerender } = render(
        <KeepAlivePanels
          activeKey="files"
          order={["files", "changes", "embed"]}
          motion="horizontal"
          entries={[
            { key: "files", render: () => <div>Files</div> },
            { key: "changes", render: () => <div>Changes</div> },
            { key: "embed", render: () => <canvas /> },
          ]}
        />,
      );
      expect(animateCalls).toHaveLength(0);

      // Forward: files -> changes (+8px)
      rerender(
        <KeepAlivePanels
          activeKey="changes"
          order={["files", "changes", "embed"]}
          motion="horizontal"
          entries={[
            { key: "files", render: () => <div>Files</div> },
            { key: "changes", render: () => <div>Changes</div> },
            { key: "embed", render: () => <canvas /> },
          ]}
        />,
      );
      expect(animateCalls).toHaveLength(1);
      expect(animateCalls[0]?.[0]?.transform).toBe("translate3d(8px, 0, 0)");

      // Backward: changes -> files (-8px)
      rerender(
        <KeepAlivePanels
          activeKey="files"
          order={["files", "changes", "embed"]}
          motion="horizontal"
          entries={[
            { key: "files", render: () => <div>Files</div> },
            { key: "changes", render: () => <div>Changes</div> },
            { key: "embed", render: () => <canvas /> },
          ]}
        />,
      );
      expect(animateCalls).toHaveLength(2);
      expect(animateCalls[1]?.[0]?.transform).toBe("translate3d(-8px, 0, 0)");

      // Embedded iframe falls back to pure opacity (zero transform containing block)
      rerender(
        <KeepAlivePanels
          activeKey="embed"
          order={["files", "changes", "embed"]}
          motion="horizontal"
          entries={[
            { key: "files", render: () => <div>Files</div> },
            { key: "changes", render: () => <div>Changes</div> },
            { key: "embed", render: () => <canvas /> },
          ]}
        />,
      );
      expect(animateCalls).toHaveLength(3);
      expect(animateCalls[2]?.[0]?.transform).toBeUndefined();
      expect(animateCalls[2]?.[0]?.opacity).toBe(0.74);
    } finally {
      Element.prototype.animate = origAnimate;
    }
  });
});

describe("useDelayedPending & usePresence", () => {
  it("suppresses fast pending states (<150ms) and resets synchronously when pending clears", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ pending }) => useDelayedPending(pending, 150), {
      initialProps: { pending: true },
    });
    expect(result.current).toBe(false);
    act(() => {
      vi.advanceTimersByTime(140);
    });
    expect(result.current).toBe(false);
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(result.current).toBe(true);

    // Clearing pending returns false immediately on render with zero stale frame
    rerender({ pending: false });
    expect(result.current).toBe(false);
  });

  it("retains closing overlays for exitMs and cancels cleanly when reopened mid-exit", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ open }) => usePresence(open, 160), {
      initialProps: { open: false },
    });
    expect(result.current).toEqual({ mounted: false, state: "closing" });

    rerender({ open: true });
    expect(result.current).toEqual({ mounted: true, state: "open" });

    rerender({ open: false });
    expect(result.current).toEqual({ mounted: true, state: "closing" });

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(result.current).toEqual({ mounted: true, state: "closing" });

    // Reopen mid-exit cancels unmount
    rerender({ open: true });
    expect(result.current).toEqual({ mounted: true, state: "open" });

    rerender({ open: false });
    act(() => {
      vi.advanceTimersByTime(170);
    });
    expect(result.current).toEqual({ mounted: false, state: "closing" });
  });
});

describe("useSlidingThumb", () => {
  it("retargets a transforming highlight from its visible box without animating layout properties", () => {
    const original = Element.prototype.animate;
    const cancel = vi.fn();
    const animate = vi.fn(
      (_frames: Keyframe[] | PropertyIndexedKeyframes | null) =>
        ({ cancel, effect: { getComputedTiming: () => ({ progress: 0.5 }) } }) as unknown as Animation,
    );
    Element.prototype.animate = animate;
    try {
      function List({ selected }: { selected: string }) {
        const { trackRef, thumbRef, setItemRef } = useSlidingThumb<HTMLDivElement>(selected, { transformOnly: true });
        return (
          <div ref={trackRef}>
            <span ref={thumbRef} />
            <button type="button" ref={setItemRef("tile")}>
              Tile
            </button>
            <button type="button" ref={setItemRef("row")}>
              Row
            </button>
          </div>
        );
      }
      const { container, rerender, getByText } = render(<List selected="" />);
      vi.spyOn(container.firstElementChild!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 250));
      vi.spyOn(getByText("Tile"), "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 100, 100));
      vi.spyOn(getByText("Row"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 200, 300, 50));
      rerender(<List selected="tile" />);
      expect(animate).not.toHaveBeenCalled();
      rerender(<List selected="row" />);
      rerender(<List selected="tile" />);
      expect(cancel).toHaveBeenCalledOnce();
      expect(animate.mock.calls[1]?.[0]).toEqual([
        { transform: "translate3d(50px, 100px, 0) scale(2, 0.75)" },
        { transform: "translate3d(100px, 0px, 0) scale(1, 1)" },
      ]);
    } finally {
      Element.prototype.animate = original;
    }
  });

  it("animates strictly on activeKey changes and snaps without drift on ResizeObserver updates", () => {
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
      let btnBWidth = 60;
      function SegHarness({ active }: { active: "a" | "b" }) {
        const { trackRef, thumbRef, setItemRef } = useSlidingThumb<HTMLDivElement>(active);
        return (
          <div
            ref={(el) => {
              (trackRef as { current: HTMLDivElement | null }).current = el;
              if (el) {
                vi.spyOn(el, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 200, 32));
              }
            }}
            data-testid="track"
          >
            <span ref={thumbRef} data-testid="thumb" />
            <button
              type="button"
              ref={(el) => {
                setItemRef("a")(el);
                if (el) vi.spyOn(el, "getBoundingClientRect").mockImplementation(() => new DOMRect(4, 2, 50, 28));
              }}
            >
              A
            </button>
            <button
              type="button"
              ref={(el) => {
                setItemRef("b")(el);
                if (el)
                  vi.spyOn(el, "getBoundingClientRect").mockImplementation(() => new DOMRect(60, 2, btnBWidth, 28));
              }}
            >
              B
            </button>
          </div>
        );
      }

      const { rerender, getByTestId } = render(<SegHarness active="a" />);
      const track = getByTestId("track");
      const thumb = getByTestId("thumb");
      // Initial mount snaps without animation
      expect(track.dataset.thumbReady).toBe("true");
      expect(track.dataset.animated).toBeUndefined();
      expect(thumb.style.getPropertyValue("--tx")).toBe("4px");

      // Switching active key enables smooth transition
      rerender(<SegHarness active="b" />);
      expect(track.dataset.animated).toBe("true");
      expect(thumb.style.getPropertyValue("--tx")).toBe("60px");
      expect(thumb.style.getPropertyValue("--tw")).toBe("60px");

      // Async badge pop-in widens button B via ResizeObserver -> snaps immediately without animated drift
      btnBWidth = 78;
      act(() => {
        for (const cb of observers) cb([], {} as ResizeObserver);
      });
      expect(track.dataset.animated).toBeUndefined();
      expect(thumb.style.getPropertyValue("--tw")).toBe("78px");
    } finally {
      globalThis.ResizeObserver = origRO;
    }
  });
});

describe("useHostResource keepPreviousData", () => {
  it("dispatches one cold read across effect replay and none for a discarded reader", async () => {
    const resources = createResourceCache();
    const host = { resources } as HostStore;
    const read = vi.fn(async () => "profile");
    const mount = () => renderHook(() => useHostResource(host, "profiles", read), { wrapper: StrictMode });
    const discarded = mount();
    discarded.unmount();
    await act(async () => {});
    expect(read).not.toHaveBeenCalled();
    const live = mount();
    await act(async () => {});
    expect(live.result.current.data).toBe("profile");
    expect(read).toHaveBeenCalledTimes(1);
    let refreshed!: Promise<boolean>;
    await act(async () => {
      refreshed = live.result.current.refresh();
    });
    await expect(refreshed).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps a shared cold read alive until the last reader leaves", async () => {
    const host = { resources: createResourceCache() } as HostStore;
    const read = vi.fn((_: AbortSignal) => new Promise<string>(() => {}));
    const first = renderHook(() => useHostResource(host, "suites", read));
    const second = renderHook(() => useHostResource(host, "suites", read));
    first.unmount();
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(1);
    const signal = read.mock.calls[0]![0];
    expect(signal.aborted).toBe(false);
    second.unmount();
    expect(signal.aborted).toBe(true);
  });

  it("retains previous key data while the next key fetches instead of flashing null/loading", async () => {
    const resources = createResourceCache();
    const host = { resources } as unknown as HostStore;
    resources.prime("doc:a", { title: "Alpha" }, { staleTimeMs: 60_000 });

    let resolveB!: (v: { title: string }) => void;
    const fetchB = new Promise<{ title: string }>((r) => {
      resolveB = r;
    });

    const { result, rerender } = renderHook(
      ({ key }) =>
        useHostResource<{ title: string }>(
          host,
          key,
          () => (key === "doc:b" ? fetchB : Promise.resolve({ title: "Alpha" })),
          {
            staleTimeMs: 60_000,
            keepPreviousData: true,
          },
        ),
      { initialProps: { key: "doc:a" } },
    );

    expect(result.current.data).toEqual({ title: "Alpha" });
    expect(result.current.isPreviousData).toBe(false);

    // Switch to cold key doc:b -> keeps Alpha visible with refreshing=true, loading=false
    rerender({ key: "doc:b" });
    expect(result.current.data).toEqual({ title: "Alpha" });
    expect(result.current.isPreviousData).toBe(true);
    expect(result.current.loading).toBe(false);
    expect(result.current.refreshing).toBe(true);

    await act(async () => {
      resolveB({ title: "Beta" });
      await fetchB;
    });
    expect(result.current.data).toEqual({ title: "Beta" });
    expect(result.current.isPreviousData).toBe(false);
    expect(result.current.refreshing).toBe(false);
  });
});

describe("Zero-flash architectural invariants across Shell and BottomSheet", () => {
  it("preserves layout-effect destination cross-dissolve and BottomSheet exit retention", () => {
    const shellTsx = read("shell/Shell.tsx");
    expect(shellTsx).toContain("SettingsOverlaySlot");
    expect(shellTsx).toMatch(/useLayoutEffect\(\(\) => \{\s*if \(!visit\.leaving\) return;/);

    const sheetTsx = read("ui/BottomSheet.tsx");
    expect(sheetTsx).toContain("bodyPresence.mounted");
  });
});
