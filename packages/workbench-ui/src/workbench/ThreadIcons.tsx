// Bespoke animated SVG icon suite for the conversation execution stream.
// Unified 18×18 geometric stroke grammar with subtle GPU/SVG live choreography per event kind.
import type { ToolKind } from "@ramulus/core";
import { Fragment, type ReactNode } from "react";

export type ThreadIconKind =
  | ToolKind
  | "code"
  | "think"
  | "cluster"
  | "compact"
  | "reply"
  | "work"
  | "plan"
  | "sending"
  | "waiting";

// Build both forms once. Keep history flat. Only live icons have moving HTML
// layers, so the SVG drawings can stay rasterized throughout the animation.
function glyph(parts: Record<string, ReactNode>) {
  const entries = Object.entries(parts);
  const still = (
    <svg viewBox="0 0 18 18" fill="none" aria-hidden="true">
      {entries.map(([name, art]) => (
        <Fragment key={name}>{art}</Fragment>
      ))}
    </svg>
  );
  const live = entries.map(([name, art]) => (
    <span key={name} className={`ti-layer ${name}`}>
      <svg viewBox="0 0 18 18" fill="none" aria-hidden="true">
        {art}
      </svg>
    </span>
  ));
  return { still, live };
}

const terminalFrame = <rect x="2.1" y="3.1" width="13.8" height="11.8" rx="3" />;
const track = <circle className="ti-track" cx="9" cy="9" r="6.2" />;
const clockArc = <path className="ti-chrono-arc" d="M9 2.8a6.2 6.2 0 0 1 6.2 6.2" />;

const pencil = glyph({
  "ti-inkline": <path d="M3 15.1h12" />,
  "ti-nib": (
    <>
      <path d="M11.6 2.9 14.3 5.6 7.5 12.4 4.2 13l.6-3.3 6.8-6.8Z" />
      <path d="m10.1 4.4 2.7 2.7" />
    </>
  ),
});
const cluster = glyph({
  "ti-orbit": (
    <g className="ti-orbit-slow">
      <path d="M9 2.4a6.6 6.6 0 0 1 5.7 3.3" />
      <path d="M9 15.6a6.6 6.6 0 0 1-5.7-3.3" />
      <circle cx="14.7" cy="5.7" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="3.3" cy="12.3" r="1.15" fill="currentColor" stroke="none" />
    </g>
  ),
  "ti-core": <path d="M9 5.6 12.1 9 9 12.4 5.9 9 9 5.6Z" />,
});
const completedClock = (
  <svg viewBox="0 0 18 18" fill="none" aria-hidden="true">
    {track}
    {clockArc}
    <path className="ti-check" d="M6.3 9.2 8.2 11 11.9 7.2" />
  </svg>
);

