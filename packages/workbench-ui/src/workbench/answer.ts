import type { CommandInput } from "@ramulus/core";
import { type CommandOutcome, runCommand } from "../host.tsx";
import type { ShellApi } from "../shell/api.ts";
import { answerScope, flushOutbox, outboxStore } from "../state/outbox-store.ts";

export async function answerRequest(
  api: Pick<ShellApi, "host" | "platform" | "t" | "ui">,
  input: CommandInput<"agent.answer">,
  summaryLabel: string,
  commandId?: string,
): Promise<CommandOutcome> {
  const { host, platform, t, ui } = api;
  if (!platform.desktop?.windows) return runCommand(host, "agent.answer", input, commandId);
  const { agentId, requestId } = input;
  const scopeKey = answerScope(host, agentId);
  const queue = outboxStore.getState();
  const pending = queue.listAnswersForAgent(agentId).find((item) => item.requestId === requestId);
  if (!scopeKey || ui.getState().transferring || pending?.status === "sending" || pending?.receiptOnly) {
    return { receipt: null, error: t(pending ? "turn.unknownBadge" : "window.recovery"), transportUnknown: false };
  }
  const item = queue.enqueueAnswer({
    ...input,
    id: commandId,
    scopeKey,
    summaryLabel,
    receiptOnly: true,
    sending: true,
  });
  try {
    flushOutbox();
  } catch {
    queue.removeAnswer(agentId, item.id);
    if (pending) queue.enqueueAnswer(pending);
    return { receipt: null, error: t("window.unsaved"), transportUnknown: false };
  }
  const result = await runCommand(host, "agent.answer", input, item.id);
  if (!result.receipt || result.receipt.error?.code === "outcome_unknown") {
    queue.markAnswerQueued(agentId, item.id);
  } else {
    queue.removeAnswer(agentId, item.id);
  }
  return result;
}
