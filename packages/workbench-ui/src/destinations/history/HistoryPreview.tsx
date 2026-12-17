// Zero-side-effect read-only preview panel for Ramulus conversation history.
// Adapts cleanly across Desktop split pane, Tablet slide-over `.set-sheet`, and Mobile Master–Detail.

import {
  computeHighlightRanges,
  type HistorySessionSummary,
  type Item,
  parseHistoryQuery,
  unscopeIdentifier,
} from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { runCommand, useHostTree } from "../../host.tsx";
import type { T } from "../../i18n.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Glyph, Icon } from "../../icons.tsx";
import { type FileOpenTargetOptions, Markdown } from "../../markdown.tsx";
import { historyCopyItems } from "../../model/entity-copy.ts";
import { useShell } from "../../shell/context.ts";
import { Collapsible } from "../../ui/Collapsible.tsx";
import { foldSubmenu, type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { focusComposerForTarget, openAgentDraftWithContext } from "../../workbench/actions.tsx";
import { SessionIdBadge } from "../../workbench/EntityIdChip.tsx";
import { extractGoalCommand } from "../../workbench/GoalDock.tsx";
import { agentKey } from "../../workbench/keys.ts";
import { formatWorkCounts } from "../../workbench/labels.ts";
import {
  isCodemodeToolCall,
  parseCodemodeOutput,
  summarizeNestedCallsForHeader,
} from "../../workbench/model/codemode.ts";
import { formatSnippetForPrompt } from "../../workbench/model/composer-snippet.ts";
import { isHiddenSystemNote, summarizeToolCalls, type WorkStats } from "../../workbench/model/entries.ts";
import {
  openWorkspaceFile,
  openWorkspaceFileLink,
  toWorkspaceCandidates,
} from "../../workbench/model/file-navigation.ts";
import { fileMentions } from "../../workbench/model/mentions.ts";
import type { WorkspacePathCandidate } from "../../workbench/rich/workspace-href.ts";
import {
  attachQuoteToTarget,
  buildQuoteSnippetMaterial,
  ThreadSelectionBar,
  type ThreadSelectionQuote,
} from "../../workbench/ThreadSelectionBar.tsx";
import { UserMessageContent } from "../../workbench/UserMessageContent.tsx";
import { HighlightText, type HistorySessionActions } from "./HistoryList.tsx";
import {
  fileBasename,
  formatCostUsd,
  formatExactTimestamp,
  formatRelativeTime,
  formatTokensCompact,
  useHistoryUi,
} from "./store.ts";
import { useHistoryPreview } from "./use-history-preview.ts";

// ── Read-only item / turn renderers ──────────────────────────────────────────

function hasAnyMatch(text: string, needles: readonly string[]): boolean {
  if (!text || needles.length === 0) return false;
  return computeHighlightRanges(text, needles, 1).length > 0;
}

function itemMatchesNeedles(item: Item, needles: readonly string[]): boolean {
  if (needles.length === 0) return false;
  switch (item.kind) {
    case "user_message":
    case "follow_up":
    case "agent_message":
    case "reasoning":
      return hasAnyMatch(item.text, needles);
    case "note":
      return !isHiddenSystemNote(item) && hasAnyMatch(item.text, needles);
    case "error":
      return hasAnyMatch(`${item.code} ${item.message}`, needles);
    case "tool_call":
      return (
        hasAnyMatch(item.title, needles) ||
        hasAnyMatch(item.output, needles) ||
        item.diffs.some((d) => hasAnyMatch(`${d.path}\n${d.patch ?? ""}\n${d.newText}`, needles))
      );
    case "agent_report":
      return hasAnyMatch(item.summary, needles);
    default:
      return false;
  }
}

type HistoryProcessStep = Extract<Item, { kind: "reasoning" | "tool_call" }>;
type HistoryDisplayBlock =
  | { k: "item"; id: string; item: Item }
  | {
      k: "process";
      id: string;
      steps: HistoryProcessStep[];
      stats: WorkStats;
      reasoningCount: number;
      failedCount: number;
    };

/** Groups contiguous runs of 2+ reasoning/tool steps per turn into one flat 2-level process group. */
function groupHistoryTurnItems(items: readonly Item[]): HistoryDisplayBlock[] {
  const blocks: HistoryDisplayBlock[] = [];
  let run: HistoryProcessStep[] = [];
  const flush = () => {
    const first = run[0];
    if (!first) return;
    if (run.length === 1) {
      blocks.push({ k: "item", id: first.id, item: first });
    } else {
      const toolCalls: Extract<Item, { kind: "tool_call" }>[] = [];
      let reasoningCount = 0;
      let failedCount = 0;
      for (const step of run) {
        if (step.kind === "reasoning") {
          reasoningCount += 1;
        } else {
          toolCalls.push(step);
          if (step.status === "failed") failedCount += 1;
        }
      }
      blocks.push({
        k: "process",
        id: `hist-proc:${first.id}`,
        steps: run,
        stats: summarizeToolCalls(toolCalls),
        reasoningCount,
        failedCount,
      });
    }
    run = [];
  };
  for (const item of items) {
    if (item.kind === "reasoning") {
      if (!item.text.trim()) continue;
      run.push(item);
      continue;
    }
    if (item.kind === "tool_call") {
      run.push(item);
      continue;
    }
    if (item.kind === "note" && isHiddenSystemNote(item)) continue;
    if (item.kind === "follow_up" && (item.status === "withdrawn" || item.action === "compact")) continue;
    flush();
    blocks.push({ k: "item", id: item.id, item });
  }
  flush();
  return blocks;
}

/** Smooth Collapsible disclosure card for history preview items & process groups. */
function HistoryDisclosure({
  className,
  summaryClassName,
  autoOpenKey,
  itemId,
  matched,
  focused,
  summary,
  children,
}: {
  className: string;
  summaryClassName: string;
  autoOpenKey: string | null;
  itemId?: string;
  matched?: boolean;
  focused?: boolean;
  summary: ReactNode;
  children: ReactNode;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [suppressedKey, setSuppressedKey] = useState<string | null>(null);
  const autoOpen = autoOpenKey !== null && suppressedKey !== autoOpenKey;
  const open = (userOpen ?? false) || autoOpen;
  const toggle = useCallback(() => {
    if (autoOpen && !userOpen) {
      setSuppressedKey(autoOpenKey);
      return;
    }
    if (suppressedKey !== null) setSuppressedKey(null);
    setUserOpen(!open);
  }, [autoOpen, autoOpenKey, open, suppressedKey, userOpen]);

  return (
    <div
      className={className}
      data-open={open ? "true" : undefined}
      data-hist-item={itemId}
      data-hist-match={matched ? "true" : undefined}
      data-hist-focused={focused ? "true" : undefined}
    >
      <button type="button" className={summaryClassName} aria-expanded={open} onClick={toggle}>
        {summary}
      </button>
      <Collapsible open={open}>{children}</Collapsible>
    </div>
  );
}

function withOccurrenceKeys<T>(items: readonly T[], baseKey: (item: T) => string): Array<{ item: T; key: string }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = baseKey(item);
    const occ = (seen.get(base) ?? 0) + 1;
    seen.set(base, occ);
    return { item, key: `${base}#${occ}` };
  });
}

