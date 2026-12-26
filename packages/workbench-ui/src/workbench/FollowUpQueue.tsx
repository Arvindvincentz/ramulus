// Concentric QueueDock cap tucked seamlessly behind the Composer top edge:
// direct compact rows (no header or collapse bar), quiet [↑] [✎] [×] row actions,
// 0ms optimistic send-now with smooth lift-out & Host rollback safety, inline editing,
// drag-and-drop reorder, and undoable withdraw toast ("put back in input").
import { newCommandId } from "@ramulus/client";
import type { AttachmentRef, CommandOf, ItemOf } from "@ramulus/core";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { runCommand, useConversationItem, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useWorkspaceFiles } from "../model/workspace-files.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { trackMotionVisibility } from "../ui/motion-visibility.ts";
import { type SwipeAction, SwipeableRow } from "../ui/SwipeableRow.tsx";
import { formatCompactToast } from "./ContextRing.tsx";
import { LazyComposerEditor as ComposerEditor } from "./LazyComposerEditor.tsx";
import { fileMentions, unscopeHostId } from "./model/mentions.ts";
import { CompactInlineText } from "./UserMessageContent.tsx";

type Entry = ItemOf<"follow_up">;
type Mutation = CommandOf<
  | "agent.followUp.edit"
  | "agent.followUp.move"
  | "agent.followUp.withdraw"
  | "agent.followUp.continue"
  | "agent.followUp.pause"
  | "agent.followUp.steer"
>;

export interface OptimisticFollowUp {
  id: string;
  text: string;
  attachments?: AttachmentRef[];
}

export interface QueueOptimisticLaunch {
  commandId: string;
  itemId: string;
  text: string;
  mentions: Entry["mentions"];
  attachments?: AttachmentRef[];
  startedAt: number;
  /** True when natively steering the active turn; false when starting/switching to a new turn. */
  steer: boolean;
}

const EXIT_ANIM_MS = 165;
const RETURN_ANIM_MS = 320;

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