const icons = {
  think: glyph({
    "ti-mote-a": <circle cx="14.3" cy="3.9" r="1.05" fill="currentColor" stroke="none" />,
    "ti-mote-b": <circle cx="3.7" cy="14.1" r="0.85" fill="currentColor" stroke="none" />,
    "ti-spark": (
      <path
        className="ti-star"
        d="M9 2.9c.55 3.1 2.15 4.7 5.25 5.25-3.1.55-4.7 2.15-5.25 5.25-.55-3.1-2.15-4.7-5.25-5.25 3.1-.55 4.7-2.15 5.25-5.25Z"
      />
    ),
  }),
  compact: glyph({
    "ti-folds": (
      <>
        <path className="ti-fold-top" d="m5 2.4 4 2.9 4-2.9" />
        <path className="ti-fold-bottom" d="m5 15.6 4-2.9 4 2.9" />
      </>
    ),
    "ti-layer-stack": <rect x="2" y="7.6" width="14" height="2.8" rx="1.4" fill="currentColor" fillOpacity=".18" />,
  }),
  code: glyph({
    "ti-frame": terminalFrame,
    "ti-prompt": (
      <>
        <path d="M6.8 6.9 4.7 9 6.8 11.1" />
        <path d="M11.2 6.9 13.3 9 11.2 11.1" />
      </>
    ),
    "ti-cursor": <path d="M9.6 6.7 8.4 11.3" />,
  }),
  execute: glyph({
    "ti-frame": terminalFrame,
    "ti-prompt": <path d="M5.4 7.1 7.9 9.1 5.4 11.1" />,
    "ti-cursor": <path d="M9.7 11.3h3" />,
  }),
  read: glyph({
    "ti-frame": (
      <>
        <path d="M4.6 2.4h5.7l3.3 3.3v9.7a1.1 1.1 0 0 1-1.1 1.1H4.6a1.1 1.1 0 0 1-1.1-1.1V3.5a1.1 1.1 0 0 1 1.1-1.1Z" />
        <path d="M10.1 2.6v3.1h3.1" />
      </>
    ),
    "ti-scan-1": <path d="M6.1 8.5h5.2" />,
    "ti-scan-2": <path d="M6.1 10.9h5.2" />,
    "ti-scan-3": <path d="M6.1 13.3h3.2" />,
  }),
  search: glyph({
    "ti-lens": (
      <>
        <circle cx="8" cy="8" r="4.8" />
        <path d="m11.7 11.7 3.5 3.5" />
      </>
    ),
    "ti-lens-dot": <circle cx="8" cy="8" r="1.25" fill="currentColor" stroke="none" />,
  }),
  edit: pencil,
  write: pencil,
  fetch: glyph({
    "ti-globe": (
      <>
        <circle cx="8.2" cy="9.6" r="5.3" />
        <path d="M8.2 4.3c1.6 1.5 2.4 3.3 2.4 5.3s-.8 3.8-2.4 5.3c-1.6-1.5-2.4-3.3-2.4-5.3s.8-3.8 2.4-5.3Z" />
        <path d="M3.1 9.6h10.2" />
      </>
    ),
    "ti-wave-1": <path d="M12.6 3.5a3.4 3.4 0 0 1 2.7 2.7" />,
    "ti-wave-2": <path d="M13.7 1.8a5.6 5.6 0 0 1 3.2 3.2" />,
  }),
  agent: glyph({
    "ti-tree": (
      <>
        <circle cx="5.2" cy="4.6" r="2.1" />
        <circle cx="5.2" cy="13.4" r="1.6" />
        <path d="M5.2 6.7v5.1" />
      </>
    ),
    "ti-branch": <path d="M5.2 7.5c0 2.6 2.2 3.8 5.5 5.1" />,
    "ti-agent-node": <circle cx="12.8" cy="13.4" r="2.1" />,
  }),
  mcp: cluster,
  other: cluster,
  cluster,
  reply: glyph({
    "ti-quill-1": <path d="M3.2 5.4h11.6" />,
    "ti-quill-2": <path d="M3.2 9.1h9.4" />,
    "ti-quill-3": <path d="M3.2 12.8h6.4" />,
  }),
  work: glyph({
    "ti-dial": (
      <>
        {track}
        <path className="ti-hand" d="M9 5.8V9l2.3 1.4" />
      </>
    ),
    "ti-chrono-rotor": clockArc,
  }),
  plan: glyph({
    "ti-list": (
      <>
        <path d="M3.2 5.4 4.5 6.7 6.8 4.2" />
        <path d="M9.1 5.5h5.7" />
        <path d="M3.2 10.1 4.5 11.4 6.8 8.9" />
        <path d="M9.1 10.2h5.7" />
        <circle cx="4.8" cy="14" r="1" fill="currentColor" stroke="none" />
        <path d="M9.1 14h4.2" />
      </>
    ),
  }),
  sending: glyph({
    "ti-ring": track,
    "ti-launch": (
      <>
        <path d="M9 12.2V6.1" />
        <path d="M6.4 8.5 9 5.9l2.6 2.6" />
      </>
    ),
  }),
  waiting: glyph({
    "ti-alert": (
      <>
        {track}
        <path d="M9 5.5v4.1" />
        <circle cx="9" cy="12.3" r="0.95" fill="currentColor" stroke="none" />
      </>
    ),
  }),
} satisfies Record<ThreadIconKind, ReturnType<typeof glyph>>;

export function ThreadIcon({
  kind,
  live = false,
  failed = false,
  done = false,
  cls = "",
}: {
  kind: ThreadIconKind;
  live?: boolean;
  failed?: boolean;
  done?: boolean;
  cls?: string;
}) {
  const active = live && !done && !failed;
  const classes = `ti ti-${kind}${active ? " is-live" : ""}${failed ? " is-failed" : ""}${done ? " is-done" : ""}${cls ? ` ${cls}` : ""}`;
  const icon = icons[kind];
  return (
    <span className={classes} aria-hidden="true">
      {kind === "work" && done ? completedClock : active ? icon.live : icon.still}
    </span>
  );
}
