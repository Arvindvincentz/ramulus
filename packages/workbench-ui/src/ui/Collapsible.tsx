// Smooth interruptible CSS-grid disclosure (`0fr` ↔ `1fr`) that unmounts hidden subtrees
// after closing so collapsed tool outputs and reasoning blocks keep zero idle DOM cost.
import { type ReactNode, useEffect, useState } from "react";
import { prefersReducedMotion } from "../workbench/use-smooth-stream.ts";

const COLLAPSE_FALLBACK_MS = 280;
// Allow the sheet token (300ms) to finish even when transitionend is suppressed.
const SHEET_FALLBACK_MS = 340;
type Phase = "closed" | "staging" | "opening" | "open" | "closing";

export function Collapsible({
  open,
  children,
  className = "",
  innerClassName = "",
  startingStyle = false,
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
  innerClassName?: string;
  /** The caller supplies a CSS @starting-style instead of staging the entrance across two frames. */
  startingStyle?: boolean;
}) {
  // Initial and virtualized mounts must not replay a disclosure. Once mounted,
  // reverse the current CSS transition without hiding or remounting the body.
  const [phase, setPhase] = useState<Phase>(open ? "open" : "closed");
  if (open && (phase === "closed" || phase === "closing")) {
    setPhase(startingStyle || phase === "closing" ? "opening" : "staging");
  } else if (!open && phase !== "closed" && phase !== "closing") {
    setPhase("closing");
  }

  useEffect(() => {
    if (phase === "closed" || phase === "open") return;
    const finish = () => setPhase(phase === "closing" ? "closed" : "open");
    if (prefersReducedMotion()) {
      finish();
      return;
    }
    if (phase === "staging") {
      // Existing disclosures without @starting-style need a committed 0fr frame.
      let second: number | undefined;
      const first = requestAnimationFrame(() => {
        second = requestAnimationFrame(() => setPhase("opening"));
      });
      return () => {
        cancelAnimationFrame(first);
        if (second !== undefined) cancelAnimationFrame(second);
      };
    }
    const timer = setTimeout(finish, startingStyle ? SHEET_FALLBACK_MS : COLLAPSE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [phase, startingStyle]);

  if (phase === "closed") return null;

  return (
    <div
      className={`collapsible${className ? ` ${className}` : ""}`}
      data-open={open && phase !== "staging" ? "true" : "false"}
      data-settled={phase === "open" ? "true" : undefined}
      aria-hidden={!open || undefined}
      inert={!open ? true : undefined}
      onTransitionEnd={(e) => {
        if (e.target !== e.currentTarget || e.propertyName !== "grid-template-rows") return;
        setPhase(open ? "open" : "closed");
      }}
    >
      <div className={`collapsible-inner${innerClassName ? ` ${innerClassName}` : ""}`}>{children}</div>
    </div>
  );
}
