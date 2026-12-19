// Single-layer @tiptap/core rich-token composer editor:
// - Minimal schema (Doc, Paragraph, Text, HardBreak, atomic InlineToken) — zero starter-kit bloat.
// - Lightweight DOM NodeView rendering 5 semantic pill roles (@file/#diff, @agent, @worktree, /skill, /command).
// - ProseMirror Decorations for live Markdown structure (fenced code blocks, headings, hanging-indent lists,
//   blockquotes, inline code, emphasis, links), active-trigger highlighting, and ghost argument hints.
// - 50ms Safari/iOS WebKit compositionend IME guard before Enter send.
// - Syntax-aware @, /, # trigger detection (suppressed in code fences, backticks, and ## headings),
//   HTML->Markdown smart paste, URL-over-selection link wrapping, intelligent long-paste classification,
//   list/quote newline continuation, Tab indentation, and lossless token hydration across drafts.

import { type Mention, unscopeIdentifier } from "@ramulus/core";
import { Editor, Extension, mergeAttributes, Node as TiptapNode } from "@tiptap/core";
import { history, redo, undo } from "@tiptap/pm/history";
import { keymap } from "@tiptap/pm/keymap";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { useOptionalHostStore } from "../host.tsx";
import { draftReferences, pastedReference } from "../model/reference-paste.ts";
import { isKeyboardAnimating, subscribeKeyboardAnimating } from "../shell/keyboard-anim-state.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { composerSelection, rememberSelection } from "../state/composer-selection.ts";
import { isSystemShortcut } from "../state/shortcuts.ts";
import { createInlineTokenSvgElement, tokenIconKind } from "./inline-token-icons.tsx";
import {
  analyzeComposerDoc,
  buildDocContentFromTextAndTokens,
  type ComposerDocAnalysis,
  classifyLongPaste,
  computeActiveSyntaxKey,
  computeNewlineContinuation,
  htmlToCleanMarkdown,
  isTriggerSuppressedAtSelection,
  type LongPasteClassification,
  looksLikeSingleUrl,
  safeCodeFence,
} from "./model/composer-markdown.ts";

export type TriggerKind = "@" | "/" | "#";
export type ComposerFormatAction = "bold" | "italic" | "code" | "fence" | "list" | "quote";

export interface ComposerTrigger {
  kind: TriggerKind;
  query: string;
  from: number;
  to: number;
  /** True when the trigger starts at the very beginning of the first paragraph (position 1). */
  atStart: boolean;
}

export interface InlineTokenSpec {
  kind: Mention["kind"];
  ref: string;
  label: string;
  token: string;
  invokeText?: string;
  gitStatus?: Mention["gitStatus"];
  argumentHint?: string | null;
  commandId?: string;
}

export interface LeadingCommandState {
  ref: string;
  label: string;
  token: string;
  commandId: string | null;
  argumentHint: string | null;
  args: string;
}

export interface ComposerEditorHandle {
  focus: () => void;
  blur: () => void;
  insertToken: (spec: InlineTokenSpec, replaceRange?: { from: number; to: number }) => void;
  /** Inserts or replaces an anchored leading `/command` pill at the start of the document. */
  armCommand: (spec: InlineTokenSpec, replaceRange?: { from: number; to: number }) => void;
  /** Replaces the leading trigger symbol (e.g. `@` → `/`) while keeping focus and caret intact. */
  switchTrigger: (nextKind: TriggerKind, range: { from: number; to: number }) => void;
  /** Inserts a trigger symbol (`@`, `/`, `#`) at the caret (with smart leading space) and focuses the editor. */
  triggerSymbol: (kind: TriggerKind) => void;
  /** Alias for `triggerSymbol("@")`. */
  triggerMention: () => void;
  insertText: (text: string, replaceRange?: { from: number; to: number }) => void;
  setText: (text: string, tokens?: readonly Mention[]) => void;
  /** Applies a Markdown formatting action at the current selection without losing focus. */
  format: (action: ComposerFormatAction) => void;
  clear: () => void;
  isEmpty: () => boolean;
  getTokens: () => Mention[];
  getLeadingCommand: () => LeadingCommandState | null;
}

export interface ComposerEditorProps {
  selectionTarget?: string | undefined;
  value: string;
  /** Enable single-reference paste for Workbench and Companion conversations. */
  workspaceId?: string | undefined;
  /** Optional persisted or recalled Mention tokens to hydrate as live atomic inline chips. */
  tokens?: readonly Mention[] | undefined;
  placeholder: string;
  ariaLabel: string;
  className?: string | undefined;
  disabled?: boolean;
  expanded?: boolean;
  autoFocus?: boolean;
  /** Enables live Markdown visual decorations (code fences, hanging-indent lists, headings, inline code). Default true. */
  markdownDecorations?: boolean;
  /** Enables HTML->Markdown rich paste & URL-over-selection link wrapping. Default true. */
  smartPaste?: boolean;
  enterKeyHint?: "enter" | "done" | "go" | "next" | "previous" | "search" | "send";
  /** True while the parent trigger popover is visible, activating inline query highlight decoration. */
  triggerOpen?: boolean;
  /** Called whenever editor text or embedded tokens change. */
  onChange: (text: string, tokens: Mention[]) => void;
  /** Called whenever active @ / # trigger state changes at the caret. */
  onTriggerChange?: (trigger: ComposerTrigger | null) => void;
  /** Called whenever the leading armed `/command` pill or its trailing argument text changes. */
  onLeadingCommandChange?: (cmd: LeadingCommandState | null) => void;
  /** Return true if the parent handled the keydown (e.g. menu navigation, send, expand, recall). */
  onKeyDown?: (event: KeyboardEvent) => boolean | void;
  /** Called when clipboard paste contains image/binary files. */
  onPasteFiles?: (files: File[]) => void;
  /** Called when pasted text should collapse into a previewable snippet chip; return true to consume paste. */
  onPasteLongText?: (text: string, meta?: LongPasteClassification) => boolean;
  onFocus?: () => void;
  onBlur?: () => void;
}

const IME_GUARD_MS = 50;

const HistoryExtension = Extension.create({
  name: "composerHistory",
  addProseMirrorPlugins() {
    return [
      history(),
      keymap({
        "Mod-z": undo,
        "Mod-Shift-z": redo,
        "Mod-y": redo,
      }),
    ];
  },
});

const DocNode = TiptapNode.create({
  name: "doc",
  topNode: true,
  content: "paragraph+",
});

