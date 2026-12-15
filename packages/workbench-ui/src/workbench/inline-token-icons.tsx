// Bespoke 16x16 sculpted duotone icons for inline mention/command tokens
// (shared by ComposerEditor NodeViews, UserMessageContent HTML/React chips, and ComposerTriggerPop).
// Purpose-built for 13-14px optical clarity so micro-marks stay crisp, warm, and legible at inline prose scale.
import type { Mention } from "@ramulus/core";
import type { JSX } from "react";

export type InlineTokenIconKind =
  | Mention["kind"]
  | "goal"
  | "session"
  | "coordination"
  | "assignment"
  | "report"
  | "question"
  | "project"
  | "companion"
  | "matter"
  | "design"
  | "spec"
  | "plan"
  | "computer"
  | "terminal"
  | "browser"
  | "artifact"
  | "diff"
  | "host";

const SVG_NS = "http://www.w3.org/2000/svg";

type SvgPrimitive =
  | { id: string; tag: "path"; attrs: Record<string, string> }
  | { id: string; tag: "rect"; attrs: Record<string, string> }
  | { id: string; tag: "circle"; attrs: Record<string, string> };

const TOKEN_ICON_SPEC: Record<InlineTokenIconKind, readonly SvgPrimitive[]> = {
  goal: [
    {
      id: "target",
      tag: "circle",
      attrs: {
        cx: "8",
        cy: "8",
        r: "6",
        fill: "currentColor",
        "fill-opacity": "0.11",
        stroke: "currentColor",
        "stroke-width": "1.3",
      },
    },
    {
      id: "ring",
      tag: "circle",
      attrs: { cx: "8", cy: "8", r: "3.3", fill: "none", stroke: "currentColor", "stroke-width": "1.25" },
    },
    { id: "center", tag: "circle", attrs: { cx: "8", cy: "8", r: "1.25", fill: "currentColor" } },
    {
      id: "dart",
      tag: "path",
      attrs: {
        d: "M9.6 6.4 13.8 2.2M11.6 2.2h2.2v2.2",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.3",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],

  // Sculpted folded page with soft duotone body & crisp dog-ear fold (zero cramped inner text lines).
  file: [
    {
      id: "body-wash",
      tag: "path",
      attrs: {
        d: "M4.75 2h4.2L12.75 5.8v6.45A1.75 1.75 0 0 1 11 14H4.75A1.75 1.75 0 0 1 3 12.25V3.75A1.75 1.75 0 0 1 4.75 2Z",
        fill: "currentColor",
        "fill-opacity": "0.15",
      },
    },
    {
      id: "fold-wash",
      tag: "path",
      attrs: {
        d: "M8.95 2v2.45c0 .75.6 1.35 1.35 1.35h2.45L8.95 2Z",
        fill: "currentColor",
        "fill-opacity": "0.34",
      },
    },
    {
      id: "outline",
      tag: "path",
      attrs: {
        d: "M8.95 2H4.75A1.75 1.75 0 0 0 3 3.75v8.5C3 13.22 3.78 14 4.75 14H11a1.75 1.75 0 0 0 1.75-1.75V5.8L8.95 2Z",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.35",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
    {
      id: "crease",
      tag: "path",
      attrs: {
        d: "M8.95 2.15v2.3c0 .75.6 1.35 1.35 1.35h2.3",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.3",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],

  // Sculpted speech-bubble with a gleaming 4-point spark core (replaces boxy robot face).
  agent: [
    {
      id: "bubble",
      tag: "path",
      attrs: {
        d: "M8 2.25c3.45 0 6 2.25 6 5.25s-2.55 5.25-6 5.25c-.86 0-1.68-.14-2.42-.4l-2.38.92a.45.45 0 0 1-.59-.54l.56-1.92A4.84 4.84 0 0 1 2 7.5c0-3 2.55-5.25 6-5.25Z",
        fill: "currentColor",
        "fill-opacity": "0.15",
        stroke: "currentColor",
        "stroke-width": "1.35",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
    {
      id: "core-spark",
      tag: "path",
      attrs: {
        d: "M8 4.85c.28 1.5.95 2.17 2.45 2.45-1.5.28-2.17.95-2.45 2.45-.28-1.5-.95-2.17-2.45-2.45 1.5-.28 2.17-.95 2.45-2.45Z",
        fill: "currentColor",
      },
    },
  ],

  // Organic Git branch with crisp filled circular nodes & smooth Bezier curve.
  worktree: [
    {
      id: "halo-top",
      tag: "circle",
      attrs: { cx: "4.75", cy: "3.75", r: "2.8", fill: "currentColor", "fill-opacity": "0.18" },
    },
    {
      id: "halo-branch",
      tag: "circle",
      attrs: { cx: "11.5", cy: "5.25", r: "2.8", fill: "currentColor", "fill-opacity": "0.18" },
    },
    {
      id: "stem",
      tag: "path",
      attrs: {
        d: "M4.75 5.2v5.6M11.5 6.8c0 2.55-1.55 3.65-4.15 4.2l-1.3.28",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.5",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
    { id: "node-top", tag: "circle", attrs: { cx: "4.75", cy: "3.75", r: "1.75", fill: "currentColor" } },
    { id: "node-base", tag: "circle", attrs: { cx: "4.75", cy: "12.25", r: "1.75", fill: "currentColor" } },
    { id: "node-branch", tag: "circle", attrs: { cx: "11.5", cy: "5.25", r: "1.75", fill: "currentColor" } },
  ],

  // Apple/OpenAI-style twin concave 4-point sparkles (smooth filled curves, zero jagged strokes).
  skill: [
    {
      id: "primary-star",
      tag: "path",
      attrs: {
        d: "M6.8 3.2c.52 3.1 1.78 4.36 4.88 4.88-3.1.52-4.36 1.78-4.88 4.88-.52-3.1-1.78-4.36-4.88-4.88 3.1-.52 4.36-1.78 4.88-4.88Z",
        fill: "currentColor",
        "fill-opacity": "0.92",
      },
    },
    {
      id: "companion-star",
      tag: "path",
      attrs: {
        d: "M12.3 1.6c.24 1.38.82 1.96 2.2 2.2-1.38.24-1.96.82-2.2 2.2-.24-1.38-.82-1.96-2.2-2.2 1.38-.24 1.96-.82 2.2-2.2Z",
        fill: "currentColor",
        "fill-opacity": "0.48",
      },
    },
  ],

  // Tactile rounded squircle command keycap with poised diagonal slash inside.
  command: [
    {
      id: "keycap",
      tag: "rect",
      attrs: {
        x: "2.25",
        y: "2.25",
        width: "11.5",
        height: "11.5",
        rx: "3.4",
        fill: "currentColor",
        "fill-opacity": "0.16",
        stroke: "currentColor",
        "stroke-width": "1.35",
      },
    },
    {
      id: "slash",
      tag: "path",
      attrs: {
        d: "M9.45 5.15 6.55 10.85",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.55",
        "stroke-linecap": "round",
      },
    },
  ],

  // Sculpted session-history arc with resumable caret (distinct from `terminal` `>_` box).
  session: [
    {
      id: "dial",
      tag: "circle",
      attrs: { cx: "8.2", cy: "8", r: "5.4", fill: "currentColor", "fill-opacity": "0.13" },
    },
    {
      id: "arc",
      tag: "path",
      attrs: {
        d: "M2.75 8a5.45 5.45 0 1 0 1.85-4.1L2.9 5.5M2.85 2.7v2.8h2.8",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.32",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
    {
      id: "resume",
      tag: "path",
      attrs: {
        d: "M7.2 6.1 10.6 8 7.2 9.9V6.1Z",
        fill: "currentColor",
      },
    },
  ],

  // Connected orchestration graph nodes (Coordination / DAG).
  coordination: [
    {
      id: "edges",
      tag: "path",
      attrs: {
        d: "M5 8h3.2M8.2 8 10.7 4.7M8.2 8l2.5 3.3",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.35",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
    {
      id: "n-root",
      tag: "circle",
      attrs: { cx: "3.75", cy: "8", r: "2", fill: "currentColor", "fill-opacity": "0.28" },
    },
    { id: "n-root-core", tag: "circle", attrs: { cx: "3.75", cy: "8", r: "1.2", fill: "currentColor" } },
    { id: "n-top", tag: "circle", attrs: { cx: "11.8", cy: "4.2", r: "1.65", fill: "currentColor" } },
    { id: "n-bot", tag: "circle", attrs: { cx: "11.8", cy: "11.8", r: "1.65", fill: "currentColor" } },
  ],

  // Focused task badge with rounded frame & check (Assignment).
  assignment: [
    {
      id: "card",
      tag: "rect",
      attrs: {
        x: "2.25",
        y: "2.25",
        width: "11.5",
        height: "11.5",
        rx: "3.2",
        fill: "currentColor",
        "fill-opacity": "0.14",
        stroke: "currentColor",
        "stroke-width": "1.3",
      },
    },
    {
      id: "check",
      tag: "path",
      attrs: {
        d: "M5.4 8.2 7.2 10l3.5-3.8",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.45",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],

  // Structured findings clipboard with ascending summary bars (Agent Report — distinct from Spec).
  report: [
    {
      id: "sheet",
      tag: "rect",
      attrs: {
        x: "2.75",
        y: "2.75",
        width: "10.5",
        height: "11.25",
        rx: "2.3",
        fill: "currentColor",
        "fill-opacity": "0.14",
        stroke: "currentColor",
        "stroke-width": "1.3",
      },
    },
    {
      id: "clip",
      tag: "rect",
      attrs: { x: "5.7", y: "1.6", width: "4.6", height: "2.1", rx: "1", fill: "currentColor" },
    },
    {
      id: "bars",
      tag: "path",
      attrs: {
        d: "M5.5 11.4V9.3M8 11.4V7.4M10.5 11.4V5.8",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.45",
        "stroke-linecap": "round",
      },
    },
  ],

  // Question bubble with dot (Cross-Agent Question).
  question: [
    {
      id: "ring",
      tag: "circle",
      attrs: {
        cx: "8",
        cy: "8",
        r: "5.75",
        fill: "currentColor",
        "fill-opacity": "0.14",
        stroke: "currentColor",
        "stroke-width": "1.3",
      },
    },
    {
      id: "qmark",
      tag: "path",
      attrs: {
        d: "M6.5 6.3a1.6 1.6 0 1 1 2.4 1.4c-.6.35-.9.75-.9 1.3",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.35",
        "stroke-linecap": "round",
      },
    },
    { id: "qdot", tag: "circle", attrs: { cx: "8", cy: "11.1", r: "0.8", fill: "currentColor" } },
  ],

  // Rounded project folder container.
  project: [
    {
      id: "folder",
      tag: "path",
      attrs: {
        d: "M2.4 5a1.8 1.8 0 0 1 1.8-1.8h2.3l1.3 1.4h4a1.8 1.8 0 0 1 1.8 1.8v5a1.8 1.8 0 0 1-1.8 1.8H4.2a1.8 1.8 0 0 1-1.8-1.8V5Z",
        fill: "currentColor",
        "fill-opacity": "0.16",
        stroke: "currentColor",
        "stroke-width": "1.3",
        "stroke-linejoin": "round",
      },
    },
  ],

  // Warm Companion mark.
  companion: [
    {
      id: "pad",
      tag: "path",
      attrs: {
        d: "M8 7.6c1.9 0 3.2 1.45 3.2 2.9 0 1.2-.95 2-2.1 2-.5 0-.8-.15-1.1-.15s-.6.15-1.1.15c-1.15 0-2.1-.8-2.1-2 0-1.45 1.3-2.9 3.2-2.9Z",
        fill: "currentColor",
        "fill-opacity": "0.24",
        stroke: "currentColor",
        "stroke-width": "1.25",
      },
    },
    { id: "toe1", tag: "circle", attrs: { cx: "4.6", cy: "6.4", r: "1.15", fill: "currentColor" } },
    { id: "toe2", tag: "circle", attrs: { cx: "6.9", cy: "4.6", r: "1.15", fill: "currentColor" } },
    { id: "toe3", tag: "circle", attrs: { cx: "9.3", cy: "4.6", r: "1.15", fill: "currentColor" } },
    { id: "toe4", tag: "circle", attrs: { cx: "11.5", cy: "6.4", r: "1.15", fill: "currentColor" } },
  ],

  // Companion Matter sculpted 4-point compass diamond inside soft badge (distinct from Goal bullseye).
  matter: [
    {
      id: "outer",
      tag: "rect",
      attrs: {
        x: "2.25",
        y: "2.25",
        width: "11.5",
        height: "11.5",
        rx: "3.4",
        fill: "currentColor",
        "fill-opacity": "0.14",
        stroke: "currentColor",
        "stroke-width": "1.25",
      },
    },
    {
      id: "compass",
      tag: "path",
      attrs: {
        d: "M8 4.2 9.4 6.6 11.8 8 9.4 9.4 8 11.8 6.6 9.4 4.2 8 6.6 6.6 8 4.2Z",
        fill: "currentColor",
        "fill-opacity": "0.85",
      },
    },
  ],

  // Design nib + bezier anchor mark (echoes 24px design pen nib).
  design: [
    {
      id: "nib-body",
      tag: "path",
      attrs: {
        d: "M12.6 8.8 11.4 3.5 2.4 2.4l1.1 9 5.3 1.2 3.8-3.8Z",
        fill: "currentColor",
        "fill-opacity": "0.17",
        stroke: "currentColor",
        "stroke-width": "1.25",
        "stroke-linejoin": "round",
      },
    },
    {
      id: "nib-slit",
      tag: "path",
      attrs: {
        d: "M2.7 2.7 7.1 7.1M8.8 12.6l3.8-3.8 1.5 1.5-3.8 3.8-1.5-1.5Z",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.25",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
    { id: "nib-hole", tag: "circle", attrs: { cx: "7.8", cy: "7.8", r: "1.15", fill: "currentColor" } },
  ],

  // Spec validated blueprint page with dog-ear fold & crisp checkmark (echoes 24px spec icon).
  spec: [
    {
      id: "doc",
      tag: "path",
      attrs: {
        d: "M9 2H4.75A1.75 1.75 0 0 0 3 3.75v8.5C3 13.22 3.78 14 4.75 14h6.5A1.75 1.75 0 0 0 13 12.25V6L9 2Z",
        fill: "currentColor",
        "fill-opacity": "0.14",
        stroke: "currentColor",
        "stroke-width": "1.3",
        "stroke-linejoin": "round",
      },
    },
    {
      id: "fold",
      tag: "path",
      attrs: {
        d: "M9 2.2v2.3c0 .8.7 1.5 1.5 1.5h2.3",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.2",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
    {
      id: "spec-check",
      tag: "path",
      attrs: {
        d: "M5.7 9.6 7.3 11.2 10.4 7.9",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.4",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],

  // Scheduled Plan clock ring.
  plan: [
    {
      id: "clock",
      tag: "circle",
      attrs: {
        cx: "8",
        cy: "8",
        r: "5.75",
        fill: "currentColor",
        "fill-opacity": "0.14",
        stroke: "currentColor",
        "stroke-width": "1.3",
      },
    },
    {
      id: "hands",
      tag: "path",
      attrs: {
        d: "M8 5v3.2l2.2 1.3",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.4",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],

  // Computer display monitor.
  computer: [
    {
      id: "screen",
      tag: "rect",
      attrs: {
        x: "2.2",
        y: "2.8",
        width: "11.6",
        height: "8.2",
        rx: "2.1",
        fill: "currentColor",
        "fill-opacity": "0.15",
        stroke: "currentColor",
        "stroke-width": "1.3",
      },
    },
    {
      id: "stand",
      tag: "path",
      attrs: {
        d: "M5.8 13.3h4.4M8 11v2.3",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.35",
        "stroke-linecap": "round",
      },
    },
  ],

  // Artifact package badge.
  artifact: [
    {
      id: "box",
      tag: "path",
      attrs: {
        d: "M8 2.2 13.2 5v6L8 13.8 2.8 11V5L8 2.2Z",
        fill: "currentColor",
        "fill-opacity": "0.16",
        stroke: "currentColor",
        "stroke-width": "1.3",
        "stroke-linejoin": "round",
      },
    },
    {
      id: "seam",
      tag: "path",
      attrs: {
        d: "M2.8 5 8 7.8 13.2 5M8 7.8v6",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.2",
        "stroke-linejoin": "round",
      },
    },
  ],

  // Split dual-pane Diff compare (`+|−` across divider).
  diff: [
    {
      id: "right-wash",
      tag: "path",
      attrs: {
        d: "M8 2.4h3.5A2.1 2.1 0 0 1 13.6 4.5v7a2.1 2.1 0 0 1-2.1 2.1H8V2.4Z",
        fill: "currentColor",
        "fill-opacity": "0.18",
      },
    },
    {
      id: "frame",
      tag: "rect",
      attrs: {
        x: "2.25",
        y: "2.4",
        width: "11.5",
        height: "11.2",
        rx: "2.4",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.3",
      },
    },
    {
      id: "divider",
      tag: "path",
      attrs: {
        d: "M8 2.4v11.2M4.4 8h2.2M9.6 8h2.2M10.7 6.9v2.2",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.3",
        "stroke-linecap": "round",
      },
    },
  ],

  // Sculpted terminal frame with crisp chevron prompt & baseline cursor.
  terminal: [
    {
      id: "frame",
      tag: "rect",
      attrs: {
        x: "2.25",
        y: "3",
        width: "11.5",
        height: "10",
        rx: "2.2",
        fill: "currentColor",
        "fill-opacity": "0.15",
        stroke: "currentColor",
        "stroke-width": "1.3",
      },
    },
    {
      id: "prompt",
      tag: "path",
      attrs: {
        d: "M5 6.3 7.2 8.2 5 10.1",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.35",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
    {
      id: "cursor",
      tag: "path",
      attrs: {
        d: "M8.6 10.1h2.4",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.35",
        "stroke-linecap": "round",
      },
    },
  ],

  // Sculpted globe for live Host browser sessions.
  browser: [
    {
      id: "globe",
      tag: "circle",
      attrs: {
        cx: "8",
        cy: "8",
        r: "5.5",
        fill: "currentColor",
        "fill-opacity": "0.14",
      },
    },
    {
      id: "ring",
      tag: "path",
      attrs: {
        d: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM2.75 8h10.5M8 2.6c1.6 1.55 2.4 3.4 2.4 5.4s-.8 3.85-2.4 5.4c-1.6-1.55-2.4-3.4-2.4-5.4S6.4 4.15 8 2.6Z",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.25",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
    },
  ],

  // Remote/local Host server stack.
  host: [
    {
      id: "top",
      tag: "rect",
      attrs: {
        x: "2.5",
        y: "2.8",
        width: "11",
        height: "4.4",
        rx: "1.6",
        fill: "currentColor",
        "fill-opacity": "0.16",
        stroke: "currentColor",
        "stroke-width": "1.25",
      },
    },
    {
      id: "bot",
      tag: "rect",
      attrs: {
        x: "2.5",
        y: "8.8",
        width: "11",
        height: "4.4",
        rx: "1.6",
        fill: "currentColor",
        "fill-opacity": "0.16",
        stroke: "currentColor",
        "stroke-width": "1.25",
      },
    },
    { id: "led1", tag: "circle", attrs: { cx: "5", cy: "5", r: "0.75", fill: "currentColor" } },
    { id: "led2", tag: "circle", attrs: { cx: "5", cy: "11", r: "0.75", fill: "currentColor" } },
  ],
};

/** Preserve the wire command and never reinterpret a same-named skill. */
export function tokenIconKind<T extends string>(kind: T, ref: string): T | "goal" {
  return kind === "command" && (ref === "goal" || ref === "autopilot" || ref === "grind") ? "goal" : kind;
}

function resolveKind(kind: string): InlineTokenIconKind {
  return kind in TOKEN_ICON_SPEC ? (kind as InlineTokenIconKind) : "file";
}

/** Builds a crisp 16x16 inline token SVG DOM node for ProseMirror NodeViews. */
export function createInlineTokenSvgElement(kind: string): SVGSVGElement {
  const k = resolveKind(kind);
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("class", "im-svg");
  svg.setAttribute("aria-hidden", "true");
  for (const prim of TOKEN_ICON_SPEC[k]) {
    const el = document.createElementNS(SVG_NS, prim.tag);
    for (const [attr, val] of Object.entries(prim.attrs)) {
      el.setAttribute(attr, val);
    }
    svg.appendChild(el);
  }
  return svg;
}

/** Serializes the exact 16x16 inline token SVG string for Markdown HTML mention hydration. */
export function renderInlineTokenSvgHtml(kind: string): string {
  const k = resolveKind(kind);
  const body = TOKEN_ICON_SPEC[k]
    .map((prim) => {
      const attrs = Object.entries(prim.attrs)
        .map(([a, v]) => `${a}="${v}"`)
        .join(" ");
      return `<${prim.tag} ${attrs}/>`;
    })
    .join("");
  return `<svg class="im-svg" viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;
}

/** React component rendering the exact same 16x16 sculpted inline token icon. */
export function InlineTokenIcon({
  kind,
  className = "im-svg",
}: {
  kind: InlineTokenIconKind;
  className?: string;
}): JSX.Element {
  const prims = TOKEN_ICON_SPEC[resolveKind(kind)];
  return (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
      {prims.map((prim) => {
        const a = prim.attrs;
        if (prim.tag === "circle") {
          return (
            <circle
              key={prim.id}
              cx={a.cx}
              cy={a.cy}
              r={a.r}
              fill={a.fill}
              fillOpacity={a["fill-opacity"]}
              stroke={a.stroke}
              strokeWidth={a["stroke-width"]}
            />
          );
        }
        if (prim.tag === "rect") {
          return (
            <rect
              key={prim.id}
              x={a.x}
              y={a.y}
              width={a.width}
              height={a.height}
              rx={a.rx}
              fill={a.fill}
              fillOpacity={a["fill-opacity"]}
              stroke={a.stroke}
              strokeWidth={a["stroke-width"]}
            />
          );
        }
        return (
          <path
            key={prim.id}
            d={a.d}
            fill={a.fill}
            fillOpacity={a["fill-opacity"]}
            stroke={a.stroke}
            strokeWidth={a["stroke-width"]}
            strokeLinecap={a["stroke-linecap"] as "round" | undefined}
            strokeLinejoin={a["stroke-linejoin"] as "round" | undefined}
          />
        );
      })}
    </svg>
  );
}
