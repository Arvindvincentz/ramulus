import { useLayoutEffect, useRef } from "react";

// A second tap in the opening double-tap can land on the new backdrop,
// especially when the selected image is narrower than its thumbnail card.
// Only arm dismissal on a fresh press. Close buttons and Escape stay immediate.
export function usePreviewBackdrop(close: () => void) {
  const openedAt = useRef(0);
  const armed = useRef(false);
  useLayoutEffect(() => {
    openedAt.current = performance.now();
  }, []);
  return {
    press(onBackdrop: boolean) {
      armed.current = onBackdrop && performance.now() - openedAt.current >= 280;
    },
    dismiss() {
      if (!armed.current) return;
      armed.current = false;
      close();
    },
  };
}
