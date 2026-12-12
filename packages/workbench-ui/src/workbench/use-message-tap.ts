import { type MouseEvent, type PointerEvent, useRef } from "react";
import { LONG_PRESS_MS } from "../ui/single-touch.ts";

/** A browser can send a click on release even when a hold produced no selection. */
export function useMessageTap(onTap: () => void) {
  const pressedAt = useRef<number | null>(null);

  function onPointerDown(event: PointerEvent<HTMLElement>) {
    pressedAt.current = event.pointerType === "touch" || event.pointerType === "pen" ? event.timeStamp : null;
  }

  function onRelease(event: MouseEvent<HTMLElement>) {
    const start = pressedAt.current;
    pressedAt.current = null;
    if (start !== null && event.timeStamp - start >= LONG_PRESS_MS) return;
    const target = event.target;
    if (target instanceof Element && target.closest("a,button,input,textarea,select,summary,label,[role='button']"))
      return;
    if (window.getSelection()?.type === "Range") return;
    onTap();
  }

  return { onPointerDown, onRelease };
}
