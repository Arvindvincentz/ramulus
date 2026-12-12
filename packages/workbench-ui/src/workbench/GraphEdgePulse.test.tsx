import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { GraphEdgePulse } from "./GraphEdgePulse.tsx";

it("samples by distance once per route and cancels the pulse on reroute or removal", () => {
  const length = vi.spyOn(SVGPathElement.prototype, "getTotalLength").mockReturnValue(120);
  const getPointAtLength = vi
    .spyOn(SVGPathElement.prototype, "getPointAtLength")
    .mockImplementation((distance) => ({ x: distance, y: 10 }) as DOMPoint);
  const original = Element.prototype.animate;
  const cancel = vi.fn();
  const animate = vi.fn((_frames: Keyframe[]) => ({ cancel }) as unknown as Animation);
  Element.prototype.animate = animate;
  try {
    const { rerender, unmount } = render(<GraphEdgePulse d="M0 10H120" critical={false} />);
    const frames = animate.mock.calls[0]?.[0];
    expect(frames?.at(0)).toEqual({ transform: "translate3d(0px, 10px, 0)", opacity: 0 });
    expect(frames).toContainEqual({ transform: "translate3d(60px, 10px, 0)", opacity: 1 });
    expect(frames?.at(-1)).toEqual({ transform: "translate3d(120px, 10px, 0)", opacity: 0 });
    expect(getPointAtLength).toHaveBeenCalledTimes(frames?.length ?? 0);
    rerender(<GraphEdgePulse d="M0 10H120" critical />);
    expect(animate).toHaveBeenCalledTimes(1);
    rerender(<GraphEdgePulse d="M0 10V130" critical />);
    expect(length).toHaveBeenCalledTimes(2);
    expect(animate).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
    unmount();
    expect(cancel).toHaveBeenCalledTimes(2);
  } finally {
    length.mockRestore();
    getPointAtLength.mockRestore();
    Element.prototype.animate = original;
  }
});
