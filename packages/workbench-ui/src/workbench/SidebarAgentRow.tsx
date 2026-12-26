import { type Agent, agentArchiveHasActiveWork, type CompanionSummary } from "@ramulus/core";
import { formatRelativeShort } from "@ramulus/i18n/runtime";
import {
  type CSSProperties,
  type DragEvent,
  memo,
  type RefObject,
  useCallback,
  useDeferredValue,
  useLayoutEffect,
  useRef,
} from "react";
import { shallow } from "zustand/vanilla/shallow";
import { openCompanionViewTab } from "../companion/keys.ts";
import { type T, useLocale } from "../i18n.tsx";
import { AgentMark, ExecLogo, Icon } from "../icons.tsx";
import { agentForList } from "../model/tree.ts";
import { useShell } from "../shell/context.ts";
import { type AncestorGuide, buildRowRails } from "../shell/rails.ts";
import { treeRowKeyDown } from "../shell/TreeRow.tsx";
import { deferredSurface } from "../ui/lazy-chunk.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { agentMenuItems, forkLineageLabel } from "./actions.tsx";
import { agentKey, graphKey } from "./keys.ts";
import type { useAgentLabel } from "./labels.ts";
import type { OwnedSessionSummary } from "./model/agent-ownership.ts";
import { AgentExcerpt, AgentModel, SidebarPreviewRow } from "./SidebarPreviewRow.tsx";
import { useNow } from "./use-now.ts";

const CompanionAvatar = deferredSurface(
  () => import("../companion/CompanionAvatar.tsx").then((m) => ({ default: m.CompanionAvatar })),
  null,
);

interface AgentRowActions {
  label: ReturnType<typeof useAgentLabel>;
  t: T;
  startDrag: (
    e: DragEvent<HTMLDivElement>,
    item: { kind: "agent"; id: string; containerKey: string; archived: boolean; pinned: boolean },
  ) => void;
  clearDrag: () => void;
  scheduleAgentPrefetch: (agentId: string, row: HTMLElement) => void;
  cancelAgentPrefetch: () => void;
  withTouchReorder: (items: MenuItem[], up: (() => void) | null, down: (() => void) | null) => MenuItem[];
  archive: (agent: Agent) => void;
}

interface AgentRowProps {
  agent: Agent;
  location?: string | undefined;
  thread?: "hover" | "inline" | undefined;
  actions: AgentRowActions;
  d: number;
  ancestors: readonly AncestorGuide[];
  hasNextSibling: boolean;
  isSelfOnPath: boolean;
  isAboveActiveSibling: boolean;
  isForkingSource: boolean;
  isFreshFork: boolean;
  expanded: boolean;
  hasAttachedChildren: boolean;
  childrenContainActive: boolean;
  isSelfActive: boolean;
  attentionCount: number;
  collapsedKidsMeta: string | undefined;
  parentTitle: string | undefined;
  forkTitle: string | undefined;
  crossOutTone: string;
  crossOutCount: number;
  coordinationId: string | undefined;
  supervisorCompanion?: CompanionSummary | undefined;
  supervisorId: string | undefined;
  supervisorTitle: string | undefined;
  collapsedSessions: OwnedSessionSummary | undefined;
  hasFreshOwnedSession: boolean;
  containerKey: string;
  canAgentUp: boolean;
  canAgentDown: boolean;
  archiving: boolean;
  archiveWhy: string | false;
  toggle: (id: string) => void;
  moveAgent: (dir: "up" | "down") => void;
}

