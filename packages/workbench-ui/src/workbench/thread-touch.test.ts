import { fireEvent } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { dispatchNativeKeyboardEvent } from "../shell/keyboard.ts";
import { observeThreadTouch } from "./thread-touch.ts";

it.each(["conv", "companion-talk-stage"])("only dismisses the %s keyboard for an enabled downward swipe", (stage) => {
  const root = document.createElement("div");
  root.className = stage;
  root.innerHTML = '<div class="scroll"><div style="overflow-y: auto"></div></div><textarea></textarea>';
  document.body.append(root);
  const scroll = root.querySelector<HTMLElement>(".scroll")!;
  const nested = scroll.firstElementChild as HTMLElement;
  const field = root.querySelector("textarea")!;
  const onUp = vi.fn();
  let enabled = false;
  const stop = observeThreadTouch(scroll, { dismissKeyboard: () => enabled, onUp });
  const swipe = (clientX: number, clientY: number) => {
    fireEvent.touchStart(nested, { touches: [{ clientX: 0, clientY: 0 }] });
    fireEvent.touchMove(nested, { touches: [{ clientX, clientY }] });
    fireEvent.touchEnd(nested);
  };
  try {
    field.focus();
    dispatchNativeKeyboardEvent({ height: 320, durationMs: 0, phase: "open" });
    swipe(0, 60);
    expect(onUp).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(field);
    enabled = true;
    swipe(90, 40);
    Object.defineProperties(nested, { clientHeight: { value: 100 }, scrollHeight: { value: 320 } });
    nested.scrollTop = 120;
    swipe(0, 60);
    expect(onUp).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(field);
    nested.scrollTop = 0;
    swipe(0, 60);
    expect(document.activeElement).not.toBe(field);
    expect(onUp).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    dispatchNativeKeyboardEvent({ height: 0, durationMs: 0, phase: "closed" });
    root.remove();
  }
});
