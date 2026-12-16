// One list for attachments, capture, references and conversation settings.
import { type ExecutorInfo, isGoalCommand, type SlashCommand } from "@ramulus/core";
import { useContext, useEffect, useRef } from "react";
import { useT } from "../i18n.tsx";
import { Icon, type IconName, Kbd } from "../icons.tsx";
import { ShellContext, useFormTier } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import type { Overlays } from "../ui/overlays.tsx";
import { useSlashCommands } from "./use-slash-commands.ts";

export interface AttachMenuAction {
  id: string;
  label: string;
  detail?: string;
  icon: IconName;
  hasPopup?: "dialog" | "menu";
  kbd?: string | undefined;
  disabled?: boolean | string;
  run: () => void;
}

export interface ComposerAttachMenuProps {
  attachments: readonly AttachMenuAction[];
  /** Insert / quick-trigger rows (`@`, `#`, `/`). */
  insert: readonly AttachMenuAction[];
  settings?: readonly AttachMenuAction[];
  goal?:
    | {
        workspaceId: string;
        exec: ExecutorInfo;
        agentId: string | undefined;
        select: (command: SlashCommand) => void;
      }
    | undefined;
  close: () => void;
}

/** Opens the unified Composer attach & insert popover anchored above the `+` trigger button. */
export function openComposerAttachMenu(
  overlays: Overlays,
  anchor: HTMLElement,
  props: Omit<ComposerAttachMenuProps, "close">,
) {
  return overlays.popover(
    anchor,
    (close) =>
      props.goal ? (
        <GoalInsertMenu {...props} goal={props.goal} close={close} />
      ) : (
        <ComposerAttachMenu {...props} close={close} />
      ),
    {
      side: "top",
      align: "start",
      cls: "attach-pop",
      role: "menu",
      focus: false,
      toggle: true,
    },
  );
}

// Subscribe only while the menu is open. Do not probe every executor on navigation.
function GoalInsertMenu({
  goal,
  ...props
}: ComposerAttachMenuProps & { goal: NonNullable<ComposerAttachMenuProps["goal"]> }) {
  const t = useT();
  const { commands, loading, probeError, forceRefresh } = useSlashCommands(
    goal.workspaceId,
    goal.exec.id,
    goal.agentId,
    goal.exec,
    !goal.exec.capabilities.goals,
  );
  const command = commands.find(isGoalCommand);
  const insert: readonly AttachMenuAction[] = command
    ? [
        ...props.insert,
        {
          id: "goal",
          label: t("goal.title"),
          icon: "goal" as const,
          detail: t("goal.purpose"),
          run: () => goal.select(command),
        },
      ]
    : loading
      ? [
          ...props.insert,
          { id: "commands-loading", label: t("composer.trigger.syncing"), icon: "term", disabled: true, run: () => {} },
        ]
      : probeError
        ? [...props.insert, { id: "commands-retry", label: t("goal.retryCommands"), icon: "reload", run: forceRefresh }]
        : props.insert;
  return <ComposerAttachMenu {...props} insert={insert} />;
}

export function ComposerAttachMenu({ attachments, insert, settings = [], close }: ComposerAttachMenuProps) {
  const shell = useContext(ShellContext);
  const isVirtualKb = useDeviceEnvironment().input.keyboardMode === "virtual";
  const isMobileTier = useFormTier() === "mobile";
  const rootRef = useRef<HTMLDivElement>(null);
  const actions = [...attachments, ...insert, ...settings];
  const gateNotes = [
    ...new Set(attachments.flatMap((item) => (typeof item.disabled === "string" ? [item.disabled] : []))),
  ];

  useEffect(() => {
    if (isVirtualKb || isMobileTier) return;
    rootRef.current?.focus({ preventScroll: true });
  }, [isVirtualKb, isMobileTier]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const root = rootRef.current;
      if (!root || !(e.target instanceof Node) || !root.contains(e.target)) return;

      const rows = [...root.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const current = document.activeElement instanceof HTMLButtonElement ? rows.indexOf(document.activeElement) : -1;
      const last = rows.length - 1;
      if (last < 0) return;
      if (e.key === "Enter" || e.key === " ") {
        if (current < 0) return;
        e.preventDefault();
        rows[current]?.click();
        return;
      }
      if (e.key.length === 1) {
        const shortcut = rows.find((row) => row.dataset.shortcut === e.key);
        if (!shortcut) return;
        e.preventDefault();
        shortcut.click();
        return;
      }
      let next: number;
      if (e.key === "Home") next = 0;
      else if (e.key === "End") next = last;
      else if (e.key === "ArrowDown") next = current === last ? 0 : current + 1;
      else if (e.key === "ArrowUp") next = current <= 0 ? last : current - 1;
      else return;
      e.preventDefault();
      rows[next]?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <div ref={rootRef} className="att-view" tabIndex={-1}>
      {actions.map((item) => {
        const disabled = Boolean(item.disabled);
        const reason = typeof item.disabled === "string" ? item.disabled : undefined;
        return (
          <button
            key={item.id}
            type="button"
            className="mi opt"
            role="menuitem"
            aria-label={item.label}
            aria-description={reason ?? item.detail}
            aria-haspopup={item.hasPopup}
            disabled={disabled}
            aria-disabled={disabled || undefined}
            data-attach-act={item.id}
            data-shortcut={item.kbd}
            title={reason}
            onClick={() => {
              triggerHaptic(shell?.platform, shell?.ui, "selection");
              close();
              item.run();
            }}
          >
            <Icon name={item.icon} cls="sm" />
            <span className="ot">
              <b>{item.label}</b>
              {item.detail && !disabled ? <small>{item.detail}</small> : null}
            </span>
            {item.kbd ? <Kbd k={item.kbd} /> : null}
          </button>
        );
      })}
      {gateNotes.map((note) => (
        <div key={note} className="att-note" role="note">
          <Icon name="info" cls="xs" />
          <span>{note}</span>
        </div>
      ))}
    </div>
  );
}
