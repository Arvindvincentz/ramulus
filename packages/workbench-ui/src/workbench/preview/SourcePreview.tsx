// Full-featured CodeMirror 6 source editor and viewer with zero-echo draft syncing,
// RAF-coalesced cursor metrics, large-file smooth-scrolling guard, undo/redo, code folding,
// bracket matching, search & replace, go-to-line, selection-to-Agent handoff and Markdown quick-format bar.

import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo,
  redoDepth,
  undo,
  undoDepth,
} from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorSelection, EditorState, StateEffect, StateField } from "@codemirror/state";
import {
  crosshairCursor,
  Decoration,
  type DecorationSet,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  highlightWhitespace,
  keymap,
  lineNumbers,
  rectangularSelection,
  scrollPastEnd,
} from "@codemirror/view";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { ShellContext, useCssZoom } from "../../shell/context.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import { useKeyboardValue } from "../../shell/keyboard.ts";
import { resolveShortcutEvent } from "../../state/shortcuts.ts";
import { defaultEditorPrefs, type EditorPrefs } from "../../state/ui-store.ts";
import { foldSubmenu, type MenuItem } from "../../ui/overlays.tsx";
import { writeClipboardText } from "../actions.tsx";
import type { FileJumpRequest, FileViewState } from "../model/file-sessions.ts";
import {
  deliverSelectionToTarget,
  type FileSelectionPayload,
  formatSelectionCopyRef,
  normalizeCodeMirrorSelection,
  resolveHandoffTargets,
  shortTargetLabel,
} from "../model/selection-handoff.ts";
import { PreviewHeaderControls, usePreviewHeaderMenu } from "./header-slot.tsx";
import {
  buildSelectionTargetMenuItems,
  type SelectionAnchorRect,
  SelectionHandoffBar,
  selectionCopyItems,
} from "./SelectionHandoffBar.tsx";
import {
  getLoadedLanguageForPath,
  matchLanguageForPath,
  prewarmCommonLanguages,
  sourceHighlightStyle,
} from "./source-highlight.ts";

const FALLBACK_EDITOR_PREFS: EditorPrefs = Object.freeze(defaultEditorPrefs());
const LARGE_FILE_BYTES = 350_000;
const LONG_LINE_THRESHOLD = 6_000;
const DRAFT_COALESCE_THRESHOLD = 2_000;
const DRAFT_COALESCE_MS = 45;
const LARGE_DRAFT_COALESCE_THRESHOLD = 80_000;
const LARGE_DRAFT_COALESCE_MS = 110;

export interface SourceSelection {
  fromLine: number;
  toLine: number;
  text: string;
  charCount?: number | undefined;
  referenceOnly?: boolean | undefined;
}

type IndentChoice = "spaces-2" | "spaces-4" | "tab";

function editorIndentChoice(indent: EditorPrefs["indent"]): IndentChoice {
  if (indent === "tab") return "tab";
  return indent === 4 ? "spaces-4" : "spaces-2";
}

function detectIndent(text: string, fallback: IndentChoice = "spaces-2"): IndentChoice {
  const sample = text.length > 12_000 ? text.slice(0, 12_000) : text;
  const lines = sample.split("\n", 120);
  let tabs = 0;
  let two = 0;
  let four = 0;
  for (const line of lines) {
    if (line.startsWith("\t")) {
      tabs++;
    } else if (/^ {4}\S/.test(line)) {
      four++;
    } else if (/^ {2}\S/.test(line)) {
      two++;
    }
  }
  if (tabs === 0 && two === 0 && four === 0) return fallback;
  if (tabs > two && tabs > four) return "tab";
  if (four > two * 1.5 && four > 0) return "spaces-4";
  return "spaces-2";
}

function hasVeryLongLine(text: string): boolean {
  const limit = Math.min(text.length, 64_000);
  let lineStart = 0;
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) {
      if (i - lineStart > LONG_LINE_THRESHOLD) return true;
      lineStart = i + 1;
    }
  }
  return limit - lineStart > LONG_LINE_THRESHOLD;
}

function indentSpec(choice: IndentChoice): { unit: string; tabSize: number } {
  if (choice === "tab") return { unit: "\t", tabSize: 4 };
  if (choice === "spaces-4") return { unit: "    ", tabSize: 4 };
  return { unit: "  ", tabSize: 2 };
}

