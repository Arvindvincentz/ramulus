import { useCallback, useLayoutEffect, useRef } from "react";
import type { DestId } from "../state/ui-store.ts";
import { useShell } from "./context.ts";

function focusable(el: HTMLElement | null | undefined): el is HTMLElement {
  return !!el?.getClientRects().length && !el.closest("[inert]");
}

const leftToggleSelector =
  '.topbar [data-act="toggle-left"], .mob-top .mob-back, .mob-top .mob-scope-pill, .mob-top button:not(:disabled)';
const rightToggleSelector =
  '.topbar [data-act="toggle-right"], .mob-top [data-act="toggle-right"], .mob-top button:not(:disabled)';
const sheetFocus = [
  '.sb .row[aria-current="true"]',
  ".sb .row",
  ".sb button:not(:disabled)",
  ".sb",
  '.rail [aria-current="page"]',
  leftToggleSelector,
];
const rightSheetFocus = [
  '.rb .rb-tabs [aria-pressed="true"]',
  '.mob-insp-sheet .mob-insp-tabs [aria-pressed="true"]',
  ".rb .rb-tabs button:not(:disabled)",
  ".mob-insp-sheet .mob-insp-head button:not(:disabled)",
  ".rb",
  ".mob-insp-sheet",
];
const sheetControls = `${leftToggleSelector}, .rail button:not(:disabled), .sb input:not(:disabled), .sb button:not(:disabled), .sb [tabindex="0"]`;

export function useNavigationSheet(
  sheet: boolean,
  rightSheet: boolean,
  browsing: DestId | null,
  dest: DestId,
  key: string | null,
  keyboardAware: boolean,
) {
  const { ui, overlays } = useShell();
  const root = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const previous = useRef({ sheet: false, rightSheet: false, browsing, dest, key });

  const rememberOpener = useCallback(() => {
    const active = document.activeElement;
    opener.current =
      active instanceof HTMLElement &&
      !(keyboardAware && active.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])"))
        ? active
        : null;
  }, [keyboardAware]);

  useLayoutEffect(() => {
    const app = root.current;
    if (!app) return;
    const was = previous.current;
    previous.current = { sheet, rightSheet, browsing, dest, key };
    const anyNow = sheet || rightSheet;
    const anyWas = was.sheet || was.rightSheet;
    if (!anyNow && !anyWas) return;

    const focus = requestAnimationFrame(() => {
      if (sheet) {
        if (!was.sheet || was.browsing !== browsing) {
          for (const selector of sheetFocus) {
            const first = [...app.querySelectorAll<HTMLElement>(selector)].find(focusable);
            if (first) {
              first.focus({ preventScroll: true });
              break;
            }
          }
        }
      } else if (rightSheet) {
        if (!was.rightSheet) {
          for (const selector of rightSheetFocus) {
            const first = [...app.querySelectorAll<HTMLElement>(selector)].find(focusable);
            if (first) {
              first.focus({ preventScroll: true });
              break;
            }
          }
        }
      } else {
        const returning = opener.current;
        opener.current = null;
        // The same panel can become a dock on rotation. Keep its focused
        // search field (and keyboard) instead of focusing the header toggle.
        const panel = was.rightSheet ? ".rb" : ".sb";
        const seat = was.rightSheet ? app.dataset.rightSeat : app.dataset.leftSeat;
        if (seat === "dock" && app.querySelector(`:scope > ${panel}:not([inert])`)?.contains(document.activeElement)) {
          return;
        }
        const selected = [
          ...app.querySelectorAll<HTMLElement>('.stage .tab[aria-selected="true"], .mob-title-btn'),
        ].find(focusable);
        const changed = was.dest !== dest || was.key !== key;
        const preferred = changed ? selected : returning;
        const fallback = [
          ...app.querySelectorAll<HTMLElement>(was.rightSheet ? rightToggleSelector : leftToggleSelector),
        ].find(focusable);
        (focusable(preferred) ? preferred : fallback)?.focus({ preventScroll: true });
      }
    });

    function onKey(event: KeyboardEvent) {
      const state = ui.getState();
      if (
        !app ||
        (!state.sheet && !state.rightSheet) ||
        state.settings ||
        state.palette ||
        event.defaultPrevented ||
        overlays.hasOverlay()
      ) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        state.set(() => ({ sheet: false, rightSheet: false, browsing: null }));
      } else if (event.key === "Tab" && state.sheet) {
        const controls = [...app.querySelectorAll<HTMLElement>(sheetControls)].filter(
          (el) => el.tabIndex >= 0 && focusable(el),
        );
        const focused = document.activeElement;
        const active = focused instanceof HTMLElement ? controls.indexOf(focused) : -1;
        const last = controls.length - 1;
        if (last < 0 || (active >= 0 && active !== (event.shiftKey ? 0 : last))) return;
        controls[event.shiftKey ? last : 0]?.focus({ preventScroll: true });
        event.preventDefault();
      }
    }
    if (anyNow) document.addEventListener("keydown", onKey, true);
    return () => {
      cancelAnimationFrame(focus);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [sheet, rightSheet, browsing, dest, key, ui, overlays]);

  return { root, rememberOpener };
}
