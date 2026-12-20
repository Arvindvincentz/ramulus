import { fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  configureWorkbenchPerfInstrumentation,
  isWorkbenchPerformanceFlagEnabled,
  startWorkbenchFrameSampler,
} from "./perf-instrumentation.ts";
import { BottomSheet } from "./ui/BottomSheet.tsx";

describe("Workbench UI performance optimizations", () => {
  afterEach(() => {
    configureWorkbenchPerfInstrumentation();
    vi.restoreAllMocks();
  });

  it("toggles BottomSheet data-dragging via DOM ref without re-rendering children during drag", () => {
    let childRenders = 0;
    function HeavyBody() {
      childRenders++;
      return <div>Sheet body</div>;
    }
    const onClose = vi.fn();
    render(
      <BottomSheet open ariaLabel="Inspector" onClose={onClose}>
        <HeavyBody />
      </BottomSheet>,
    );
    const rendersAtOpen = childRenders;
    const sheet = document.querySelector<HTMLElement>(".rsheet");
    const handle = document.querySelector<HTMLElement>(".rsheet-grab");
    expect(sheet).toBeTruthy();
    expect(handle).toBeTruthy();

    fireEvent.pointerDown(handle!, { pointerId: 1, button: 0, clientY: 100 });
    fireEvent.pointerMove(handle!, { pointerId: 1, clientY: 140 });
    expect(sheet?.dataset.dragging).toBe("true");
    expect(childRenders).toBe(rendersAtOpen);

    fireEvent.pointerUp(handle!, { pointerId: 1, clientY: 140 });
    expect(sheet?.dataset.dragging).toBeUndefined();
    expect(childRenders).toBe(rendersAtOpen);
  });

  it("exposes independent runtime rollout flags", () => {
    configureWorkbenchPerfInstrumentation({ flags: { inactivePaneDerivedWork: false } });
    expect(isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork")).toBe(false);
    expect(isWorkbenchPerformanceFlagEnabled("clientFrameBatching")).toBe(true);
  });

  it("does not schedule a frame sampler when the sample rate is zero", () => {
    const requestAnimationFrame = vi.fn();
    vi.stubGlobal("requestAnimationFrame", requestAnimationFrame);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    configureWorkbenchPerfInstrumentation({ sink: vi.fn(), sampleRate: 0 });

    const stop = startWorkbenchFrameSampler();
    stop();

    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });

  it("applies fractional sampling to each frame without ending the loop", () => {
    let frame: FrameRequestCallback | null = null;
    const samples: unknown[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.spyOn(Math, "random").mockReturnValueOnce(0.9).mockReturnValueOnce(0.1);
    configureWorkbenchPerfInstrumentation({ sink: (sample) => samples.push(sample), sampleRate: 0.5 });

    const stop = startWorkbenchFrameSampler();
    (frame as FrameRequestCallback | null)?.(performance.now() + 16.7);
    expect(samples).toHaveLength(0);
    (frame as FrameRequestCallback | null)?.(performance.now() + 16.7);
    stop();

    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ stage: "gpuFrame", count: 1 });
  });

  it("samples compositor-facing frame cadence only when instrumentation is enabled", () => {
    let frame: FrameRequestCallback | null = null;
    const samples: unknown[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    configureWorkbenchPerfInstrumentation({ sink: (sample) => samples.push(sample) });
    const stop = startWorkbenchFrameSampler();
    (frame as FrameRequestCallback | null)?.(performance.now() + 16.7);
    stop();
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ stage: "gpuFrame", count: 1 });
  });
});