const ParagraphNode = TiptapNode.create({
  name: "paragraph",
  group: "block",
  content: "inline*",
  parseHTML() {
    return [{ tag: "p" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["p", mergeAttributes(HTMLAttributes), 0];
  },
});

const TextNode = TiptapNode.create({
  name: "text",
  group: "inline",
});

const HardBreakNode = TiptapNode.create({
  name: "hardBreak",
  inline: true,
  group: "inline",
  selectable: false,
  parseHTML() {
    return [{ tag: "br" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["br", mergeAttributes(HTMLAttributes)];
  },
});

function createTokenIconElement(kind: string, gitStatus: string): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "im-ico";
  wrap.setAttribute("aria-hidden", "true");
  wrap.appendChild(createInlineTokenSvgElement(kind));

  if (kind === "file" && gitStatus) {
    const dot = document.createElement("span");
    dot.className = "im-git-dot";
    dot.dataset.status = gitStatus;
    wrap.appendChild(dot);
  }
  return wrap;
}

const InlineTokenNode = TiptapNode.create({
  name: "inlineToken",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      kind: {
        default: "file",
        parseHTML: (el) => el.getAttribute("data-token-kind") || el.getAttribute("kind") || "file",
      },
      ref: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-token-ref") || el.getAttribute("ref") || "",
      },
      label: {
        default: "",
        parseHTML: (el) =>
          el.getAttribute("data-token-label") ||
          el.getAttribute("label") ||
          el.querySelector(".im-lbl")?.textContent ||
          el.textContent ||
          "",
      },
      token: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-token-raw") || el.getAttribute("token") || "",
      },
      invokeText: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-token-invoke") || el.getAttribute("invokeText") || "",
      },
      gitStatus: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-git-status") || el.getAttribute("gitStatus") || "",
      },
      argumentHint: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-token-arg-hint") || el.getAttribute("argumentHint") || "",
      },
      commandId: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-token-command-id") || el.getAttribute("commandId") || "",
      },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-token-kind]" }];
  },
  renderHTML({ node }) {
    const kind = String(node.attrs.kind || "file");
    const rawRef = String(node.attrs.ref || "");
    const cleanRef = kind === "agent" || kind === "worktree" ? unscopeIdentifier(rawRef) : rawRef;
    const label = String(node.attrs.label || cleanRef);
    const token = String(node.attrs.token || "");
    const invokeText = String(node.attrs.invokeText || "");
    const gitStatus = String(node.attrs.gitStatus || "");
    const argumentHint = String(node.attrs.argumentHint || "");
    const commandId = String(node.attrs.commandId || "");
    return [
      "span",
      mergeAttributes({
        class: `inline-material is-${kind} has-ico`,
        "data-token-kind": kind,
        "data-token-ref": cleanRef,
        "data-token-label": label,
        ...(token ? { "data-token-raw": token } : {}),
        ...(invokeText ? { "data-token-invoke": invokeText } : {}),
        ...(gitStatus ? { "data-git-status": gitStatus } : {}),
        ...(argumentHint ? { "data-token-arg-hint": argumentHint } : {}),
        ...(commandId ? { "data-token-command-id": commandId } : {}),
        contenteditable: "false",
      }),
      label,
    ];
  },
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement("span");
      const update = (n: PMNode) => {
        const kind = String(n.attrs.kind || "file");
        const ref = String(n.attrs.ref || "");
        const label = String(n.attrs.label || ref);
        const gitStatus = String(n.attrs.gitStatus || "");
        const argHint = String(n.attrs.argumentHint || "");
        dom.className = `inline-material is-${kind} has-ico${gitStatus ? " has-git" : ""}`;
        dom.dataset.tokenKind = kind;
        dom.dataset.tokenRef = ref;
        if (gitStatus) dom.dataset.gitStatus = gitStatus;
        else delete dom.dataset.gitStatus;
        dom.setAttribute("contenteditable", "false");
        const token = String(n.attrs.token || "");
        dom.title = token.includes("ramulus://")
          ? token
          : kind === "command" && argHint
            ? `${label} ${argHint}`
            : kind === "file"
              ? ref
              : label;
        dom.textContent = "";
        dom.appendChild(createTokenIconElement(tokenIconKind(kind, ref), gitStatus));
        const textSpan = document.createElement("span");
        textSpan.className = "im-lbl";
        textSpan.textContent = label;
        dom.appendChild(textSpan);
      };
      update(node);
      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== "inlineToken") return false;
          update(updatedNode);
          return true;
        },
        ignoreMutation: () => true,
      };
    };
  },
  renderText({ node }) {
    return String(node.attrs.token || node.attrs.ref || "");
  },
});

/** Extracts the leading armed `/command` pill if it occupies the very start of the document. */
function extractLeadingCommand(doc: PMNode): LeadingCommandState | null {
  const firstBlock = doc.firstChild;
  if (!firstBlock || firstBlock.childCount === 0) return null;
  const firstInline = firstBlock.firstChild;
  if (!firstInline || firstInline.type.name !== "inlineToken" || firstInline.attrs.kind !== "command") {
    return null;
  }
  const ref = String(firstInline.attrs.ref || "");
  if (!ref) return null;
  const label = String(firstInline.attrs.label || ref);
  const token = String(firstInline.attrs.token || `/${ref}`);
  const commandId = String(firstInline.attrs.commandId || "") || null;
  const argumentHint = String(firstInline.attrs.argumentHint || "") || null;

  // Serialize everything after the leading command token as `args`.
  const lines: string[] = [];
  doc.forEach((block, _offset, blockIndex) => {
    let line = "";
    block.forEach((child, _childOffset, childIndex) => {
      if (blockIndex === 0 && childIndex === 0) return;
      if (child.isText) line += child.text ?? "";
      else if (child.type.name === "hardBreak") line += "\n";
      else if (child.type.name === "inlineToken") {
        const k = String(child.attrs.kind || "file");
        const r = String(child.attrs.ref || "");
        line += String(child.attrs.token || (k === "skill" || k === "command" ? `/${r}` : `@${r}`));
      }
    });
    lines.push(line);
  });
  return { ref, label, token, commandId, argumentHint, args: lines.join("\n").trim() };
}

// ProseMirror replaces edited blocks and shares the rest, including undo/redo.
// Clone mentions at the public editor boundary so callers cannot mutate this cache.
const serializedBlocks = new WeakMap<PMNode, { text: string; tokens: Mention[] | null }>();