const EMPTY_NEEDLES: readonly string[] = [];
const SKIP_HIGHLIGHT_ANCESTOR_SELECTOR = "script, style, svg, .katex-mathml, mark.hist-mark, button, .rich-card-head";

/**
 * Applies `<mark class="hist-mark">` search highlights directly onto rendered Markdown / rich DOM
 * text nodes so matched history messages keep full Markdown formatting instead of dropping to raw source.
 */
function RenderedSearchHighlight({
  needles,
  signature,
  children,
}: {
  needles: readonly string[];
  signature: string;
  children: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const needlesKey = needles.join("\0");

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-apply DOM marks when rendered message text or query needles change
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || needles.length === 0) return;
    const doc = root.ownerDocument;
    if (!doc || typeof doc.createTreeWalker !== "function") return;

    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const hits: Array<{ node: Text; ranges: ReturnType<typeof computeHighlightRanges> }> = [];
    let current = walker.nextNode();
    while (current) {
      const textNode = current as Text;
      const value = textNode.nodeValue ?? "";
      const parentEl = textNode.parentElement;
      if (value && parentEl && !parentEl.closest(SKIP_HIGHLIGHT_ANCESTOR_SELECTOR)) {
        const ranges = computeHighlightRanges(value, needles, 24);
        if (ranges.length > 0) hits.push({ node: textNode, ranges });
      }
      current = walker.nextNode();
    }
    if (hits.length === 0) return;

    const injectedMarks: HTMLElement[] = [];
    for (const { node, ranges } of hits) {
      const parent = node.parentNode;
      if (!parent) continue;
      const value = node.nodeValue ?? "";
      const frag = doc.createDocumentFragment();
      let cursor = 0;
      for (const [start, end] of ranges) {
        if (start > cursor) frag.appendChild(doc.createTextNode(value.slice(cursor, start)));
        const mark = doc.createElement("mark");
        mark.className = "hist-mark";
        mark.dataset.histInjected = "1";
        mark.textContent = value.slice(start, end);
        frag.appendChild(mark);
        injectedMarks.push(mark);
        cursor = end;
      }
      if (cursor < value.length) frag.appendChild(doc.createTextNode(value.slice(cursor)));
      parent.replaceChild(frag, node);
    }

    return () => {
      const touchedParents = new Set<Node>();
      for (const mark of injectedMarks) {
        const parent = mark.parentNode;
        if (!parent || !mark.isConnected) continue;
        parent.replaceChild(doc.createTextNode(mark.textContent ?? ""), mark);
        touchedParents.add(parent);
      }
      for (const parent of touchedParents) parent.normalize();
    };
  }, [needlesKey, signature]);

  return (
    <div ref={rootRef} className="hist-hl-wrap">
      {children}
    </div>
  );
}

