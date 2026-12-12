import { useEffect, useRef } from "react";

// Sample only when the route changes. The dot and the SVG share the same world
// coordinates, so the canvas can pan and zoom without rebuilding the animation.
export function GraphEdgePulse({ d, critical }: { d: string; critical: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const dot = ref.current;
    if (!dot?.animate) return;
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    if (!path.getTotalLength || !path.getPointAtLength) return;
    const length = path.getTotalLength();
    if (!length) return;
    const steps = Math.min(120, Math.max(16, Math.ceil(length / 6)));
    const frames = Array.from({ length: steps + 1 }, (_, i) => {
      const t = i / steps;
      const { x, y } = path.getPointAtLength(t * length);
      return {
        transform: `translate3d(${x}px, ${y}px, 0)`,
        opacity: Math.min(1, t * 10, (1 - t) * 10),
      };
    });
    const animation = dot.animate(frames, { duration: 1850, iterations: Infinity });
    return () => animation.cancel();
  }, [d]);
  return <span ref={ref} aria-hidden="true" className={`graph-edge-pulse${critical ? " is-crit" : ""}`} />;
}