function serializeBlock(block: PMNode) {
  const cached = serializedBlocks.get(block);
  if (cached) return cached;
  let line = "";
  const row: { text: string; tokens: Mention[] | null } = { text: "", tokens: null };
  block.forEach((child) => {
    if (child.isText) {
      line += child.text ?? "";
    } else if (child.type.name === "hardBreak") {
      line += "\n";
    } else if (child.type.name === "inlineToken") {
      const kind = (child.attrs.kind as Mention["kind"]) || "file";
      const ref = String(child.attrs.ref || "");
      const label = String(child.attrs.label || ref);
      const invokeText = String(child.attrs.invokeText || "");
      const gitStatus = String(child.attrs.gitStatus || "") as Mention["gitStatus"] | "";
      const token = String(
        child.attrs.token || invokeText || (kind === "skill" || kind === "command" ? `/${ref}` : `@${ref}`),
      );
      line += token;
      if (ref) {
        row.tokens ??= [];
        row.tokens.push({
          kind,
          ref,
          label,
          ...(invokeText ? { invokeText } : {}),
          ...(gitStatus ? { gitStatus } : {}),
        });
      }
    }
  });
  row.text = line;
  serializedBlocks.set(block, row);
  return row;
}

/** Losslessly serializes a Tiptap document to plain text + structured inline mentions. */
function serializeEditorDoc(doc: PMNode): { text: string; tokens: Mention[] } {
  const lines: string[] = [];
  const tokenMap = new Map<string, Mention>();
  doc.forEach((block) => {
    const row = serializeBlock(block);
    lines.push(row.text);
    if (row.tokens) {
      for (const token of row.tokens) tokenMap.set(`${token.kind}:${token.ref}`, token);
    }
  });
  return { text: lines.join("\n"), tokens: Array.from(tokenMap.values(), (token) => ({ ...token })) };
}

const TRIGGER_AT = /(^|\s)@([^\s@]*)$/;
const TRIGGER_SLASH = /(^|\s)\/([^\s/]*)$/;
const TRIGGER_HASH = /(^|\s)#([^\s#]*)$/;

function detectTriggerFromState(
  state: Editor["state"],
  precomputed?: Pick<ComposerDocAnalysis, "codeFenceBlocks" | "inlineCodeRanges"> | null,
): ComposerTrigger | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  const parentStart = $from.start();
  const offset = $from.parentOffset;
  const textBefore = $from.parent.textBetween(0, offset, "\0", "\0");
  // Ignore triggers inside atomic token text boundaries, fenced code blocks, inline code, or ## headings.
  const checks: [TriggerKind, RegExp][] = [
    ["@", TRIGGER_AT],
    ["/", TRIGGER_SLASH],
    ["#", TRIGGER_HASH],
  ];
  const cachedAnalysis = precomputed !== undefined ? precomputed : (DECORATIONS_KEY.getState(state)?.analysis ?? null);
  for (const [kind, re] of checks) {
    const match = re.exec(textBefore);
    if (!match) continue;
    if (isTriggerSuppressedAtSelection(state.doc, $from.pos, kind, textBefore, cachedAnalysis)) continue;
    const query = match[2] ?? "";
    const tokenLen = 1 + query.length;
    const from = parentStart + offset - tokenLen;
    const to = parentStart + offset;
    const atStart = from === 1;
    return { kind, query, from, to, atStart };
  }
  return null;
}

const DECORATIONS_KEY = new PluginKey<DecorationsPluginState>("composerDecorations");

interface DecorationsPluginState {
  decoSet: DecorationSet;
  activeSyntaxKey: string;
  triggerKey: string;
  ghostKey: string;
  analysis: Pick<ComposerDocAnalysis, "codeFenceBlocks" | "inlineCodeRanges"> | null;
}

function buildDecorationsPluginState(
  state: Editor["state"],
  isComposing: boolean,
  triggerOpen: boolean,
  markdownDecorations: boolean,
): DecorationsPluginState {
  const decos: Decoration[] = [];
  let activeSyntaxKey = "";
  let cachedAnalysis: Pick<ComposerDocAnalysis, "codeFenceBlocks" | "inlineCodeRanges"> | null = null;

  // 1. Live structural Markdown decorations (reusing per-paragraph WeakMap caches).
  if (markdownDecorations) {
    const { selection } = state;
    const analysis = analyzeComposerDoc(state.doc, selection.from, selection.to, isComposing, true);
    activeSyntaxKey = analysis.activeSyntaxKey;
    cachedAnalysis = { codeFenceBlocks: analysis.codeFenceBlocks, inlineCodeRanges: analysis.inlineCodeRanges };
    if (analysis.decorations.length > 0) {
      decos.push(...analysis.decorations);
    }
  }

  // 2. Highlight active `@`/`/`/`#` trigger text while popover is open.
  let triggerKey = "";
  if (triggerOpen) {
    const trig = detectTriggerFromState(state, cachedAnalysis);
    if (trig && trig.to > trig.from) {
      triggerKey = `${trig.kind}:${trig.from}:${trig.to}`;
      decos.push(
        Decoration.inline(trig.from, trig.to, {
          class: "composer-trigger-active",
          "data-trigger-kind": trig.kind,
        }),
      );
    }
  }

  // 3. Render inline ghost argument hint after a leading `/command` pill when args are empty.
  let ghostKey = "";
  if (!isComposing) {
    const leading = extractLeadingCommand(state.doc);
    if (leading?.argumentHint && leading.args.length === 0) {
      const firstPara = state.doc.firstChild;
      if (firstPara) {
        const pos = 1 + firstPara.content.size;
        const hintText = leading.argumentHint;
        ghostKey = `${leading.ref}:${hintText}:${pos}`;
        decos.push(
          Decoration.widget(
            pos,
            () => {
              const span = document.createElement("span");
              span.className = "composer-arg-ghost";
              span.setAttribute("contenteditable", "false");
              span.setAttribute("aria-hidden", "true");
              span.textContent = hintText;
              return span;
            },
            { side: 1, key: `arg-ghost:${leading.ref}:${hintText}` },
          ),
        );
      }
    }
  }

  // 4. Mark inline token pills flush at the start of a line (paragraph start or after hardBreak)
  //    so CSS removes their leading inline margin and keeps them aligned with text on subsequent lines.
  state.doc.forEach((block, blockOffset) => {
    if (!block.isTextblock || block.childCount === 0) return;
    let atLineStart = true;
    block.forEach((child, childOffset) => {
      if (atLineStart && child.type.name === "inlineToken") {
        const from = blockOffset + 1 + childOffset;
        decos.push(Decoration.node(from, from + child.nodeSize, { class: "is-leading" }));
      }
      atLineStart = child.type.name === "hardBreak";
    });
  });

  return {
    decoSet: decos.length > 0 ? DecorationSet.create(state.doc, decos) : DecorationSet.empty,
    activeSyntaxKey,
    triggerKey,
    ghostKey,
    analysis: cachedAnalysis,
  };
}