export function SidebarAgentRow({ deferDetails, ...props }: AgentRowProps & { deferDetails: boolean }) {
  // Yield the rest of a long branch after the first screen. This only affects
  // the initial mount. An existing row never loses its controls on reorder.
  const ready = useDeferredValue(true, deferDetails ? false : undefined);
  const pending = deferDetails && !ready;
  const restoreFocus = useRef<HTMLElement | null>(null);
  const { toggle, moveAgent, ancestors, collapsedSessions } = props;
  // Move commands must use the committed sibling order, even during a deferred render.
  const committed = useRef({ toggle, moveAgent, ancestors, collapsedSessions });
  // Live title and URL changes are invisible in a collapsed session badge.
  const badge =
    collapsedSessions && shallow(collapsedSessions, committed.current.collapsedSessions)
      ? committed.current.collapsedSessions
      : collapsedSessions;
  const previous = committed.current.ancestors;
  // The tree rebuilds guide arrays on each pass. Reuse equal paths so memo
  // compares the rest of the row by identity, including the stable Agent.
  const guides =
    previous.length === ancestors.length &&
    ancestors.every((guide, i) => guide.g === previous[i]?.g && guide.path === previous[i]?.path)
      ? previous
      : ancestors;
  useLayoutEffect(() => {
    committed.current = { toggle, moveAgent, ancestors: guides, collapsedSessions: badge };
    // Arrow navigation can reach a title before its buttons have mounted.
    if (restoreFocus.current && !pending) {
      const row = restoreFocus.current.querySelector<HTMLElement>(":scope > .row");
      restoreFocus.current = null;
      if (row && document.activeElement === document.body) {
        row.tabIndex = 0;
        row.focus({ preventScroll: true });
      }
    }
  });
  const onToggle = useCallback((id: string) => committed.current.toggle(id), []);
  const onMove = useCallback((dir: "up" | "down") => committed.current.moveAgent(dir), []);
  if (pending)
    return (
      <PendingLeaf
        agent={props.agent}
        d={props.d}
        actions={props.actions}
        attentionCount={props.attentionCount}
        moveAgent={onMove}
        restoreFocus={restoreFocus}
      />
    );
  return <AgentRowView {...props} collapsedSessions={badge} ancestors={guides} toggle={onToggle} moveAgent={onMove} />;
}

// Preserve the row pitch, accessible name and keyboard position without
// constructing the preview, tree rails, status artwork or action buttons.
function PendingLeaf({
  agent,
  d,
  actions,
  attentionCount,
  moveAgent,
  restoreFocus,
}: Pick<AgentRowProps, "agent" | "d" | "actions" | "attentionCount" | "moveAgent"> & {
  restoreFocus: RefObject<HTMLElement | null>;
}) {
  const api = useShell();
  const open = () => api.openTab(agentKey(agent.id), { dest: "workbench" });
  return (
    <div
      role="treeitem"
      className={`row agent${d >= 3 ? " is-child" : ""}${d >= 4 ? " is-deep" : ""}`}
      tabIndex={-1}
      data-d={d}
      data-node={`a:${agent.id}`}
      data-leaf=""
      aria-level={d + 1}
      aria-label={actions.label.row(agentForList(agent), attentionCount)}
      style={{ "--d": d } as CSSProperties}
      onFocus={(event) => {
        restoreFocus.current = event.currentTarget.parentElement;
      }}
      onBlur={() => {
        restoreFocus.current = null;
      }}
      onClick={open}
      onContextMenu={(event) => {
        event.preventDefault();
        api.overlays.menu(event.currentTarget, agentMenuItems(api, agent), {
          point: { x: event.clientX, y: event.clientY },
        });
      }}
      onKeyDown={(event) => treeRowKeyDown(event, { onMove: moveAgent, onOpen: open })}
    >
      <span className="row-pill">
        <span className="idtw" aria-hidden="true" />
        <span className="lbl">
          <span className="t">{agent.title}</span>
        </span>
      </span>
    </div>
  );
}

function ThreadTime({ at }: { at: number }) {
  const locale = useLocale();
  const now = useNow(true, 60_000);
  return <time className="num">{formatRelativeShort(at, locale, now)}</time>;
}

