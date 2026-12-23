import { type Agent, unscopeIdentifier } from "@ramulus/core";
import type { ReactNode } from "react";
import { useHostStore, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { TreeRow, type TreeRowProps } from "../shell/TreeRow.tsx";
import { HoverCardShell, useHoverCard } from "../ui/HoverCard.tsx";
import { modelDisplayName, modelEffortBadge } from "./ModelPicker.tsx";
import { textExcerpt } from "./model/entries.ts";

export interface SidebarPreview {
  icon: ReactNode;
  summary: ReactNode;
  detail?: ReactNode;
  action?: { label: string; open: () => void } | undefined;
}

/** Build the summary only for the open row. Keep prefetch, drag and touch on the original tree item. */
export function useSidebarPreview(node: string, title: string, preview: () => SidebarPreview) {
  const { triggerProps } = useHoverCard({
    key: `sidebar:${node}`,
    side: "right",
    size: "compact",
    group: "navigation",
    cls: "sb-preview",
    ariaLabel: title,
    render: (ctx) => {
      const { icon, summary, detail, action } = preview();
      return (
        <HoverCardShell
          ctx={ctx}
          icon={icon}
          title={title}
          subtitle={summary}
          actions={
            action ? (
              <button
                type="button"
                className="ibtn sm"
                data-tip={action.label}
                aria-label={action.label}
                onClick={() => {
                  ctx.close();
                  action.open();
                }}
              >
                <Icon name="arrowR" cls="xs" />
              </button>
            ) : null
          }
        >
          {detail}
        </HoverCardShell>
      );
    },
  });
  return triggerProps;
}

export function SidebarPreviewRow({ preview, ...row }: TreeRowProps & { node: string; preview: () => SidebarPreview }) {
  const triggerProps = useSidebarPreview(row.node, row.title, preview);
  return (
    <TreeRow
      {...row}
      onPointerEnter={(event) => {
        row.onPointerEnter?.(event);
        if (!(event.target as Element).closest("button, .hov")) triggerProps.onPointerEnter(event);
      }}
      onPointerLeave={(event) => {
        row.onPointerLeave?.(event);
        triggerProps.onPointerLeave(event);
      }}
      onPointerDown={(event) => {
        row.onPointerDown?.(event);
        triggerProps.onPointerDown(event);
      }}
    />
  );
}

export function PreviewStat({ icon, count, label }: { icon: IconName; count: number; label: string }) {
  const locale = useLocale();
  return (
    <span className="sb-preview-stat" role="img" aria-label={label} data-tip={label}>
      <Icon name={icon} cls="sm" />
      {count.toLocaleString(locale)}
    </span>
  );
}

/** Read only the workspace's cached catalog. Hovering must never initiate a model probe. */
export function AgentModel({ agent }: { agent: Agent }) {
  const t = useT();
  const host = useHostStore();
  const observed = useHostTree((s) => {
    const conv = s.conversations[agent.id];
    const turn = conv?.hasNewer ? undefined : conv?.turns.at(-1);
    if (
      turn?.executor !== agent.executor ||
      ((agent.state === "running" || agent.state === "waiting") && turn.status !== "running")
    )
      return undefined;
    return turn.runtimeModel;
  });
  const option = useHostTree((s) =>
    (host.executorsForWorkspace?.(agent.workspaceId) ?? s.executors)
      .find((e) => e.id === agent.executor)
      ?.readiness.models.find((m) => m.id === (observed?.model ?? agent.model)),
  );
  const name = modelDisplayName(option, agent.model, "");
  const label =
    observed?.model ?? (name ? t("model.nextTurn", { name: unscopeIdentifier(name) }) : t("model.defaultBadge"));
  const { badge } = modelEffortBadge(t, option, observed ? observed.effort : agent.effort);
  if (!label && !badge) return null;
  return (
    <div className="sb-preview-model">
      {label ? (
        <span className="ell" data-tip={label}>
          {label}
        </span>
      ) : null}
      {badge}
    </div>
  );
}

/** Only show conversation prose. Tool titles can contain raw commands and internal identifiers. */
export function AgentExcerpt({ id, title }: { id: string; title: string }) {
  const excerpt = useHostTree((state) => {
    const items = state.conversations[id]?.items;
    if (!items) return null;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item?.kind !== "agent_message" && item?.kind !== "user_message") continue;
      const line = textExcerpt(item.text, false, 160);
      if (line) return line === title.trim() ? null : line;
    }
    return null;
  });
  return excerpt ? <div className="sb-preview-excerpt">{excerpt}</div> : null;
}
