import { trackMotionVisibility } from "./motion-visibility.ts";

/** Keep one readable, selectable text node. Only live labels need a highlight layer. */
export function ActivityLabel({ active, children }: { active: boolean; children: string }) {
  if (!active) return children;
  return (
    <span className="shine" ref={trackMotionVisibility}>
      {children}
      <span aria-hidden="true" data-label={children} />
    </span>
  );
}