const AgentRowView = memo(function AgentRowView({
  thread,
  agent,
  location,
  actions,
  d,
  ancestors,
  hasNextSibling,
  isSelfOnPath,
  isAboveActiveSibling,
  isForkingSource,
  isFreshFork,
  expanded,
  hasAttachedChildren,
  childrenContainActive,
  isSelfActive,
  attentionCount,
  collapsedKidsMeta,
  parentTitle,
  forkTitle,
  crossOutTone,
  crossOutCount,
  coordinationId,
  supervisorId,
  supervisorCompanion,
  supervisorTitle,
  collapsedSessions,
  hasFreshOwnedSession,
  containerKey,
  canAgentUp,
  canAgentDown,
  archiving,
  archiveWhy,
  toggle,
  moveAgent,
}: AgentRowProps) {
  const api = useShell();
  const { t, label, scheduleAgentPrefetch, cancelAgentPrefetch, startDrag, clearDrag, archive, withTouchReorder } =
    actions;
  const key = agentKey(agent.id);
  const canReorderAgent = canAgentUp || canAgentDown;
  const rowRails = buildRowRails({
    d,
    hasNextSibling,
    isSelfOnPath,
    isAboveActiveSibling,
    hasExpandedChildren: expanded && hasAttachedChildren,
    childrenContainActive,
    ancestors,
  });

  const nativeSub = agent.nativeSubagent ?? null;
  const displayAgent = agentForList(agent);
  const stateCls = [
    "agent",
    thread ? "sb-thread" : "",
    thread === "inline" ? "sb-thread-inline" : "",
    hasAttachedChildren ? "has-kids" : "",
    d >= 3 ? "is-child" : "",
    d >= 4 ? "is-deep" : "",
    nativeSub ? "is-native-subagent" : "",
    agent.archived ? "archived" : "",
    !agent.archived && agent.unread ? "is-unread" : "",
    displayAgent.state === "running" ? "is-running" : "",
    !agent.archived && agent.attention ? "is-attn" : "",
    displayAgent.state === "failed" ? "is-failed" : "",
    isForkingSource ? "is-forking-source" : "",
    isFreshFork ? "is-fresh-fork" : "",
    hasFreshOwnedSession ? "has-fresh-child" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const subRole = nativeSub?.role?.trim() || null;
  const sourceLabel =
    supervisorCompanion || supervisorTitle
      ? t("orch.fromSupervisor", { title: supervisorCompanion?.name ?? supervisorTitle ?? "" })
      : undefined;
  const showSubRole = Boolean(subRole && subRole.toLowerCase() !== agent.title.trim().toLowerCase());
  const showSubBg = Boolean(nativeSub?.background && agent.state === "running");

  // On touch the quick actions stay visible. Keep the title line for the conversation.
  const threadMeta =
    thread && !attentionCount && !collapsedKidsMeta ? (
      agent.attention || agent.state === "running" ? (
        label.state(displayAgent)
      ) : (
        <ThreadTime at={agent.updatedAt} />
      )
    ) : null;
  const archiveLabel = agent.archived ? t("agent.restore") : t("agent.archive");
  const archiveTip = agentArchiveHasActiveWork(agent)
    ? `${archiveLabel} · ${t("agent.archiveSubActive")}`
    : archiveLabel;
  const sub = (
    <>
      {location ? (
        <span className="sb-agent-location ell" data-tip={location}>
          <Icon name="branch" cls="xs" />
          <span className="ell">{location}</span>
        </span>
      ) : null}
      {parentTitle !== undefined ? <span className="apath">← {parentTitle}</span> : null}
      {showSubRole ? (
        <span className="sb-subagent-pill mono" data-tip={t("orch.subagent.badge")}>
          {subRole}
        </span>
      ) : null}
      {showSubBg ? (
        <span className="sb-subagent-pill is-bg" data-tip={t("orch.subagent.background")}>
          <Icon name="clock" cls="xs" />
        </span>
      ) : null}
      {coordinationId !== undefined ? (
        <button
          type="button"
          className={`sb-orch-pill ${crossOutTone}`}
          title={t("orch.crossTreeMeta", { n: crossOutCount })}
          aria-label={t("orch.crossTreeMeta", { n: crossOutCount })}
          onClick={(ev) => {
            ev.stopPropagation();
            api.openTab(graphKey(coordinationId), { dest: "workbench", beside: true });
          }}
        >
          <Icon name="diagram" cls="xs" />
          <span className="num">{crossOutCount}</span>
        </button>
      ) : null}
      {supervisorId || supervisorCompanion ? (
        <button
          type="button"
          className="sb-orch-pill is-in"
          onPointerDown={(ev) => ev.stopPropagation()}
          onKeyDown={(ev) => {
            if (ev.key === "Enter" || ev.key === " " || ev.key === "Space") {
              ev.preventDefault();
              ev.stopPropagation();
              if (!ev.repeat) ev.currentTarget.click();
            }
          }}
          title={sourceLabel}
          aria-label={sourceLabel}
          onClick={(ev) => {
            ev.stopPropagation();
            if (supervisorCompanion)
              openCompanionViewTab(api, "talk", { companionId: supervisorCompanion.companionId, matterSlug: null });
            else if (supervisorId) api.openTab(agentKey(supervisorId), { dest: "workbench", beside: true });
          }}
        >
          {supervisorCompanion ? (
            <span className="sb-source-avatar" aria-hidden="true">
              <CompanionAvatar
                size={16}
                motion="calm"
                state="idle"
                appearance={supervisorCompanion.appearance}
                companionId={supervisorCompanion.companionId}
              />
            </span>
          ) : null}
          <span>{supervisorCompanion?.name ?? sourceLabel}</span>
        </button>
      ) : null}
      {forkTitle !== undefined ? (
        <span
          className="sb-meta-ic"
          role="img"
          data-tip={forkLineageLabel(t, agent, forkTitle)}
          aria-label={forkLineageLabel(t, agent, forkTitle)}
        >
          <Icon name="branch" cls="xs" />
        </span>
      ) : null}
      {agent.pinned ? (
        <span className="sb-meta-ic is-pin" role="img" data-tip={t("agent.pinned")} aria-label={t("agent.pinned")}>
          <Icon name="pin" cls="xs" />
        </span>
      ) : null}
      {collapsedSessions
        ? (() => {
            const sum = collapsedSessions;
            const toneCls = sum.error ? " is-err" : sum.attention ? " is-att" : "";
            return (
              <span
                className={`sb-agent-sess-summary${toneCls}`}
                data-fresh={hasFreshOwnedSession ? "true" : undefined}
                data-tip={t("sessions.mountedSummaryTip", { n: sum.terminals + sum.browsers + sum.computers })}
              >
                {sum.terminals > 0 ? (
                  <span className="sb-agent-sess-badge num">
                    <Icon name="term" cls="xs" />
                    <span>{sum.terminals}</span>
                  </span>
                ) : null}
                {sum.browsers > 0 ? (
                  <span className="sb-agent-sess-badge num">
                    <Icon name="globe" cls="xs" />
                    <span>{sum.browsers}</span>
                  </span>
                ) : null}
                {sum.computers > 0 ? (
                  <span className="sb-agent-sess-badge num">
                    <Icon name="monitor" cls="xs" />
                    <span>{sum.computers}</span>
                  </span>
                ) : null}
              </span>
            );
          })()
        : null}
      {thread === "inline" && collapsedKidsMeta ? <span className="kid-count">{collapsedKidsMeta}</span> : null}
      {thread === "inline" && threadMeta ? <span className="sb-thread-time ell">{threadMeta}</span> : null}
    </>
  );

  return (
    <SidebarPreviewRow
      d={d}
      leaf
      rails={rowRails}
      title={agent.title}
      node={`a:${agent.id}`}
      cls={stateCls}
      expandable={hasAttachedChildren}
      chevron={hasAttachedChildren}
      open={expanded}
      branchActive={childrenContainActive}
      onToggle={() => toggle(`a:${agent.id}`)}
      onOpen={() => api.openTab(key, { dest: "workbench" })}
      preview={() => ({
        icon: <ExecLogo executor={agent.executor} />,
        summary: (
          <span className="sb-preview-state" data-s={displayAgent.state}>
            {label.state(displayAgent)}
          </span>
        ),
        detail: (
          <>
            <AgentModel agent={agent} />
            <AgentExcerpt id={agent.id} title={agent.title} />
          </>
        ),
        action: { label: t("hover.openSession"), open: () => api.openTab(key, { dest: "workbench" }) },
      })}
      onPointerMove={(event) => {
        if (
          isSelfActive ||
          event.pointerType === "touch" ||
          event.pointerType === "pen" ||
          event.buttons ||
          (event.target as Element).closest("button, .hov")
        ) {
          cancelAgentPrefetch();
          return;
        }
        scheduleAgentPrefetch(agent.id, event.currentTarget);
      }}
      onPointerLeave={cancelAgentPrefetch}
      onPointerDown={(event) => {
        cancelAgentPrefetch();
        // Swipes, long presses and row actions are not navigation. A tap
        // loads the conversation through the normal click handler.
        if (
          isSelfActive ||
          event.pointerType === "touch" ||
          event.pointerType === "pen" ||
          event.button !== 0 ||
          event.ctrlKey ||
          (event.target as Element).closest("button, .hov")
        )
          return;
        void api.host.loadConversation(agent.id, { silent: true, prefetch: true, intent: "commit" });
      }}
      id={<AgentMark agent={displayAgent} label={label.mark(displayAgent)} stateLabel={label.state(displayAgent)} />}
      count={attentionCount}
      {...(collapsedKidsMeta && thread !== "inline"
        ? { meta: collapsedKidsMeta, metaCls: "kid-count" }
        : thread === "hover" && threadMeta
          ? { meta: threadMeta, metaCls: "sb-thread-time" }
          : {})}
      sub={sub}
      current={isSelfActive}
      aria={[label.row(displayAgent, attentionCount), location].filter(Boolean).join(" · ")}
      tabKey={key}
      onDragStart={
        canReorderAgent
          ? (e) =>
              startDrag(e, {
                kind: "agent",
                id: agent.id,
                containerKey,
                archived: agent.archived,
                pinned: agent.pinned,
              })
          : undefined
      }
      onDragEnd={clearDrag}
      onMove={canReorderAgent ? moveAgent : undefined}
      onContextMenu={(e) => {
        e.preventDefault();
        api.overlays.menu(e.currentTarget, agentMenuItems(api, agent), { point: { x: e.clientX, y: e.clientY } });
      }}
      onLongPress={({ y }, anchor) => {
        api.overlays.menu(
          anchor,
          withTouchReorder(
            agentMenuItems(api, agent),
            canAgentUp ? () => moveAgent("up") : null,
            canAgentDown ? () => moveAgent("down") : null,
          ),
          { point: { x: anchor.getBoundingClientRect().right, y }, side: "right", align: "center" },
        );
      }}
      hov={
        <>
          <button
            type="button"
            className="ibtn"
            data-act="row-archive"
            data-tip={archiveWhy || archiveTip}
            aria-label={archiveLabel}
            aria-disabled={archiveWhy ? true : undefined}
            disabled={archiving}
            onClick={() => {
              if (archiving) return;
              archive(agent);
            }}
          >
            {archiving ? <span className="spin" /> : <Icon name={agent.archived ? "reset" : "archive"} />}
          </button>
          <button
            type="button"
            className="ibtn"
            aria-label={t("agent.actions")}
            data-tip={t("agent.actions")}
            aria-haspopup="menu"
            onClick={(e) =>
              api.overlays.menu(e.currentTarget, agentMenuItems(api, agent), {
                side: "right",
                align: "center",
                toggle: true,
              })
            }
          >
            <Icon name="more" />
          </button>
        </>
      }
    />
  );
});
