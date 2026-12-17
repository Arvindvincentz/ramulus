import {
  type ComponentPropsWithoutRef,
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
} from "react";
import { usePresence } from "../ui/use-presence.ts";

const Closing = createContext(false);

// Keep the last committed row only for the exit transition. A fresh update
// reuses the same section and reverses its transition, even during dismissal.
export function ActivitySlot({ children }: { children: ReactNode }) {
  const active = !!children;
  const presence = usePresence(active, 220);
  const last = useRef<ReactNode>(null);
  useLayoutEffect(() => {
    if (active || !presence.mounted) last.current = children;
  }, [active, children, presence.mounted]);
  if (!presence.mounted) return null;
  return <Closing.Provider value={!active}>{active ? children : last.current}</Closing.Provider>;
}

export function ActivitySection({ children, ...props }: ComponentPropsWithoutRef<"section">) {
  const closing = useContext(Closing);
  return (
    <section {...props} data-activity={closing ? "closing" : "open"} inert={closing} aria-hidden={closing || undefined}>
      <div className="activity-body">{children}</div>
    </section>
  );
}
