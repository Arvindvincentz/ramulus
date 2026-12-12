import { cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Glyph } from "../icons.tsx";
import { TabVisibilityContext } from "../shell/context.ts";
import { useSettledActivity } from "../workbench/use-settled-activity.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("observes only running marks, shares one observer, and clears stale clipping on reuse", () => {
  const observe = vi.fn();
  const unobserve = vi.fn();
  const disconnect = vi.fn();
  let emit: (target: Element, isIntersecting: boolean) => void;
  const created = vi.fn();
  class Observer {
    observe = observe;
    unobserve = unobserve;
    disconnect = disconnect;
    constructor(notify: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
      created();
      emit = (target, isIntersecting) => notify([{ target, isIntersecting }]);
    }
  }
  vi.stubGlobal("IntersectionObserver", Observer);
  const marks = (running: boolean) => (
    <>
      <Glyph label="A" state={running ? "running" : "done"} />
      <Glyph label="B" state="running" />
      <Glyph label="C" state="idle" />
    </>
  );
  const { getByLabelText, rerender, unmount } = render(marks(true));
  expect(created).toHaveBeenCalledTimes(1);
  expect(observe).toHaveBeenCalledTimes(2);
  const a = getByLabelText("A");
  const b = getByLabelText("B");
  emit!(a, false);
  expect(a.dataset.motionHidden).toBe("true");
  expect(b.dataset.motionHidden).toBeUndefined();
  emit!(a, true);
  expect(a.dataset.motionHidden).toBeUndefined();
  emit!(a, false);
  rerender(marks(false));
  expect(unobserve).toHaveBeenCalledWith(a);
  emit!(a, false);
  expect(a.dataset.motionHidden).toBeUndefined();
  unmount();
  expect(unobserve).toHaveBeenCalledWith(b);
  expect(disconnect).toHaveBeenCalledTimes(1);
});

it("drops the live activity delay when hidden and shows the latest phase immediately on return", () => {
  vi.useFakeTimers();
  let hidden = false;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <TabVisibilityContext.Provider value={hidden}>{children}</TabVisibilityContext.Provider>
  );
  let thinking = true;
  const { result, rerender } = renderHook(
    () => useSettledActivity(thinking ? { kind: "thinking", preview: null } : { kind: "working" }),
    { wrapper },
  );
  const timers = vi.getTimerCount();
  thinking = false;
  rerender();
  expect(result.current.kind).toBe("thinking");
  expect(vi.getTimerCount()).toBe(timers + 1);
  hidden = true;
  rerender();
  expect(vi.getTimerCount()).toBe(timers);
  hidden = false;
  rerender();
  expect(result.current.kind).toBe("working");
});
