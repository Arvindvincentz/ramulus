import type { ItemOf } from "@ramulus/core";
import { formatNumber } from "@ramulus/i18n/runtime";
import { type ReactNode, useId, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { ActivitySection, ActivitySlot } from "./ActivitySection.tsx";
import { requestConversationJump } from "./model/conversation-jump.ts";
import type { Task } from "./model/native-tasks.ts";
import { PlanDock } from "./PlanDock.tsx";
import { ThreadIcon } from "./ThreadIcons.tsx";
import "./task-dock.css";

// A single expanded section leaves room for the input in short landscape panes.
export function ActivityDock({
  agentId,
  live,
  executing,
  candidates: tasks,
  plan,
  embedded,
  children,
}: {
  agentId: string;
  live: boolean;
  executing: boolean;
  candidates: readonly Task[];
  plan: ItemOf<"plan"> | null;
  embedded?: boolean;
  children?: ReactNode;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const taskOpen = expanded === "tasks";
  if (!tasks.length && taskOpen) setExpanded(null);
  return (
    <>
      <ActivitySlot>
        {tasks.length ? (
          <TaskList
            tasks={tasks}
            agentId={agentId}
            live={live}
            open={taskOpen}
            setOpen={(v) => setExpanded(v ? "tasks" : null)}
          />
        ) : null}
      </ActivitySlot>
      <ActivitySlot>{children}</ActivitySlot>
      <ActivitySlot>
        {plan ? (
          <PlanDock
            item={plan}
            executing={executing}
            embedded={!!embedded}
            open={expanded === `plan:${plan.id}`}
            setOpen={(v) => setExpanded(v ? `plan:${plan.id}` : null)}
          />
        ) : null}
      </ActivitySlot>
    </>
  );
}

function TaskList({
  open,
  setOpen,
  tasks,
  agentId,
  live,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  tasks: readonly Task[];
  agentId: string;
  live: boolean;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const panel = useId();
  const head = useRef<HTMLButtonElement>(null);
  const label = t("taskDock.title");
  return (
    <ActivitySection
      className="task-dock"
      data-open={open}
      aria-label={label}
      onKeyDown={(event) => {
        if (
          open &&
          event.key === "Escape" &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing &&
          !api.overlays.hasOverlay()
        ) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          head.current?.focus();
        }
      }}
    >
      <button
        type="button"
        ref={head}
        className="plan-dock-head"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => {
          triggerHaptic(api.platform, api.ui, "light");
          setOpen(!open);
        }}
      >
        <span className="plan-dock-ico" aria-hidden="true">
          <ThreadIcon kind="cluster" live={live} />
        </span>
        <span className="plan-dock-label">{label}</span>
        <span className="plan-dock-step" dir="auto">
          {!live ? t("term.offline") : open ? null : tasks[0]?.title}
        </span>
        <span className="plan-dock-count num">{formatNumber(tasks.length, locale)}</span>
        <span className="plan-dock-chev-slot" aria-hidden="true">
          <Icon name="down" cls="plan-dock-chev sm" />
        </span>
      </button>
      <Collapsible open={open} className="plan-dock-collapse">
        <div className="plan-dock-scroll task-dock-list" id={panel}>
          {tasks.map((task) => {
            const content = (
              <>
                <Icon name="term" cls="sm" />
                <span className="task-dock-title" dir="auto">
                  {task.title}
                </span>
                <span className="task-dock-kind">{t(live ? "orch.subagent.background" : "term.offline")}</span>
              </>
            );
            if (!task.itemId)
              return (
                <div className="task-dock-row" key={task.key}>
                  {content}
                </div>
              );
            return (
              <button
                type="button"
                key={task.key}
                className="task-dock-row"
                onClick={() => {
                  setOpen(false);
                  if (task.itemId) requestConversationJump({ agentId, itemId: task.itemId });
                }}
              >
                {content}
                <Icon name="chev" cls="xs" />
              </button>
            );
          })}
        </div>
      </Collapsible>
    </ActivitySection>
  );
}
