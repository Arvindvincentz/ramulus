// Smooth interruptible CSS-grid disclosure (`0fr` ↔ `1fr`) that unmounts hidden subtrees
// after closing so collapsed tool outputs and reasoning blocks keep zero idle DOM cost.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { prefersReducedMotion } from "../workbench/use-smooth-stream.ts";

const COLLAPSE_FALLBACK_MS = 280;

export function Collapsible({
  open,
  children,
  className = "",
  innerClassName = "",
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
  innerClassName?: string;
}) {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(open);
  const [settled, setSettled] = useState(open);
  const openRef = useRef(open);
  openRef.current = open;
  const shownRef = useRef(shown);
  shownRef.current = shown;

  // Mount synchronously when opening so screen readers and tests see content immediately.
  if (open && !mounted) {
    setMounted(true);
  }

  useEffect(() => {
    const reduced = prefersReducedMotion();
    if (open) {
      if (reduced || shownRef.current) {
        setShown(true);
        setSettled(true);
        return;
      }
      setSettled(false);
      // Two rAFs guarantee the browser commits `0fr` before transitioning to `1fr`.
      let raf2: number | null = null;
      let settleTimer: ReturnType<typeof setTimeout> | null = null;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          if (!openRef.current) return;
          setShown(true);
          settleTimer = setTimeout(() => {
            if (openRef.current) setSettled(true);
          }, COLLAPSE_FALLBACK_MS);
        });
      });
      return () => {
        cancelAnimationFrame(raf1);
        if (raf2 !== null) cancelAnimationFrame(raf2);
        if (settleTimer !== null) clearTimeout(settleTimer);
      };
    }

    setSettled(false);
    setShown(false);
    if (reduced) {
      setMounted(false);
      return;
    }
    const timer = setTimeout(() => {
      if (!openRef.current) setMounted(false);
    }, COLLAPSE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [open]);

  if (!mounted) return null;

  return (
    <div
      className={`collapsible${className ? ` ${className}` : ""}`}
      data-open={shown ? "true" : "false"}
      data-settled={settled ? "true" : undefined}
      aria-hidden={!open || undefined}
      inert={!open ? true : undefined}
      onTransitionEnd={(e) => {
        if (e.target !== e.currentTarget || e.propertyName !== "grid-template-rows") return;
        if (open) setSettled(true);
        else setMounted(false);
      }}
    >
      <div className={`collapsible-inner${innerClassName ? ` ${innerClassName}` : ""}`}>{children}</div>
    </div>
  );
}
