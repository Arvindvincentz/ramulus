import { HostRequestError, type RemoteCommandReview } from "@ramulus/client";
import type { CommandType } from "@ramulus/core";
import { resolveSavedLocale, translateLoaded } from "@ramulus/i18n/runtime";

// A remote Host may use an external model even if its connection to this device is end-to-end encrypted.
// Include indirect starts (automation, delegation and retries). Never block stopping or disabling a run.
const launches = new Set<CommandType>([
  "agent.create",
  "agent.send",
  "agent.delegate",
  "agent.ask",
  "agent.reply",
  "agent.handoff",
  "agent.fork",
  "agent.compact",
  "agent.review",
  "agent.followUp.edit",
  "agent.followUp.continue",
  "agent.followUp.steer",
  "assignment.apply",
  "assignment.approve",
  "assignment.retry",
  "autoResume.triggerNow",
  "schedule.create",
  "schedule.update",
  "schedule.run",
  "workRun.resume",
  "workRun.release",
  "companion.send",
  "companion.resume",
  "companion.turn.retry",
  "companion.choice.answer",
  "companion.worker.start",
  "companion.worker.send",
  "companion.delegate.start",
  "companion.delegate.reply",
  "companion.delegate.relayAccept",
  // Returning a delegated result can enqueue another turn on the originating Host.
  "companion.delegate.relayDeliverResult",
  "companion.trigger.test",
  "companion.memory.organize",
  "spec.reviseWithAgent",
  "spec.task.dispatch",
]);

function requiresReview({ command, getState }: RemoteCommandReview) {
  switch (command.type) {
    case "worktree.transfer":
      // The Host forks the session and can dispatch an initial message inside this one command.
      return command.mode !== "context_carry" || Boolean(command.initialPrompt?.trim());
    case "agent.answer": {
      if (command.answer.kind === "question") return true;
      const state = getState();
      const { agentId, requestId, answer } = command;
      const preview = state.pendingPreviews?.[agentId];
      const request =
        preview?.requestId === requestId
          ? preview
          : state.conversations[agentId]?.items.find(
              (item) => item.kind === "permission_request" && item.requestId === requestId,
            );
      // Native option IDs are opaque. Only a known rejection can skip the sharing decision.
      return (
        request?.kind !== "permission_request" ||
        !request.options.some((option) => option.id === answer.optionId && option.kind.startsWith("reject_"))
      );
    }
    case "agent.report":
      return command.status === "done";
    case "agent.goal":
      return (
        command.action.kind === "set" ||
        command.action.kind === "resume" ||
        (command.action.kind === "budget" && command.action.resume)
      );
    case "agent.followUp.pause":
      return !command.paused;
    case "agent.setAutoResume":
      return command.mode !== "disabled";
    case "schedule.enable":
    case "companion.trigger.enable":
      return command.enabled;
    case "schedule.setExecution":
      return command.allowed;
    case "companion.permission.answer":
      return command.decision !== "deny";
    case "companion.trigger.upsert":
      return command.trigger.enabled;
    case "companion.webhook.rotatePublicHook":
      return command.enable === true;
    default:
      return launches.has(command.type);
  }
}

/** No dialogs or deferred decisions on the send path, including offline replay. */
export function checkAiSharing(context: RemoteCommandReview, allowed: boolean) {
  if (!allowed && requiresReview(context)) {
    throw new HostRequestError(
      403,
      "ai_sharing_disabled",
      translateLoaded(resolveSavedLocale(), "mobile.aiConsent.disabled"),
    );
  }
}
