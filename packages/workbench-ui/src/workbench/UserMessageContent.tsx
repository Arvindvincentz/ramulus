// Shared user-prompt renderer used across Thread, OpeningPrompt, CompanionStream, HistoryPreview,
// and Expanded Composer preview:
// - Dedicated `userMarkdown` profile (`gfm: true`, `breaks: true`) that preserves every Shift+Enter
//   newline, escapes raw HTML/XML/JSX literally (never eats `<T>` or `<div>`), and keeps user bubbles
//   visually calm (restrained heading scale, hanging-indent lists, compact 40-line Lezer CodeBlocks,
//   no GenUI/HTML/Mermaid sandbox execution).
// - Two-phase boundary-aware Mention protection (skips fenced & inline code so mentions never clash
//   with Markdown emphasis or code literals, while staying clickable inside paragraphs/lists/quotes).
// - True visual-height folding (`--user-fold-max` + hysteresis + palette-neutral mask fade) with zero
//   string truncation, full in-chat find (`⌘F`) compatibility, and lossless raw-source toggle.
import { degradeRamulusMarkup, extractProtocolEnvelopes, type Mention } from "@ramulus/core";
import type { Token, Tokens, TokensList } from "marked";
import {
  Fragment,
  type MouseEvent,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import {
  enhanceRenderedHtml,
  escapeHtmlAttr,
  type FileOpenTargetOptions,
  handleRenderedMarkdownCopy,
  type InlineFileContext,
  openEntityChipContextMenu,
  sanitizeInlineMarkdownHtml,
  sanitizeMarkdownHtml,
} from "../markdown.tsx";
import { createRamulusMarked, stripMarkdownLine } from "../markdown-extensions.ts";
import { type RamulusEntityIndex, useScopedRamulusEntityIndex } from "../model/ramulus-entities.ts";
import { openRamulusUri } from "../model/ramulus-navigation.ts";
import { WorkspaceFileLookupContext } from "../model/workspace-files.ts";
import { ShellContext } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { extractGoalCommand } from "./GoalDock.tsx";
import { InlineTokenIcon, renderInlineTokenSvgHtml, tokenIconKind } from "./inline-token-icons.tsx";
import { fileMentionToken, unscopeHostId } from "./model/mentions.ts";
import { CodeBlock } from "./rich/CodeBlock.tsx";
import { LruCache, textRenderCache } from "./rich/lru.ts";
import { ProtocolEnvelopeBlock } from "./rich/ProtocolEnvelopeBlock.tsx";
import { RichTable } from "./rich/RichTable.tsx";
import type { WorkspacePathCandidate } from "./rich/workspace-href.ts";
import { prefersReducedMotion } from "./use-smooth-stream.ts";

const MENTION_START = "\uE010";
const MENTION_END = "\uE011";
const MENTION_SENTINEL_RE = /\uE010(\d+)\uE011/g;

const ALERT_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i;
const ALERT_LABELS: Record<string, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

const FOLD_DEFAULT_MAX_PX = 600;
const FOLD_MIN_HYSTERESIS_PX = 120;
const FOLD_HYSTERESIS_RATIO = 0.4;
const VERY_TALL_PX = 1400;
const FOLD_FALLBACK_LINES = 36;
const FOLD_FALLBACK_CHARS = 3600;
const USER_CODE_FOLD_THRESHOLD = 40;
const USER_CODE_FOLD_VISIBLE = 28;

function escapeHtmlText(value: string): string {
  return value.replace(/[&<>]/g, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : "&gt;"));
}

const userMarkdown = createRamulusMarked({
  gfm: true,
  breaks: true,
  async: false,
  renderer: {
    // Preserve literal XML/JSX/TypeScript generics (`<T>`, `<div className="x">`, `<USER_REQUEST>`)
    // instead of letting raw HTML be interpreted as live DOM or stripped by DOMPurify.
    html(token: Tokens.HTML | Tokens.Tag) {
      const escaped = escapeHtmlText(token.raw ?? token.text ?? "");
      if (token.block) {
        return `<p>${escaped.replace(/\r?\n/g, "<br>")}</p>\n`;
      }
      return escaped;
    },
    // Avoid auto-fetching arbitrary external URLs from raw Markdown image syntax inside user prompts;
    // real user images attach through ImageGallery.
    image(token: Tokens.Image) {
      const label = escapeHtmlText(token.text || token.href || "image");
      if (/^https?:\/\//i.test(token.href ?? "")) {
        return `<a href="${escapeHtmlAttr(token.href)}" rel="noopener noreferrer">${label}</a>`;
      }
      return `<code>${escapeHtmlText(token.raw || label)}</code>`;
    },
  },
});

const EMPTY_LINKS: TokensList["links"] = Object.create(null);

interface ParsedUserBlock {
  key: string;
  token: Token;
}

interface ParsedUserPrompt {
  blocks: ParsedUserBlock[];
  links: TokensList["links"];
  linksKey: string;
}

const parsedUserPromptCache = new LruCache<string, ParsedUserPrompt>(160, 768 * 1024, (key) => key.length * 2 + 128);
const renderedUserBlockCache = textRenderCache(320, 1024 * 1024);

function linksKeyOf(links: TokensList["links"]): string {
  const keys = Object.keys(links);
  if (keys.length === 0) return "";
  keys.sort();
  return keys.map((k) => `${k}=${links[k]?.href ?? ""}`).join("\n");
}

function knownFilesCacheTag(files: ReadonlySet<string> | null | undefined): string {
  if (!files || files.size === 0) return "";
  return String(files.size);
}