// Temporary highlight flash when jumping to a specific line or line range (e.g. from citations, DiffView, or Go to Line).
const setHighlightRangeEffect = StateEffect.define<{ fromLine: number; toLine: number } | null>();
const highlightLineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setHighlightRangeEffect)) {
        if (effect.value === null) return Decoration.none;
        const maxLines = tr.state.doc.lines;
        const start = Math.max(1, Math.min(maxLines, effect.value.fromLine));
        const end = Math.max(start, Math.min(maxLines, effect.value.toLine, start + 79));
        const decos = [];
        for (let ln = start; ln <= end; ln++) {
          const line = tr.state.doc.line(ln);
          decos.push(Decoration.line({ class: "cm-jump-flash" }).range(line.from));
        }
        return Decoration.set(decos);
      }
    }
    return value.map(tr.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

const editorTheme = EditorView.theme({
  "&": {
    height: "100%",
    color: "var(--text)",
    backgroundColor: "transparent",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-editor, var(--editor-font-size, 13px))",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    lineHeight: "var(--editor-line-height, 1.65)",
    overflow: "auto",
    overscrollBehavior: "contain",
    paddingBottom: "var(--kb-inset, 0px)",
  },
  ".cm-content": {
    paddingBlock: "12px",
    caretColor: "var(--brand-accent)",
  },
  ".cm-line": { paddingInline: "12px 20px" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    borderRight: "none",
    color: "var(--text-dim)",
    userSelect: "none",
  },
  ".cm-scroller[data-scrolled-x] .cm-gutters": {
    boxShadow: "inset -1px 0 var(--hairline)",
  },
  ".cm-scroller[data-scrolled-x] .cm-content": {
    clipPath: "inset(0 0 0 var(--source-scroll-x))",
  },
  ".cm-scroller[data-scrolled-x] .cm-layer": {
    clipPath: "var(--source-layer-clip)",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    paddingInline: "14px 10px",
    minWidth: "44px",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-foldGutter .cm-gutterElement": {
    paddingInline: "2px 6px",
    cursor: "pointer",
    transition: "color var(--motion-feedback) var(--ease-standard)",
  },
  ".cm-foldGutter .cm-gutterElement:hover": { color: "var(--text)" },
  ".cm-activeLine, .cm-activeLineGutter": {
    backgroundColor: "color-mix(in oklab, var(--brand-accent) 6%, transparent)",
  },
  ".cm-activeLineGutter": { color: "var(--text)", fontWeight: "var(--weight-semibold)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--brand-accent)", borderLeftWidth: "2px" },
  ".cm-selectionBackground": {
    backgroundColor: "color-mix(in oklab, var(--text-selection-bg) 65%, var(--surface))",
  },
  // Match drawSelection's focused selector. Native selections (including iOS) use base.css.
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "var(--text-selection-bg)",
  },
  ".cm-selectionMatch": {
    backgroundColor: "color-mix(in oklab, var(--brand-accent) 16%, transparent)",
    borderRadius: "4px",
  },
  ".cm-matchingBracket": {
    backgroundColor: "color-mix(in oklab, var(--brand-accent) 18%, transparent)",
    outline: "1px solid color-mix(in oklab, var(--brand-accent) 42%, transparent)",
    borderRadius: "4px",
  },
  ".cm-nonmatchingBracket": {
    backgroundColor: "color-mix(in oklab, var(--status-error) 20%, transparent)",
  },
  ".cm-foldPlaceholder": {
    backgroundColor: "var(--code-fill)",
    border: "1px solid var(--border)",
    color: "var(--secondary)",
    borderRadius: "var(--radius-pill)",
    padding: "0 8px",
    marginInline: "4px",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in oklab, var(--status-attention) 22%, transparent)",
    borderRadius: "4px",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "var(--text-selection-bg)",
    color: "var(--selection-text)",
    "& span": { color: "inherit" },
    outline: "1px solid var(--status-attention)",
    borderRadius: "4px",
  },
  ".cm-jump-flash": {
    backgroundColor: "color-mix(in oklab, var(--brand-accent) 18%, transparent)",
    transition: "background-color 600ms var(--ease-standard)",
  },
});