function ReadOnlyRamulusItem({
  item,
  needles,
  focused,
  t,
  hostScopeId,
  workspaceId,
  workspacePath,
  workspaces,
  onOpenFile,
  onLink,
}: {
  item: Item;
  needles: readonly string[];
  focused: boolean;
  t: T;
  hostScopeId?: string | undefined;
  workspaceId?: string | undefined;
  workspacePath?: string | null | undefined;
  workspaces?: readonly WorkspacePathCandidate[] | undefined;
  onOpenFile?: ((path: string, line?: number, opts?: FileOpenTargetOptions) => void) | undefined;
  onLink?: ((href: string) => void) | undefined;
}) {
  const matched = useMemo(() => itemMatchesNeedles(item, needles), [item, needles]);
  const autoOpenKey = focused ? `focus:${item.id}` : matched ? `match:${needles.join("\0")}` : null;

  switch (item.kind) {
    case "user_message":
    case "follow_up": {
      if (item.kind === "follow_up" && (item.status === "withdrawn" || item.action === "compact")) return null;
      const goalCmd = extractGoalCommand(item.text, item.mentions, false);
      const strippedGoal = goalCmd && !goalCmd.isControl ? goalCmd : null;
      return (
        <div
          className="hist-msg is-user"
          data-hist-item={item.id}
          data-hist-match={matched ? "true" : undefined}
          data-hist-focused={focused ? "true" : undefined}
        >
          <div className="hist-user-bubble">
            <RenderedSearchHighlight needles={matched ? needles : EMPTY_NEEDLES} signature={item.text}>
              <UserMessageContent
                text={item.text}
                mentions={item.mentions}
                goalCaption="none"
                forceExpanded={focused || matched}
                workspaceId={workspaceId}
                workspacePath={workspacePath}
                workspaces={workspaces}
                onOpenFile={onOpenFile}
                onLink={onLink}
              />
            </RenderedSearchHighlight>
          </div>
          {strippedGoal ? (
            <div className="user-goal-caption">
              <Icon name="goal" cls="xs" />
              <span>
                {strippedGoal.name === "goal" ? t("goal.sentAs") : t("goal.sentAsCommand", { cmd: strippedGoal.token })}
              </span>
            </div>
          ) : null}
        </div>
      );
    }

    case "agent_message":
      return (
        <div
          className="hist-msg is-assistant"
          data-hist-item={item.id}
          data-hist-match={matched ? "true" : undefined}
          data-hist-focused={focused ? "true" : undefined}
        >
          <RenderedSearchHighlight needles={matched ? needles : EMPTY_NEEDLES} signature={item.text}>
            <Markdown
              text={item.text}
              cls="hist-md"
              renderVisualizations
              agentId={item.agentId}
              hostScopeId={hostScopeId}
              workspaceId={workspaceId}
              workspacePath={workspacePath}
              workspaces={workspaces}
              onOpenFile={onOpenFile}
              onLink={onLink}
            />
          </RenderedSearchHighlight>
        </div>
      );

    case "reasoning":
      if (!item.text.trim()) return null;
      return (
        <HistoryDisclosure
          className="hist-detail-card is-reasoning"
          summaryClassName="hist-detail-sum"
          autoOpenKey={autoOpenKey}
          itemId={item.id}
          matched={matched}
          focused={focused}
          summary={
            <>
              <Icon name="spark" cls="xs hist-detail-ico" />
              <span className="hist-detail-label">{t("history.field.reasoning")}</span>
              <span className="hist-detail-trail">
                <Icon name="chev" cls="xs hist-detail-chev" />
              </span>
            </>
          }
        >
          <div className="hist-detail-md">
            <RenderedSearchHighlight needles={matched ? needles : EMPTY_NEEDLES} signature={item.text}>
              <Markdown
                text={item.text}
                cls="hist-md prose-think"
                hostScopeId={hostScopeId}
                workspaceId={workspaceId}
                workspacePath={workspacePath}
                workspaces={workspaces}
                onOpenFile={onOpenFile}
                onLink={onLink}
              />
            </RenderedSearchHighlight>
          </div>
        </HistoryDisclosure>
      );

    case "tool_call": {
      const isCm = isCodemodeToolCall(item);
      const cmSummary =
        isCm && item.nestedCalls?.length ? summarizeNestedCallsForHeader(item.nestedCalls, false) : null;
      const cmOut = isCm ? parseCodemodeOutput(item.output) : null;
      const displayOut =
        isCm && cmOut
          ? [cmOut.scriptError, cmOut.mainOutput, cmOut.consoleOutput].filter(Boolean).join("\n\n")
          : item.output;
      const displayTitle = cmSummary
        ? `${item.title} · ${cmSummary.primary}${cmSummary.secondary ? ` ${cmSummary.secondary}` : ""}`
        : item.title;
      return (
        <HistoryDisclosure
          className="hist-detail-card is-tool"
          summaryClassName="hist-detail-sum"
          autoOpenKey={autoOpenKey}
          itemId={item.id}
          matched={matched}
          focused={focused}
          summary={
            <>
              <Icon
                name={
                  isCm ? "code" : item.toolKind === "edit" ? "edit" : item.toolKind === "execute" ? "term" : "wrench"
                }
                cls="xs hist-detail-ico"
              />
              <span className="ell mono hist-tool-title">
                <HighlightText text={displayTitle} needles={needles} />
              </span>
              <span className="hist-detail-trail">
                <span className={`tag ${item.status === "failed" ? "err" : item.status === "completed" ? "ok" : ""}`}>
                  {item.status}
                </span>
                <Icon name="chev" cls="xs hist-detail-chev" />
              </span>
            </>
          }
        >
          <div className="hist-tool-body">
            {item.locations.length > 0 ? (
              <div className="hist-files">
                {withOccurrenceKeys(item.locations.slice(0, 4), (loc) => `${loc.path}:${loc.line ?? ""}`).map(
                  ({ item: loc, key }) => (
                    <span key={key} className="hist-file-chip mono" title={loc.path}>
                      <Icon name="file" cls="xs" />
                      <span>
                        {fileBasename(loc.path)}
                        {loc.line ? `:${loc.line}` : ""}
                      </span>
                    </span>
                  ),
                )}
              </div>
            ) : null}
            {withOccurrenceKeys(item.diffs, (d) => d.path).map(({ item: d, key }) => (
              <div key={key} className="hist-diff-block">
                <div className="hist-diff-path mono">{d.path}</div>
                {d.patch ? (
                  <pre className="hist-tool-out mono">
                    <HighlightText text={d.patch.slice(0, 1200)} needles={needles} />
                  </pre>
                ) : (
                  <>
                    {d.oldText ? (
                      <pre className="diff-del mono">
                        <HighlightText text={d.oldText.slice(0, 600)} needles={needles} />
                      </pre>
                    ) : null}
                    {d.newText ? (
                      <pre className="diff-add mono">
                        <HighlightText text={d.newText.slice(0, 600)} needles={needles} />
                      </pre>
                    ) : null}
                  </>
                )}
              </div>
            ))}
            {displayOut.trim() ? (
              <pre className="hist-tool-out mono">
                <HighlightText text={displayOut.slice(0, 1200)} needles={needles} />
              </pre>
            ) : null}
          </div>
        </HistoryDisclosure>
      );
    }

    case "error":
      return (
        <div
          className="hist-error-card"
          data-hist-item={item.id}
          data-hist-match={matched ? "true" : undefined}
          data-hist-focused={focused ? "true" : undefined}
        >
          <Icon name="shield" cls="sm" />
          <div className="hist-error-copy">
            <strong className="mono">{item.code}</strong>
            <p>
              <HighlightText text={item.message} needles={needles} />
            </p>
          </div>
        </div>
      );

    case "agent_report":
      return (
        <div
          className="hist-note-card"
          data-hist-item={item.id}
          data-hist-match={matched ? "true" : undefined}
          data-hist-focused={focused ? "true" : undefined}
        >
          <div className="hist-note-h">
            <Icon name="article" cls="xs" />
            <span>{t("history.field.report")}</span>
          </div>
          <p>
            <HighlightText text={item.summary} needles={needles} />
          </p>
        </div>
      );

    case "plan":
      return (
        <div className="hist-note-card" data-hist-item={item.id}>
          <div className="hist-note-h">
            <Icon name="list" cls="xs" />
            <span>{t("history.flag.plan")}</span>
          </div>
          <ul className="hist-plan-list">
            {withOccurrenceKeys(item.entries, (entry) => entry.text).map(({ item: entry, key }) => (
              <li key={key} data-status={entry.status}>
                {entry.text}
              </li>
            ))}
          </ul>
        </div>
      );

    case "note":
      if (isHiddenSystemNote(item)) return null;
      return (
        <div
          className="hist-note-card"
          data-hist-item={item.id}
          data-hist-match={matched ? "true" : undefined}
          data-hist-focused={focused ? "true" : undefined}
        >
          <Icon name="info" cls="xs" />
          <span>
            <HighlightText text={item.text} needles={needles} />
          </span>
        </div>
      );

    case "carried_context":
      return (
        <div className="hist-note-card" data-hist-item={item.id}>
          <Icon name="context" cls="xs" />
          <span>{item.bundle.sourceTitle}</span>
        </div>
      );

    default:
      return null;
  }
}

