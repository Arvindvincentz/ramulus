import { type KeyboardEvent, type MouseEvent, useRef } from "react";
import { useLongPress } from "../ui/use-long-press.ts";
import { useShell } from "./context.ts";
import { isTouchContextMenu, triggerHaptic } from "./environment.ts";

type OpenMenu = (anchor: HTMLElement, point: { x: number; y: number }) => void;

/** A hold already has a timer, cancellation and click suppression. Never replay it
 * when the browser sends a native contextmenu for the same contact. */
export function openPointerMenu(event: MouseEvent<HTMLElement>, open: OpenMenu) {
  event.preventDefault();
  event.stopPropagation();
  if (isTouchContextMenu(event.nativeEvent)) return;
  open(event.currentTarget, { x: event.clientX, y: event.clientY });
}

export function openKeyboardMenu(event: KeyboardEvent<HTMLElement>, open: OpenMenu) {
  if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat) return;
  const anchor = event.currentTarget;
  const rect = anchor.getBoundingClientRect();
  open(anchor, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
}

/** A button's normal click stays independent from its contextual actions. */
export function usePressMenu(open: OpenMenu) {
  const api = useShell();
  const ref = useRef<HTMLButtonElement>(null);
  const { pressing, ...press } = useLongPress({
    onLongPress: ({ x, y }) => {
      if (ref.current) open(ref.current, { x, y });
    },
    haptic: () => triggerHaptic(api.platform, api.ui, "medium"),
  });
  return {
    ...press,
    ref,
    "data-pressing": pressing ? "true" : undefined,
    onContextMenu: (event: MouseEvent<HTMLButtonElement>) => openPointerMenu(event, open),
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => openKeyboardMenu(event, open),
  };
}
