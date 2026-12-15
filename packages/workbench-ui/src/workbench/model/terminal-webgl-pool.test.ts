import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireTerminalWebgl,
  evictHiddenTerminalWebgl,
  getTerminalWebglPoolSize,
  isSharedTerminalViewer,
  markTerminalWebglHidden,
  markTerminalWebglVisible,
  registerTerminalViewer,
  releaseTerminalWebgl,
  resetTerminalWebglPool,
} from "./terminal-webgl-pool.ts";

afterEach(() => {
  resetTerminalWebglPool();
});

describe("terminal WebGL LRU pool", () => {
  it("keeps hidden terminals warm up to capacity and evicts the oldest hidden context first", () => {
    const t1 = Symbol("t1");
    const t2 = Symbol("t2");
    const t3 = Symbol("t3");
    const dispose1 = vi.fn();
    const dispose2 = vi.fn();
    const dispose3 = vi.fn();
    const evict1 = vi.fn();
    const evict2 = vi.fn();
    const evict3 = vi.fn();

    expect(acquireTerminalWebgl(t1, () => ({ dispose: dispose1 }), evict1, 2)).toBeTruthy();
    expect(acquireTerminalWebgl(t2, () => ({ dispose: dispose2 }), evict2, 2)).toBeTruthy();
    expect(getTerminalWebglPoolSize()).toBe(2);

    // Hide both, then reveal t1 so t2 becomes oldest hidden.
    markTerminalWebglHidden(t1);
    markTerminalWebglHidden(t2);
    expect(markTerminalWebglVisible(t1)).toBe(true);
    markTerminalWebglHidden(t1);

    // Acquiring t3 evicts t2 (oldest hidden) while keeping t1 warm.
    expect(acquireTerminalWebgl(t3, () => ({ dispose: dispose3 }), evict3, 2)).toBeTruthy();
    expect(dispose2).toHaveBeenCalledTimes(1);
    expect(evict2).toHaveBeenCalledTimes(1);
    expect(dispose1).not.toHaveBeenCalled();
    expect(markTerminalWebglVisible(t1)).toBe(true);
    expect(markTerminalWebglVisible(t2)).toBe(false);

    evictHiddenTerminalWebgl();
    expect(getTerminalWebglPoolSize()).toBe(2); // t1 and t3 are both visible
    releaseTerminalWebgl(t1);
    releaseTerminalWebgl(t3);
    expect(getTerminalWebglPoolSize()).toBe(0);
  });

  it("tracks shared vs single-pane terminal viewers accurately", () => {
    const a = Symbol("a");
    const b = Symbol("b");
    const unA = registerTerminalViewer("term-1", a);
    expect(isSharedTerminalViewer("term-1")).toBe(false);
    const unB = registerTerminalViewer("term-1", b);
    expect(isSharedTerminalViewer("term-1")).toBe(true);
    unA();
    expect(isSharedTerminalViewer("term-1")).toBe(false);
    unB();
    expect(isSharedTerminalViewer("term-1")).toBe(false);
  });
});