function createDecorationsExtension(
  isComposingRef: { current: boolean },
  triggerOpenRef: { current: boolean },
  markdownDecorationsRef: { current: boolean },
) {
  return Extension.create({
    name: "composerDecorations",
    addProseMirrorPlugins() {
      return [
        new Plugin<DecorationsPluginState>({
          key: DECORATIONS_KEY,
          state: {
            init(_config, state) {
              return buildDecorationsPluginState(
                state,
                isComposingRef.current,
                triggerOpenRef.current,
                markdownDecorationsRef.current,
              );
            },
            apply(tr, prev, _oldState, newState) {
              const meta = tr.getMeta(DECORATIONS_KEY);
              // O(1) zero-allocation fast path when neither doc, selection, nor plugin meta changed.
              if (!tr.docChanged && !tr.selectionSet && meta === undefined) {
                return prev;
              }
              // Pure selection move fast path: only rebuild DecorationSet if cursor entered/left a syntax span or trigger.
              if (!tr.docChanged && meta === undefined) {
                const nextSyntaxKey = markdownDecorationsRef.current
                  ? computeActiveSyntaxKey(
                      newState.doc,
                      newState.selection.from,
                      newState.selection.to,
                      isComposingRef.current,
                    )
                  : "";
                let nextTriggerKey = "";
                if (triggerOpenRef.current) {
                  const trig = detectTriggerFromState(newState, prev.analysis);
                  if (trig && trig.to > trig.from) nextTriggerKey = `${trig.kind}:${trig.from}:${trig.to}`;
                }
                if (nextSyntaxKey === prev.activeSyntaxKey && nextTriggerKey === prev.triggerKey) {
                  return prev;
                }
              }
              return buildDecorationsPluginState(
                newState,
                isComposingRef.current,
                triggerOpenRef.current,
                markdownDecorationsRef.current,
              );
            },
          },
          props: {
            decorations(state) {
              return DECORATIONS_KEY.getState(state)?.decoSet ?? DecorationSet.empty;
            },
          },
        }),
      ];
    },
  });
}

function insertPlainTextLines(ed: Editor, text: string, replaceRange?: { from: number; to: number }): void {
  const { state, dispatch } = ed.view;
  const from = replaceRange ? replaceRange.from : state.selection.from;
  const to = replaceRange ? replaceRange.to : state.selection.to;
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized.includes("\n")) {
    dispatch(state.tr.insertText(normalized, from, to).scrollIntoView());
    return;
  }
  const lines = normalized.split("\n");
  const { paragraph, text: textNodeType } = state.schema.nodes;
  if (!paragraph || !textNodeType) {
    dispatch(state.tr.insertText(normalized, from, to).scrollIntoView());
    return;
  }
  let tr = state.tr.delete(from, to);
  let cursor = from;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (i > 0) {
      tr = tr.split(cursor);
      cursor += 2;
    }
    if (line.length > 0) {
      tr = tr.insertText(line, cursor);
      cursor += line.length;
    }
  }
  dispatch(tr.scrollIntoView());
}

function toggleInlineWrap(ed: Editor, marker: string): boolean {
  const { state, dispatch } = ed.view;
  const { from, to, empty } = state.selection;
  const len = marker.length;
  if (empty) {
    const tr = state.tr.insertText(`${marker}${marker}`, from, to);
    const caret = from + len;
    tr.setSelection(TextSelection.create(tr.doc, caret));
    dispatch(tr.scrollIntoView());
    return true;
  }
  const selected = state.doc.textBetween(from, to, "\n", "\0");
  if (selected.includes("\0")) return false;
  // Unwrap if already surrounded by `marker` inside or directly around selection.
  if (selected.startsWith(marker) && selected.endsWith(marker) && selected.length >= len * 2) {
    const inner = selected.slice(len, -len);
    dispatch(state.tr.insertText(inner, from, to).scrollIntoView());
    return true;
  }
  if (from > len && to + len <= state.doc.content.size) {
    const before = state.doc.textBetween(from - len, from, "\n", "\0");
    const after = state.doc.textBetween(to, to + len, "\n", "\0");
    if (before === marker && after === marker) {
      const tr = state.tr.delete(to, to + len).delete(from - len, from);
      dispatch(tr.scrollIntoView());
      return true;
    }
  }
  const tr = state.tr.insertText(`${marker}${selected}${marker}`, from, to);
  dispatch(tr.scrollIntoView());
  return true;
}

function insertFencedCodeWrap(ed: Editor): boolean {
  const { state } = ed.view;
  const { from, to, empty } = state.selection;
  if (empty) {
    insertPlainTextLines(ed, "```\n\n```");
    const nextPos = Math.max(1, ed.view.state.selection.from - 5);
    ed.commands.setTextSelection(nextPos);
    return true;
  }
  const selected = state.doc.textBetween(from, to, "\n", "\0");
  if (selected.includes("\0")) return false;
  insertPlainTextLines(ed, safeCodeFence(selected), { from, to });
  return true;
}

function toggleLinePrefix(ed: Editor, prefix: string): boolean {
  const { state, dispatch } = ed.view;
  const { selection, doc } = state;
  const startBlockIdx = selection.$from.index(0);
  const endBlockIdx = selection.$to.index(0);
  const blockStarts: number[] = [];
  let allHavePrefix = true;
  doc.forEach((node, pos, idx) => {
    if (idx >= startBlockIdx && idx <= endBlockIdx) {
      blockStarts.push(pos + 1);
      const text = node.textBetween(0, Math.min(node.content.size, prefix.length), "", "");
      if (text !== prefix) allHavePrefix = false;
    }
  });
  if (blockStarts.length === 0) return false;
  let tr = state.tr;
  for (let i = blockStarts.length - 1; i >= 0; i--) {
    const startPos = blockStarts[i];
    if (startPos === undefined) continue;
    if (allHavePrefix) {
      tr = tr.delete(startPos, startPos + prefix.length);
    } else {
      tr = tr.insertText(prefix, startPos);
    }
  }
  dispatch(tr.scrollIntoView());
  return true;
}

function isDocEmpty(doc: PMNode): boolean {
  return doc.childCount === 0 || (doc.childCount === 1 && (doc.firstChild?.content.size ?? 0) === 0);
}

function handleSmartNewline(ed: Editor): boolean {
  const { state, dispatch } = ed.view;
  const { selection } = state;
  if (!selection.empty) {
    ed.commands.splitBlock();
    return true;
  }
  const { $from } = selection;
  const lineBefore = $from.parent.textBetween(0, $from.parentOffset, "\0", "\0");
  const cont = computeNewlineContinuation(lineBefore);
  if (!cont) {
    ed.commands.splitBlock();
    return true;
  }
  if (cont.kind === "exit") {
    const start = $from.start();
    dispatch(state.tr.delete(start, start + cont.deleteChars).scrollIntoView());
    return true;
  }
  const tr = state.tr.split($from.pos);
  const nextLinePos = $from.pos + 2;
  dispatch(tr.insertText(cont.prefix, nextLinePos).scrollIntoView());
  return true;
}