function fileCtxCacheTag(ctx: InlineFileContext | undefined): string {
  if (!ctx) return "";
  return `${ctx.workspaceId ?? ""}|${ctx.workspacePath ?? ""}|${ctx.workspaces?.length ?? 0}`;
}

function parseUserPromptCached(protectedText: string): ParsedUserPrompt {
  const hit = parsedUserPromptCache.get(protectedText);
  if (hit) return hit;
  const tokens = userMarkdown.lexer(protectedText);
  const seen = new Map<string, number>();
  const blocks: ParsedUserBlock[] = [];
  for (const token of tokens) {
    if (token.type === "space" || token.type === "def") continue;
    const base = `${token.type}:${token.raw}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    blocks.push({ key: count === 1 ? base : `${base}#${count}`, token });
  }
  const links = tokens.links ?? EMPTY_LINKS;
  const parsed: ParsedUserPrompt = { blocks, links, linksKey: linksKeyOf(links) };
  parsedUserPromptCache.set(protectedText, parsed);
  return parsed;
}

const RICH_USER_MD_RE =
  /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,}|#{1,6}[ \t]+|>[ \t]+|(?:[-*+]|\d+\.)[ \t]+)|`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\n]+\)|(?:^|\n)\|[^\n]+\|\s*\n\|[\s:|-]+\|/m;

/** Fast check for whether a user prompt contains Markdown syntax that benefits from a Raw/Formatted toggle. */
export function hasRichUserMarkdown(text: string): boolean {
  if (!text || text.length < 3) return false;
  return RICH_USER_MD_RE.test(text);
}

interface MentionCandidate {
  token: string;
  mention: Mention;
}

export interface ProtectedMentionSlot {
  mention: Mention;
  rawToken: string;
}

function buildMentionCandidates(
  mentions: readonly Mention[],
  workspaces?: readonly WorkspacePathCandidate[] | null,
): MentionCandidate[] {
  if (!mentions.length) return [];
  const out: MentionCandidate[] = [];
  const seen = new Set<string>();
  for (const m of mentions) {
    const candidates = new Set<string>();
    if (m.kind === "file") {
      candidates.add(fileMentionToken(m.ref));
    } else if (m.kind === "skill" || m.kind === "command") {
      candidates.add(`/${m.ref}`);
      if (m.invokeText) candidates.add(m.invokeText);
    } else {
      const rawRef = unscopeHostId(m.ref);
      candidates.add(`@${m.ref}`);
      candidates.add(`@${rawRef}`);
      if (m.kind === "worktree") {
        const ws = workspaces?.find((w) => w.id === m.ref || unscopeHostId(w.id) === rawRef);
        if (ws?.path) candidates.add(fileMentionToken(ws.path));
        candidates.add(fileMentionToken(m.label));
        if (m.label !== m.ref) candidates.add(`@${m.label}`);
      } else if (m.kind === "agent") {
        candidates.add(fileMentionToken(m.label));
      }
    }
    for (const token of candidates) {
      if (!token) continue;
      const key = `${m.kind}:${m.ref}:${token}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ token, mention: m });
    }
  }
  out.sort((a, b) => b.token.length - a.token.length);
  return out;
}

function isBoundaryBefore(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[A-Za-z0-9_./:-]/.test(ch);
}

function isBoundaryAfter(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[A-Za-z0-9_/-]/.test(ch);
}

function replaceMentionsInPlainSegment(
  segment: string,
  candidates: readonly MentionCandidate[],
  slots: ProtectedMentionSlot[],
): string {
  if (!segment || candidates.length === 0) return segment;
  let out = "";
  let pos = 0;
  while (pos < segment.length) {
    let bestIdx = -1;
    let bestCand: MentionCandidate | null = null;
    for (const cand of candidates) {
      let searchFrom = pos;
      while (searchFrom < segment.length) {
        const idx = segment.indexOf(cand.token, searchFrom);
        if (idx < 0) break;
        if (bestIdx >= 0 && idx > bestIdx) break;
        const beforeOk = isBoundaryBefore(idx > 0 ? segment[idx - 1] : undefined);
        const afterOk = isBoundaryAfter(segment[idx + cand.token.length]);
        if (beforeOk && afterOk) {
          if (bestIdx < 0 || idx < bestIdx || (idx === bestIdx && cand.token.length > (bestCand?.token.length ?? 0))) {
            bestIdx = idx;
            bestCand = cand;
          }
          break;
        }
        searchFrom = idx + 1;
      }
    }
    if (bestIdx < 0 || !bestCand) {
      out += segment.slice(pos);
      break;
    }
    if (bestIdx > pos) out += segment.slice(pos, bestIdx);
    const slotIdx = slots.length;
    slots.push({ mention: bestCand.mention, rawToken: bestCand.token });
    out += `${MENTION_START}${slotIdx}${MENTION_END}`;
    pos = bestIdx + bestCand.token.length;
  }
  return out;
}

function protectInlineLineOutsideCode(
  line: string,
  candidates: readonly MentionCandidate[],
  slots: ProtectedMentionSlot[],
): string {
  if (!line.includes("`")) {
    return replaceMentionsInPlainSegment(line, candidates, slots);
  }
  let out = "";
  let i = 0;
  let plainStart = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i++;
      continue;
    }
    let ticks = 0;
    while (i + ticks < line.length && line[i + ticks] === "`") ticks++;
    const closer = "`".repeat(ticks);
    let closeIdx = -1;
    let scan = i + ticks;
    while (scan < line.length) {
      const hit = line.indexOf(closer, scan);
      if (hit < 0) break;
      const beforeTick = hit > 0 && line[hit - 1] === "`";
      const afterTick = line[hit + ticks] === "`";
      if (!beforeTick && !afterTick) {
        closeIdx = hit;
        break;
      }
      scan = hit + 1;
    }
    if (closeIdx < 0) {
      i += ticks;
      continue;
    }
    if (i > plainStart) {
      out += replaceMentionsInPlainSegment(line.slice(plainStart, i), candidates, slots);
    }
    const endPos = closeIdx + ticks;
    out += line.slice(i, endPos);
    i = endPos;
    plainStart = endPos;
  }
  if (plainStart < line.length) {
    out += replaceMentionsInPlainSegment(line.slice(plainStart), candidates, slots);
  }
  return out;
}