export function FollowUpQueue({
  agentId,
  workspaceId,
  items,
  optimisticItem = null,
  running,
  readOnly,
  canContinue,
  canSteer = false,
  canStop = false,
  draftTarget,
  onOptimisticSendStart,
  onOptimisticSendAccepted,
  onOptimisticSendFailed,
}: {
  agentId: string;
  workspaceId: string;
  items: Entry[];
  /** Optimistic in-flight `agent.send(mode="queue")` placeholder rendered immediately before Host echoes the item. */
  optimisticItem?: OptimisticFollowUp | null;
  running: boolean;
  readOnly: boolean;
  canContinue: boolean;
  /** Native executor supports mid-turn `steer` (injects into the running turn without stopping). */
  canSteer?: boolean;
  /** Native executor supports `cancel` (allows stopping the running turn and sending a queued item immediately). */
  canStop?: boolean;
  /** Draft key to restore withdrawn text into on undo. Defaults to `agent:${agentId}`. */
  draftTarget?: string;
  onOptimisticSendStart?: (launch: QueueOptimisticLaunch) => void;
  onOptimisticSendAccepted?: (commandId: string, turnId: string | null) => void;
  onOptimisticSendFailed?: (commandId: string) => void;
}) {
  const api = useShell();
  const tier = useFormTier();
  const env = useDeviceEnvironment();
  const t = useT();
  const isTouchQueue = env.input.primaryPointer === "coarse" || tier === "mobile";
  const live = useHostTree((s) => (api.host.connectionForWorkspace?.(workspaceId) ?? s.connection) === "live");
  const [busyItems, setBusyItems] = useState<Set<string>>(() => new Set());
  const [exitingRows, setExitingRows] = useState<Map<string, Entry>>(() => new Map());
  const [returningIds, setReturningIds] = useState<Set<string>>(() => new Set());
  const [recovering, setRecovering] = useState(false);
  const [problem, setProblem] = useState<{ message: string; unresolved: Mutation | null } | null>(null);
  const [inlineEdit, setInlineEdit] = useState<{ itemId: string; revision: number; text: string } | null>(null);
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const drag = useRef<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; side: "before" | "after" } | null>(null);
  const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const { files } = useWorkspaceFiles(workspaceId, inlineEdit !== null);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const scheduleTimer = (fn: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timersRef.current.delete(timer);
      fn();
    }, ms);
    timersRef.current.add(timer);
  };

  // Focus inline input once when entering edit mode for an item (never steal focus on re-renders).
  const editingItemId = inlineEdit?.itemId ?? null;
  useEffect(() => {
    if (!editingItemId) return;
    const el = inlineInputRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    try {
      el.setSelectionRange(len, len);
    } catch {
      // Ignore selection range errors on unsupported inputs
    }
  }, [editingItemId]);

  useEffect(() => {
    if (items.length === 0) setInlineEdit(null);
  }, [items.length]);

  const setItemBusy = (ids: string[], active: boolean) => {
    if (!ids.length) return;
    setBusyItems((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (active) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const perform = async (
    command: Mutation,
    opts?: { itemIds?: string[]; isRecovery?: boolean; onSuccess?: () => void },
  ) => {
    const ids = opts?.itemIds ?? [];
    setItemBusy(ids, true);
    if (opts?.isRecovery) setRecovering(true);
    try {
      const result = await runCommand(api.host, command.type, command, command.commandId);
      setProblem(result.error ? { message: result.error, unresolved: result.transportUnknown ? command : null } : null);
      if (!result.error) opts?.onSuccess?.();
    } finally {
      setItemBusy(ids, false);
      if (opts?.isRecovery) setRecovering(false);
    }
  };

  // Merge active rows with any 165ms exiting ghosts in their original position order for silky lift-out.
  const displayRows = useMemo(() => {
    if (exitingRows.size === 0) return items.map((item) => ({ item, exiting: false }));
    const activeIds = new Set(items.map((item) => item.id));
    const merged: { item: Entry; exiting: boolean }[] = items.map((item) => ({ item, exiting: false }));
    for (const ghost of exitingRows.values()) {
      if (!activeIds.has(ghost.id)) merged.push({ item: ghost, exiting: true });
    }
    merged.sort((a, b) => a.item.position - b.item.position || a.item.createdAt - b.item.createdAt);
    return merged;
  }, [exitingRows, items]);

  if (!displayRows.length && !optimisticItem && !problem) return null;

  const baseDisabled = !live || readOnly || !!problem?.unresolved;
  const first = items[0];
  const held = !!first && first.afterTurnId === null;
  const targetKey = draftTarget ?? `agent:${agentId}`;
  const canSendNow = running ? canSteer || canStop : canContinue;
  const sendNowTip = running
    ? canSteer
      ? t("queue.sendNowSteerTip")
      : canStop
        ? t("queue.sendNowInterruptTip")
        : t("composer.steer.unsupported")
    : t("queue.sendNowTip");

  const move = (itemId: string, relativeToId: string, side: "before" | "after") => {
    if (baseDisabled || itemId === relativeToId || busyItems.has(itemId) || busyItems.has(relativeToId)) return;
    void perform(
      { type: "agent.followUp.move", commandId: newCommandId(), agentId, itemId, relativeToId, side },
      { itemIds: [itemId, relativeToId] },
    );
  };

  const openEditDialog = (item: Entry, seedText?: string) =>
    api.overlays.dialog(
      (close) => <EditFollowUp item={item} seedText={seedText} workspaceId={workspaceId} close={close} />,
      { title: t(item.action === "compact" ? "queue.editCompact" : "queue.edit"), sub: t("queue.editHelp") },
    );

  const startInlineEdit = (item: Entry) => {
    if (baseDisabled || busyItems.has(item.id) || item.id.startsWith("opt-compact:")) return;
    if (item.text.includes("\n") || item.text.length > 140) {
      openEditDialog(item);
      return;
    }
    setInlineEdit({ itemId: item.id, revision: item.revision, text: item.text });
  };

  const commitInlineEdit = async (item: Entry) => {
    if (!inlineEdit || inlineEdit.itemId !== item.id || busyItems.has(item.id)) return;
    const isCompact = item.action === "compact";
    const value = inlineEdit.text.trim();
    const hasAtts = (item.attachments?.length ?? 0) > 0;
    if ((!isCompact && !value && !hasAtts) || value === item.text) {
      setInlineEdit(null);
      return;
    }
    const mergedMentions = new Map<string, (typeof item.mentions)[number]>();
    if (!isCompact) {
      const known = [
        ...(files ?? []),
        ...item.mentions
          .filter((mention) => mention.kind === "file")
          .map((mention) => ({ path: mention.ref, name: mention.label, kind: "file" as const, size: null })),
      ];
      // Preserve non-file mentions (@agent, @worktree, /skill) that still appear in the edited text.
      const preservedNonFile = item.mentions.filter((m) => {
        if (m.kind === "file") return false;
        if (m.kind === "skill") return value.includes(`/${m.ref}`);
        const rawRef = unscopeHostId(m.ref);
        return (
          value.includes(`@${m.ref}`) ||
          value.includes(`@${rawRef}`) ||
          value.includes(`@${m.label}`) ||
          value.includes(m.label)
        );
      });
      for (const m of preservedNonFile) mergedMentions.set(`${m.kind}:${m.ref}`, m);
      for (const m of fileMentions(value, known)) mergedMentions.set(`${m.kind}:${m.ref}`, m);
    }
    const command: CommandOf<"agent.followUp.edit"> = {
      type: "agent.followUp.edit",
      commandId: newCommandId(),
      agentId: item.agentId,
      itemId: item.id,
      revision: inlineEdit.revision,
      text: value,
      mentions: [...mergedMentions.values()],
    };
    setItemBusy([item.id], true);
    let result: Awaited<ReturnType<typeof runCommand<"agent.followUp.edit">>>;
    try {
      result = await runCommand(api.host, "agent.followUp.edit", command, command.commandId);
    } finally {
      setItemBusy([item.id], false);
    }
    if (!result.error) {
      setInlineEdit(null);
      return;
    }
    if (result.receipt?.error?.code === "follow_up_changed") {
      await api.host.loadConversation(item.agentId);
      setInlineEdit(null);
      openEditDialog(item, value);
      return;
    }
    setProblem({
      message: result.error,
      unresolved: result.transportUnknown ? command : null,
    });
  };

  const withdraw = (item: Entry) => {
    if (baseDisabled || busyItems.has(item.id) || item.id.startsWith("opt-compact:")) return;
    triggerHaptic(api.platform, api.ui, "light");
    const isCompact = item.action === "compact";
    const savedText = item.text;
    const savedAttachments = item.attachments ?? [];
    void perform(
      { type: "agent.followUp.withdraw", commandId: newCommandId(), agentId, itemId: item.id },
      {
        itemIds: [item.id],
        onSuccess: () => {
          if (isCompact) {
            api.overlays.toast(t("composer.ctx.compactCancelled"), { kind: "info" });
            return;
          }
          api.overlays.toast(t("queue.withdrawn"), {
            action: {
              label: t("queue.putBack"),
              run: () => {
                api.ui.getState().set((s) => {
                  const cur = s.drafts[targetKey] ?? "";
                  const next = cur.trim() && savedText ? `${cur}\n${savedText}` : savedText || cur;
                  const existingMats = s.draftMaterials[targetKey] ?? [];
                  const restoredMats = savedAttachments.map((att) =>
                    att.kind === "image" || att.kind === "browser_capture"
                      ? {
                          id: `restored-${att.id}`,
                          kind: "image" as const,
                          name: att.name,
                          mime: att.mime,
                          size: att.size,
                          ...(att.width != null ? { width: att.width } : {}),
                          ...(att.height != null ? { height: att.height } : {}),
                          ...(att.sha256 ? { sha256: att.sha256 } : {}),
                          ...(att.lqip ? { lqip: att.lqip } : {}),
                          localUrl: att.lqip ?? "",
                          status: "ready" as const,
                          ref: att,
                        }
                      : {
                          id: `restored-${att.id}`,
                          kind: "file" as const,
                          name: att.name,
                          mime: att.mime,
                          size: att.size,
                          status: "ready" as const,
                          ref: att,
                        },
                  );
                  const existingIds = new Set(existingMats.map((m) => ("ref" in m && m.ref ? m.ref.id : m.id)));
                  const mergedMats = [...existingMats, ...restoredMats.filter((m) => !existingIds.has(m.ref.id))];
                  return {
                    drafts: { ...s.drafts, [targetKey]: next },
                    ...(restoredMats.length > 0
                      ? { draftMaterials: { ...s.draftMaterials, [targetKey]: mergedMats } }
                      : {}),
                  };
                });
              },
            },
          });
        },
      },
    );
  };

  const sendQueuedItemNow = async (item: Entry) => {
    const isCompact = item.action === "compact";
    const itemCanSendNow = isCompact ? !running && canContinue : canSendNow;
    if (baseDisabled || busyItems.has(item.id) || item.id.startsWith("opt-compact:") || !itemCanSendNow) return;
    triggerHaptic(api.platform, api.ui, "light");
    const commandId = newCommandId();
    const isNativeSteer = !isCompact && running && canSteer;
    const command: CommandOf<"agent.followUp.steer"> | CommandOf<"agent.followUp.continue"> =
      !isCompact && running
        ? {
            type: "agent.followUp.steer",
            commandId,
            agentId,
            itemId: item.id,
            revision: item.revision,
            ...(!canSteer ? { interruptIfUnsupported: true } : {}),
          }
        : {
            type: "agent.followUp.continue",
            commandId,
            agentId,
            itemId: item.id,
          };

    // Immediate optimistic lift-out animation + immediate optimistic user bubble in the thread (messages only).
    if (!prefersReducedMotion()) {
      setExitingRows((prev) => {
        const next = new Map(prev);
        next.set(item.id, item);
        return next;
      });
      scheduleTimer(() => {
        setExitingRows((prev) => {
          if (!prev.has(item.id)) return prev;
          const next = new Map(prev);
          next.delete(item.id);
          return next;
        });
      }, EXIT_ANIM_MS);
    }

    if (!isCompact) {
      onOptimisticSendStart?.({
        commandId,
        itemId: item.id,
        text: item.text,
        mentions: item.mentions,
        ...(item.attachments?.length ? { attachments: item.attachments } : {}),
        startedAt: Date.now(),
        steer: isNativeSteer,
      });
    }

    setItemBusy([item.id], true);
    try {
      const result =
        command.type === "agent.followUp.steer"
          ? await runCommand(api.host, "agent.followUp.steer", command, command.commandId)
          : await runCommand(api.host, "agent.followUp.continue", command, command.commandId);
      if (!result.error) {
        setProblem(null);
        if (isCompact) {
          api.overlays.toast(formatCompactToast(t, result.receipt?.result), { kind: "ok" });
        } else {
          onOptimisticSendAccepted?.(commandId, result.receipt?.result?.turnId ?? null);
        }
        return;
      }
      if (!isCompact) onOptimisticSendFailed?.(commandId);
      setExitingRows((prev) => {
        if (!prev.has(item.id)) return prev;
        const next = new Map(prev);
        next.delete(item.id);
        return next;
      });
      if (!prefersReducedMotion()) {
        setReturningIds((prev) => {
          const next = new Set(prev);
          next.add(item.id);
          return next;
        });
        scheduleTimer(() => {
          setReturningIds((prev) => {
            if (!prev.has(item.id)) return prev;
            const next = new Set(prev);
            next.delete(item.id);
            return next;
          });
        }, RETURN_ANIM_MS);
      }
      if (result.receipt?.error?.code === "follow_up_changed") {
        await api.host.loadConversation(agentId);
      }
      setProblem({
        message: result.error,
        unresolved: result.transportUnknown ? command : null,
      });
    } finally {
      setItemBusy([item.id], false);
    }
  };

  const enableSwipe = isTouchQueue || env.input.lastInput === "touch";
  const activeCount = items.length + (optimisticItem ? 1 : 0);

  return (
    <section
      className="queue-strip queue-dock"
      data-held={held ? "true" : undefined}
      data-running={running ? "true" : undefined}
      aria-label={t(held ? "queue.headerHeld" : "queue.headerRunning", { n: Math.max(activeCount, 1) })}
    >
      {displayRows.length > 0 || optimisticItem ? (
        <ul className="queue-list">
          {displayRows.map(({ item, exiting }, index) => {
            const isCompact = item.action === "compact";
            const isOptCompact = item.id.startsWith("opt-compact:");
            const isEditing = !exiting && !isOptCompact && inlineEdit?.itemId === item.id;
            const itemBusy = busyItems.has(item.id);
            const rowDisabled = baseDisabled || itemBusy || exiting || isOptCompact;
            const attCount = item.attachments?.length ?? 0;
            const isReturning = returningIds.has(item.id);
            const rowCanSendNow = isCompact ? !running && canContinue : canSendNow;
            const swipeRightActions: SwipeAction[] =
              enableSwipe && !isOptCompact
                ? [
                    ...(rowCanSendNow
                      ? [
                          {
                            id: "send",
                            label: t(isCompact ? "queue.compactNowTip" : "queue.sendNow"),
                            icon: "up" as const,
                            tone: "accent" as const,
                            onTrigger: () => void sendQueuedItemNow(item),
                          },
                        ]
                      : []),
                    {
                      id: "withdraw",
                      label: t("queue.withdraw"),
                      icon: "x" as const,
                      tone: "danger" as const,
                      onTrigger: () => withdraw(item),
                    },
                  ]
                : [];

            return (
              <li key={item.id} className={`qrow-slot${exiting ? " is-exiting" : ""}`}>
                <div className="qrow-slot-in">
                  <SwipeableRow
                    id={`qrow:${item.id}`}
                    compact
                    rightActions={swipeRightActions}
                    disabled={!enableSwipe || rowDisabled || isEditing}
                    onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
                  >
                    {/* biome-ignore lint/a11y/noStaticElementInteractions: HTML5 drag-drop reorder target for desktop */}
                    <div
                      className={`qrow${draggingId === item.id ? " dragging" : ""}${isEditing ? " is-editing" : ""}${isReturning ? " is-returning" : ""}${isOptCompact ? " is-optimistic" : ""}`}
                      data-action={isCompact ? "compact" : undefined}
                      data-optimistic={isOptCompact ? "true" : undefined}
                      data-drop={dropTarget?.id === item.id ? dropTarget.side : undefined}
                      data-busy={itemBusy ? "true" : undefined}
                      onDragOver={(event) => {
                        if (!rowDisabled && drag.current && drag.current !== item.id && !busyItems.has(drag.current)) {
                          event.preventDefault();
                          event.dataTransfer.dropEffect = "move";
                          const bounds = event.currentTarget.getBoundingClientRect();
                          const side = event.clientY < bounds.top + bounds.height / 2 ? "before" : "after";
                          setDropTarget((cur) =>
                            cur?.id === item.id && cur.side === side ? cur : { id: item.id, side },
                          );
                        }
                      }}
                      onDragLeave={(event) => {
                        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
                          return;
                        setDropTarget((cur) => (cur?.id === item.id ? null : cur));
                      }}
                      onDrop={(event) => {
                        if (!drag.current) return;
                        event.preventDefault();
                        const bounds = event.currentTarget.getBoundingClientRect();
                        move(
                          drag.current,
                          item.id,
                          event.clientY < bounds.top + bounds.height / 2 ? "before" : "after",
                        );
                        drag.current = null;
                        setDraggingId(null);
                        setDropTarget(null);
                      }}
                    >
                      {!isTouchQueue && items.length > 1 ? (
                        <span
                          className="q-grip"
                          aria-hidden="true"
                          draggable={!rowDisabled}
                          onDragStart={(event) => {
                            event.dataTransfer.setData("text/plain", item.id);
                            event.dataTransfer.effectAllowed = "move";
                            drag.current = item.id;
                            setDraggingId(item.id);
                          }}
                          onDragEnd={() => {
                            drag.current = null;
                            setDraggingId(null);
                            setDropTarget(null);
                          }}
                        >
                          <svg viewBox="0 0 10 14" width="10" height="14" fill="currentColor" aria-hidden="true">
                            <circle cx="3" cy="3" r="1.15" />
                            <circle cx="7" cy="3" r="1.15" />
                            <circle cx="3" cy="7" r="1.15" />
                            <circle cx="7" cy="7" r="1.15" />
                            <circle cx="3" cy="11" r="1.15" />
                            <circle cx="7" cy="11" r="1.15" />
                          </svg>
                        </span>
                      ) : null}
                      <span
                        className="q-lead"
                        aria-hidden="true"
                        data-tip={index === 0 ? t(held ? "queue.held" : "queue.subRunning") : undefined}
                      >
                        {index === 0 && held ? (
                          <Icon name="pause" cls="xs" />
                        ) : index === 0 && running ? (
                          <span ref={trackMotionVisibility} className="queue-dot is-live" />
                        ) : (
                          <span className="q-dot-quiet" />
                        )}
                      </span>
                      <div className="q-main">
                        {isEditing ? (
                          <div className="q-inline-wrap">
                            <input
                              ref={inlineInputRef}
                              type="text"
                              className="input q-inline-input"
                              value={inlineEdit.text}
                              disabled={itemBusy}
                              placeholder={isCompact ? t("composer.ctx.compactNotePlaceholder") : undefined}
                              aria-label={t(isCompact ? "queue.editCompact" : "queue.edit")}
                              onChange={(e) => setInlineEdit({ ...inlineEdit, text: e.target.value })}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  void commitInlineEdit(item);
                                } else if (e.key === "Escape" && !itemBusy) {
                                  e.preventDefault();
                                  setInlineEdit(null);
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="ibtn xs q-inline-save"
                              disabled={itemBusy || (!isCompact && !inlineEdit.text.trim() && attCount === 0)}
                              aria-busy={itemBusy || undefined}
                              aria-label={t("common.save")}
                              data-tip={t("common.save")}
                              onClick={() => void commitInlineEdit(item)}
                            >
                              {itemBusy ? <span className="spin" /> : <Icon name="check" cls="xs" />}
                            </button>
                            <button
                              type="button"
                              className="ibtn xs q-inline-cancel"
                              disabled={itemBusy}
                              aria-label={t("common.cancel")}
                              data-tip={t("common.cancel")}
                              onClick={() => setInlineEdit(null)}
                            >
                              <Icon name="x" cls="xs" />
                            </button>
                            {env.input.keyboardMode !== "virtual" ? (
                              <span className="q-inline-hint">{t("queue.editInlineHint")}</span>
                            ) : null}
                          </div>
                        ) : isCompact ? (
                          <>
                            <span className="q-compact-chip">
                              <Icon name="sparkles" cls="xs" />
                              <span>{t("composer.ctx.compact")}</span>
                            </span>
                            {item.text.trim() ? (
                              /* biome-ignore lint/a11y/noStaticElementInteractions: double-click shortcut; explicit edit button is adjacent */
                              <span
                                className={`q-text q-compact-note${rowDisabled ? "" : " is-editable"}`}
                                title={item.text}
                                onDoubleClick={() => startInlineEdit(item)}
                              >
                                {item.text}
                              </span>
                            ) : null}
                          </>
                        ) : (
                          <>
                            {/* biome-ignore lint/a11y/noStaticElementInteractions: double-click shortcut; explicit edit button is adjacent */}
                            <span
                              className={`q-text${rowDisabled ? "" : " is-editable"}`}
                              title={item.text}
                              onDoubleClick={() => startInlineEdit(item)}
                            >
                              {item.text ? (
                                <CompactInlineText text={item.text} />
                              ) : attCount > 0 ? (
                                item.attachments?.[0]?.name
                              ) : (
                                ""
                              )}
                            </span>
                            {attCount > 0 ? (
                              <span className="q-att-badge">
                                <Icon name="clip" cls="xs" />
                                <span className="num">{attCount}</span>
                              </span>
                            ) : null}
                          </>
                        )}
                      </div>
                      {!isEditing ? (
                        <div className="q-acts">
                          {isOptCompact ? (
                            <span className="q-sending-pill">
                              <span className="spin" />
                              {t("queue.sending")}
                            </span>
                          ) : (
                            <>
                              {rowCanSendNow ? (
                                <button
                                  type="button"
                                  className="ibtn xs q-send-btn"
                                  disabled={rowDisabled}
                                  aria-busy={itemBusy || undefined}
                                  aria-label={t(isCompact ? "queue.compactNowTip" : "queue.sendNow")}
                                  data-tip={isCompact ? t("queue.compactNowTip") : sendNowTip}
                                  onClick={() => void sendQueuedItemNow(item)}
                                >
                                  <Icon name="up" cls="xs" />
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="ibtn xs q-edit-btn"
                                disabled={rowDisabled}
                                aria-label={t(isCompact ? "queue.editCompact" : "queue.edit")}
                                data-tip={t(isCompact ? "queue.editCompact" : "queue.edit")}
                                onClick={() => startInlineEdit(item)}
                              >
                                <Icon name="edit" cls="xs" />
                              </button>
                              <button
                                type="button"
                                className="ibtn xs q-withdraw-btn"
                                disabled={rowDisabled}
                                aria-busy={itemBusy || undefined}
                                aria-label={t("queue.withdraw")}
                                data-tip={t("queue.withdraw")}
                                onClick={() => withdraw(item)}
                              >
                                {itemBusy ? <span className="spin" /> : <Icon name="x" cls="xs" />}
                              </button>
                            </>
                          )}
                        </div>
                      ) : null}
                    </div>
                  </SwipeableRow>
                </div>
              </li>
            );
          })}
          {optimisticItem ? (
            <li key={`opt:${optimisticItem.id}`} className="qrow-slot">
              <div className="qrow-slot-in">
                <div className="qrow is-optimistic" data-optimistic="true">
                  <span className="q-lead" aria-hidden="true">
                    <span className="q-dot-quiet" />
                  </span>
                  <div className="q-main">
                    <span className="q-text ell" title={optimisticItem.text}>
                      {optimisticItem.text ? (
                        <CompactInlineText text={optimisticItem.text} />
                      ) : (
                        (optimisticItem.attachments?.[0]?.name ?? "")
                      )}
                    </span>
                    {optimisticItem.attachments && optimisticItem.attachments.length > 0 ? (
                      <span className="q-att-badge">
                        <Icon name="clip" cls="xs" />
                        {optimisticItem.attachments.length}
                      </span>
                    ) : null}
                  </div>
                  <div className="q-acts">
                    <span className="q-sending-pill">
                      <span className="spin" />
                      {t("queue.sending")}
                    </span>
                  </div>
                </div>
              </div>
            </li>
          ) : null}
        </ul>
      ) : null}

      {problem ? (
        <div className="queue-status" role="status">
          <span>{problem.message}</span>
          {problem.unresolved ? (
            <button
              type="button"
              className="btn xs"
              disabled={recovering || !live}
              aria-busy={recovering || undefined}
              onClick={() => {
                if (problem.unresolved) void perform(problem.unresolved, { isRecovery: true });
              }}
            >
              {recovering ? <span className="spin" /> : null}
              {t("queue.checkReceipt")}
            </button>
          ) : null}
          <button type="button" className="ibtn xs" aria-label={t("common.close")} onClick={() => setProblem(null)}>
            <Icon name="x" cls="xs" />
          </button>
        </div>
      ) : null}
    </section>
  );
}

function EditFollowUp({
  item,
  seedText,
  workspaceId,
  close,
}: {
  item: Entry;
  seedText?: string | undefined;
  workspaceId: string;
  close: () => void;
}) {
  const api = useShell();
  const t = useT();
  const field = useId();
  const [text, setText] = useState(seedText ?? item.text);
  const [revision, setRevision] = useState(item.revision);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [unresolved, setUnresolved] = useState<CommandOf<"agent.followUp.edit"> | null>(null);
  const { files, live } = useWorkspaceFiles(workspaceId, true);
  const current = useConversationItem(item.agentId, item.id);
  const latest = current?.kind === "follow_up" ? current : item;
  const changed = latest.revision !== revision;
  const pending = latest.status === "pending";

  const hasAtts = (latest.attachments?.length ?? 0) > 0;
  const isCompact = latest.action === "compact";

  async function save() {
    const value = text.trim();
    if (busy || !live || (!unresolved && ((!isCompact && !value && !hasAtts) || changed || !pending))) return;
    const mergedMentions = new Map<string, (typeof item.mentions)[number]>();
    if (!isCompact) {
      const known = [
        ...(files ?? []),
        ...item.mentions
          .filter((mention) => mention.kind === "file")
          .map((mention) => ({ path: mention.ref, name: mention.label, kind: "file" as const, size: null })),
      ];
      const preservedNonFile = item.mentions.filter((m) => {
        if (m.kind === "file") return false;
        if (m.kind === "skill") return value.includes(`/${m.ref}`);
        const rawRef = unscopeHostId(m.ref);
        return (
          value.includes(`@${m.ref}`) ||
          value.includes(`@${rawRef}`) ||
          value.includes(`@${m.label}`) ||
          value.includes(m.label)
        );
      });
      for (const m of preservedNonFile) mergedMentions.set(`${m.kind}:${m.ref}`, m);
      for (const m of fileMentions(value, known)) mergedMentions.set(`${m.kind}:${m.ref}`, m);
    }
    const command = unresolved ?? {
      type: "agent.followUp.edit",
      commandId: newCommandId(),
      agentId: item.agentId,
      itemId: item.id,
      revision,
      text: value,
      mentions: [...mergedMentions.values()],
    };
    setBusy(true);
    const result = await runCommand(api.host, "agent.followUp.edit", command, command.commandId);
    setBusy(false);
    setUnresolved(result.transportUnknown ? command : null);
    if (result.error) {
      setError(result.error);
      if (result.receipt?.error?.code === "follow_up_changed") await api.host.loadConversation(item.agentId);
    } else close();
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="field">
        <label htmlFor={field}>{t("composer.input")}</label>
        <div id={field} className="q-edit-composer">
          <ComposerEditor
            value={text}
            tokens={item.mentions}
            placeholder={t("composer.input")}
            ariaLabel={t("composer.input")}
            disabled={busy || !!unresolved}
            autoFocus
            onChange={(nextText) => {
              setText(nextText);
              setError(null);
            }}
            onKeyDown={(ev) => {
              if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
                ev.preventDefault();
                void save();
                return true;
              }
              return false;
            }}
          />
        </div>
      </div>
      {!pending || changed ? (
        <div className="queue-status" role="status">
          <span>{t(pending ? "queue.changed" : "queue.gone")}</span>
          {pending && !unresolved ? (
            <button
              type="button"
              className="btn xs"
              onClick={() => {
                setRevision(latest.revision);
                setError(null);
              }}
            >
              {t("queue.keepEdit")}
            </button>
          ) : null}
        </div>
      ) : null}
      {pending && changed && !unresolved ? (
        <div className="turn-record">
          <h4>{t("queue.currentText")}</h4>
          <pre>{latest.text}</pre>
        </div>
      ) : null}
      {error ? (
        <div className="notice err" role="status">
          {error}
        </div>
      ) : null}
      <div className="dlg-f queue-edit-footer">
        <span className="sp" />
        <button type="button" className="btn ghost" onClick={close}>
          {t("common.cancel")}
        </button>
        <button
          type="submit"
          className="btn primary"
          disabled={!live || busy || (!unresolved && ((!isCompact && !text.trim() && !hasAtts) || changed || !pending))}
        >
          {t(unresolved ? "queue.checkReceipt" : "common.save")}
        </button>
      </div>
    </form>
  );
}