function handleSmartIndent(ed: Editor, outdent: boolean): boolean {
  const { state, dispatch } = ed.view;
  const { selection, doc } = state;
  const $from = selection.$from;
  const $to = selection.$to;
  const startBlockIdx = $from.index(0);
  const endBlockIdx = $to.index(0);
  const cachedAnalysis = DECORATIONS_KEY.getState(state)?.analysis;
  const codeFenceBlocks =
    cachedAnalysis?.codeFenceBlocks ??
    analyzeComposerDoc(doc, selection.from, selection.to, false, false).codeFenceBlocks;

  // Only consume Tab when editing a list item, code fence, or multi-line selection (never trap keyboard Tab in plain empty inputs).
  const firstLineText = $from.parent.textBetween(0, $from.parent.content.size, "\0", "\0");
  const isListOrQuote = /^[ \t]*(?:[-*+]|\d{1,3}[.)]|>)[ \t]/.test(firstLineText);
  const inFence = codeFenceBlocks.has(startBlockIdx);
  const isMultiLine = endBlockIdx > startBlockIdx;
  if (!isListOrQuote && !inFence && !isMultiLine) return false;

  const blockStarts: number[] = [];
  doc.forEach((_node, pos, idx) => {
    if (idx >= startBlockIdx && idx <= endBlockIdx) blockStarts.push(pos + 1);
  });

  let tr = state.tr;
  for (let i = blockStarts.length - 1; i >= 0; i--) {
    const startPos = blockStarts[i];
    if (startPos === undefined) continue;
    if (outdent) {
      const prefix = tr.doc.textBetween(startPos, Math.min(tr.doc.content.size, startPos + 2), "", "");
      if (prefix.startsWith("  ")) tr = tr.delete(startPos, startPos + 2);
      else if (prefix.startsWith("\t") || prefix.startsWith(" ")) tr = tr.delete(startPos, startPos + 1);
    } else {
      tr = tr.insertText("  ", startPos);
    }
  }
  dispatch(tr.scrollIntoView());
  return true;
}

function sameLeadingCommand(a: LeadingCommandState | null, b: LeadingCommandState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.ref === b.ref &&
    a.label === b.label &&
    a.token === b.token &&
    a.commandId === b.commandId &&
    a.argumentHint === b.argumentHint &&
    a.args === b.args
  );
}

// A rotation can rewrap the caret below a newly shortened editor without
// changing the selection. Keep the scroll local to the text, including at
// non-default display zoom. Leave range selections and manual scroll alone.
function revealCaretAfterResize(dom: HTMLElement) {
  const doc = dom.ownerDocument;
  if (doc.activeElement !== dom || !dom.clientHeight || dom.scrollHeight <= dom.clientHeight) return;
  const selection = doc.getSelection();
  if (!selection?.isCollapsed || !selection.rangeCount || !dom.contains(selection.focusNode)) return;
  const caret = selection.getRangeAt(0).getBoundingClientRect();
  const box = dom.getBoundingClientRect();
  if (!caret.height || !box.height || !dom.offsetHeight) return;
  const scale = box.height / dom.offsetHeight;
  const padding = Math.min(4, Math.max(0, (box.height - caret.height) / (2 * scale)));
  if (caret.bottom > box.bottom) dom.scrollTop += Math.ceil((caret.bottom - box.bottom) / scale + padding);
  else if (caret.top < box.top) dom.scrollTop -= Math.ceil((box.top - caret.top) / scale + padding);
}

function syncDomAttrs(
  ed: Editor,
  ph: string,
  label: string,
  dis: boolean,
  exp: boolean,
  hint: ComposerEditorProps["enterKeyHint"],
) {
  const dom = ed.view.dom as HTMLElement;
  const empty = isDocEmpty(ed.state.doc);
  dom.setAttribute("role", "textbox");
  dom.setAttribute("aria-multiline", "true");
  dom.setAttribute("aria-label", label);
  dom.setAttribute("aria-disabled", dis ? "true" : "false");
  dom.setAttribute("data-placeholder", ph);
  dom.setAttribute("data-empty", empty ? "true" : "false");
  if (hint) dom.setAttribute("enterkeyhint", hint);
  else dom.removeAttribute("enterkeyhint");
  dom.classList.toggle("is-expanded", exp);
}

function scrollEditorToEnd(dom: HTMLElement): void {
  if (dom.scrollHeight > dom.clientHeight) {
    dom.scrollTop = dom.scrollHeight;
  }
}

function focusNoViewportScroll(ed: Editor, pos?: "end" | null): void {
  const dom = ed.view.dom as HTMLElement;
  if (document.activeElement !== dom) {
    dom.focus({ preventScroll: true });
  }
  if (pos !== undefined && pos !== null) {
    ed.commands.focus(pos, { scrollIntoView: false });
    if (pos === "end") {
      scrollEditorToEnd(dom);
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (dom.isConnected && dom.ownerDocument.activeElement === dom) {
            scrollEditorToEnd(dom);
          }
        });
      }
    }
  } else if (!ed.view.hasFocus()) {
    ed.commands.focus(null, { scrollIntoView: false });
  }
}

