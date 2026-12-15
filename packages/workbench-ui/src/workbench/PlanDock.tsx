// Concentric collapsible PlanDock cap tucked seamlessly behind the Composer top edge:
// single-line live progress summary by default, expanding smoothly upward into a bounded
// scrollable checklist on click; archives into `Worked for …` once the turn settles.
import type { ItemOf } from "@ramulus/core";
import { useEffect, useId, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { planProgress } from "./model/entries.ts";
import { ThreadIcon } from "./ThreadIcons.tsx";
import "./plan-dock.css";

/** Shared checklist list rendered inside both live `PlanDock` and archived `Thread` plans. */
export function PlanChecklist({
  entries,
  className = "todo",
}: {
  entries: ItemOf<"plan">["entries"];
  className?: string;
}) {
  const prevStatusesRef = useRef<string[] | null>(null);
  const prevStatuses = prevStatusesRef.current;
  useEffect(() => {
    prevStatusesRef.current = entries.map((x) => x.status);
  }, [entries]);

  const seenEntries = new Map<string, number>();
  return (
    <ul className={className}>
      {entries.map((x, i) => {
        const justDone = x.status === "completed" && prevStatuses !== null && prevStatuses[i] !== "completed";
        const count = (seenEntries.get(x.text) ?? 0) + 1;
        seenEntries.set(x.text, count);
        const planEntryKey = count === 1 ? x.text : `${x.text}#${count}`;
        return (
          <li
            key={planEntryKey}
            className={x.status === "completed" ? "done" : x.status === "in_progress" ? "cur" : ""}
            data-just-done={justDone ? "true" : undefined}
          >
            <span className="bx">
              {x.status === "completed" ? (
                <Icon name="check" />
              ) : x.status === "in_progress" ? (
                <span className="bx-pulse" aria-hidden="true" />
              ) : null}
            </span>
            <span className="todo-txt">{x.text}</span>
          </li>
        );
      })}
    </ul>
  );
}

export function PlanDock({
  item,
  executing = false,
  embedded = false,
}: {
  item: ItemOf<"plan">;
  executing?: boolean;
  /** True when nested above a managed subagent footer card instead of `.composer`. */
  embedded?: boolean;
}) {
  const api = useShell();
  const t = useT();
  const panelId = useId();
  // Preserve expand/collapse state across live updates of the same turn's plan,
  // while starting fresh turns cleanly collapsed to the single-line summary.
  const [expandedPlanId, setExpandedPlanId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const open = expandedPlanId === item.id;
  const { total, done, ratio, allDone, currentStep } = planProgress(item.entries);
  const activeStepIdx = item.entries.findIndex((entry) => entry.status === "in_progress");

  useEffect(() => {
    if (!open || activeStepIdx < 0) return;
    const container = scrollRef.current;
    if (!container) return;
    const activeRow = container.querySelectorAll<HTMLElement>("li")[activeStepIdx];
    if (activeRow && typeof activeRow.scrollIntoView === "function") {
      activeRow.scrollIntoView({ block: "nearest" });
    }
  }, [open, activeStepIdx]);

  if (total === 0) return null;

  const summaryStep = allDone ? t("plan.allDone") : currentStep;
  const toggleHint = t(open ? "plan.collapse" : "plan.expand");

  const toggle = () => {
    triggerHaptic(api.platform, api.ui, "light");
    setExpandedPlanId((prev) => (prev === item.id ? null : item.id));
  };

  return (
    <section
      className="plan-dock"
      aria-label={t("plan.title")}
      data-open={open ? "true" : "false"}
      data-complete={allDone ? "true" : undefined}
      data-executing={executing && !allDone ? "true" : undefined}
      data-embedded={embedded ? "true" : undefined}
      onKeyDown={(e) => {
        if (
          !open ||
          e.key !== "Escape" ||
          e.defaultPrevented ||
          e.nativeEvent.isComposing ||
          api.overlays.hasOverlay()
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        setExpandedPlanId(null);
      }}
    >
      <button
        type="button"
        className="plan-dock-head"
        aria-expanded={open}
        aria-controls={panelId}
        title={toggleHint}
        onClick={toggle}
      >
        <span className="plan-dock-ico" aria-hidden="true">
          <ThreadIcon kind="plan" live={executing && !allDone} done={allDone} />
        </span>
        <span className="plan-dock-label">{t("plan.title")}</span>
        <span className="plan-dock-count num">
          {done}/{total}
        </span>
        <span className="plan-dock-progress" aria-hidden="true">
          <span className="plan-dock-progress-fill" style={{ transform: `scaleX(${ratio})` }} />
        </span>
        {!open && summaryStep ? (
          <span className="plan-dock-step" dir="auto">
            {summaryStep}
          </span>
        ) : (
          <span className="plan-dock-spacer" aria-hidden="true" />
        )}
        <span className="plan-dock-chev-slot" aria-hidden="true">
          <Icon name="down" cls="plan-dock-chev xs" />
        </span>
      </button>
      <Collapsible open={open} className="plan-dock-collapse">
        <div id={panelId} ref={scrollRef} className="plan-dock-scroll">
          <PlanChecklist entries={item.entries} className="todo plan-dock-list" />
        </div>
      </Collapsible>
    </section>
  );
}
