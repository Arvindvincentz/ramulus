import { fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureWorkbenchPerfInstrumentation, startWorkbenchFrameSampler } from "./perf-instrumentation.ts";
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