export const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(function ComposerEditor(
  {
    selectionTarget,
    value,
    workspaceId,
    tokens,
    placeholder,
    ariaLabel,
    className,
    disabled = false,
    expanded = false,
    autoFocus = false,
    markdownDecorations = true,
    smartPaste = true,
    enterKeyHint,
    triggerOpen = false,
    onChange,
    onTriggerChange,
    onLeadingCommandChange,
    onKeyDown,
    onPasteFiles,
    onPasteLongText,
    onFocus,
    onBlur,
  },
  ref,
) {
  const mountRef = useRef<HTMLDivElement>(null);
  const store = useOptionalHostStore();
  const pasteContext = useRef({ store, workspaceId });
  pasteContext.current = { store, workspaceId };
  const buildContent = useCallback((text: string, mentions?: readonly Mention[]) => {
    const ctx = pasteContext.current;
    return buildDocContentFromTextAndTokens(text, mentions, draftReferences(ctx.store, ctx.workspaceId, text));
  }, []);
  const focusOnMount = useRef(autoFocus);
  const editorRef = useRef<Editor | null>(null);
  const lastSerializedRef = useRef<string>(value);
  const lastLeadingRef = useRef<LeadingCommandState | null>(null);
  const lastTriggerDocStateRef = useRef<Editor["state"] | null>(null);
  const isComposingRef = useRef(false);
  const triggerOpenRef = useRef(triggerOpen);
  const markdownDecorationsRef = useRef(markdownDecorations);
  const smartPasteRef = useRef(smartPaste);
  const tokensRef = useRef(tokens);
  tokensRef.current = tokens;
  smartPasteRef.current = smartPaste;
  const compositionEndedAtRef = useRef(0);

  // Keep latest callbacks in refs so the single Tiptap instance never recreates on parent renders.
  const cbRef = useRef({
    onChange,
    onTriggerChange,
    onLeadingCommandChange,
    onKeyDown,
    onPasteFiles,
    onPasteLongText,
    onFocus,
    onBlur,
  });
  cbRef.current = {
    onChange,
    onTriggerChange,
    onLeadingCommandChange,
    onKeyDown,
    onPasteFiles,
    onPasteLongText,
    onFocus,
    onBlur,
  };

  const emitLeading = useCallback((doc: PMNode) => {
    const next = extractLeadingCommand(doc);
    if (!sameLeadingCommand(lastLeadingRef.current, next)) {
      lastLeadingRef.current = next;
      cbRef.current.onLeadingCommandChange?.(next);
    }
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount ProseMirror editor once per instance; prop and value updates sync in dedicated effects below
  useLayoutEffect(() => {
    const host = mountRef.current;
    if (!host) return;

    const decorationsExt = createDecorationsExtension(isComposingRef, triggerOpenRef, markdownDecorationsRef);
    const ed = new Editor({
      element: host,
      editable: !disabled,
      extensions: [DocNode, ParagraphNode, TextNode, HardBreakNode, InlineTokenNode, HistoryExtension, decorationsExt],
      content: buildContent(value, tokensRef.current),
      editorProps: {
        attributes: {
          class: "composer-editor",
          role: "textbox",
          "aria-multiline": "true",
          "aria-label": ariaLabel,
          "data-placeholder": placeholder,
          "data-empty": value.length === 0 ? "true" : "false",
          ...(enterKeyHint ? { enterkeyhint: enterKeyHint } : {}),
          spellcheck: "true",
        },
        handleDOMEvents: {
          compositionstart: (view) => {
            isComposingRef.current = true;
            // Re-evaluate decorations immediately so ghost argument hint disappears during IME composition.
            view.dispatch(view.state.tr.setMeta(DECORATIONS_KEY, { composing: true }));
            return false;
          },
          compositionend: (view) => {
            isComposingRef.current = false;
            compositionEndedAtRef.current = performance.now();
            view.dispatch(view.state.tr.setMeta(DECORATIONS_KEY, { composing: false }));
            return false;
          },
        },
        handleKeyDown: (_view, event) => {
          // 50ms Safari/iOS WebKit IME compositionend guard: never interpret IME commit Enter/Escape/Arrow as send or splitBlock.
          const inCompositionWindow = event.isComposing || event.keyCode === 229 || isComposingRef.current;
          const postCompositionGuard = performance.now() - compositionEndedAtRef.current < IME_GUARD_MS;
          if (inCompositionWindow || isSystemShortcut(event)) {
            return false;
          }
          if (postCompositionGuard && (event.key === "Enter" || event.key === "Escape")) {
            event.preventDefault();
            return true;
          }
          if (cbRef.current.onKeyDown?.(event) === true) {
            return true;
          }
          // Markdown formatting shortcuts (Cmd/Ctrl + B / I / E / Shift+C)
          const mod = (event.metaKey || event.ctrlKey) && !event.altKey;
          if (mod && !event.shiftKey) {
            const lower = event.key.toLowerCase();
            if (lower === "b") {
              event.preventDefault();
              return toggleInlineWrap(ed, "**");
            }
            if (lower === "i") {
              event.preventDefault();
              return toggleInlineWrap(ed, "*");
            }
            if (lower === "e") {
              event.preventDefault();
              return toggleInlineWrap(ed, "`");
            }
          }
          if (mod && event.shiftKey && event.key.toLowerCase() === "c") {
            event.preventDefault();
            return insertFencedCodeWrap(ed);
          }
          // Smart Tab indentation inside lists, code fences, or multi-line selections (never when trigger popup handled Tab).
          if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey && !triggerOpenRef.current) {
            if (handleSmartIndent(ed, event.shiftKey)) {
              event.preventDefault();
              return true;
            }
          }
          // Smart newline continuation (Shift+Enter, or plain Enter when parent allowed newline in mod-enter / virtual-kb mode).
          if (event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.altKey) {
            event.preventDefault();
            return handleSmartNewline(ed);
          }
          return false;
        },
        handlePaste: (view, event) => {
          const dt = event.clipboardData;
          if (!dt) return false;
          const files: File[] = [];
          if (dt.files && dt.files.length > 0) {
            for (const f of Array.from(dt.files)) {
              files.push(f);
            }
          } else if (dt.items) {
            for (const item of Array.from(dt.items)) {
              if (item.kind === "file") {
                const f = item.getAsFile();
                if (f) files.push(f);
              }
            }
          }
          if (files.length > 0 && cbRef.current.onPasteFiles) {
            event.preventDefault();
            cbRef.current.onPasteFiles(files);
            return true;
          }

          const plain = dt.getData("text/plain");
          const rawHtml = dt.getData("text/html");

          // Preserve live atomic `@agent` / `@file` / `/command` pills when copy-pasting within Composer.
          if (rawHtml && rawHtml.includes("data-token-kind=")) {
            return false;
          }

          const html = smartPasteRef.current ? rawHtml : "";

          // Pasting a URL over selected text turns it cleanly into a Markdown link `[selection](url)`.
          if (smartPasteRef.current && plain && !view.state.selection.empty && looksLikeSingleUrl(plain)) {
            const { from, to } = view.state.selection;
            const selected = view.state.doc.textBetween(from, to, "\n", "\0");
            if (selected && !selected.includes("\0") && !selected.includes("\n") && !looksLikeSingleUrl(selected)) {
              event.preventDefault();
              insertPlainTextLines(ed, `[${selected}](${plain.trim()})`, { from, to });
              return true;
            }
          }

          // Convert rich semantic HTML pastes (Notion, Docs, Chrome, Slack, Ramulus replies) into clean Markdown
          // instead of letting ProseMirror's minimal schema flatten lists, code blocks, and links.
          const converted = html ? htmlToCleanMarkdown(html) : null;
          const effectiveText = converted ?? plain;
          const { store, workspaceId } = pasteContext.current;
          if (
            smartPasteRef.current &&
            store &&
            workspaceId &&
            !isComposingRef.current &&
            effectiveText &&
            !effectiveText.includes("\n") &&
            !isTriggerSuppressedAtSelection(
              view.state.doc,
              view.state.selection.from,
              "@",
              "",
              DECORATIONS_KEY.getState(view.state)?.analysis,
            )
          ) {
            const attrs = pastedReference(store, workspaceId, effectiveText);
            if (attrs) {
              event.preventDefault();
              const { $from } = view.state.selection;
              const before = $from.parent.textBetween(0, $from.parentOffset, "\n", "\uFFFC");
              ed.chain()
                .insertContent([
                  ...(before && !/\s$/.test(before) ? [{ type: "text", text: " " }] : []),
                  { type: "inlineToken", attrs },
                  { type: "text", text: " " },
                ])
                .run();
              return true;
            }
          }

          if (effectiveText && cbRef.current.onPasteLongText) {
            const meta = classifyLongPaste(effectiveText);
            if (meta.shouldCollapse && cbRef.current.onPasteLongText(effectiveText, meta)) {
              event.preventDefault();
              return true;
            }
          }

          // Insert converted Markdown (or verbatim plain text so multi-line indentation/generics stay exact).
          if (converted) {
            event.preventDefault();
            insertPlainTextLines(ed, converted);
            return true;
          }
          if (plain && html) {
            // Non-semantic HTML wrapper (e.g. VS Code colored spans): insert exact text/plain verbatim.
            event.preventDefault();
            insertPlainTextLines(ed, plain);
            return true;
          }
          return false;
        },
      },
      onUpdate({ editor }) {
        lastTriggerDocStateRef.current = editor.state;
        const { text, tokens: nextTokens } = serializeEditorDoc(editor.state.doc);
        lastSerializedRef.current = text;
        const dom = editor.view.dom as HTMLElement;
        dom.setAttribute("data-empty", text.length === 0 ? "true" : "false");
        cbRef.current.onChange(text, nextTokens);
        cbRef.current.onTriggerChange?.(detectTriggerFromState(editor.state));
        emitLeading(editor.state.doc);
      },
      onSelectionUpdate({ editor }) {
        // Tiptap fires onSelectionUpdate immediately after onUpdate for the exact same transaction; skip duplicate trigger parse.
        if (lastTriggerDocStateRef.current === editor.state) return;
        lastTriggerDocStateRef.current = editor.state;
        cbRef.current.onTriggerChange?.(detectTriggerFromState(editor.state));
      },
      onFocus() {
        cbRef.current.onFocus?.();
      },
      onBlur() {
        cbRef.current.onBlur?.();
      },
    });

    editorRef.current = ed;
    syncDomAttrs(ed, placeholder, ariaLabel, disabled, expanded, enterKeyHint);

    // Passive top/bottom scroll overflow cues on `.composer-editor-wrap` (rAF-coalesced, zero React re-renders, paused during shell resize).
    const dom = ed.view.dom as HTMLElement;
    let lastTop = false;
    let lastBottom = false;
    let overflowFrame = 0;
    let pendingOverflow = false;
    const measureOverflow = () => {
      overflowFrame = 0;
      if (isShellResizing() || isKeyboardAnimating()) {
        pendingOverflow = true;
        return;
      }
      const canScroll = dom.scrollHeight > dom.clientHeight + 4;
      const top = canScroll && dom.scrollTop > 4;
      const bottom = canScroll && dom.scrollHeight - dom.scrollTop - dom.clientHeight > 4;
      if (top !== lastTop) {
        lastTop = top;
        if (top) host.setAttribute("data-overflow-top", "true");
        else host.removeAttribute("data-overflow-top");
      }
      if (bottom !== lastBottom) {
        lastBottom = bottom;
        if (bottom) host.setAttribute("data-overflow-bottom", "true");
        else host.removeAttribute("data-overflow-bottom");
      }
    };
    const scheduleOverflow = () => {
      if (overflowFrame) return;
      if (typeof requestAnimationFrame === "function") {
        overflowFrame = requestAnimationFrame(measureOverflow);
      } else {
        measureOverflow();
      }
    };
    dom.addEventListener("scroll", scheduleOverflow, { passive: true });
    let overflowRo: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      overflowRo = new ResizeObserver(() => {
        revealCaretAfterResize(dom);
        scheduleOverflow();
      });
      overflowRo.observe(dom);
    }
    const flushOverflow = () => {
      if (pendingOverflow && !isShellResizing() && !isKeyboardAnimating()) {
        pendingOverflow = false;
        scheduleOverflow();
      }
    };
    const stopResizePhase = subscribeShellResizing(flushOverflow);
    const stopKeyboardAnim = subscribeKeyboardAnimating(flushOverflow);
    // Defer overflow measurement to rAF (and skip entirely on empty initial drafts) to avoid
    // forcing synchronous layout inside `useLayoutEffect` on every cold workspace/tab mount.
    if (value.length > 0) scheduleOverflow();

    // Expose a test/accessibility friendly input bridge for environments firing synthetic input events.
    const onCustomSet = (ev: Event) => {
      const detail = (ev as CustomEvent<string>).detail;
      if (typeof detail === "string") {
        ed.commands.setContent(buildContent(detail, tokensRef.current), { emitUpdate: true });
      }
    };
    dom.addEventListener("ramulus:set-value", onCustomSet);

    return () => {
      if (overflowFrame) cancelAnimationFrame(overflowFrame);
      dom.removeEventListener("scroll", scheduleOverflow);
      overflowRo?.disconnect();
      stopResizePhase();
      stopKeyboardAnim();
      dom.removeEventListener("ramulus:set-value", onCustomSet);
      ed.destroy();
      editorRef.current = null;
    };
  }, []);

  // Re-evaluate ProseMirror decorations cleanly whenever triggerOpen or markdownDecorations toggles.
  useEffect(() => {
    triggerOpenRef.current = triggerOpen;
    markdownDecorationsRef.current = markdownDecorations;
    const ed = editorRef.current;
    if (!ed) return;
    ed.view.dispatch(ed.state.tr.setMeta(DECORATIONS_KEY, { triggerOpen, markdownDecorations }));
  }, [markdownDecorations, triggerOpen]);

  // Keep editable/placeholder/aria/expanded synced cleanly without remounting ProseMirror.
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed) return;
    if (ed.isEditable !== !disabled) ed.setEditable(!disabled);
    syncDomAttrs(ed, placeholder, ariaLabel, disabled, expanded, enterKeyHint);
  }, [ariaLabel, disabled, enterKeyHint, expanded, placeholder]);

  // Sync external draft mutations (draft switch, clear on send, ↑ recall, quote/restore, fillStarter).
  useEffect(() => {
    const ed = editorRef.current;
    if (!ed) return;
    if (value === lastSerializedRef.current) return;
    const current = serializeEditorDoc(ed.state.doc).text;
    if (current === value) {
      lastSerializedRef.current = value;
      return;
    }
    lastSerializedRef.current = value;
    ed.commands.setContent(buildContent(value, tokensRef.current), { emitUpdate: false });
    const dom = ed.view.dom as HTMLElement;
    dom.setAttribute("data-empty", value.length === 0 ? "true" : "false");
    emitLeading(ed.state.doc);
  }, [buildContent, emitLeading, value]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const selection = selectionTarget && composerSelection(selectionTarget);
    const valid =
      selection &&
      selection.from >= 1 &&
      selection.to >= selection.from &&
      selection.to < editor.state.doc.content.size;
    if (valid) editor.commands.setTextSelection(selection);
    if (focusOnMount.current) focusNoViewportScroll(editor, valid ? null : "end");
    if (!selectionTarget) return;
    const remember = () => rememberSelection(selectionTarget, editor.state.selection);
    editor.on("selectionUpdate", remember);
    return () => {
      editor.off("selectionUpdate", remember);
    };
  }, [selectionTarget]);

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        if (editorRef.current) focusNoViewportScroll(editorRef.current, "end");
      },
      blur() {
        editorRef.current?.commands.blur();
      },
      insertToken(spec, replaceRange) {
        const ed = editorRef.current;
        if (!ed) return;
        focusNoViewportScroll(ed);
        const chain = ed.chain();
        if (replaceRange) {
          chain.deleteRange(replaceRange);
        }
        chain
          .insertContent([
            {
              type: "inlineToken",
              attrs: {
                kind: spec.kind,
                ref: spec.ref,
                label: spec.label,
                token: spec.token,
                invokeText: spec.invokeText ?? "",
                gitStatus: spec.gitStatus ?? "",
                argumentHint: spec.argumentHint ?? "",
                commandId: spec.commandId ?? "",
              },
            },
            { type: "text", text: " " },
          ])
          .run();
      },
      armCommand(spec, replaceRange) {
        const ed = editorRef.current;
        if (!ed) return;
        focusNoViewportScroll(ed);
        const chain = ed.chain();
        if (replaceRange) {
          chain.deleteRange(replaceRange);
        } else {
          // If an existing leading command pill sits at pos 1, replace it atomically.
          const first = ed.state.doc.firstChild?.firstChild;
          if (first && first.type.name === "inlineToken" && first.attrs.kind === "command") {
            chain.deleteRange({ from: 1, to: 1 + first.nodeSize });
          } else {
            chain.setTextSelection(1);
          }
        }
        chain
          .insertContent([
            {
              type: "inlineToken",
              attrs: {
                kind: "command",
                ref: spec.ref,
                label: spec.label,
                token: spec.token,
                invokeText: spec.invokeText ?? "",
                gitStatus: "",
                argumentHint: spec.argumentHint ?? "",
                commandId: spec.commandId ?? "",
              },
            },
            { type: "text", text: " " },
          ])
          .run();
      },
      switchTrigger(nextKind, range) {
        const ed = editorRef.current;
        if (!ed) return;
        focusNoViewportScroll(ed);
        const { state, dispatch } = ed.view;
        const tr = state.tr.insertText(nextKind, range.from, range.to);
        dispatch(tr);
      },
      triggerSymbol(kind) {
        const ed = editorRef.current;
        if (!ed) return;
        focusNoViewportScroll(ed);
        const { state, dispatch } = ed.view;
        const { $from } = state.selection;
        const textBefore = $from.parent.textBetween(0, $from.parentOffset, "\0", "\0");
        if (textBefore.endsWith(kind)) {
          cbRef.current.onTriggerChange?.(detectTriggerFromState(state));
          return;
        }
        const needsSpace = textBefore.length > 0 && !/\s$/.test(textBefore);
        const tr = state.tr.insertText(`${needsSpace ? " " : ""}${kind}`, state.selection.from, state.selection.to);
        dispatch(tr);
      },
      triggerMention() {
        const ed = editorRef.current;
        if (!ed) return;
        focusNoViewportScroll(ed);
        const { state, dispatch } = ed.view;
        const { $from } = state.selection;
        const textBefore = $from.parent.textBetween(0, $from.parentOffset, "\0", "\0");
        if (textBefore.endsWith("@")) {
          cbRef.current.onTriggerChange?.(detectTriggerFromState(state));
          return;
        }
        const needsSpace = textBefore.length > 0 && !/\s$/.test(textBefore);
        const tr = state.tr.insertText(`${needsSpace ? " " : ""}@`, state.selection.from, state.selection.to);
        dispatch(tr);
      },
      insertText(text, replaceRange) {
        const ed = editorRef.current;
        if (!ed) return;
        // Insert plain text via ProseMirror transaction (never HTML-parsed) so <T> generics, JSX, and newlines stay intact.
        focusNoViewportScroll(ed);
        insertPlainTextLines(ed, text, replaceRange);
      },
      setText(text, nextTokens) {
        const ed = editorRef.current;
        if (!ed) return;
        lastSerializedRef.current = text;
        ed.commands.setContent(buildContent(text, nextTokens), { emitUpdate: true });
        focusNoViewportScroll(ed, "end");
      },
      format(action) {
        const ed = editorRef.current;
        if (!ed || !ed.isEditable) return;
        focusNoViewportScroll(ed);
        if (action === "bold") toggleInlineWrap(ed, "**");
        else if (action === "italic") toggleInlineWrap(ed, "*");
        else if (action === "code") toggleInlineWrap(ed, "`");
        else if (action === "fence") insertFencedCodeWrap(ed);
        else if (action === "list") toggleLinePrefix(ed, "- ");
        else if (action === "quote") toggleLinePrefix(ed, "> ");
      },
      clear() {
        const ed = editorRef.current;
        if (!ed) return;
        lastSerializedRef.current = "";
        ed.commands.setContent(buildDocContentFromTextAndTokens(""), { emitUpdate: true });
      },
      isEmpty() {
        const ed = editorRef.current;
        if (!ed) return true;
        return serializeEditorDoc(ed.state.doc).text.trim().length === 0;
      },
      getTokens() {
        const ed = editorRef.current;
        if (!ed) return [];
        return serializeEditorDoc(ed.state.doc).tokens;
      },
      getLeadingCommand() {
        const ed = editorRef.current;
        if (!ed) return null;
        return extractLeadingCommand(ed.state.doc);
      },
    }),
    [buildContent],
  );

  return (
    <div
      ref={mountRef}
      className={`composer-editor-wrap${expanded ? " is-expanded" : ""}${className ? ` ${className}` : ""}`}
    />
  );
});
