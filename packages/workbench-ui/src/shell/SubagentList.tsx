import type { Agent } from "@ramulus/core";
import { formatNumber } from "@ramulus/i18n/runtime";
import { type ReactNode, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { agentStatusFilter } from "../model/tree.ts";
import { FlipList, SidebarPresenceList } from "./SidebarPrimitives.tsx";
import { TreeRow, type TreeRowProps } from "./TreeRow.tsx";

const PAGE_SIZE = 5;

export function SubagentList({
  agents,
  keepVisible,
  tree,
  renderAgent,
}: {
  agents: readonly Agent[];
  keepVisible: (agent: Agent, index: number) => boolean;
  tree?: Pick<TreeRowProps, "d" | "rails" | "node">;
  renderAgent: (agent: Agent, index: number, hasNext: boolean) => ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const [limit, setLimit] = useState(PAGE_SIZE);
  let nativeCount = 0;
  let remaining = 0;
  let nextLimit = limit;
  let canCollapse = false;
  const visible: { agent: Agent; index: number }[] = [];
  agents.forEach((agent, index) => {
    if (agent.nativeSubagent && ++nativeCount > PAGE_SIZE) {
      const status = agentStatusFilter(agent);
      if (!agent.pinned && status !== "needs" && status !== "progress" && !keepVisible(agent, index)) {
        if (nativeCount > limit) {
          remaining++;
          if (remaining <= PAGE_SIZE) nextLimit = nativeCount;
          return;
        }
        canCollapse = true;
      }
    }
    visible.push({ agent, index });
  });
  if (!remaining && !canCollapse) {
    const rows = agents.map((agent, index) => renderAgent(agent, index, index < agents.length - 1));
    return tree ? <FlipList orderKey={agents.map((agent) => agent.id).join("|")}>{rows}</FlipList> : rows;
  }

  const collapse = t("tree.collapse").trim();
  const title = remaining ? t("tree.showMore") : collapse;
  const label = remaining ? `${title} · ${t("mobile.subAgents", { n: remaining })}` : title;
  const count = remaining ? <span className="subagent-remaining">{formatNumber(remaining, locale)}</span> : null;
  const icon = <Icon name="chev" cls={`xs subagent-chevron${remaining ? "" : " up"}`} />;
  const toggle = () => setLimit(remaining ? nextLimit : PAGE_SIZE);
  const reset =
    canCollapse && remaining ? (
      <button
        type="button"
        className="subagent-reset"
        aria-label={collapse}
        data-tip={collapse}
        onClick={(event) => {
          event.stopPropagation();
          const button = event.currentTarget;
          const primary = button.closest<HTMLElement>(".row") ?? button.parentElement?.querySelector("button");
          primary?.focus({ preventScroll: true });
          setLimit(PAGE_SIZE);
        }}
      >
        <span>{collapse}</span>
        <Icon name="chev" cls="xs" />
      </button>
    ) : null;
  return (
    <>
      <SidebarPresenceList
        items={visible}
        getKey={({ agent }) => agent.id}
        renderItem={({ item }) => renderAgent(item.agent, item.index, true)}
      />
      {tree ? (
        <TreeRow
          {...tree}
          cls="sb-subagent-pager"
          id={icon}
          title={title}
          aria={label}
          sub={count}
          meta={reset}
          onOpen={toggle}
        />
      ) : (
        <div className="mob-subagent-pager">
          <button type="button" onClick={toggle} aria-label={label}>
            {icon}
            {title}
            {count}
          </button>
          {reset}
        </div>
      )}
    </>
  );
}
