// @vitest-environment happy-dom
import { COMPANION_SPECIES } from "@ramulus/companion";
import { type CompanionPoseState, type CompanionTurn, DEFAULT_COMPANION_APPEARANCE } from "@ramulus/core";
import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { gazeDirection, refreshCompanionAttention } from "./companion-attention.ts";
import { useLiveCompanionPose } from "./companion-motion.ts";
import { modelPortrait, portraitFit } from "./portrait-depth.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("visible Companion attention", () => {
  it("builds every animal with independent irises, eye sockets and a self-contained paint layer", () => {
    const { container, rerender } = render(<span />);
    for (const animal of COMPANION_SPECIES) {
      rerender(
        <CompanionAvatar
          appearance={{
            ...DEFAULT_COMPANION_APPEARANCE,
            speciesId: animal.id,
            colorwayId: animal.defaultColorwayId,
            accessoryId: "glasses",
          }}
          state="listening"
          motion="hero"
          size={120}
        />,
      );
      const head = container.querySelector(".companion-layer-head")!;
      expect(head.querySelector(".companion-svg-head")).toBeTruthy();
      for (const node of container.querySelectorAll(
        ':is(.companion-layer-head, .companion-layer-ear-l, .companion-layer-ear-r) [fill^="url("]',
      )) {
        const id = node.getAttribute("fill")?.slice(5, -1);
        expect(head.querySelector(`[id="${id}"]`)).toBeTruthy();
      }
      expect(container.querySelector(":is(.companion-layer-ear-l, .companion-layer-ear-r) defs")).toBeNull();
      expect(container.querySelectorAll(".companion-svg-sockets > g")).toHaveLength(2);
      expect(container.querySelectorAll(".companion-layer-eyes .companion-svg-eyes > g")).toHaveLength(2);
      expect(container.querySelector(".companion-acc-glasses")).toBeTruthy();
      expect(container.innerHTML).not.toContain("NaN");
    }
  });

  it("preserves direction for far targets and bounds diagonal travel", () => {
    const bounds = new DOMRect(50, 50, 100, 100);
    expect(gazeDirection(bounds, { x: 100, y: 100 })).toEqual({ x: 0, y: 0 });
    const aim = gazeDirection(bounds, { x: 1000, y: -200 });
    expect(Math.hypot(aim.x, aim.y)).toBeLessThan(1);
    expect(aim.x / aim.y).toBeCloseTo(-3);
  });

  it("leads with the eyes, follows the matching work or permission, and stops when still", () => {
    const frames = new Map<number, FrameRequestCallback>();
    let clock = 0;
    vi.stubGlobal("requestAnimationFrame", (tick: FrameRequestCallback) => {
      frames.set(++clock, tick);
      return clock;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    function advance() {
      for (const [key, tick] of Array.from(frames)) {
        frames.delete(key);
        tick(key * 16);
      }
    }
    function settle() {
      for (let i = 0; i < 65; i++) advance();
    }
    const ui = (pose: CompanionPoseState, still = false) => (
      <>
        <div data-companion-space="other">
          <div className="companion-activity-label" data-phase="working" />
        </div>
        <div data-companion-space="my-id">
          <div className="companion-activity-label" data-phase="working" />
          <div className="approval-head" />
        </div>
        <CompanionAvatar
          appearance={{ ...DEFAULT_COMPANION_APPEARANCE, motionStyle: still ? "still" : "poised" }}
          state={pose}
          motion="hero"
          size={40}
          followWork
          companionId="my-id"
        />
      </>
    );
    const { container, rerender, unmount } = render(ui("idle"));
    const avatar = container.querySelector<HTMLElement>(".companion-avatar")!;
    const [other, work, permission] = container.querySelectorAll<HTMLElement>("[data-companion-space] > div");
    avatar.getBoundingClientRect = () => new DOMRect(80, 80, 40, 40);
    other!.getBoundingClientRect = () => new DOMRect(250, 90, 20, 20);
    work!.getBoundingClientRect = () => new DOMRect(10, 90, 20, 20);
    permission!.getBoundingClientRect = () => new DOMRect(90, 200, 20, 20);
    if (typeof document.elementFromPoint === "function") vi.spyOn(document, "elementFromPoint").mockReturnValue(null);
    const position = (name: string) => {
      const eyes = avatar.querySelector<SVGSVGElement>(".companion-layer-eyes");
      if (name === "look-x") return Number.parseFloat(eyes?.style.translate ?? "") / 1.38;
      const head = avatar.querySelector<HTMLElement>(".companion-head-turn")?.style.transform;
      const yaw = Number(head?.match(/rotateY\(([-.0-9]+)deg/)?.[1]);
      const pitch = Number(head?.match(/rotateX\(([-.0-9]+)deg/)?.[1]);
      return name === "turn-x" ? yaw / 15 : pitch / -12;
    };
    fireEvent.pointerMove(document, { clientX: 245, clientY: 100, pointerType: "mouse" });
    advance();
    expect(position("look-x")).toBeGreaterThan(position("turn-x"));
    settle();
    expect(position("turn-x")).toBeGreaterThan(0.95);
    rerender(ui("running"));
    settle();
    expect(position("turn-x")).toBeLessThan(-0.95);
    work!.getBoundingClientRect = () => new DOMRect(90, 10, 20, 20);
    refreshCompanionAttention("my-id");
    settle();
    expect(position("turn-y")).toBeLessThan(-0.95);
    rerender(ui("waiting"));
    settle();
    expect(position("turn-y")).toBeGreaterThan(0.95);
    rerender(ui("sleeping"));
    fireEvent.pointerMove(document, { clientX: 230, clientY: 100 });
    settle();
    expect(position("look-x")).toBe(0);
    rerender(ui("idle", true));
    fireEvent.pointerDown(document, { clientX: 0, clientY: 100, pointerType: "touch" });
    advance();
    expect(position("turn-x")).toBe(0);
    unmount();
    expect(frames.size).toBe(0);
  });

  it("batches multiple portraits and reuses a single visible task location until the next frame", () => {
    const queue = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      queue.set(++id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (key: number) => queue.delete(key));
    const { container, unmount } = render(
      <div data-companion-space="shared">
        <div className="companion-activity-label" data-phase="working" />
        {[52, 40].map((size) => (
          <CompanionAvatar
            key={size}
            size={size}
            state="running"
            followWork
            motion="hero"
            companionId="shared"
            appearance={DEFAULT_COMPANION_APPEARANCE}
          />
        ))}
      </div>,
    );
    if (typeof document.elementFromPoint === "function") vi.spyOn(document, "elementFromPoint").mockReturnValue(null);
    const measure = vi.fn(() => new DOMRect(230, 90, 20, 20));
    container.querySelector<HTMLElement>(".companion-activity-label")!.getBoundingClientRect = measure;
    for (const a of container.querySelectorAll<HTMLElement>(".companion-avatar"))
      a.getBoundingClientRect = () => new DOMRect(50, 50, 100, 100);
    for (let i = 0; i < 10; i++) fireEvent.pointerMove(document, { clientX: i, clientY: 90 });
    expect(queue.size).toBe(1);
    const advance = () => {
      const frame = queue.get(id);
      queue.delete(id);
      frame?.((id * 1000) / 60);
    };
    advance();
    expect(measure).toHaveBeenCalledTimes(1);
    refreshCompanionAttention("shared");
    advance();
    expect(measure).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 60; i++) advance();
    expect(queue.size).toBe(0);
    expect(measure).toHaveBeenCalledTimes(2);
    unmount();
  });

  it.each([
    ["completed", "celebrate"],
    ["failed", "failed"],
    ["cancelled", "idle"],
    ["unknown", "idle"],
  ] as const)("reacts only to an observed turn ending as %s", (status, expected) => {
    vi.useFakeTimers();
    let turn: Pick<CompanionTurn, "turnId" | "status"> = { turnId: "now", status: "completed" };
    let pose: CompanionPoseState = "idle";
    const { result, rerender } = renderHook(() =>
      useLiveCompanionPose("one", pose, [{ ...turn, sourceKind: "chat", publicDelivery: "published" }]),
    );
    expect(result.current).toBe("idle");
    turn = { ...turn, status: "running" };
    pose = "thinking";
    rerender();
    turn = { ...turn, status };
    pose = "idle";
    rerender();
    expect(result.current).toBe(expected);
    act(() => vi.advanceTimersByTime(2250));
    expect(result.current).toBe("idle");
  });

  it.each([
    ["chat", "silenced"],
    ["cli", "missing"],
    ["schedule", "published"],
    ["internal_wake", "published"],
  ] as const)("does not celebrate %s turns with %s delivery", (sourceKind, publicDelivery) => {
    const { result, rerender } = renderHook(
      (active: boolean) =>
        useLiveCompanionPose("one", active ? "running" : "idle", [
          {
            turnId: "t",
            sourceKind,
            publicDelivery: active ? null : publicDelivery,
            status: active ? "running" : "completed",
          },
        ]),
      { initialProps: true },
    );
    rerender(false);
    expect(result.current).toBe("idle");
  });

  it("does not celebrate a different turn or an interruption by a new task", () => {
    let id = "first";
    let pose: CompanionPoseState = "running";
    const { result, rerender } = renderHook(() =>
      useLiveCompanionPose("one", pose, [
        {
          turnId: id,
          sourceKind: "cli",
          publicDelivery: "fallback_published",
          status: pose === "running" ? "running" : "completed",
        },
      ]),
    );
    id = "second";
    pose = "idle";
    rerender();
    expect(result.current).toBe("idle");
    pose = "running";
    rerender();
    pose = "idle";
    rerender();
    expect(result.current).toBe("celebrate");
    pose = "running";
    rerender();
    expect(result.current).toBe("running");
  });
});

describe("portrait relief", () => {
  it("preserves aspect ratio and maps original landmarks through both fits", () => {
    expect(portraitFit(200, 100, 100, false)).toEqual({ x: 0, y: 25, w: 100, h: 50 });
    expect(portraitFit(200, 100, 100, true)).toEqual({ x: -50, y: 0, w: 200, h: 100 });
  });

  it("turns a raised center, keeps the frame stable, and moves only marked eyes on a saccade", () => {
    const sample = () => ({ width: 100, height: 100, data: new Uint8ClampedArray(40000) }) as ImageData;
    const image = sample();
    for (let i = 0; i < 10000; i++) {
      image.data[i * 4] = (i % 100) * 2;
      image.data[i * 4 + 3] = 255;
    }
    const fit = portraitFit(200, 100, 100, false);
    const draw = modelPortrait(image, fit, [
      [0.3, 0.5],
      [0.7, 0.5],
    ]);
    const neutral = { x: 0, y: 0 };
    const right = { x: 1, y: 0 };
    const front = sample(),
      look = sample(),
      turn = sample();
    draw(front, { head: neutral, eyes: neutral });
    draw(look, { head: neutral, eyes: right });
    draw(turn, { head: right, eyes: right });
    const at = (out: ImageData, x: number, y: number) => out.data[4 * (y * 100 + x)] ?? 0;
    expect(at(look, 30, 50)).toBeLessThan(at(front, 30, 50));
    expect(at(look, 50, 50)).toBe(at(front, 50, 50));
    expect(at(turn, 50, 50)).toBeLessThan(at(front, 50, 50));
    expect(at(turn, 99, 50)).toBe(at(front, 99, 50));
    expect(image.data[4 * 5050]).toBe(100);
  });
});

it("batches a 120 Hz pointer stream to 60 updates, then stops scheduling", () => {
  let seq = 0;
  const q = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    q.set(++seq, fn);
    return seq;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => q.delete(id));
  const { container, unmount } = render(
    <CompanionAvatar motion="hero" size={40} appearance={DEFAULT_COMPANION_APPEARANCE} />,
  );
  const avatar = container.querySelector<HTMLElement>(".companion-avatar")!;
  const measure = vi.fn(() => new DOMRect(0, 0, 40, 40));
  avatar.getBoundingClientRect = measure;
  const flush = (i: number) => {
    for (const [id, tick] of [...q]) {
      q.delete(id);
      tick((i * 1000) / 120);
    }
  };
  for (let i = 1; i <= 120; i++) {
    fireEvent.pointerMove(document, { clientX: 130 + i, clientY: 10 + i, pointerType: "mouse" });
    flush(i);
  }
  expect(measure).toHaveBeenCalledTimes(60);
  for (let i = 121; i < 240; i++) flush(i);
  expect(q.size).toBe(0);
  unmount();
});