function ReadOnlyProcessGroup({
  block,
  needles,
  focusedItemId,
  t,
  hostScopeId,
  workspaceId,
  workspacePath,
  workspaces,
  onOpenFile,
  onLink,
}: {
  block: Extract<HistoryDisplayBlock, { k: "process" }>;
  needles: readonly string[];
  focusedItemId: string | null | undefined;
  t: T;
  hostScopeId?: string | undefined;
  workspaceId?: string | undefined;
  workspacePath?: string | null | undefined;
  workspaces?: readonly WorkspacePathCandidate[] | undefined;
  onOpenFile?: ((path: string, line?: number, opts?: FileOpenTargetOptions) => void) | undefined;
  onLink?: ((href: string) => void) | undefined;
}) {
  const containsFocused = Boolean(focusedItemId && block.steps.some((s) => s.id === focusedItemId));
  const containsMatch = useMemo(
    () => needles.length > 0 && block.steps.some((s) => itemMatchesNeedles(s, needles)),
    [block.steps, needles],
  );
  const autoOpenKey = containsFocused ? `focus:${focusedItemId}` : containsMatch ? `match:${needles.join("\0")}` : null;

  const isPureReasoning = block.stats.stepCount === 0;
  const summaryText = isPureReasoning
    ? t("think.n", { n: block.reasoningCount })
    : formatWorkCounts(t, block.stats) || t("tool.process");
  const hasDiff = block.stats.diffStats.add > 0 || block.stats.diffStats.del > 0;

  return (
    <HistoryDisclosure
      className="hist-process-group"
      summaryClassName="hist-process-head"
      autoOpenKey={autoOpenKey}
      matched={containsMatch}
      summary={
        <>
          <Icon name={isPureReasoning ? "spark" : "wrench"} cls="xs hist-detail-ico" />
          <span className="hist-process-title ell" title={summaryText}>
            {summaryText}
          </span>
          <span className="hist-detail-trail">
            {hasDiff ? (
              <span className="diffn hist-process-diff">
                {block.stats.diffStats.add > 0 ? <span className="p">+{block.stats.diffStats.add}</span> : null}
                {block.stats.diffStats.del > 0 ? <span className="m">−{block.stats.diffStats.del}</span> : null}
              </span>
            ) : null}
            {block.failedCount > 0 ? <span className="tag err">{block.failedCount}</span> : null}
            <Icon name="chev" cls="xs hist-detail-chev" />
          </span>
        </>
      }
    >
      <div className="hist-process-body">
        {block.steps.map((step) => (
          <ReadOnlyRamulusItem
            key={step.id}
            item={step}
            needles={needles}
            focused={focusedItemId === step.id}
            t={t}
            hostScopeId={hostScopeId}
            workspaceId={workspaceId}
            workspacePath={workspacePath}
            workspaces={workspaces}
            onOpenFile={onOpenFile}
            onLink={onLink}
          />
        ))}
      </div>
    </HistoryDisclosure>
  );
}

