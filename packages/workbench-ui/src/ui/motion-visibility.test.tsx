import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Glyph } from "../icons.tsx";
import { TabVisibilityContext } from "../shell/context.ts";
import { setWindowInactive } from "../workbench/use-now.ts";
import { useSettledActivity } from "../workbench/use-settled-activity.ts";
import { advancePastActiveVisualFence, useSmoothStream } from "../workbench/use-smooth-stream.ts";

afterEach(() => {
  cleanup();
  setWindowInactive(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("cancels queued reveals on native hide and resumes at the latest text without replay", () => {
  vi.useFakeTimers();
  const frames = vi.spyOn(globalThis, "requestAnimationFrame");
  const cancel = vi.spyOn(globalThis, "cancelAnimationFrame");
  let text = "";
  const { result, rerender } = renderHook(() => useSmoothStream(text, true));
  text = "开始".repeat(200);
  rerender();
  expect(result.current.length).toBeLessThan(text.length);
  const queued = frames.mock.results.at(-1)?.value;
  expect(queued).toBeDefined();
  act(() => setWindowInactive(true));
  expect(cancel).toHaveBeenCalledWith(queued);
  frames.mockClear();
  text += "下一段".repeat(200);
  rerender();
  act(() => vi.advanceTimersByTime(2000));
  act(() => setWindowInactive(false));
  expect(result.current).toBe(text);
  expect(frames).not.toHaveBeenCalled();
  text += "恢复".repeat(200);
  rerender();
  expect(result.current.length).toBeLessThan(text.length);
  expect(frames).toHaveBeenCalledTimes(1);
});

it("spreads regular packets across their arrival interval and drains on completion", () => {
  vi.useFakeTimers();
  let text = "";
  let streaming = true;
  const { result, rerender } = renderHook(() => useSmoothStream(text, streaming));
  const packet = "字".repeat(16);
  for (let i = 0; i < 12; i++) {
    text += packet;
    rerender();
    act(() => vi.advanceTimersByTime(260));
    if (i >= 8) {
      // Do not sprint to the end of each packet then wait for the next.
      expect(result.current.length).toBeLessThan(text.length);
      expect(text.length - result.current.length).toBeLessThan(8);
    }
    act(() => vi.advanceTimersByTime(110));
  }
  text += packet;
  rerender();
  streaming = false;
  rerender();
  act(() => vi.advanceTimersByTime(180));
  expect(result.current).toBe(text);
});

it("checkpoints ordinary code without interpreting embedded shorter fences as previews", () => {
  const cursor = { source: "", offset: 0 };
  const prefix = `\`\`\`\`ts\n${"```html\n<div />\n```\n".repeat(500)}`;
  const text = `${prefix}foo\n\`\`\`\`\n~~~svg\n<svg/>\n~~~\nend`;
  expect(advancePastActiveVisualFence(text, prefix.length + 1, cursor)).toBe(prefix.length + 1);
  expect(cursor.offset).toBe(prefix.length);
  expect(advancePastActiveVisualFence(text, text.indexOf("<svg"), cursor)).toBe(text.indexOf("end"));
  expect(advancePastActiveVisualFence(text, 12, cursor)).toBe(12);
  expect(advancePastActiveVisualFence("~~~html\n<div>", 9, cursor)).toBe(13);
});

it("resumes the visual fence scan only after complete lines outside fences", () => {
  const cursor = { source: "", offset: 0 };
  const prefix = "```ts\nconst value = 1\n```\n".repeat(20);
  const text = `${prefix}prose\n\`\`\`html\n<body>demo\n\`\`\`\nafter`;
  expect(advancePastActiveVisualFence(text, prefix.length + 1, cursor)).toBe(prefix.length + 1);
  expect(cursor.offset).toBe(prefix.length);
  for (const sample of [text, `${text}\n~~~genui\nwidget`, text.replace("ts", "svg"), text.slice(0, 45)]) {
    for (let index = 1; index < sample.length; index += 7) {
      expect(advancePastActiveVisualFence(sample, index, cursor)).toBe(advancePastActiveVisualFence(sample, index));
    }
  }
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