export default function SourcePreview({
  ws,
  path,
  paneId,
  fullPath,
  sourceBranch,
  canSendSelection = true,
  text,
  syncSeq = 0,
  editable = false,
  dirty = false,
  saving = false,
  fileSize,
  showMarkdownBar = false,
  extraTools,
  pendingLine,
  initialViewState,
  onUnmountViewState,
  onLineConsumed,
  onCursorLine,
  onChange,
  onSave,
  onSendSelection,
  onScrollRatio,
}: {
  ws?: string | undefined;
  path: string;
  paneId?: string | undefined;
  fullPath?: string | undefined;
  sourceBranch?: string | null | undefined;
  canSendSelection?: boolean | undefined;
  text: string;
  syncSeq?: number;
  editable?: boolean;
  dirty?: boolean;
  saving?: boolean;
  fileSize?: number;
  showMarkdownBar?: boolean;
  extraTools?: ReactNode;
  pendingLine?: FileJumpRequest | null;
  initialViewState?: FileViewState | undefined;
  onUnmountViewState?: ((state: FileViewState) => void) | undefined;
  onLineConsumed?: ((seq: number) => void) | undefined;
  onCursorLine?: ((line: number) => void) | undefined;
  onChange?: (next: string) => void;
  onSave?: () => void;
  onSendSelection?: ((sel: SourceSelection) => void) | undefined;
  onScrollRatio?: (ratio: number) => void;
}) {
  const t = useT();
  const shell = useContext(ShellContext);
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const cssZoom = useCssZoom();
  const keyboardPhase = useKeyboardValue(env.keyboardAware, cssZoom, (kb) => kb.phase);
  const editorPrefs = useSyncExternalStore(
    useCallback((cb) => (shell?.ui ? shell.ui.subscribe(cb) : () => {}), [shell?.ui]),
    () => shell?.ui?.getState().prefs.editor ?? FALLBACK_EDITOR_PREFS,
  );
  const sourceRootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const pointerDraggingRef = useRef(false);
  const lineNumbersCompartment = useRef(new Compartment());
  const wrapCompartment = useRef(new Compartment());
  const readOnlyCompartment = useRef(new Compartment());
  const editableCompartment = useRef(new Compartment());
  const activeLineCompartment = useRef(new Compartment());
  const whitespaceCompartment = useRef(new Compartment());
  const matchHighlightCompartment = useRef(new Compartment());
  const indentCompartment = useRef(new Compartment());
  const languageCompartment = useRef(new Compartment());
  const phrasesCompartment = useRef(new Compartment());

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onScrollRatioRef = useRef(onScrollRatio);
  onScrollRatioRef.current = onScrollRatio;
  const onCursorLineRef = useRef(onCursorLine);
  onCursorLineRef.current = onCursorLine;
  const onUnmountViewStateRef = useRef(onUnmountViewState);
  onUnmountViewStateRef.current = onUnmountViewState;
  const editableRef = useRef(editable);
  editableRef.current = editable;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const emittedDirtyRef = useRef(dirty);
  const suppressChangeRef = useRef(false);
  const lastEmittedTextRef = useRef<string>(text);
  const lastSyncSeqRef = useRef<number>(syncSeq);
  const pendingDraftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jumpRafRef = useRef<number | null>(null);
  const metricsRafRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);

  useEffect(() => {
    emittedDirtyRef.current = dirty;
  }, [dirty]);

  useEffect(() => {
    prewarmCommonLanguages();
  }, []);

  // Evaluate large-file classification once per (path, syncSeq, fileSize) reload rather than every keystroke.
  const reloadStatsKey = `${path}\0${syncSeq}\0${fileSize ?? ""}`;
  const reloadStatsRef = useRef<{ key: string; isLargeFile: boolean } | null>(null);
  if (!reloadStatsRef.current || reloadStatsRef.current.key !== reloadStatsKey) {
    reloadStatsRef.current = {
      key: reloadStatsKey,
      isLargeFile: (fileSize ?? text.length) > LARGE_FILE_BYTES || hasVeryLongLine(text),
    };
  }
  const { isLargeFile } = reloadStatsRef.current;
  const isLargeFileRef = useRef(isLargeFile);
  isLargeFileRef.current = isLargeFile;

  const [wrap, setWrap] = useState(
    () => !isLargeFile && (editorPrefs.wordWrap || /\.(md|markdown|mdx|txt)$/i.test(path)),
  );
  const [showWhitespace, setShowWhitespace] = useState(() => editorPrefs.showWhitespace);
  const [mdBarOpen, setMdBarOpen] = useState(false);
  const [indent, setIndent] = useState<IndentChoice>(() => detectIndent(text, editorIndentChoice(editorPrefs.indent)));
  const prevPrefsRef = useRef(editorPrefs);
  useEffect(() => {
    const prev = prevPrefsRef.current;
    prevPrefsRef.current = editorPrefs;
    if (prev.wordWrap !== editorPrefs.wordWrap) setWrap(editorPrefs.wordWrap);
    if (prev.showWhitespace !== editorPrefs.showWhitespace) setShowWhitespace(editorPrefs.showWhitespace);
    if (prev.indent !== editorPrefs.indent) setIndent(editorIndentChoice(editorPrefs.indent));
  }, [editorPrefs]);
  const [gotoOpen, setGotoOpen] = useState(false);
  const [gotoValue, setGotoValue] = useState("");
  const gotoInputRef = useRef<HTMLInputElement>(null);

  const [cursor, setCursor] = useState({ line: 1, col: 1, lines: 1, selChars: 0, selLines: 0 });
  const [selection, setSelection] = useState<SourceSelection | null>(null);
  const [selectionRect, setSelectionRect] = useState<SelectionAnchorRect | null>(null);
  const [quickAskSeq, setQuickAskSeq] = useState(0);
  const [annotateSeq, setAnnotateSeq] = useState(0);
  const [historyState, setHistoryState] = useState({ canUndo: false, canRedo: false });

  const measureSelectionRect = useCallback((view: EditorView): SelectionAnchorRect | null => {
    const main = view.state.selection.main;
    if (main.empty) return null;
    try {
      const fromRect = view.coordsAtPos(main.from);
      const toRect = view.coordsAtPos(main.to);
      if (!fromRect && !toRect) return null;
      const a = fromRect ?? toRect;
      const b = toRect ?? fromRect;
      if (!a || !b) return null;
      const scrollerBox = view.scrollDOM.getBoundingClientRect();
      const top = Math.min(a.top, b.top);
      const bottom = Math.max(a.bottom, b.bottom);
      if (scrollerBox.height > 0 && (bottom < scrollerBox.top + 4 || top > scrollerBox.bottom - 4)) {
        return null;
      }
      return {
        left: Math.min(a.left, b.left),
        right: Math.max(a.right, b.right),
        top: scrollerBox.height > 0 ? Math.max(top, scrollerBox.top) : top,
        bottom: scrollerBox.height > 0 ? Math.min(bottom, scrollerBox.bottom) : bottom,
      };
    } catch {
      return null;
    }
  }, []);

  const phrases = useMemo(
    () => ({
      Find: t("preview.find"),
      Replace: t("editor.replace"),
      next: t("preview.findNext"),
      previous: t("preview.findPrevious"),
      all: t("preview.findAll"),
      replace: t("editor.replaceOne"),
      "replace all": t("editor.replaceAll"),
      "match case": t("preview.matchCase"),
      regexp: t("preview.regex"),
      "by word": t("preview.wholeWord"),
      close: t("common.close"),
    }),
    [t],
  );

  const flushPendingDraft = useCallback(() => {
    if (pendingDraftTimerRef.current !== null) {
      clearTimeout(pendingDraftTimerRef.current);
      pendingDraftTimerRef.current = null;
    }
    const view = viewRef.current;
    if (!view || suppressChangeRef.current) return;
    const next = view.state.doc.toString();
    if (next !== lastEmittedTextRef.current) {
      lastEmittedTextRef.current = next;
      onChangeRef.current?.(next);
    }
  }, []);

  const jumpToLine = useCallback((rawLine: number, rawCol = 1, rawEndLine?: number) => {
    const view = viewRef.current;
    if (!view) return;
    const clampedLine = Math.max(1, Math.min(view.state.doc.lines, Math.floor(rawLine)));
    const clampedEnd =
      rawEndLine != null && Number.isFinite(rawEndLine)
        ? Math.max(clampedLine, Math.min(view.state.doc.lines, Math.floor(rawEndLine)))
        : clampedLine;
    const lineInfo = view.state.doc.line(clampedLine);
    const colOffset = Math.max(0, Math.min(lineInfo.length, Math.floor(rawCol) - 1));
    const anchor = lineInfo.from + colOffset;
    view.dispatch({
      selection: EditorSelection.cursor(anchor),
      effects: [
        EditorView.scrollIntoView(anchor, { y: "center" }),
        setHighlightRangeEffect.of({ fromLine: clampedLine, toLine: clampedEnd }),
      ],
    });
    view.focus();
    // Follow-up scroll pass after initial split-pane layout settles so the target line always lands centered.
    if (jumpRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(jumpRafRef.current);
    }
    if (typeof requestAnimationFrame === "function") {
      jumpRafRef.current = requestAnimationFrame(() => {
        jumpRafRef.current = null;
        const cur = viewRef.current;
        if (!cur || cur !== view) return;
        const pos = Math.min(anchor, cur.state.doc.length);
        cur.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) });
      });
    }
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => {
      viewRef.current?.dispatch({ effects: setHighlightRangeEffect.of(null) });
    }, 1800);
  }, []);

  const syncMetricsNow = useCallback(
    (view: EditorView) => {
      const state = view.state;
      const main = state.selection.main;
      const headLine = state.doc.lineAt(main.head);
      const fromLine = state.doc.lineAt(main.from);
      const toLine = state.doc.lineAt(main.to);
      const selChars = main.empty ? 0 : main.to - main.from;
      const selLines = main.empty ? 0 : toLine.number - fromLine.number + 1;
      const nextLine = headLine.number;
      const nextCol = main.head - headLine.from + 1;
      const nextLines = state.doc.lines;

      setCursor((prev) =>
        prev.line === nextLine &&
        prev.col === nextCol &&
        prev.lines === nextLines &&
        prev.selChars === selChars &&
        prev.selLines === selLines
          ? prev
          : { line: nextLine, col: nextCol, lines: nextLines, selChars, selLines },
      );
      onCursorLineRef.current?.(nextLine);
      const normalized = normalizeCodeMirrorSelection(state);
      if (normalized) {
        setSelection((prev) =>
          prev &&
          prev.fromLine === normalized.fromLine &&
          prev.toLine === normalized.toLine &&
          prev.text === normalized.text &&
          prev.charCount === normalized.charCount &&
          prev.referenceOnly === normalized.referenceOnly
            ? prev
            : normalized,
        );
        if (!pointerDraggingRef.current) {
          const nextRect = measureSelectionRect(view);
          setSelectionRect((prev) =>
            prev &&
            nextRect &&
            Math.abs(prev.left - nextRect.left) < 1 &&
            Math.abs(prev.right - nextRect.right) < 1 &&
            Math.abs(prev.top - nextRect.top) < 1 &&
            Math.abs(prev.bottom - nextRect.bottom) < 1
              ? prev
              : nextRect,
          );
        }
      } else {
        setSelection((prev) => (prev === null ? prev : null));
        setSelectionRect((prev) => (prev === null ? prev : null));
      }
      const nextCanUndo = undoDepth(state) > 0;
      const nextCanRedo = redoDepth(state) > 0;
      setHistoryState((prev) =>
        prev.canUndo === nextCanUndo && prev.canRedo === nextCanRedo
          ? prev
          : { canUndo: nextCanUndo, canRedo: nextCanRedo },
      );
    },
    [measureSelectionRect],
  );

  const scheduleMetricsSync = useCallback(
    (view: EditorView) => {
      if (typeof requestAnimationFrame !== "function") {
        syncMetricsNow(view);
        return;
      }
      if (metricsRafRef.current !== null) return;
      metricsRafRef.current = requestAnimationFrame(() => {
        metricsRafRef.current = null;
        if (viewRef.current === view) syncMetricsNow(view);
      });
    },
    [syncMetricsNow],
  );

  const mountConfigRef = useRef({
    text,
    syncSeq,
    editable,
    wrap,
    showWhitespace,
    editorPrefs,
    phrases,
    initialViewState,
    hasPendingLine: pendingLine?.line != null,
  });
  mountConfigRef.current = {
    text,
    syncSeq,
    editable,
    wrap,
    showWhitespace,
    editorPrefs,
    phrases,
    initialViewState,
    hasPendingLine: pendingLine?.line != null,
  };

  // Mount CodeMirror once per path (reconfiguring compartments instead of tearing down on edits).
  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    const initial = mountConfigRef.current;
    lastEmittedTextRef.current = initial.text;
    lastSyncSeqRef.current = initial.syncSeq;
    const initialSpec = indentSpec(detectIndent(initial.text, editorIndentChoice(initial.editorPrefs.indent)));
    const syncSupport = getLoadedLanguageForPath(path);
    const savedOffset =
      !initial.hasPendingLine && initial.initialViewState?.cursorOffset != null
        ? Math.max(0, Math.min(initial.text.length, initial.initialViewState.cursorOffset))
        : undefined;
    const view = new EditorView({
      parent,
      doc: initial.text,
      ...(savedOffset !== undefined ? { selection: EditorSelection.cursor(savedOffset) } : {}),
      extensions: [
        lineNumbersCompartment.current.of(
          initial.editorPrefs.lineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : [],
        ),
        highlightSpecialChars(),
        history(),
        foldGutter(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        rectangularSelection(),
        crosshairCursor(),
        matchHighlightCompartment.current.of(isLargeFileRef.current ? [] : highlightSelectionMatches()),
        scrollPastEnd(),
        highlightLineField,
        editorTheme,
        syntaxHighlighting(sourceHighlightStyle, { fallback: true }),
        search({ top: true }),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              if (editableRef.current && onSaveRef.current) {
                flushPendingDraft();
                onSaveRef.current();
                return true;
              }
              return false;
            },
          },
          {
            key: "Ctrl-g",
            run: () => {
              setGotoOpen(true);
              return true;
            },
          },
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          indentWithTab,
        ]),
        readOnlyCompartment.current.of(EditorState.readOnly.of(!initial.editable)),
        editableCompartment.current.of(EditorView.editable.of(initial.editable)),
        activeLineCompartment.current.of(initial.editable ? highlightActiveLine() : []),
        wrapCompartment.current.of(initial.wrap ? EditorView.lineWrapping : []),
        whitespaceCompartment.current.of(initial.showWhitespace ? highlightWhitespace() : []),
        indentCompartment.current.of([indentUnit.of(initialSpec.unit), EditorState.tabSize.of(initialSpec.tabSize)]),
        languageCompartment.current.of(syncSupport ? [syncSupport] : []),
        phrasesCompartment.current.of(EditorState.phrases.of(initial.phrases)),
        EditorView.contentAttributes.of({ tabindex: "0", "aria-label": path }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !suppressChangeRef.current) {
            const docLen = update.state.doc.length;
            const transitioningToDirty = !dirtyRef.current && !emittedDirtyRef.current;
            if (!transitioningToDirty && docLen >= DRAFT_COALESCE_THRESHOLD) {
              const delayMs = docLen >= LARGE_DRAFT_COALESCE_THRESHOLD ? LARGE_DRAFT_COALESCE_MS : DRAFT_COALESCE_MS;
              if (pendingDraftTimerRef.current !== null) clearTimeout(pendingDraftTimerRef.current);
              pendingDraftTimerRef.current = setTimeout(() => {
                pendingDraftTimerRef.current = null;
                if (viewRef.current === update.view) {
                  const next = update.view.state.doc.toString();
                  lastEmittedTextRef.current = next;
                  emittedDirtyRef.current = true;
                  onChangeRef.current?.(next);
                }
              }, delayMs);
            } else {
              if (pendingDraftTimerRef.current !== null) {
                clearTimeout(pendingDraftTimerRef.current);
                pendingDraftTimerRef.current = null;
              }
              const next = update.state.doc.toString();
              lastEmittedTextRef.current = next;
              emittedDirtyRef.current = true;
              onChangeRef.current?.(next);
            }
          }
          if (update.docChanged || update.selectionSet) {
            scheduleMetricsSync(update.view);
          }
        }),
      ],
    });
    viewRef.current = view;
    syncMetricsNow(view);

    const scroller = view.scrollDOM;
    // The text starts after the sticky gutter. CodeMirror's zero-size cursor and
    // selection layers start at the scroll origin and paint outside their boxes.
    const clipObserver = new ResizeObserver(() => {
      scroller.style.setProperty(
        "--source-layer-clip",
        `inset(0 -${scroller.scrollWidth}px -${scroller.scrollHeight}px calc(var(--source-scroll-x) + ${view.contentDOM.offsetLeft}px))`,
      );
    });
    clipObserver.observe(view.contentDOM, { box: "border-box" });
    const gutter = scroller.querySelector(".cm-gutters");
    if (gutter) clipObserver.observe(gutter);
    let lastScrollLeft = 0;
    let lastScrollTop =
      !initial.hasPendingLine && initial.initialViewState && initial.initialViewState.scrollTop > 0
        ? initial.initialViewState.scrollTop
        : 0;
    let restoreScrollRaf: number | null = null;
    if (lastScrollTop > 0 && typeof requestAnimationFrame === "function") {
      const targetScrollTop = lastScrollTop;
      const applyScroll = () => {
        if (viewRef.current !== view) return;
        scroller.scrollTop = targetScrollTop;
        lastScrollTop = scroller.scrollTop || targetScrollTop;
      };
      view.requestMeasure({ read: () => null, write: applyScroll });
      restoreScrollRaf = requestAnimationFrame(() => {
        restoreScrollRaf = null;
        applyScroll();
      });
    }
    const onScroll = () => {
      lastScrollTop = scroller.scrollTop;
      // Clip the moving content instead of painting over the reading surface.
      const left = Math.max(0, scroller.scrollLeft);
      if (left !== lastScrollLeft) {
        lastScrollLeft = left;
        scroller.toggleAttribute("data-scrolled-x", left > 0);
        scroller.style.setProperty("--source-scroll-x", `${left}px`);
      }
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        if (onScrollRatioRef.current) {
          const max = scroller.scrollHeight - scroller.clientHeight;
          onScrollRatioRef.current?.(max > 0 ? scroller.scrollTop / max : 0);
        }
        if (viewRef.current === view && !pointerDraggingRef.current && !view.state.selection.main.empty) {
          setSelectionRect(measureSelectionRect(view));
        }
      });
    };
    const onPointerDown = (ev: PointerEvent) => {
      if (ev.button !== 0) return;
      pointerDraggingRef.current = true;
      setSelectionRect(null);
    };
    const onPointerUp = () => {
      if (!pointerDraggingRef.current) return;
      pointerDraggingRef.current = false;
      requestAnimationFrame(() => {
        if (viewRef.current === view && !view.state.selection.main.empty) {
          setSelectionRect(measureSelectionRect(view));
        }
      });
    };
    const onFocusOut = () => flushPendingDraft();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    view.dom.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    view.dom.addEventListener("focusout", onFocusOut);

    let cancelled = false;
    if (!syncSupport) {
      matchLanguageForPath(path)
        ?.load()
        .then((support) => {
          if (!cancelled && viewRef.current === view) {
            view.dispatch({ effects: languageCompartment.current.reconfigure(support) });
          }
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      flushPendingDraft();
      if (restoreScrollRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(restoreScrollRaf);
        restoreScrollRaf = null;
      }
      onUnmountViewStateRef.current?.({
        scrollTop: scroller.isConnected ? scroller.scrollTop : lastScrollTop,
        cursorOffset: view.state.selection.main.head,
      });
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      if (jumpRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(jumpRafRef.current);
        jumpRafRef.current = null;
      }
      if (metricsRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(metricsRafRef.current);
        metricsRafRef.current = null;
      }
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      clipObserver.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      view.dom.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      view.dom.removeEventListener("focusout", onFocusOut);
      viewRef.current = null;
      view.destroy();
    };
  }, [path, syncMetricsNow, scheduleMetricsSync, flushPendingDraft, measureSelectionRect]);

  // Synchronize external document reloads / discards / formatting into the mounted EditorView.
  // Skips echo updates from our own typing so keystrokes never trigger an extra O(N) doc.toString().
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (syncSeq === lastSyncSeqRef.current && text === lastEmittedTextRef.current) return;
    const prevSeq = lastSyncSeqRef.current;
    if (syncSeq !== prevSeq) emittedDirtyRef.current = dirtyRef.current;
    lastSyncSeqRef.current = syncSeq;
    // Initial FileSession hydration transitions syncSeq 0 -> 1 with identical text; skip O(N) doc.toString().
    if (prevSeq === 0 && syncSeq === 1 && text === lastEmittedTextRef.current) return;
    const current = view.state.doc.toString();
    lastEmittedTextRef.current = text;
    if (current === text) return;
    if (pendingDraftTimerRef.current !== null) {
      clearTimeout(pendingDraftTimerRef.current);
      pendingDraftTimerRef.current = null;
    }
    suppressChangeRef.current = true;
    try {
      const sel = view.state.selection.main;
      const nextAnchor = Math.min(sel.anchor, text.length);
      const nextHead = Math.min(sel.head, text.length);
      view.dispatch({
        changes: { from: 0, to: current.length, insert: text },
        selection: EditorSelection.range(nextAnchor, nextHead),
      });
      syncMetricsNow(view);
    } finally {
      suppressChangeRef.current = false;
    }
  }, [syncSeq, text, syncMetricsNow]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: [
        readOnlyCompartment.current.reconfigure(EditorState.readOnly.of(!editable)),
        editableCompartment.current.reconfigure(EditorView.editable.of(editable)),
        activeLineCompartment.current.reconfigure(editable ? highlightActiveLine() : []),
      ],
    });
  }, [editable]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: matchHighlightCompartment.current.reconfigure(isLargeFile ? [] : highlightSelectionMatches()),
    });
  }, [isLargeFile]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: lineNumbersCompartment.current.reconfigure(
        editorPrefs.lineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : [],
      ),
    });
  }, [editorPrefs.lineNumbers]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: wrapCompartment.current.reconfigure(wrap ? EditorView.lineWrapping : []),
    });
  }, [wrap]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: whitespaceCompartment.current.reconfigure(showWhitespace ? highlightWhitespace() : []),
    });
  }, [showWhitespace]);

  useEffect(() => {
    const spec = indentSpec(indent);
    viewRef.current?.dispatch({
      effects: indentCompartment.current.reconfigure([indentUnit.of(spec.unit), EditorState.tabSize.of(spec.tabSize)]),
    });
  }, [indent]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: phrasesCompartment.current.reconfigure(EditorState.phrases.of(phrases)),
    });
  }, [phrases]);

  // Handle one-shot jump-to-line/col/range requests (e.g. from citations, DiffView, or Outline).
  useEffect(() => {
    if (!pendingLine || pendingLine.line == null || !viewRef.current) return;
    jumpToLine(pendingLine.line, pendingLine.col ?? 1, pendingLine.endLine);
    onLineConsumed?.(pendingLine.seq);
  }, [pendingLine, jumpToLine, onLineConsumed]);

  useEffect(() => {
    if (gotoOpen) {
      setGotoValue(String(cursor.line));
      requestAnimationFrame(() => {
        gotoInputRef.current?.focus();
        gotoInputRef.current?.select();
      });
    }
  }, [gotoOpen, cursor.line]);

  // Add bottom scroll padding when soft keyboard opens and keep active cursor/selection in view.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (keyboardPhase !== "open") return;
    const raf = requestAnimationFrame(() => {
      const cur = viewRef.current;
      if (!cur?.hasFocus) return;
      cur.dispatch({
        effects: EditorView.scrollIntoView(cur.state.selection.main.head, { y: "nearest" }),
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [keyboardPhase]);

  const applyMarkdownWrap = (before: string, after: string, placeholder: string) => {
    const view = viewRef.current;
    if (!view || !editable) return;
    const range = view.state.selection.main;
    const selected = view.state.sliceDoc(range.from, range.to) || placeholder;
    const insert = `${before}${selected}${after}`;
    view.dispatch({
      changes: { from: range.from, to: range.to, insert },
      selection: EditorSelection.range(range.from + before.length, range.from + before.length + selected.length),
    });
    view.focus();
  };

  const applyMarkdownLinePrefix = (prefix: string) => {
    const view = viewRef.current;
    if (!view || !editable) return;
    const range = view.state.selection.main;
    const line = view.state.doc.lineAt(range.from);
    const hasPrefix = line.text.startsWith(prefix);
    view.dispatch({
      changes: hasPrefix
        ? { from: line.from, to: line.from + prefix.length, insert: "" }
        : { from: line.from, to: line.from, insert: prefix },
    });
    view.focus();
  };

  const buildMenuItems = (): MenuItem[] => {
    const items: MenuItem[] = [
      {
        label: editable ? t("editor.findReplace") : t("preview.find"),
        icon: "search",
        ...(isVirtualKb ? {} : { kbd: "⌘F" }),
        run: () => {
          if (viewRef.current) openSearchPanel(viewRef.current);
        },
      },
      {
        label: t("editor.gotoLine"),
        icon: "arrowDown",
        ...(isVirtualKb ? {} : { kbd: "⌃G" }),
        run: () => setGotoOpen(true),
      },
    ];
    if (editable && (historyState.canUndo || historyState.canRedo)) {
      items.push(
        { sep: true },
        {
          label: t("common.undo"),
          icon: "undo",
          ...(isVirtualKb ? {} : { kbd: "⌘Z" }),
          disabled: !historyState.canUndo,
          run: () => {
            if (viewRef.current) {
              undo(viewRef.current);
              viewRef.current.focus();
            }
          },
        },
        {
          label: t("editor.redo"),
          icon: "redo",
          ...(isVirtualKb ? {} : { kbd: "⇧⌘Z" }),
          disabled: !historyState.canRedo,
          run: () => {
            if (viewRef.current) {
              redo(viewRef.current);
              viewRef.current.focus();
            }
          },
        },
      );
    }
    items.push(
      { sep: true },
      {
        label: t("preview.wrap"),
        checked: wrap,
        run: () => setWrap((v) => !v),
      },
      {
        label: t("editor.whitespace"),
        checked: showWhitespace,
        run: () => setShowWhitespace((v) => !v),
      },
      ...foldSubmenu(t("editor.indent"), "code", [
        {
          label: t("editor.indentSpaces", { n: 2 }),
          checked: indent === "spaces-2",
          run: () => setIndent("spaces-2"),
        },
        {
          label: t("editor.indentSpaces", { n: 4 }),
          checked: indent === "spaces-4",
          run: () => setIndent("spaces-4"),
        },
        {
          label: t("editor.indentTab"),
          checked: indent === "tab",
          run: () => setIndent("tab"),
        },
      ]),
    );
    if (showMarkdownBar && editable) {
      items.push({
        label: t("editor.formatBar"),
        icon: "type",
        checked: mdBarOpen,
        run: () => setMdBarOpen((v) => !v),
      });
    }
    return items;
  };

  usePreviewHeaderMenu("source", buildMenuItems);

  const useSmartHandoff = Boolean(ws && shell && canSendSelection);
  const fileName = useMemo(() => path.split("/").at(-1) ?? path, [path]);
  const selectionPayload = useMemo<FileSelectionPayload | null>(() => {
    if (!selection || !ws || !canSendSelection) return null;
    return {
      sourceWorkspaceId: ws,
      path,
      fullPath,
      name: fileName,
      fromLine: selection.fromLine,
      toLine: selection.toLine,
      text: selection.text,
      charCount: selection.charCount ?? selection.text.length,
      referenceOnly: selection.referenceOnly,
      sourceBranch: sourceBranch ?? null,
      origin: "source",
    };
  }, [canSendSelection, fileName, fullPath, path, selection, sourceBranch, ws]);

  const handleEditorContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!useSmartHandoff || !shell || !selectionPayload) return;
      const resolved = resolveHandoffTargets(shell, selectionPayload.sourceWorkspaceId, paneId);
      if (!resolved.defaultTarget) return;
      e.preventDefault();
      const copyRef = formatSelectionCopyRef(selectionPayload);
      const targetItems = buildSelectionTargetMenuItems({
        api: shell,
        selection: selectionPayload,
        resolved,
        paneId,
        onSelectTarget: (target, extra) => {
          deliverSelectionToTarget(shell, selectionPayload, target, {
            paneId,
            stayInFile: extra?.stayInFile,
            adjacentTabKey: resolved.adjacentTabKey,
          });
        },
        onOpenAnnotate: () => setAnnotateSeq((n) => n + 1),
        onOpenQuickAsk: () => setQuickAskSeq((n) => n + 1),
        includeAuxiliary: true,
      });
      const defTarget = resolved.defaultTarget;
      const items: MenuItem[] = [
        {
          label: t("common.copy"),
          icon: "copy",
          ...(isVirtualKb ? {} : { kbd: "⌘C" }),
          run: () => {
            void writeClipboardText(selectionPayload.text).then((ok) => {
              if (ok) shell.overlays.toast(t("preview.copied"), { kind: "ok", ms: 1600 });
            });
          },
        },
        ...selectionCopyItems(shell, selectionPayload),
        { sep: true },
        {
          label: t("sel.addTo", { target: shortTargetLabel(defTarget, t) }),
          sub: copyRef,
          icon: "agent",
          run: () => {
            deliverSelectionToTarget(shell, selectionPayload, defTarget, {
              paneId,
              adjacentTabKey: resolved.adjacentTabKey,
            });
          },
        },
        {
          label: t("sel.annotate"),
          icon: "annotate",
          run: () => setAnnotateSeq((n) => n + 1),
        },
        ...foldSubmenu(t("sel.pickTarget"), "target", targetItems),
      ];
      shell.overlays.menu(e.currentTarget, items, { point: { x: e.clientX, y: e.clientY } });
    },
    [isVirtualKb, paneId, selectionPayload, shell, t, useSmartHandoff],
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: scoped editor shortcuts (Ctrl+G, send-selection, quick-ask)
    <div
      ref={sourceRootRef}
      className="preview-body source-editor"
      data-saving={saving ? "true" : undefined}
      onKeyDown={(e) => {
        if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "g") {
          e.preventDefault();
          setGotoOpen(true);
          return;
        }
        if (shell && selectionPayload) {
          const action = resolveShortcutEvent(e, shell.ui.getState().prefs.shortcuts, { scopes: ["editor"] });
          if (action === "file-send-selection") {
            e.preventDefault();
            e.stopPropagation();
            const resolved = resolveHandoffTargets(shell, selectionPayload.sourceWorkspaceId, paneId);
            if (resolved.defaultTarget) {
              deliverSelectionToTarget(shell, selectionPayload, resolved.defaultTarget, {
                paneId,
                adjacentTabKey: resolved.adjacentTabKey,
              });
            }
            return;
          }
          if (action === "file-quick-ask") {
            e.preventDefault();
            e.stopPropagation();
            setQuickAskSeq((n) => n + 1);
          }
        }
      }}
    >
      <PreviewHeaderControls standaloneMenu={buildMenuItems}>
        {extraTools}
        {!editable ? <span className="fv-ro-pill">{t("editor.readOnly")}</span> : null}
        {!useSmartHandoff && selection && onSendSelection && canSendSelection ? (
          <button type="button" className="btn xs ghost preview-sel-agent" onClick={() => onSendSelection(selection)}>
            <Icon name="agent" cls="xs" />
            {selection.fromLine === selection.toLine
              ? t("editor.sendLineToAgent", { line: selection.fromLine })
              : t("editor.sendLinesToAgent", { from: selection.fromLine, to: selection.toLine })}
          </button>
        ) : null}
        <button
          type="button"
          className="ibtn sm"
          data-tip={editable ? t("editor.findReplace") : t("preview.find")}
          data-kbd={isVirtualKb ? undefined : "⌘F"}
          aria-label={editable ? t("editor.findReplace") : t("preview.find")}
          onClick={() => {
            if (viewRef.current) openSearchPanel(viewRef.current);
          }}
        >
          <Icon name="search" cls="sm" />
        </button>
      </PreviewHeaderControls>

      {showMarkdownBar && editable && mdBarOpen ? (
        <div className="preview-md-bar" role="toolbar" aria-label={t("editor.markdownFormat")}>
          <button type="button" className="btn xs ghost" onClick={() => applyMarkdownLinePrefix("## ")}>
            H2
          </button>
          <button type="button" className="btn xs ghost" onClick={() => applyMarkdownWrap("**", "**", "bold")}>
            <b>B</b>
          </button>
          <button type="button" className="btn xs ghost" onClick={() => applyMarkdownWrap("*", "*", "italic")}>
            <i>I</i>
          </button>
          <button type="button" className="btn xs ghost mono" onClick={() => applyMarkdownWrap("`", "`", "code")}>
            {"</>"}
          </button>
          <button type="button" className="btn xs ghost" onClick={() => applyMarkdownWrap("[", "](url)", "text")}>
            <Icon name="link" cls="sm" />
          </button>
          <button type="button" className="btn xs ghost" onClick={() => applyMarkdownLinePrefix("- ")}>
            • {t("editor.mdList")}
          </button>
          <button type="button" className="btn xs ghost" onClick={() => applyMarkdownLinePrefix("- [ ] ")}>
            ☐ {t("editor.mdTask")}
          </button>
          <button type="button" className="btn xs ghost" onClick={() => applyMarkdownLinePrefix("> ")}>
            “ {t("editor.mdQuote")}
          </button>
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => applyMarkdownWrap("\n```\n", "\n```\n", "// code")}
          >
            <Icon name="code" cls="sm" />
          </button>
        </div>
      ) : null}

      {/* biome-ignore lint/a11y/noStaticElementInteractions: delegates editor selection right-click menu */}
      <div
        ref={hostRef}
        className="preview-source"
        onContextMenu={handleEditorContextMenu}
        style={
          {
            "--editor-font-size": `${editorPrefs.fontSize}px`,
            "--editor-line-height": String(editorPrefs.lineHeight),
          } as CSSProperties
        }
      />

      {useSmartHandoff ? (
        <SelectionHandoffBar
          selection={selectionPayload}
          anchorRect={selectionRect}
          containerRef={sourceRootRef}
          paneId={paneId}
          quickAskSeq={quickAskSeq}
          annotateSeq={annotateSeq}
          onDismiss={() => viewRef.current?.focus()}
        />
      ) : null}

      {gotoOpen ? (
        <form
          className="editor-goto-float"
          onSubmit={(e) => {
            e.preventDefault();
            const match = /^\s*(\d+)(?::(\d+))?\s*$/.exec(gotoValue);
            if (match?.[1]) {
              jumpToLine(Number(match[1]), match[2] ? Number(match[2]) : 1);
              setGotoOpen(false);
            }
          }}
        >
          <span className="editor-goto-lbl">{t("editor.gotoLine")}</span>
          <input
            ref={gotoInputRef}
            className="input preview-goto-input"
            value={gotoValue}
            aria-label={t("editor.gotoLine")}
            placeholder={t("editor.gotoPlaceholder")}
            onChange={(e) => setGotoValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setGotoOpen(false);
                viewRef.current?.focus();
              }
            }}
            onBlur={() => setGotoOpen(false)}
          />
          <span className="preview-meta num">/ {cursor.lines}</span>
        </form>
      ) : null}
    </div>
  );
}