// ── Main Preview Component ───────────────────────────────────────────────────

interface PreviewMatchAnchor {
  turnIndex: number;
  itemId?: string;
}

export function HistoryPreview({
  session,
  mode,
  actions,
  onClose,
}: {
  session: HistorySessionSummary;
  mode: "split" | "sheet" | "mobile";
  actions: HistorySessionActions;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const overlays = useOverlays();
  const executors = useHostTree((s) => s.executors);
  const allWorkspaces = useHostTree((s) => s.workspaces);
  const workspaceCandidates = useMemo(() => toWorkspaceCandidates(allWorkspaces), [allWorkspaces]);
  const resolvedWs = useMemo(
    () =>
      (session.workspaceId ? allWorkspaces.find((w) => w.id === session.workspaceId) : undefined) ??
      (session.workspacePath ? allWorkspaces.find((w) => w.path === session.workspacePath && !w.archived) : undefined),
    [allWorkspaces, session.workspaceId, session.workspacePath],
  );
  const effectiveWsId = resolvedWs?.id ?? session.workspaceId ?? undefined;
  const effectiveWsPath = resolvedWs?.path ?? session.workspacePath ?? null;
  const sessionHostScope = useMemo(() => {
    if (effectiveWsId?.includes("~")) return effectiveWsId;
    if (session.agentId?.includes("~")) return session.agentId;
    const bareKey = session.key.replace(/^(?:ramulus|native):/, "");
    return bareKey.includes("~") ? bareKey : undefined;
  }, [effectiveWsId, session.agentId, session.key]);
  const handleOpenFile = useCallback(
    (path: string, line?: number, opts?: FileOpenTargetOptions) => {
      const targetWs = opts?.workspaceId ?? effectiveWsId;
      if (!targetWs) return;
      openWorkspaceFile(api, {
        workspaceId: targetWs,
        path,
        line,
        col: opts?.col,
        endLine: opts?.endLine,
        anchor: opts?.anchor,
        beside: true,
      });
    },
    [api, effectiveWsId],
  );
  const handleLink = useCallback(
    (href: string) => {
      openWorkspaceFileLink(api, {
        href,
        activeWorkspaceId: effectiveWsId,
        activeWorkspacePath: effectiveWsPath,
        beside: true,
      });
    },
    [api, effectiveWsId, effectiveWsPath],
  );

  const previewJumpTurn = useHistoryUi((s) => s.previewJumpTurn);
  const previewJumpItemId = useHistoryUi((s) => s.previewJumpItemId);
  const previewQuery = useHistoryUi((s) => s.previewQuery);
  const submittedQuery = useHistoryUi((s) => s.submittedQuery);
  const previewExpanded = useHistoryUi((s) => s.previewExpanded);
  const setPreviewExpanded = useHistoryUi((s) => s.setPreviewExpanded);

  const { page, loading, loadingOlder, loadOlder, canLoadOlder, offline, error } = useHistoryPreview(
    session,
    previewJumpTurn,
  );
  const convData = page?.data ?? null;
  const [actionBusy, setActionBusy] = useState(false);
  const [copyBusy, setCopyBusy] = useState(false);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  const scrollRef = useRef<HTMLDivElement>(null);

  const effectiveQuery = (previewQuery ?? submittedQuery ?? "").trim();
  const highlightNeedles = useMemo(() => {
    if (!effectiveQuery) return [];
    const parsed = parseHistoryQuery(effectiveQuery);
    return parsed.terms;
  }, [effectiveQuery]);

  // Escape & mobile custom back event closes preview cleanly
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && (mode === "sheet" || mode === "mobile")) {
        e.preventDefault();
        onClose();
      }
    };
    const onMobileBack = (e: Event) => {
      if (mode === "mobile") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("ramulus:history-back", onMobileBack);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("ramulus:history-back", onMobileBack);
    };
  }, [mode, onClose]);

  // Group Ramulus items by turn
  const groupedRamulus = useMemo(() => {
    if (!convData) return [];
    const byTurn = new Map<string, Item[]>();
    for (const item of convData.items) {
      const arr = byTurn.get(item.turnId) ?? [];
      arr.push(item);
      byTurn.set(item.turnId, arr);
    }
    return convData.turns
      .slice()
      .sort((a, b) => a.index - b.index)
      .map((turn) => {
        const items = (byTurn.get(turn.id) ?? []).slice().sort((a, b) => a.order - b.order);
        return {
          turn,
          items,
          blocks: groupHistoryTurnItems(items),
        };
      });
  }, [convData]);

  const prependScrollHeightRef = useRef<number | null>(null);
  const handleLoadOlder = useCallback(async () => {
    const scroller = scrollRef.current;
    if (scroller) prependScrollHeightRef.current = scroller.scrollHeight;
    try {
      await loadOlder();
    } catch {
      prependScrollHeightRef.current = null;
    }
  }, [loadOlder]);

  const renderedTurnCount = groupedRamulus.length;
  useLayoutEffect(() => {
    const prevHeight = prependScrollHeightRef.current;
    if (prevHeight == null || loadingOlder || renderedTurnCount === 0) return;
    const scroller = scrollRef.current;
    prependScrollHeightRef.current = null;
    if (!scroller) return;
    const delta = scroller.scrollHeight - prevHeight;
    if (delta > 0) scroller.scrollTop += delta;
  }, [loadingOlder, renderedTurnCount]);

  // Compute match anchors for the in-preview match navigator
  const matches = useMemo<PreviewMatchAnchor[]>(() => {
    if (highlightNeedles.length === 0) return [];
    const list: PreviewMatchAnchor[] = [];
    for (const { turn, items } of groupedRamulus) {
      for (const item of items) {
        if (item.kind === "follow_up" && (item.status === "withdrawn" || item.action === "compact")) continue;
        if (itemMatchesNeedles(item, highlightNeedles)) list.push({ turnIndex: turn.index, itemId: item.id });
      }
    }
    return list;
  }, [groupedRamulus, highlightNeedles]);

  // Align initial activeMatchIdx with clicked snippet's turn/item
  useEffect(() => {
    if (matches.length === 0) return;
    if (previewJumpItemId) {
      const idx = matches.findIndex((m) => m.itemId === previewJumpItemId);
      if (idx >= 0) {
        setActiveMatchIdx(idx);
        return;
      }
    }
    if (previewJumpTurn != null) {
      const idx = matches.findIndex((m) => m.turnIndex === previewJumpTurn);
      if (idx >= 0) {
        setActiveMatchIdx(idx);
        return;
      }
    }
    setActiveMatchIdx(0);
  }, [matches, previewJumpItemId, previewJumpTurn]);

  const activeAnchor = matches[activeMatchIdx] ?? null;
  const focusedTurn = activeAnchor?.turnIndex ?? previewJumpTurn;
  const focusedItemId = activeAnchor?.itemId ?? previewJumpItemId;

  // Scroll to focused turn / item cleanly once loaded
  useEffect(() => {
    if (loading) return;
    const scroller = scrollRef.current;
    if (!scroller || scroller.dataset.histSession !== session.key) return;
    const esc = (v: string) =>
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(v)
        : v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    let target: HTMLElement | null = null;
    if (focusedItemId) {
      target = scroller.querySelector<HTMLElement>(`[data-hist-item="${esc(focusedItemId)}"]`);
    }
    if (!target && focusedTurn != null) {
      target = scroller.querySelector<HTMLElement>(`[data-hist-turn="${focusedTurn}"]`);
    }
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [focusedItemId, focusedTurn, loading, session.key]);

  const runAction = async (fn: () => Promise<unknown>) => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      await fn();
    } finally {
      setActionBusy(false);
    }
  };

  const previewRef = useRef<HTMLElement>(null);

  const handleHistorySelectionAddToChat = useCallback(
    (quote: ThreadSelectionQuote, note?: string) => {
      const mat = buildQuoteSnippetMaterial({
        surface: "history",
        quote,
        note,
        agentId: session.agentId,
        agentTitle: session.title,
        fallbackName:
          quote.turnIndex != null && quote.turnIndex > 0
            ? t("sel.snippet.quoteSource", { turn: quote.turnIndex })
            : t("sel.snippet.historyQuote"),
      });
      const hostState = api.host.getState();
      const linkedAgent = session.agentId
        ? hostState.agents.find((a) => a.id === session.agentId && !a.archived)
        : undefined;
      let targetKey: string | null = null;
      let targetTitle = session.title;
      if (linkedAgent) {
        targetKey = agentKey(linkedAgent.id);
        targetTitle = linkedAgent.title || session.title;
        attachQuoteToTarget(api, targetKey, mat);
      } else {
        const wsId = effectiveWsId ?? api.ui.getState().ws ?? hostState.workspaces.find((w) => !w.archived)?.id ?? null;
        if (!wsId) return;
        targetKey = openAgentDraftWithContext(api, wsId, "", mat, { stayInPlace: true, focus: false });
        targetTitle = t("sel.target.draft");
      }
      const openTarget = () => {
        if (!targetKey) return;
        api.openTab(targetKey, { dest: "workbench" });
        focusComposerForTarget(api, targetKey);
      };
      const loc =
        quote.turnIndex != null && quote.turnIndex > 0
          ? t("sel.snippet.quoteSource", { turn: quote.turnIndex })
          : t("sel.snippet.historyQuote");
      api.overlays.toast(
        note?.trim()
          ? t("sel.annotateAddedToast", { loc, target: targetTitle })
          : t("sel.addedToast", { loc, target: targetTitle }),
        {
          kind: "ok",
          ms: 3400,
          action: { label: t("sel.viewTarget"), run: openTarget },
        },
      );
    },
    [api, effectiveWsId, session.agentId, session.title, t],
  );

  const handleHistorySelectionAskInFork = useCallback(
    async (quote: ThreadSelectionQuote, question: string) => {
      if (!session.agentId) return;
      const newAgentId = await actions.forkSession(session, quote.turnId);
      if (!newAgentId) return;
      const newTargetKey = agentKey(newAgentId);
      const quoteMat = buildQuoteSnippetMaterial({
        surface: "history",
        quote,
        agentId: session.agentId,
        agentTitle: session.title,
        fallbackName:
          quote.turnIndex != null && quote.turnIndex > 0
            ? t("sel.snippet.quoteSource", { turn: quote.turnIndex })
            : t("sel.snippet.historyQuote"),
      });
      const trimmedQ = question.trim();
      if (trimmedQ) {
        const composedText = [trimmedQ, formatSnippetForPrompt(quoteMat)].filter(Boolean).join("\n\n");
        const hostState = api.host.getState();
        const mentions = fileMentions(composedText, null, hostState.agents, hostState.workspaces);
        const sendRes = await runCommand(api.host, "agent.send", {
          agentId: newAgentId,
          text: composedText,
          mentions,
          mode: "queue",
        });
        if (!sendRes.error) {
          api.overlays.toast(t("sel.askInForkSentToast"), { kind: "ok", ms: 2600 });
          return;
        }
        api.overlays.toast(sendRes.error, { kind: "err" });
        api.ui.getState().set((s) => ({
          drafts: { ...s.drafts, [newTargetKey]: trimmedQ },
        }));
      }
      attachQuoteToTarget(api, newTargetKey, quoteMat);
      focusComposerForTarget(api, newTargetKey);
      api.overlays.toast(t("sel.askInForkOpenedToast"), { kind: "ok", ms: 2400 });
    },
    [actions, api, session, t],
  );

  const runCopy = async (fn: () => Promise<void>) => {
    if (copyBusy) return;
    setCopyBusy(true);
    try {
      await fn();
    } finally {
      setCopyBusy(false);
    }
  };

  const openOverflowMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = [
      ...(session.archived
        ? [
            {
              label: t("history.preview.openReadOnly"),
              icon: "externalLink" as const,
              run: () => actions.openInWorkbench(session, jumpPayload),
            },
          ]
        : []),
      {
        label: t("history.preview.fork"),
        icon: "fork" as const,
        disabled: actionBusy,
        run: () => void runAction(() => actions.forkSession(session)),
      },
      {
        label: t("history.preview.copyContext"),
        icon: "copyContext",
        disabled: copyBusy,
        run: () => void runCopy(() => actions.copyContext(session)),
      },
      {
        label: t("history.preview.handoff"),
        icon: "agent",
        disabled: actionBusy,
        run: () => void runAction(() => actions.handOff(session)),
      },
      { sep: true },
      ...historyCopyItems(api, session),
      ...foldSubmenu(t("chat.export"), "download", [
        {
          label: t("history.preview.exportMd"),
          icon: "download",
          run: () => void runAction(() => actions.exportSession(session, "markdown")),
        },
        {
          label: t("history.preview.exportJson"),
          icon: "code",
          run: () => void runAction(() => actions.exportSession(session, "json")),
        },
      ]),
      ...(!session.archived
        ? [
            { sep: true as const },
            {
              label: t("agent.archive"),
              icon: "archive" as const,
              run: () => void runAction(() => actions.archiveSingle(session)),
            },
          ]
        : []),
    ];
    overlays.menu(anchor, items, { align: "end" });
  };

  const execName =
    executors.find((e) => e.id === session.executor || unscopeIdentifier(e.id) === unscopeIdentifier(session.executor))
      ?.name ?? session.executor;
  const tokStr = formatTokensCompact(session.inputTokens, session.outputTokens);
  const costStr = formatCostUsd(session.costUsd);

  const jumpPayload = {
    turnIndex: focusedTurn,
    itemId: focusedItemId,
    query: effectiveQuery || null,
  };

  const primaryAction = session.archived ? (
    <button
      type="button"
      className="btn primary sm"
      disabled={actionBusy}
      onClick={() => void runAction(() => actions.restoreAndOpen(session, jumpPayload))}
    >
      <Icon name="reset" cls="xs" />
      <span>{t("history.preview.restoreAndOpen")}</span>
    </button>
  ) : (
    <button type="button" className="btn primary sm" onClick={() => actions.openInWorkbench(session, jumpPayload)}>
      <Icon name="externalLink" cls="xs" />
      <span>{t("history.preview.openWorkbench")}</span>
    </button>
  );

  const content = (
    <aside
      ref={previewRef}
      className={`hist-preview is-${mode}`}
      aria-label={session.title}
      data-readonly="true"
      title={t("history.preview.readOnlyNote")}
    >
      <div className="hist-prev-top">
        <div className="hist-prev-head">
          {mode === "mobile" ? (
            <button type="button" className="ibtn hist-mobile-back" aria-label={t("wizard.back")} onClick={onClose}>
              <Icon name="back" cls="sm" />
            </button>
          ) : null}
          <span className="dtile hist-tile" aria-hidden="true">
            <ExecLogo executor={session.executor} />
            {session.state && session.state !== "idle" ? (
              <span className="dbadge">
                <Glyph state={session.state} label={session.state} />
              </span>
            ) : null}
          </span>
          <h2 className="hist-prev-title" title={session.title}>
            {session.title}
          </h2>
          <div className="hist-prev-head-acts">
            {primaryAction}
            <button
              type="button"
              className="ibtn sm hist-prev-more"
              aria-label={t("mob.moreActions")}
              onClick={(e) => openOverflowMenu(e.currentTarget)}
            >
              <Icon name="more" cls="sm" />
            </button>
            {mode === "split" ? (
              <button
                type="button"
                className="ibtn sm"
                aria-label={previewExpanded ? t("common.close") : t("history.preview.openReadOnly")}
                aria-pressed={previewExpanded}
                onClick={() => setPreviewExpanded(!previewExpanded)}
              >
                <Icon name={previewExpanded ? "fullscreenExit" : "fullscreen"} cls="xs" />
              </button>
            ) : null}
            {mode !== "mobile" ? (
              <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={onClose}>
                <Icon name="x" cls="sm" />
              </button>
            ) : null}
          </div>
        </div>
        <div className="hist-prev-meta">
          <span>{execName}</span>
          {session.model ? <span className="mono">{session.model}</span> : null}
          {(session.workspaceName ?? (session.workspacePath ? fileBasename(session.workspacePath) : null)) ? (
            <span>{session.workspaceName ?? (session.workspacePath ? fileBasename(session.workspacePath) : "")}</span>
          ) : null}
          {session.branch ? <span className="mono">{session.branch}</span> : null}
          <time className="num" title={formatExactTimestamp(session.updatedAt, locale)}>
            {formatRelativeTime(session.updatedAt, t)}
          </time>
          {tokStr ? <span className="num">{tokStr}</span> : null}
          {costStr ? <span className="num">{costStr}</span> : null}
          {session.nativeRef ? (
            <SessionIdBadge
              compact
              executor={session.nativeRef.executor}
              executorName={execName}
              nativeId={session.nativeRef.nativeId}
              hostId={session.hostId}
              tag={t("history.badge.linkedNative")}
            />
          ) : null}
        </div>

        {matches.length > 0 ? (
          <section
            className="hist-match-nav"
            aria-label={t("history.preview.hitNav", { current: activeMatchIdx + 1, total: matches.length })}
          >
            <Icon name="search" cls="xs" />
            <span className="num">
              {t("history.preview.hitNav", { current: activeMatchIdx + 1, total: matches.length })}
            </span>
            <div className="hist-match-nav-btns">
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("history.prevMatch")}
                onClick={() => setActiveMatchIdx((i) => (i - 1 + matches.length) % matches.length)}
              >
                <Icon name="arrowUp" cls="xs" />
              </button>
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("history.nextMatch")}
                onClick={() => setActiveMatchIdx((i) => (i + 1) % matches.length)}
              >
                <Icon name="arrowDown" cls="xs" />
              </button>
            </div>
          </section>
        ) : null}

        {offline && page ? (
          <div className="hist-banner is-warn hist-prev-banner" role="status">
            <div className="hist-banner-body">
              <Icon name="info" cls="xs" />
              <span>{t("history.offlineBanner", { names: session.hostName })}</span>
            </div>
          </div>
        ) : null}
      </div>

      <div ref={scrollRef} className="hist-prev-body" data-hist-session={session.key}>
        {loading ? (
          <div className="hist-prev-state" aria-busy="true">
            <span className="spin" />
          </div>
        ) : error ? (
          <div className="hist-prev-state is-err">
            <Icon name="shield" cls="sm" />
            <span>{error}</span>
          </div>
        ) : (
          <>
            {convData?.hasMore ? (
              <div className="hist-prev-older">
                <button
                  type="button"
                  className="btn sm"
                  disabled={loadingOlder || !canLoadOlder}
                  onClick={() => void handleLoadOlder()}
                >
                  {loadingOlder ? <span className="spin" /> : <Icon name="arrowUp" cls="xs" />}
                  <span>{t("history.preview.loadOlder")}</span>
                </button>
              </div>
            ) : null}
            {groupedRamulus.length === 0 ? (
              <div className="hist-prev-state">{t("history.preview.emptyTurns")}</div>
            ) : (
              groupedRamulus.map(({ turn, blocks }) => (
                <section
                  key={turn.id}
                  className="hist-turn"
                  data-hist-turn={turn.index}
                  data-hist-turn-id={turn.id}
                  data-hist-focused={focusedTurn === turn.index && !focusedItemId ? "true" : undefined}
                >
                  <div className="hist-turn-h">
                    <span className="hist-turn-pill num">#T{turn.index}</span>
                    <time className="num dim" title={formatExactTimestamp(turn.startedAt, locale)}>
                      {formatRelativeTime(turn.startedAt, t)}
                    </time>
                    {turn.status !== "completed" ? (
                      <span className={`tag ${turn.status === "failed" ? "err" : "att"}`}>{turn.status}</span>
                    ) : null}
                  </div>
                  {blocks.map((block) =>
                    block.k === "process" ? (
                      <ReadOnlyProcessGroup
                        key={block.id}
                        block={block}
                        needles={highlightNeedles}
                        focusedItemId={focusedItemId}
                        t={t}
                        hostScopeId={sessionHostScope}
                        workspaceId={effectiveWsId}
                        workspacePath={effectiveWsPath}
                        workspaces={workspaceCandidates}
                        onOpenFile={handleOpenFile}
                        onLink={handleLink}
                      />
                    ) : (
                      <ReadOnlyRamulusItem
                        key={block.id}
                        item={block.item}
                        needles={highlightNeedles}
                        focused={focusedItemId === block.item.id}
                        t={t}
                        hostScopeId={sessionHostScope}
                        workspaceId={effectiveWsId}
                        workspacePath={effectiveWsPath}
                        workspaces={workspaceCandidates}
                        onOpenFile={handleOpenFile}
                        onLink={handleLink}
                      />
                    ),
                  )}
                </section>
              ))
            )}
          </>
        )}
      </div>
      <ThreadSelectionBar
        containerRef={previewRef}
        scrollRef={scrollRef}
        surface="history"
        disabled={loading || Boolean(error)}
        onAddToChat={handleHistorySelectionAddToChat}
        onAskInFork={session.agentId ? handleHistorySelectionAskInFork : undefined}
      />
    </aside>
  );

  if (mode === "sheet") {
    return (
      <>
        <div className="hist-sheet-backdrop" aria-hidden="true" onClick={onClose} />
        <div className="hist-sheet">{content}</div>
      </>
    );
  }

  return content;
}