/**
 * Replaces valid mention tokens with Private-Use-Area sentinels outside fenced code blocks and
 * inline code spans so Markdown emphasis/escaping never corrupts mentions and code stays literal.
 */
export function protectMentionsOutsideCode(
  text: string,
  mentions: readonly Mention[],
  workspaces?: readonly WorkspacePathCandidate[] | null,
): { text: string; slots: ProtectedMentionSlot[] } {
  if (!text || !mentions.length) return { text, slots: [] };
  const candidates = buildMentionCandidates(mentions, workspaces);
  if (!candidates.length) return { text, slots: [] };

  const slots: ProtectedMentionSlot[] = [];
  const lines = text.split("\n");
  const outLines: string[] = [];
  let plainBlock: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  const flushPlainBlock = () => {
    if (plainBlock.length === 0) return;
    // CommonMark inline code spans may cross single line breaks inside a paragraph,
    // so scan the full contiguous paragraph block at once.
    outLines.push(protectInlineLineOutsideCode(plainBlock.join("\n"), candidates, slots));
    plainBlock = [];
  };

  for (const line of lines) {
    const trimmed = line.replace(/^[ \t]{0,3}/, "");
    if (fenceChar) {
      outLines.push(line);
      const closeRe = fenceChar === "`" ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
      const m = closeRe.exec(trimmed);
      if (m?.[1] && m[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (openMatch?.[1]) {
      const ch = openMatch[1][0] as "`" | "~";
      const info = openMatch[2] ?? "";
      if (ch === "~" || !info.includes("`")) {
        flushPlainBlock();
        fenceChar = ch;
        fenceLen = openMatch[1].length;
        outLines.push(line);
        continue;
      }
    }
    if (trimmed.length === 0) {
      flushPlainBlock();
      outLines.push(line);
      continue;
    }
    plainBlock.push(line);
  }

  flushPlainBlock();
  return { text: outLines.join("\n"), slots };
}

function restoreMentionSentinelsAsRaw(text: string, slots: readonly ProtectedMentionSlot[]): string {
  if (!slots.length || !text.includes(MENTION_START)) return text;
  return text.replace(MENTION_SENTINEL_RE, (full, idxStr: string) => {
    const slot = slots[Number(idxStr)];
    return slot ? slot.rawToken : full;
  });
}

const LEADING_HTML_BOUNDARY_RE =
  /(?:^|<(?:p|li|br\s*\/?|h[1-6]|td|th|blockquote|div)(?:\s[^>]*)?>)(?:\s|<(?:strong|b|em|i|del|s|mark)(?:\s[^>]*)?>)*$/i;

function isLeadingInHtml(html: string, offset: number): boolean {
  if (offset <= 0) return true;
  return LEADING_HTML_BOUNDARY_RE.test(html.slice(0, offset));
}

function buildMentionChipHtml(slot: ProtectedMentionSlot, slotIdx: number, leading: boolean): string {
  const m = slot.mention;
  const clickable = m.kind === "file" || m.kind === "agent" || m.kind === "worktree";
  const gitDotHtml =
    m.kind === "file" && m.gitStatus
      ? `<span class="im-git-dot" data-status="${escapeHtmlAttr(m.gitStatus)}"></span>`
      : "";
  const iconHtml = `<span class="im-ico" aria-hidden="true">${renderInlineTokenSvgHtml(tokenIconKind(m.kind, m.ref))}${gitDotHtml}</span>`;
  const cls = `inline-material is-${escapeHtmlAttr(m.kind)} has-ico${m.gitStatus ? " has-git" : ""}${leading ? " is-leading" : ""}`;
  const title = escapeHtmlAttr(m.kind === "file" ? m.ref : m.label);
  const rawTokenAttr = ` data-mention-token="${escapeHtmlAttr(slot.rawToken)}"`;
  const inner = `${iconHtml}<span class="im-lbl">${escapeHtmlText(m.label)}</span>`;

  if (clickable) {
    return `<button type="button" class="${cls}" data-mention-idx="${slotIdx}"${rawTokenAttr} title="${title}">${inner}</button>`;
  }
  return `<span class="${cls}"${rawTokenAttr} title="${title}">${inner}</span>`;
}

function hydrateMentionHtml(html: string, slots: readonly ProtectedMentionSlot[]): string {
  if (!slots.length || !html.includes(MENTION_START)) return html;
  return html.replace(MENTION_SENTINEL_RE, (full, idxStr: string, offset: number, source: string) => {
    const idx = Number(idxStr);
    const slot = slots[idx];
    return slot ? buildMentionChipHtml(slot, idx, isLeadingInHtml(source, offset)) : full;
  });
}

function renderMentionChipReact(
  slot: ProtectedMentionSlot,
  key: number,
  leading: boolean,
  actions: {
    onOpenFile?: ((path: string, line?: number, opts?: FileOpenTargetOptions) => void) | undefined;
    onOpenAgent?: ((agentId: string) => void) | undefined;
    onOpenWorkspace?: ((workspaceId: string) => void) | undefined;
  },
): ReactNode {
  const m = slot.mention;
  const clickable = m.kind === "file" || m.kind === "agent" || m.kind === "worktree";
  const cls = `inline-material is-${m.kind} has-ico${m.gitStatus ? " has-git" : ""}${leading ? " is-leading" : ""}`;
  const inner = (
    <>
      <span className="im-ico" aria-hidden="true">
        <InlineTokenIcon kind={tokenIconKind(m.kind, m.ref)} />
        {m.kind === "file" && m.gitStatus ? <span className="im-git-dot" data-status={m.gitStatus} /> : null}
      </span>
      <span className="im-lbl">{m.label}</span>
    </>
  );
  if (clickable) {
    return (
      <button
        key={key}
        type="button"
        className={cls}
        title={m.kind === "file" ? m.ref : m.label}
        onClick={() => {
          if (m.kind === "file") actions.onOpenFile?.(m.ref);
          else if (m.kind === "agent") actions.onOpenAgent?.(m.ref);
          else if (m.kind === "worktree") actions.onOpenWorkspace?.(m.ref);
        }}
      >
        {inner}
      </button>
    );
  }
  return (
    <span key={key} className={cls} title={m.label}>
      {inner}
    </span>
  );
}

/** Renders raw text with code-aware, boundary-safe inline mention pills (used in raw-source mode). */
function RawMentionText({
  text,
  mentions,
  workspaces,
  onOpenFile,
  onOpenAgent,
  onOpenWorkspace,
}: {
  text: string;
  mentions: readonly Mention[];
  workspaces?: readonly WorkspacePathCandidate[] | null | undefined;
  onOpenFile?: ((path: string, line?: number, opts?: FileOpenTargetOptions) => void) | undefined;
  onOpenAgent?: ((agentId: string) => void) | undefined;
  onOpenWorkspace?: ((workspaceId: string) => void) | undefined;
}) {
  const nodes = useMemo<ReactNode[]>(() => {
    const { text: protectedText, slots } = protectMentionsOutsideCode(text, mentions, workspaces);
    if (!slots.length) return [text];
    const parts: ReactNode[] = [];
    let last = 0;
    let k = 0;
    for (const m of protectedText.matchAll(MENTION_SENTINEL_RE)) {
      const idx = m.index ?? 0;
      if (idx > last) parts.push(protectedText.slice(last, idx));
      const slot = slots[Number(m[1])];
      if (slot) {
        const leading = idx === 0 || protectedText[idx - 1] === "\n";
        parts.push(renderMentionChipReact(slot, k++, leading, { onOpenFile, onOpenAgent, onOpenWorkspace }));
      }
      last = idx + m[0].length;
    }
    if (last < protectedText.length) parts.push(protectedText.slice(last));
    return parts;
  }, [mentions, onOpenAgent, onOpenFile, onOpenWorkspace, text, workspaces]);

  return <div className="bubble-raw">{nodes}</div>;
}

function parseUserAlertBlockquote(
  token: Tokens.Blockquote,
  links: TokensList["links"],
  allowFileLinks: boolean,
  knownFiles: ReadonlySet<string> | null | undefined,
  fileCtx: InlineFileContext | undefined,
  slots: readonly ProtectedMentionSlot[],
  entityIndex: RamulusEntityIndex,
): { kind: string; title: string; bodyHtml: string } | null {
  const first = token.tokens?.[0];
  if (!first || first.type !== "paragraph") return null;
  const match = ALERT_RE.exec(first.text);
  if (!match?.[1]) return null;
  const kind = match[1].toLowerCase();
  const title = ALERT_LABELS[kind] ?? match[1];
  const restFirst = first.text.slice(match[0].length);
  const bodyParts: string[] = [];
  if (restFirst.trim()) bodyParts.push(userMarkdown.parse(restFirst) as string);
  const restTokens = token.tokens.slice(1);
  if (restTokens.length) {
    bodyParts.push(userMarkdown.parser(Object.assign([...restTokens], { links })));
  }
  const clean = enhanceRenderedHtml(
    sanitizeMarkdownHtml(bodyParts.join("")),
    allowFileLinks,
    knownFiles,
    fileCtx,
    entityIndex,
  );
  return { kind, title, bodyHtml: hydrateMentionHtml(clean, slots) };
}

/** Formats a user prompt cleanly for compact single-line surfaces such as QueueDock rows. */
export function compactUserPreviewText(text: string): string {
  if (!text) return "";
  const degraded = degradeRamulusMarkup(text, "preview");
  if (!degraded) return "";
  return stripMarkdownLine(degraded);
}

export interface UserMessageContentProps {
  text: string;
  mentions?: readonly Mention[] | undefined;
  /** When true, displays exact raw source text with clickable mentions instead of Markdown rendering. */
  rawMode?: boolean | undefined;
  /** Enables true visual-height folding for tall messages (default true). */
  foldable?: boolean | undefined;
  /** Forces the message expanded (e.g. during in-chat find `⌘F` match/active highlight). */
  forceExpanded?: boolean | undefined;
  /** Fallback max collapsed height in px when CSS custom property `--user-fold-max` is unset. */
  collapsedMaxHeight?: number | undefined;
  workspaceId?: string | undefined;
  workspacePath?: string | null | undefined;
  workspaces?: readonly WorkspacePathCandidate[] | null | undefined;
  knownFiles?: ReadonlySet<string> | null | undefined;
  onOpenFile?: ((path: string, line?: number, opts?: FileOpenTargetOptions) => void) | undefined;
  onOpenAgent?: ((agentId: string) => void) | undefined;
  onOpenWorkspace?: ((workspaceId: string) => void) | undefined;
  onLink?: ((href: string) => void) | undefined;
  onCopy?: ((text: string) => void) | undefined;
  /** Controls whether a leading goal command renders its quiet caption inside this component ("below") or externally ("none"). */
  goalCaption?: "below" | "none" | undefined;
  className?: string | undefined;
}

export const UserMessageContent = memo(function UserMessageContent({
  text,
  mentions = [],
  rawMode = false,
  foldable = true,
  forceExpanded = false,
  collapsedMaxHeight = FOLD_DEFAULT_MAX_PX,
  workspaceId,
  workspacePath,
  workspaces,
  knownFiles: explicitKnownFiles,
  onOpenFile,
  onOpenAgent,
  onOpenWorkspace,
  onLink,
  onCopy,
  goalCaption = "below",
  className = "",
}: UserMessageContentProps) {
  const t = useT();
  const shell = useContext(ShellContext);
  const entityIndex = useScopedRamulusEntityIndex(text);
  const requestFiles = useContext(WorkspaceFileLookupContext);
  const knownFiles = explicitKnownFiles;
  const rootRef = useRef<HTMLDivElement>(null);
  const clipRef = useRef<HTMLDivElement>(null);
  const foldAnimRef = useRef<Animation | null>(null);
  const pendingFoldFromRef = useRef<{ height: number; collapsing: boolean } | null>(null);
  const prevRawModeRef = useRef(rawMode);
  const [modeChanged, setModeChanged] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (prevRawModeRef.current !== rawMode) {
      prevRawModeRef.current = rawMode;
      setModeChanged(true);
    }
  }, [rawMode]);

  useEffect(() => {
    if (!rawMode && requestFiles && onOpenFile && text.includes("`")) {
      requestFiles();
    }
  }, [onOpenFile, rawMode, requestFiles, text]);

  const lineCount = useMemo(() => {
    if (!text) return 0;
    let n = 1;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) n++;
    }
    return n;
  }, [text]);

  const mightOverflow = foldable && (text.length > 360 || lineCount > 10);
  const [overflowState, setOverflowState] = useState<{ overflows: boolean; veryTall: boolean }>(() => ({
    overflows: foldable && (lineCount > FOLD_FALLBACK_LINES || text.length > FOLD_FALLBACK_CHARS),
    veryTall: foldable && (lineCount > FOLD_FALLBACK_LINES * 2 || text.length > FOLD_FALLBACK_CHARS * 2),
  }));

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure overflow height when toggling between formatted markdown and raw text mode
  useLayoutEffect(() => {
    if (!mightOverflow) {
      setOverflowState((prev) => (prev.overflows || prev.veryTall ? { overflows: false, veryTall: false } : prev));
      return;
    }
    const el = clipRef.current;
    if (!el) return;

    let pendingResize = false;
    const measure = () => {
      if (isShellResizing()) {
        pendingResize = true;
        return;
      }
      const sh = el.scrollHeight;
      if (sh <= 0) {
        // Synthetic DOM environments (e.g. happy-dom) report scrollHeight = 0; fall back deterministically.
        const overflows = lineCount > FOLD_FALLBACK_LINES || text.length > FOLD_FALLBACK_CHARS;
        const veryTall = lineCount > FOLD_FALLBACK_LINES * 2 || text.length > FOLD_FALLBACK_CHARS * 2;
        setOverflowState((prev) =>
          prev.overflows === overflows && prev.veryTall === veryTall ? prev : { overflows, veryTall },
        );
        return;
      }
      const cssMax = Number.parseFloat(getComputedStyle(el).getPropertyValue("--user-fold-max"));
      const maxH = Number.isFinite(cssMax) && cssMax > 40 ? cssMax : collapsedMaxHeight;
      const hysteresis = Math.max(FOLD_MIN_HYSTERESIS_PX, Math.round(maxH * FOLD_HYSTERESIS_RATIO));
      const overflows = sh > maxH + hysteresis;
      const veryTall = sh > VERY_TALL_PX;
      setOverflowState((prev) =>
        prev.overflows === overflows && prev.veryTall === veryTall ? prev : { overflows, veryTall },
      );
    };

    measure();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(measure);
      ro.observe(el);
    }
    const stopResizePhase = subscribeShellResizing((resizing) => {
      if (!resizing && pendingResize) {
        pendingResize = false;
        measure();
      }
    });
    return () => {
      ro?.disconnect();
      stopResizePhase();
    };
  }, [collapsedMaxHeight, lineCount, mightOverflow, rawMode, text]);

  // Interruptible WAAPI height transition + collapse scroll anchoring so expanding/collapsing feels fluid
  // across desktop, tablet, and phone without ever losing scroll position or leaving stale inline styles.
  const toggleExpanded = useCallback(
    (next: boolean) => {
      const clip = clipRef.current;
      if (clip && typeof clip.animate === "function" && !prefersReducedMotion()) {
        const currentH = clip.getBoundingClientRect().height;
        foldAnimRef.current?.cancel();
        foldAnimRef.current = null;
        if (currentH > 0) {
          pendingFoldFromRef.current = { height: currentH, collapsing: !next };
        }
      }
      if (shell) triggerHaptic(shell.platform, shell.ui, "selection");
      setExpanded(next);
    },
    [shell],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: trigger post-commit WAAPI fold/expand animation whenever expanded toggles
  useLayoutEffect(() => {
    const pending = pendingFoldFromRef.current;
    pendingFoldFromRef.current = null;
    const clip = clipRef.current;
    if (!pending || !clip || typeof clip.animate !== "function" || prefersReducedMotion()) return;

    const toHeight = clip.getBoundingClientRect().height;
    const fromHeight = pending.height;
    const delta = Math.abs(toHeight - fromHeight);
    if (toHeight <= 0 || delta < 4) return;

    const duration = Math.round(Math.min(310, Math.max(190, 170 + Math.sqrt(delta) * 5.2)));
    const anim = clip.animate(
      [
        { height: `${fromHeight}px`, maxHeight: "none", overflow: "hidden" },
        { height: `${toHeight}px`, maxHeight: "none", overflow: "hidden" },
      ],
      { duration, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
    foldAnimRef.current = anim;
    const clear = () => {
      if (foldAnimRef.current === anim) foldAnimRef.current = null;
    };
    anim.onfinish = clear;
    anim.oncancel = clear;

    // When collapsing a tall message whose top scrolled above the visible thread viewport,
    // keep the message bubble smoothly anchored in view.
    if (pending.collapsing) {
      const root = rootRef.current;
      const scroller = root?.closest<HTMLElement>(".scroll, .companion-stream");
      if (root && scroller) {
        const rootRect = root.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        if (rootRect.top < scrollerRect.top + 12) {
          root.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }
      }
    }
  }, [expanded]);

  useEffect(
    () => () => {
      foldAnimRef.current?.cancel();
      foldAnimRef.current = null;
    },
    [],
  );

  const goalCmd = extractGoalCommand(text, mentions, rawMode);
  const strippedGoal = goalCmd && !goalCmd.isControl ? goalCmd : null;
  const body = strippedGoal ? strippedGoal.body : text;
  const { protectedText, slots } = useMemo(() => {
    const res = protectMentionsOutsideCode(body, mentions, workspaces);
    return { protectedText: res.text, slots: res.slots };
  }, [body, mentions, workspaces]);

  const envelopeSplit = useMemo(() => {
    if (rawMode || !protectedText || (!protectedText.includes("<") && !protectedText.includes("ramulus:human:"))) {
      return null;
    }
    const segs = extractProtocolEnvelopes(protectedText);
    return segs.some((s) => s.kind === "envelope") ? segs : null;
  }, [protectedText, rawMode]);

  const parsed = useMemo(() => {
    if (rawMode || !protectedText || envelopeSplit) {
      return { blocks: [] as ParsedUserBlock[], links: EMPTY_LINKS, linksKey: "" };
    }
    return parseUserPromptCached(protectedText);
  }, [envelopeSplit, protectedText, rawMode]);

  const fileCtx = useMemo<InlineFileContext | undefined>(
    () => (workspaceId || workspacePath || workspaces?.length ? { workspaceId, workspacePath, workspaces } : undefined),
    [workspaceId, workspacePath, workspaces],
  );
  const allowFileLinks = Boolean(onOpenFile);

  const renderTableCellHtml = useCallback(
    (raw: string) => {
      if (!raw) return "";
      const html = sanitizeInlineMarkdownHtml(userMarkdown.parseInline(raw) as string);
      const linked = enhanceRenderedHtml(html, allowFileLinks, knownFiles, fileCtx, entityIndex);
      return hydrateMentionHtml(linked, slots);
    },
    [allowFileLinks, entityIndex, fileCtx, knownFiles, slots],
  );

  const handleDelegatedClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const mentionBtn = target.closest<HTMLElement>("[data-mention-idx]");
      if (mentionBtn) {
        const idx = Number(mentionBtn.getAttribute("data-mention-idx"));
        const slot = Number.isFinite(idx) ? slots[idx] : undefined;
        if (slot) {
          e.stopPropagation();
          const m = slot.mention;
          if (m.kind === "file") onOpenFile?.(m.ref);
          else if (m.kind === "agent") onOpenAgent?.(m.ref);
          else if (m.kind === "worktree") onOpenWorkspace?.(m.ref);
        }
        return;
      }

      const anchor = target.closest<HTMLAnchorElement>("a");
      if (!anchor) return;
      const ramulusHref = anchor.getAttribute("data-ramulus-href");
      if (ramulusHref) {
        e.preventDefault();
        e.stopPropagation();
        if (
          shell &&
          openRamulusUri(shell, ramulusHref, {
            activeWorkspaceId: workspaceId,
            ...(e.metaKey || e.ctrlKey ? { beside: true } : {}),
          })
        ) {
          return;
        }
        onLink?.(ramulusHref);
        return;
      }
      const preservedHref = anchor.getAttribute("data-file-href");
      if (preservedHref && onLink) {
        e.preventDefault();
        e.stopPropagation();
        onLink(preservedHref);
        return;
      }
      const filePath = anchor.getAttribute("data-file-path");
      if (filePath && onOpenFile) {
        e.preventDefault();
        e.stopPropagation();
        const rawLine = anchor.getAttribute("data-file-line");
        const rawCol = anchor.getAttribute("data-file-col");
        const rawEndLine = anchor.getAttribute("data-file-end-line");
        const rawWs = anchor.getAttribute("data-file-ws");
        const rawAnchor = anchor.getAttribute("data-file-anchor");
        const line = rawLine ? Number.parseInt(rawLine, 10) : undefined;
        const opts: FileOpenTargetOptions = {};
        if (rawWs) opts.workspaceId = rawWs;
        if (rawCol) {
          const c = Number.parseInt(rawCol, 10);
          if (Number.isFinite(c) && c > 0) opts.col = c;
        }
        if (rawEndLine) {
          const el = Number.parseInt(rawEndLine, 10);
          if (Number.isFinite(el) && el > 0) opts.endLine = el;
        }
        if (rawAnchor) opts.anchor = rawAnchor;
        if (Object.keys(opts).length > 0) onOpenFile(filePath, line, opts);
        else onOpenFile(filePath, line);
        return;
      }
      const href = anchor.getAttribute("href");
      if (href && onLink) {
        e.preventDefault();
        e.stopPropagation();
        onLink(href);
      }
    },
    [onLink, onOpenAgent, onOpenFile, onOpenWorkspace, shell, slots, workspaceId],
  );

  const effectiveExpanded = expanded || forceExpanded;
  const showFoldControl = foldable && overflowState.overflows;
  const isCollapsed = showFoldControl && !effectiveExpanded;

  const expandLabel = lineCount >= 2 ? t("thread.expandMsgLines", { n: lineCount }) : t("thread.expandMsgCompact");

  return (
    <div
      ref={rootRef}
      className={`user-msg-body${className ? ` ${className}` : ""}`}
      data-raw={rawMode ? "true" : undefined}
    >
      {showFoldControl && effectiveExpanded && overflowState.veryTall ? (
        <div className="user-fold-top">
          <button
            type="button"
            className="user-fold-btn is-compact"
            aria-expanded="true"
            onClick={(ev) => {
              ev.stopPropagation();
              toggleExpanded(false);
            }}
          >
            <Icon name="chev" cls="xs user-fold-chev is-open" />
            <span>{t("thread.collapseMsg")}</span>
          </button>
        </div>
      ) : null}
      <div
        ref={clipRef}
        className="user-msg-clip"
        data-collapsed={isCollapsed ? "true" : undefined}
        style={
          collapsedMaxHeight !== FOLD_DEFAULT_MAX_PX
            ? ({ "--user-fold-max": `${collapsedMaxHeight}px` } as React.CSSProperties)
            : undefined
        }
      >
        {rawMode ? (
          <div className={modeChanged ? "user-mode-in" : undefined}>
            <RawMentionText
              text={text}
              mentions={mentions}
              workspaces={workspaces}
              onOpenFile={onOpenFile}
              onOpenAgent={onOpenAgent}
              onOpenWorkspace={onOpenWorkspace}
            />
          </div>
        ) : (
          /* biome-ignore lint/a11y/noStaticElementInteractions: delegates anchor & mention clicks inside rendered user markdown */
          /* biome-ignore lint/a11y/useKeyWithClickEvents: inner anchors and buttons receive native keyboard activation */
          <div
            className={`md prose-u${modeChanged ? " user-mode-in" : ""}`}
            onClick={handleDelegatedClick}
            onCopy={handleRenderedMarkdownCopy}
            onContextMenu={(e) => {
              openEntityChipContextMenu(e, shell, workspaceId, t);
            }}
          >
            {(() => {
              const renderUserBlocks = (
                srcBlocks: readonly ParsedUserBlock[],
                srcLinks: TokensList["links"],
                srcLinksKey: string,
                keyPrefix = "",
              ) =>
                srcBlocks.map(({ key: blockKey, token }) => {
                  const fullKey = keyPrefix ? `${keyPrefix}:${blockKey}` : blockKey;
                  if (token.type === "code") {
                    const codeTok = token as Tokens.Code;
                    return (
                      <div key={fullKey} className="md-block">
                        <CodeBlock
                          code={restoreMentionSentinelsAsRaw(codeTok.text, slots)}
                          lang={codeTok.lang ?? ""}
                          foldThreshold={USER_CODE_FOLD_THRESHOLD}
                          foldVisible={USER_CODE_FOLD_VISIBLE}
                          compact
                          onCopy={onCopy}
                        />
                      </div>
                    );
                  }
                  if (token.type === "table") {
                    return (
                      <div key={fullKey} className="md-block">
                        <RichTable token={token as Tokens.Table} renderCellHtml={renderTableCellHtml} onCopy={onCopy} />
                      </div>
                    );
                  }
                  if (token.type === "blockquote") {
                    const alert = parseUserAlertBlockquote(
                      token as Tokens.Blockquote,
                      srcLinks,
                      allowFileLinks,
                      knownFiles,
                      fileCtx,
                      slots,
                      entityIndex,
                    );
                    if (alert) {
                      return (
                        <div key={fullKey} className="md-block">
                          <div className={`md-alert is-${alert.kind}`}>
                            <div className="md-alert-title">{alert.title}</div>
                            <div
                              className="md-alert-body"
                              // biome-ignore lint/security/noDangerouslySetInnerHtml: DOMPurify-sanitized alert body with escaped mention chips
                              dangerouslySetInnerHTML={{ __html: alert.bodyHtml }}
                            />
                          </div>
                        </div>
                      );
                    }
                  }
                  const blockCacheKey = `${allowFileLinks ? "1" : "0"}:${entityIndex.tag}:${knownFilesCacheTag(knownFiles)}:${fileCtxCacheTag(fileCtx)}\0${srcLinksKey}\0${token.raw}`;
                  let clean = renderedUserBlockCache.get(blockCacheKey);
                  if (clean === undefined) {
                    const list = Object.assign([token], { links: srcLinks });
                    const rawHtml = userMarkdown.parser(list);
                    clean = enhanceRenderedHtml(
                      sanitizeMarkdownHtml(rawHtml),
                      allowFileLinks,
                      knownFiles,
                      fileCtx,
                      entityIndex,
                    );
                    renderedUserBlockCache.set(blockCacheKey, clean);
                  }
                  const html = hydrateMentionHtml(clean, slots);
                  return (
                    <div
                      key={fullKey}
                      className="md-block"
                      data-heading={token.type === "heading" ? "true" : undefined}
                      // biome-ignore lint/security/noDangerouslySetInnerHtml: DOMPurify-sanitized user markdown with escaped mention chips
                      dangerouslySetInnerHTML={{ __html: html }}
                    />
                  );
                });

              if (!envelopeSplit) {
                return renderUserBlocks(parsed.blocks, parsed.links, parsed.linksKey);
              }
              let cursor = 0;
              const nodes: ReactNode[] = [];
              for (const seg of envelopeSplit) {
                if (seg.kind === "envelope") {
                  const envOffset = cursor;
                  cursor += seg.envelope.raw.length + 1;
                  if (seg.envelope.policy !== "hide") {
                    const cleanEnvelope = {
                      ...seg.envelope,
                      label: restoreMentionSentinelsAsRaw(seg.envelope.label, slots),
                      body: restoreMentionSentinelsAsRaw(seg.envelope.body, slots),
                      raw: restoreMentionSentinelsAsRaw(seg.envelope.raw, slots),
                    };
                    const renderedBodyHtml =
                      seg.envelope.policy === "callout" && seg.envelope.body
                        ? hydrateMentionHtml(
                            enhanceRenderedHtml(
                              sanitizeMarkdownHtml(userMarkdown.parse(seg.envelope.body) as string),
                              allowFileLinks,
                              knownFiles,
                              fileCtx,
                              entityIndex,
                            ),
                            slots,
                          )
                        : undefined;
                    nodes.push(
                      <ProtocolEnvelopeBlock
                        key={`uenv-${seg.envelope.tag}-${envOffset}`}
                        envelope={cleanEnvelope}
                        renderedBodyHtml={renderedBodyHtml}
                      />,
                    );
                  }
                  continue;
                }
                const segOffset = cursor;
                cursor += seg.text.length + 1;
                const segParsed = parseUserPromptCached(seg.text);
                nodes.push(
                  <Fragment key={`useg-${segOffset}`}>
                    {renderUserBlocks(segParsed.blocks, segParsed.links, segParsed.linksKey, `s${segOffset}`)}
                  </Fragment>,
                );
              }
              return nodes;
            })()}
          </div>
        )}
      </div>
      {strippedGoal && goalCaption !== "none" ? (
        <div className="user-goal-caption">
          <Icon name="goal" cls="xs" />
          <span>
            {strippedGoal.name === "goal" ? t("goal.sentAs") : t("goal.sentAsCommand", { cmd: strippedGoal.token })}
          </span>
        </div>
      ) : null}
      {showFoldControl ? (
        <div className="user-fold-bar" data-collapsed={isCollapsed ? "true" : undefined}>
          <button
            type="button"
            className="user-fold-btn"
            aria-expanded={effectiveExpanded}
            onClick={(ev) => {
              ev.stopPropagation();
              toggleExpanded(!effectiveExpanded);
            }}
          >
            <Icon name="chev" cls={`xs user-fold-chev${effectiveExpanded ? " is-open" : ""}`} />
            <span>{effectiveExpanded ? t("thread.collapseMsg") : expandLabel}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
});

function renderCompactInlineNodes(input: string, keyPrefix = ""): ReactNode[] {
  if (!input) return [];
  const parts: ReactNode[] = [];
  // Match `**...**` and `~~...~~` BEFORE inline code so nested ``**`file.ts`**`` renders cleanly inside `<strong>`.
  const tokenRe = /\*\*([^\n]+?)\*\*|~~([^\n]+?)~~|`([^`\n]+)`|\[([^\]\n]+)\]\([^)\n]+\)/g;
  let last = 0;
  let k = 0;
  for (const m of input.matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    if (idx > last) parts.push(<Fragment key={`${keyPrefix}t${k++}`}>{input.slice(last, idx)}</Fragment>);
    if (m[1] !== undefined) {
      parts.push(<strong key={`${keyPrefix}b${k++}`}>{renderCompactInlineNodes(m[1], `${keyPrefix}b${k}:`)}</strong>);
    } else if (m[2] !== undefined) {
      parts.push(<del key={`${keyPrefix}d${k++}`}>{renderCompactInlineNodes(m[2], `${keyPrefix}d${k}:`)}</del>);
    } else if (m[3] !== undefined) {
      parts.push(
        <code key={`${keyPrefix}c${k++}`} className="q-inline-code">
          {m[3]}
        </code>,
      );
    } else if (m[4] !== undefined) {
      parts.push(<Fragment key={`${keyPrefix}l${k++}`}>{m[4]}</Fragment>);
    }
    last = idx + m[0].length;
  }
  if (last < input.length) parts.push(<Fragment key={`${keyPrefix}t${k++}`}>{input.slice(last)}</Fragment>);
  return parts;
}

/** Renders a single-line inline preview for compact surfaces (e.g. QueueDock) with subtle bold/code styling. */
export function CompactInlineText({ text }: { text: string }) {
  const preview = useMemo(() => {
    const firstLine = text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (!firstLine) return text.trim();
    return firstLine
      .replace(/^#{1,6}[ \t]+/, "")
      .replace(/^>[ \t]?/, "")
      .replace(/^(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\][ \t]+/, "")
      .replace(/^(?:[-*+]|\d+[.)])[ \t]+/, "");
  }, [text]);

  const nodes = useMemo<ReactNode[]>(() => renderCompactInlineNodes(preview), [preview]);

  return <>{nodes}</>;
}
