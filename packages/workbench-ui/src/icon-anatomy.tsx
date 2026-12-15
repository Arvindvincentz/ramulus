// Multi-layer semantic SVG anatomy for high-frequency Ramulus icons on the 24×24 grid.
// Separates subtle duotone fill chambers (`.ic-wash`) and articulating sub-parts (`.ic-*`)
// so active states gain warm tonal depth and hover/press interactions drive calm, physical micro-motion.
import type { JSX } from "react";
import type { IconName } from "./icon-paths.ts";

export function renderIconAnatomy(name: IconName): JSX.Element | null {
  switch (name) {
    /* ── Destination Rail & Workspace Navigation ── */
    case "companion":
      return (
        <>
          <path
            className="ic-wash"
            d="M12 5.4C9.8 5.4 8.1 2.5 5.7 2.7 3.8 3 3.3 5.7 4 8.6 2.8 10.1 2.3 11.9 2.3 13.8c0 4.7 4.1 7.5 9.7 7.5s9.7-2.8 9.7-7.5c0-1.9-.5-3.7-1.7-5.2.7-2.9.2-5.6-1.7-5.9-2.4-.2-4.1 2.7-6.3 2.7z"
          />
          <path d="M12 5.4C9.8 5.4 8.1 2.5 5.7 2.7 3.8 3 3.3 5.7 4 8.6 2.8 10.1 2.3 11.9 2.3 13.8c0 4.7 4.1 7.5 9.7 7.5s9.7-2.8 9.7-7.5c0-1.9-.5-3.7-1.7-5.2.7-2.9.2-5.6-1.7-5.9-2.4-.2-4.1 2.7-6.3 2.7z" />
          <g className="ic-eyes">
            <circle cx="8.6" cy="12.9" r="1" fill="currentColor" stroke="none" />
            <circle cx="15.4" cy="12.9" r="1" fill="currentColor" stroke="none" />
          </g>
          <path d="M10.2 15.9c.6.8 3 .8 3.6 0" />
        </>
      );
    case "panels":
      return (
        <>
          <rect className="ic-wash" x="3.5" y="3.5" width="6.5" height="17" rx="1.8" />
          <rect className="ic-wash" x="14" y="3.5" width="6.5" height="6.5" rx="1.8" />
          <rect className="ic-tile-a" x="3.5" y="3.5" width="6.5" height="17" rx="1.8" />
          <rect className="ic-tile-b" x="14" y="3.5" width="6.5" height="6.5" rx="1.8" />
          <rect className="ic-tile-c" x="14" y="14" width="6.5" height="6.5" rx="1.8" />
        </>
      );
    case "design":
      return (
        <>
          <path className="ic-wash" d="M18 13l-1.5-7.5L2.5 2.5 6 16.5 13 18z" />
          <g className="ic-nib">
            <path d="M12 19l7-7 3 3-7 7z" />
            <path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18z" />
            <path d="M2 2l7.6 7.6" />
            <circle cx="11" cy="11" r="2" />
          </g>
        </>
      );
    case "history":
      return (
        <>
          <circle className="ic-wash" cx="12" cy="12" r="8.5" />
          <g className="ic-sweep-ccw">
            <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
            <path d="M3 3v5h5" />
          </g>
          <path className="ic-hand" d="M12 7v5l3 2" />
        </>
      );
    case "goal":
      return (
        <>
          <circle className="ic-wash" cx="12" cy="12" r="8.5" />
          <circle cx="12" cy="12" r="1" />
          <path d="M12 7a5 5 0 1 0 5 5" />
          <path d="M12 3a9 9 0 1 0 9 9" />
          <g className="ic-dart">
            <path d="M12 12l3.5-3.5" />
            <path d="M15.5 8.5V5.5l2.8-2.8v2.8h2.8l-2.8 2.8z" />
          </g>
        </>
      );
    case "calendarClock":
      return (
        <>
          <path className="ic-wash" d="M5 4h14a2 2 0 0 1 2 2v4H3V6a2 2 0 0 1 2-2z" />
          <circle className="ic-wash" cx="16" cy="16" r="5.5" />
          <path d="M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5" />
          <path d="M16 2v4M8 2v4M3 10h5" />
          <circle cx="16" cy="16" r="6" />
          <path className="ic-hand-sm" d="M16 13.6V16l1.7 1.3" />
        </>
      );
    case "spec":
      return (
        <>
          <path className="ic-wash" d="M6 2.5h8l5.5 5.5V20a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4.5a2 2 0 0 1 2-2z" />
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6" />
          <path className="ic-check" d="M9 15l2 2 4-4" />
        </>
      );
    case "wiki":
      return (
        <>
          <path className="ic-wash" d="M2.5 4.5H8a4 4 0 0 1 4 4v12a3 3 0 0 0-3-2.5H2.5z" />
          <path d="M2 4h6a4 4 0 0 1 4 4v13a3 3 0 0 0-3-3H2z" />
          <path className="ic-page" d="M22 4h-6a4 4 0 0 0-4 4v13a3 3 0 0 1 3-3h7z" />
        </>
      );
    case "context":
      return (
        <>
          <rect className="ic-wash" x="6.5" y="3.5" width="13" height="15" rx="2" />
          <path className="ic-back" d="M3 7v12a2 2 0 0 0 2 2h10" />
          <g className="ic-front">
            <rect x="6" y="3" width="14" height="16" rx="2" />
            <path d="M10 8h6M10 12h6M10 16h3" />
          </g>
        </>
      );
    case "puzzle":
      return (
        <g className="ic-tilt">
          <path
            className="ic-wash"
            d="M15.39 4.39a1 1 0 0 0 1.68-.47 2.5 2.5 0 1 1 3.01 3.01 1 1 0 0 0-.47 1.68l1.68 1.68a2.41 2.41 0 0 1 0 3.42l-1.68 1.68a1 1 0 0 1-1.68-.47 2.5 2.5 0 1 0-3.01 3.01 1 1 0 0 1 .47 1.68l-1.68 1.68a2.41 2.41 0 0 1-3.42 0l-1.68-1.68a1 1 0 0 0-1.68.47 2.5 2.5 0 1 1-3.01-3.01 1 1 0 0 0 .47-1.68l-1.68-1.68a2.41 2.41 0 0 1 0-3.42l1.68-1.68a1 1 0 0 1 1.68.47 2.5 2.5 0 1 0 3.01-3.01 1 1 0 0 1-.47-1.68l1.68-1.68a2.41 2.41 0 0 1 3.42 0z"
          />
          <path d="M15.39 4.39a1 1 0 0 0 1.68-.47 2.5 2.5 0 1 1 3.01 3.01 1 1 0 0 0-.47 1.68l1.68 1.68a2.41 2.41 0 0 1 0 3.42l-1.68 1.68a1 1 0 0 1-1.68-.47 2.5 2.5 0 1 0-3.01 3.01 1 1 0 0 1 .47 1.68l-1.68 1.68a2.41 2.41 0 0 1-3.42 0l-1.68-1.68a1 1 0 0 0-1.68.47 2.5 2.5 0 1 1-3.01-3.01 1 1 0 0 0 .47-1.68l-1.68-1.68a2.41 2.41 0 0 1 0-3.42l1.68-1.68a1 1 0 0 1 1.68.47 2.5 2.5 0 1 0 3.01-3.01 1 1 0 0 1-.47-1.68l1.68-1.68a2.41 2.41 0 0 1 3.42 0z" />
        </g>
      );

    /* ── Window Chrome, Panes & Splits ── */
    case "panelL":
      return (
        <>
          <path
            className="ic-wash ic-pane-l-wash"
            d="M6.5 4h2.75v16H6.5A2.5 2.5 0 0 1 4 17.5v-11A2.5 2.5 0 0 1 6.5 4z"
          />
          <rect x="4" y="4" width="16" height="16" rx="2.5" />
          <path className="ic-pane-l" d="M9.25 4v16" />
        </>
      );
    case "panelR":
      return (
        <>
          <path
            className="ic-wash ic-pane-r-wash"
            d="M14.75 4h2.75A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-2.75z"
          />
          <rect x="4" y="4" width="16" height="16" rx="2.5" />
          <path className="ic-pane-r" d="M14.75 4v16" />
        </>
      );
    case "splitR":
      return (
        <>
          <rect className="ic-wash ic-split-r" x="12" y="4" width="8" height="16" rx="2" />
          <rect x="4" y="4" width="16" height="16" rx="2.5" />
          <path className="ic-split-r" d="M12 4v16" />
        </>
      );
    case "splitD":
      return (
        <>
          <rect className="ic-wash ic-split-d" x="4" y="12" width="16" height="8" rx="2" />
          <rect x="4" y="4" width="16" height="16" rx="2.5" />
          <path className="ic-split-d" d="M4 12h16" />
        </>
      );
    case "plus":
      return (
        <g className="ic-plus">
          <path d="M12 5v14M5 12h14" />
        </g>
      );
    case "x":
      return (
        <g className="ic-close">
          <path d="M18 6 6 18M6 6l12 12" />
        </g>
      );
    case "more":
      return (
        <>
          <circle className="ic-dot-1" cx="5" cy="12" r="1.15" fill="currentColor" stroke="none" />
          <circle className="ic-dot-2" cx="12" cy="12" r="1.15" fill="currentColor" stroke="none" />
          <circle className="ic-dot-3" cx="19" cy="12" r="1.15" fill="currentColor" stroke="none" />
        </>
      );

    /* ── Directional & Navigation ── */
    case "up":
    case "arrowUp":
      return (
        <g className="ic-nudge-up">
          <path d="M12 19V5" />
          <path d="M5.5 11.5 12 5l6.5 6.5" />
        </g>
      );
    case "arrowDown":
      return (
        <g className="ic-nudge-down">
          <path d="M12 5v14" />
          <path d="M6 13l6 6 6-6" />
        </g>
      );
    case "back":
      return (
        <g className="ic-nudge-left">
          <path d="M19 12H5" />
          <path d="M11 18l-6-6 6-6" />
        </g>
      );
    case "fwd":
    case "arrowR":
      return (
        <g className="ic-nudge-right">
          <path d="M5 12h14" />
          <path d="M13 6l6 6-6 6" />
        </g>
      );
    case "left":
      return (
        <g className="ic-nudge-left">
          <path d="M15 18l-6-6 6-6" />
        </g>
      );
    case "chev":
      return (
        <g className="ic-chev">
          <path d="M9 6l6 6-6 6" />
        </g>
      );
    case "down":
      return (
        <g className="ic-down">
          <path d="M6 9l6 6 6-6" />
        </g>
      );
    case "arrowDiag":
      return (
        <g className="ic-nudge-diag">
          <path d="M7 17 17 7" />
          <path d="M9 7h8v8" />
        </g>
      );
    case "externalLink":
      return (
        <>
          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
          <g className="ic-nudge-diag">
            <path d="M15 3h6v6" />
            <path d="M10 14 21 3" />
          </g>
        </>
      );
    case "importData":
      return (
        <>
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <g className="ic-nudge-down">
            <path d="M7 10l5 5 5-5" />
            <path d="M12 15V3" />
          </g>
        </>
      );

    /* ── Right Sidebar, Files, Git & Actions ── */
    case "file":
      return (
        <>
          <path className="ic-wash" d="M6 2.5h8l5.5 5.5V20a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4.5a2 2 0 0 1 2-2z" />
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6" />
          <path className="ic-lines" d="M8 13h8M8 17h5" />
        </>
      );
    case "filePlus":
      return (
        <>
          <path className="ic-wash" d="M6 2.5h8l5.5 5.5V20a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4.5a2 2 0 0 1 2-2z" />
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6" />
          <path className="ic-plus" d="M12 12v6M9 15h6" />
        </>
      );
    case "folder":
      return (
        <>
          <path
            className="ic-wash"
            d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"
          />
          <path
            className="ic-folder"
            d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"
          />
        </>
      );
    case "folderOpen":
      return (
        <>
          <path
            className="ic-wash"
            d="M4 20h16a2 2 0 0 0 1.9-1.4l1.5-5.6A1.6 1.6 0 0 0 21.8 11H7.2a1.6 1.6 0 0 0-1.5 1.1L4 19.6z"
          />
          <path d="M4 20a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.7.9l.8 1.2a2 2 0 0 0 1.7.9H19a2 2 0 0 1 2 2v3" />
          <path
            className="ic-folder"
            d="M4 20h16a2 2 0 0 0 1.9-1.4l1.5-5.6A1.6 1.6 0 0 0 21.8 11H7.2a1.6 1.6 0 0 0-1.5 1.1L4 19.6"
          />
        </>
      );
    case "folderPlus":
      return (
        <>
          <path
            className="ic-wash"
            d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"
          />
          <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z" />
          <path className="ic-plus" d="M12 10.5v5.5M9.25 13.25h5.5" />
        </>
      );
    case "collapseAll":
      return (
        <>
          <path className="ic-nudge-down" d="M7.5 3.5 12 8 16.5 3.5" />
          <path d="M5 12h14" />
          <path className="ic-nudge-up" d="M7.5 20.5 12 16 16.5 20.5" />
        </>
      );
    case "commit":
      return (
        <>
          <circle className="ic-wash" cx="12" cy="12" r="3.4" />
          <path d="M3 12h6M15 12h6" />
          <circle className="ic-node" cx="12" cy="12" r="3" />
        </>
      );
    case "branch":
      return (
        <>
          <circle className="ic-wash" cx="18" cy="6" r="3" />
          <circle className="ic-wash" cx="6" cy="18" r="3" />
          <path d="M6 3v12M18 9a9 9 0 0 1-9 9" />
          <circle className="ic-node" cx="18" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
        </>
      );
    case "tree":
      return (
        <>
          <rect className="ic-wash" x="12.5" y="5.5" width="8" height="6" rx="1.5" />
          <rect className="ic-wash" x="12.5" y="14" width="8" height="6" rx="1.5" />
          <path d="M6 3.5v13a2 2 0 0 0 2 2h4M6 8.5h6" />
          <rect className="ic-tile-b" x="12.5" y="5.5" width="8" height="6" rx="1.5" />
          <rect className="ic-tile-c" x="12.5" y="14" width="8" height="6" rx="1.5" />
        </>
      );
    case "search":
      return (
        <g className="ic-lens">
          <circle className="ic-wash" cx="11" cy="11" r="7.5" />
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
        </g>
      );
    case "reload":
      return (
        <g className="ic-sweep-cw">
          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          <path d="M21 4v5h-5" />
        </g>
      );
    case "rotate":
      return (
        <g className="ic-sweep-cw">
          <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
          <path d="M21 3v5h-5" />
        </g>
      );
    case "reset":
      return (
        <g className="ic-sweep-ccw">
          <path d="M3 10a9 9 0 1 1 2 8" />
          <path d="M3 4v6h6" />
        </g>
      );
    case "undo":
      return (
        <g className="ic-sweep-ccw">
          <path d="M3 7v6h6" />
          <path d="M21 17a9 9 0 0 0-15-6.7L3 13" />
        </g>
      );
    case "trash":
      return (
        <>
          <path className="ic-wash" d="M6.5 7.5 7.4 19.2A1.8 1.8 0 0 0 9.2 21h5.6a1.8 1.8 0 0 0 1.8-1.8l.9-11.7z" />
          <g className="ic-lid">
            <path d="M4 7h16" />
            <path d="M9 7V5a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 5v2" />
          </g>
          <path d="M6 7l1 12.2A2 2 0 0 0 9 21h6a2 2 0 0 0 2-1.8L18 7" />
          <path d="M10 11v6M14 11v6" />
        </>
      );
    case "copy":
      return (
        <>
          <path className="ic-back" d="M16 6a3 3 0 0 0-3-3H6a3 3 0 0 0-3 3v7a3 3 0 0 0 3 3" />
          <g className="ic-front">
            <rect className="ic-wash" x="8" y="8" width="13" height="13" rx="3" />
            <rect x="8" y="8" width="13" height="13" rx="3" />
          </g>
        </>
      );
    case "edit":
      return (
        <>
          <path d="M12 20h9" />
          <g className="ic-nib">
            <path className="ic-wash" d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
            <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
          </g>
        </>
      );
    case "pen":
      return (
        <g className="ic-nib">
          <path className="ic-wash" d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z" />
          <path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z" />
        </g>
      );
    case "pin":
      return (
        <g className="ic-pin">
          <path className="ic-wash" d="M9 4h6v7l3 3H6l3-3z" />
          <path d="M9 4h6v7l3 3H6l3-3zM12 14v7" />
        </g>
      );
    case "archive":
      return (
        <>
          <rect className="ic-wash" x="4.5" y="9" width="15" height="11.5" rx="2" />
          <rect className="ic-lid-lift" x="2" y="4" width="20" height="5" rx="1.5" />
          <path d="M4.5 9v9.5A2 2 0 0 0 6.5 20.5h11a2 2 0 0 0 2-2V9M10 13.2h4" />
        </>
      );
    case "term":
      return (
        <>
          <path className="ic-nudge-right" d="M4 17l6-5-6-5" />
          <path className="ic-cursor" d="M12 19h8" />
        </>
      );

    /* ── Composer, Permissions, Theme & Controls ── */
    case "lock":
      return (
        <>
          <rect className="ic-wash" x="3" y="11" width="18" height="11" rx="2.2" />
          <path className="ic-shackle" d="M7 11V7a5 5 0 0 1 10 0v4" />
          <rect x="3" y="11" width="18" height="11" rx="2.2" />
          <path d="M12 15.5v2" />
        </>
      );
    case "unlock":
      return (
        <>
          <rect className="ic-wash" x="3" y="11" width="18" height="11" rx="2.2" />
          <path className="ic-shackle" d="M7 11V7a5 5 0 0 1 9.33-2.5" />
          <rect x="3" y="11" width="18" height="11" rx="2.2" />
          <path d="M12 15.5v2" />
        </>
      );
    case "checks":
      return (
        <>
          <path className="ic-wash" d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path className="ic-check" d="M9 12l2 2 4-4" />
        </>
      );
    case "shield":
      return (
        <>
          <path className="ic-wash" d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="M12 8v5M12 17h.01" />
        </>
      );
    case "check":
      return <path className="ic-check" d="M20 6 9 17l-5-5" />;
    case "spark":
      return (
        <g className="ic-star">
          <path
            className="ic-wash"
            d="M12 3l1.9 5.8a2 2 0 0 1 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 1-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 1-1.3-1.3L3 12l5.8-1.9a2 2 0 0 1 1.3-1.3z"
          />
          <path d="M12 3l1.9 5.8a2 2 0 0 1 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 1-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 1-1.3-1.3L3 12l5.8-1.9a2 2 0 0 1 1.3-1.3z" />
        </g>
      );
    case "sparkles":
      return (
        <>
          <g className="ic-star">
            <path
              className="ic-wash"
              d="M9.94 15.5a2 2 0 0 0-1.44-1.44l-6.13-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0l1.58 6.14a2 2 0 0 0 1.44 1.44l6.13 1.58a.5.5 0 0 1 0 .96l-6.13 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z"
            />
            <path d="M9.94 15.5a2 2 0 0 0-1.44-1.44l-6.13-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0l1.58 6.14a2 2 0 0 0 1.44 1.44l6.13 1.58a.5.5 0 0 1 0 .96l-6.13 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z" />
          </g>
          <path className="ic-spark-a" d="M20 3v4M22 5h-4" />
          <path className="ic-spark-b" d="M4 17v2M5 18H3" />
        </>
      );
    case "gear":
      return (
        <g className="ic-gear">
          <circle className="ic-wash" cx="12" cy="12" r="7.5" />
          <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
          <circle cx="12" cy="12" r="3" />
        </g>
      );
    case "sliders":
      return (
        <>
          <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3" />
          <path className="ic-knob-1" d="M1 14h6" />
          <path className="ic-knob-2" d="M9 8h6" />
          <path className="ic-knob-3" d="M17 16h6" />
        </>
      );
    case "sun":
      return (
        <>
          <circle className="ic-wash" cx="12" cy="12" r="5" />
          <circle cx="12" cy="12" r="5" />
          <g className="ic-rays">
            <path d="M12 1.5v2M12 20.5v2M4.5 4.5l1.4 1.4M18.1 18.1l1.4 1.4M1.5 12h2M20.5 12h2M4.5 19.5l1.4-1.4M18.1 5.9l1.4-1.4" />
          </g>
        </>
      );
    case "moon":
      return (
        <g className="ic-tilt">
          <path className="ic-wash" d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
          <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
        </g>
      );
    case "sunMoon":
      return (
        <>
          <path className="ic-wash" d="M12 8a2.83 2.83 0 0 0 4 4 4 4 0 1 1-4-4" />
          <path className="ic-tilt" d="M12 8a2.83 2.83 0 0 0 4 4 4 4 0 1 1-4-4" />
          <g className="ic-rays">
            <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
          </g>
        </>
      );
    case "palette":
      return (
        <g className="ic-tilt">
          <path
            className="ic-wash"
            d="M12 22a10 10 0 1 1 10-10c0 2.8-2.2 4-4 4h-2a2 2 0 0 0-1.5 3.3A1.6 1.6 0 0 1 12 22z"
          />
          <path d="M12 22a10 10 0 1 1 10-10c0 2.8-2.2 4-4 4h-2a2 2 0 0 0-1.5 3.3A1.6 1.6 0 0 1 12 22z" />
          <circle cx="7.5" cy="10.5" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="12" cy="7.5" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="16.5" cy="10.5" r="0.9" fill="currentColor" stroke="none" />
        </g>
      );
    case "play":
      return (
        <g className="ic-play">
          <path
            className="ic-wash"
            d="M7.5 5.4a1.4 1.4 0 0 1 2.1-1.2l9.7 6.1a1.4 1.4 0 0 1 0 2.4l-9.7 6.1a1.4 1.4 0 0 1-2.1-1.2z"
          />
        </g>
      );
    case "pause":
      return (
        <>
          <g className="ic-pause-l">
            <rect className="ic-wash" x="5.75" y="4.5" width="4.5" height="15" rx="1.75" />
          </g>
          <g className="ic-pause-r">
            <rect className="ic-wash" x="13.75" y="4.5" width="4.5" height="15" rx="1.75" />
          </g>
        </>
      );
    case "stop":
      return (
        <g className="ic-stop">
          <rect className="ic-wash" x="5.25" y="5.25" width="13.5" height="13.5" rx="3.25" />
        </g>
      );
    case "bolt":
      return (
        <g className="ic-bolt">
          <path className="ic-wash" d="M13 2 4 14h7l-1 8 10-12h-7z" />
          <path d="M13 2 4 14h7l-1 8 10-12h-7z" />
        </g>
      );
    case "clock":
    case "sched":
      return (
        <>
          <circle className="ic-wash" cx="12" cy="12" r="9.5" />
          <circle cx="12" cy="12" r="9.5" />
          <path className="ic-hand" d="M12 7v5l3.4 2" />
        </>
      );
    case "info":
      return (
        <>
          <circle className="ic-wash" cx="12" cy="12" r="9.5" />
          <circle cx="12" cy="12" r="9.5" />
          <path d="M12 8h.01M12 11.5v4.8" />
        </>
      );
    case "home":
      return (
        <>
          <path className="ic-wash" d="M5.5 9.8 12 4l6.5 5.8V19a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2z" />
          <path d="M3.5 10.6 12 3.5l8.5 7.1M5.5 9.3V19a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V9.3M9.5 21v-5.5a2.5 2.5 0 0 1 5 0V21" />
        </>
      );
    case "user":
      return (
        <>
          <circle className="ic-wash" cx="12" cy="7" r="4" />
          <circle cx="12" cy="7" r="4" />
          <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
        </>
      );
    case "agent":
      return (
        <>
          <rect className="ic-wash" x="4" y="8" width="16" height="12" rx="2.2" />
          <path d="M12 8V4H8" />
          <rect x="4" y="8" width="16" height="12" rx="2.2" />
          <path d="M2 14h2M20 14h2" />
          <path className="ic-eyes" d="M9 13v2M15 13v2" />
        </>
      );
    case "comment":
      return (
        <>
          <path className="ic-wash" d="M5 3h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2z" />
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          <path className="ic-plus" d="M12 7v6M9 10h6" />
        </>
      );
    case "target":
      return (
        <>
          <circle className="ic-wash" cx="12" cy="12" r="9.5" />
          <circle cx="12" cy="12" r="9.5" />
          <path className="ic-rays" d="M12 6v2M12 16v2M6 12h2M16 12h2" />
          <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
        </>
      );
    case "at":
      return (
        <>
          <circle className="ic-wash" cx="12" cy="12" r="4" />
          <circle cx="12" cy="12" r="4" />
          <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
        </>
      );
    case "image":
      return (
        <>
          <rect className="ic-wash" x="3.5" y="3.5" width="17" height="17" rx="2.5" />
          <rect x="3" y="3" width="18" height="18" rx="2.5" />
          <circle cx="9" cy="8.75" r="1.5" />
          <path d="M21 15.5l-4.6-4.6a1.5 1.5 0 0 0-2.12 0L6.5 18.7" />
        </>
      );

    /* ── Distinct Context-Menu, Selection & Action Vocabulary ── */
    case "copyPath":
      return (
        <>
          <path className="ic-back" d="M15 4.5H6.5A2.5 2.5 0 0 0 4 7v8.5" />
          <g className="ic-front">
            <rect className="ic-wash" x="7" y="7.5" width="13.5" height="13.5" rx="2.5" />
            <rect x="7" y="7.5" width="13.5" height="13.5" rx="2.5" />
            <path d="M15.2 11.2l-2.8 6.1" />
          </g>
        </>
      );
    case "copyFullPath":
      return (
        <>
          <rect className="ic-wash" x="3.5" y="4" width="17" height="16" rx="2.5" />
          <rect x="3.5" y="4" width="17" height="16" rx="2.5" />
          <path d="M9.2 9l-2.4 6" />
          <path className="ic-nudge-right" d="M12.2 10.5h5.3M12.2 14.5h3.5" />
        </>
      );
    case "copyContext":
      return (
        <>
          <path className="ic-back" d="M15 3.5H6.5A2.5 2.5 0 0 0 4 6v9" />
          <g className="ic-front">
            <rect className="ic-wash" x="7" y="7" width="13.5" height="14" rx="2.5" />
            <rect x="7" y="7" width="13.5" height="14" rx="2.5" />
            <path d="M10.5 11.2h6.5M10.5 14.5h4.8M10.5 17.5h2.6" />
          </g>
        </>
      );
    case "copyId":
      return (
        <>
          <rect className="ic-wash" x="4" y="5" width="16" height="14" rx="2.5" />
          <rect x="4" y="5" width="16" height="14" rx="2.5" />
          <g className="ic-tilt">
            <path d="M10.2 8.5l-1.1 7M14.9 8.5l-1.1 7M7.8 10.6h8.6M7.4 13.6h8.6" />
          </g>
        </>
      );
    case "duplicate":
      return (
        <>
          <path className="ic-back" d="M15.5 6A2.5 2.5 0 0 0 13 3.5H6A2.5 2.5 0 0 0 3.5 6v7A2.5 2.5 0 0 0 6 15.5" />
          <g className="ic-front">
            <rect className="ic-wash" x="8" y="8.5" width="13" height="12.5" rx="2.5" />
            <rect x="8" y="8.5" width="13" height="12.5" rx="2.5" />
            <path className="ic-plus" d="M14.5 12v5.5M11.75 14.75h5.5" />
          </g>
        </>
      );
    case "paste":
      return (
        <>
          <rect className="ic-wash" x="3.5" y="4.5" width="17" height="17" rx="2.5" />
          <path className="ic-lid-lift" d="M9.5 3h5a1.5 1.5 0 0 1 1.5 1.5V6H8V4.5A1.5 1.5 0 0 1 9.5 3z" />
          <path d="M16 4.5h2A2.5 2.5 0 0 1 20.5 7v12a2.5 2.5 0 0 1-2.5 2.5H6A2.5 2.5 0 0 1 3.5 19V7A2.5 2.5 0 0 1 6 4.5h2" />
          <path d="M8.5 12h7M8.5 16h4.5" />
        </>
      );
    case "quote":
      return (
        <>
          <rect className="ic-wash" x="4" y="8" width="6" height="7" rx="1.8" />
          <rect className="ic-wash" x="14" y="8" width="6" height="7" rx="1.8" />
          <path
            className="ic-tile-a"
            d="M10 8H5.8A1.8 1.8 0 0 0 4 9.8v3.4A1.8 1.8 0 0 0 5.8 15H8v1.2A2.8 2.8 0 0 1 5.2 19H4.5"
          />
          <path
            className="ic-tile-b"
            d="M20 8h-4.2A1.8 1.8 0 0 0 14 9.8v3.4a1.8 1.8 0 0 0 1.8 1.8H18v1.2a2.8 2.8 0 0 1-2.8 2.8h-.7"
          />
        </>
      );
    case "annotate":
      return (
        <>
          <path
            className="ic-wash"
            d="M12 4H6a2.5 2.5 0 0 0-2.5 2.5v9A2.5 2.5 0 0 0 6 18h2.5l3 3 3-3H18a2.5 2.5 0 0 0 2.5-2.5V12H12z"
          />
          <path d="M12 4H6a2.5 2.5 0 0 0-2.5 2.5v9A2.5 2.5 0 0 0 6 18h2.5l3 3 3-3H18a2.5 2.5 0 0 0 2.5-2.5V12" />
          <path d="M8 10h4M8 13.5h5.5" />
          <g className="ic-nib">
            <path d="M18.5 3.5a1.8 1.8 0 0 1 2.5 2.5l-5.2 5.2-3 .6.6-3z" />
          </g>
        </>
      );
    case "fork":
      return (
        <>
          <circle className="ic-wash" cx="7" cy="6.25" r="2.25" />
          <circle className="ic-wash" cx="17" cy="6.25" r="2.25" />
          <path d="M12 16.5V14M12 14c0-2.5-5-2.8-5-5.5M12 14c0-2.5 5-2.8 5-5.5" />
          <circle cx="12" cy="18.75" r="2.25" />
          <circle className="ic-node" cx="7" cy="6.25" r="2.25" />
          <circle className="ic-node" cx="17" cy="6.25" r="2.25" />
        </>
      );
    case "newChat":
      return (
        <>
          <path
            className="ic-wash"
            d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5c-1.3 0-2.5-.3-3.6-.9L4 19.5l1.3-4.3A7.5 7.5 0 1 1 20 11.5z"
          />
          <path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5c-1.3 0-2.5-.3-3.6-.9L4 19.5l1.3-4.3A7.5 7.5 0 1 1 20 11.5z" />
          <path className="ic-plus" d="M12 8.2v6.6M8.7 11.5h6.6" />
        </>
      );
    case "revealFolder":
      return (
        <>
          <path
            className="ic-wash"
            d="M5 4h4.2a2 2 0 0 1 1.6.8l.9 1.2a2 2 0 0 0 1.6.8H18a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"
          />
          <path d="M20 12.5V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.6.8l.9 1.2a2 2 0 0 0 1.6.8H14" />
          <g className="ic-nudge-diag">
            <path d="M15.5 4.5h4.5V9" />
            <path d="M20 4.5l-6.5 6.5" />
          </g>
        </>
      );
    case "redo":
      return (
        <g className="ic-sweep-cw">
          <path d="M21 7v6h-6" />
          <path d="M3 17a9 9 0 0 1 15-6.7L21 13" />
        </g>
      );
    case "rotateCcw":
      return (
        <g className="ic-sweep-ccw">
          <path d="M3 12a9 9 0 1 0 9-9c-2.52 0-4.93 1-6.74 2.74L3 8" />
          <path d="M3 3v5h5" />
        </g>
      );
    case "closeOthers":
      return (
        <>
          <path className="ic-back" d="M15 4.5H6.5A2.5 2.5 0 0 0 4 7v8.5" />
          <g className="ic-front">
            <rect className="ic-wash" x="7" y="8" width="13.5" height="12.5" rx="2.5" />
            <rect x="7" y="8" width="13.5" height="12.5" rx="2.5" />
            <path className="ic-close" d="M11.75 12.25l4 4M15.75 12.25l-4 4" />
          </g>
        </>
      );
    case "formatCode":
      return (
        <>
          <path d="M4 6h8M8 10.5h10M8 15h8M4 19.5h10" />
          <path className="ic-star" d="M18 4l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z" />
        </>
      );
    case "minifyCode":
      return (
        <>
          <path d="M12 5.5v13" />
          <g className="ic-nudge-right">
            <path d="M3.5 12h5M6 9.5 8.5 12 6 14.5" />
          </g>
          <g className="ic-nudge-left">
            <path d="M20.5 12h-5M18 9.5 15.5 12 18 14.5" />
          </g>
        </>
      );
    case "zoom":
      return (
        <g className="ic-lens">
          <circle className="ic-wash" cx="11" cy="11" r="7.5" />
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
          <path className="ic-plus" d="M11 8v6M8 11h6" />
        </g>
      );
    case "download":
      return (
        <>
          <path d="M5 21h14" />
          <g className="ic-nudge-down">
            <path d="M12 3v12" />
            <path d="M7 10l5 5 5-5" />
          </g>
        </>
      );
    case "link":
      return (
        <g className="ic-tilt">
          <path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1" />
          <path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1" />
        </g>
      );
    case "globe":
      return (
        <>
          <circle className="ic-wash" cx="12" cy="12" r="9.5" />
          <circle cx="12" cy="12" r="10" />
          <path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20" />
        </>
      );
    case "monitor":
      return (
        <>
          <rect className="ic-wash" x="2" y="4" width="20" height="14" rx="2" />
          <rect x="2" y="4" width="20" height="14" rx="2" />
          <path d="M9 21h6M12 18v3" />
        </>
      );
    case "code":
      return (
        <>
          <path className="ic-nudge-left" d="M8 6l-6 6 6 6" />
          <path className="ic-nudge-right" d="M16 18l6-6-6-6" />
        </>
      );
    case "reply":
      return (
        <g className="ic-nudge-left">
          <path d="M9 17l-5-5 5-5" />
          <path d="M4 12h11a5 5 0 0 1 5 5v1" />
        </g>
      );
    case "compare":
      return (
        <>
          <path className="ic-wash" d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3z" />
          <path className="ic-split-r" d="M12 3v18" />
          <path d="M4 6a2 2 0 0 1 2-2h3v16H6a2 2 0 0 1-2-2zM15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3z" />
        </>
      );
    case "key":
      return (
        <g className="ic-tilt">
          <circle className="ic-wash" cx="7.5" cy="15.5" r="5" />
          <circle cx="7.5" cy="15.5" r="5.5" />
          <path d="M15.5 7.5l2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4M21 2l-9.6 9.6" />
        </g>
      );
    case "server":
      return (
        <>
          <rect className="ic-wash" x="2" y="2" width="20" height="8" rx="2" />
          <rect className="ic-wash" x="2" y="14" width="20" height="8" rx="2" />
          <rect x="2" y="2" width="20" height="8" rx="2" />
          <rect x="2" y="14" width="20" height="8" rx="2" />
          <path d="M6 6h.01M6 18h.01" />
        </>
      );
    case "bell":
      return (
        <g className="ic-tilt">
          <path className="ic-wash" d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
        </g>
      );
    default:
      return null;
  }
}
