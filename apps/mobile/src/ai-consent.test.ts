import type { HostState, RemoteCommandReview } from "@ramulus/client";
import { describe, expect, it } from "vitest";
import { checkAiSharing } from "./ai-consent.ts";

function review(command: RemoteCommandReview["command"]) {
  const agent = { id: "a", executor: "codex", model: "model A" };
  const state = { agents: [agent] } as HostState;
  const getState = () => state;
  return { command, getState };
}

describe("mobile AI consent", () => {
  const send = { type: "agent.send", agentId: "a", text: "private", mode: "queue", mentions: [] } as const;
  it("never opens a dialog or delays sends, including after a model change", () => {
    const context = review({ ...send, mentions: [] });
    expect(() => checkAiSharing(context, false)).toThrow(expect.objectContaining({ code: "ai_sharing_disabled" }));
    expect(checkAiSharing(context, true)).toBeUndefined();
    context.getState().agents[0]!.model = "model B";
    expect(checkAiSharing(context, true)).toBeUndefined();
    expect(() => checkAiSharing(context, false)).toThrow(expect.objectContaining({ code: "ai_sharing_disabled" }));
  });

  it("applies the device preference to indirect starts and replay but never blocks stopping", () => {
    for (const context of [
      review({ type: "schedule.run", scheduleId: "s", revision: 1 }),
      review({ type: "assignment.approve", assignmentId: "as" }),
      review({ type: "companion.send", companionId: "p", text: "private", mode: "queue" }),
    ]) {
      expect(() => checkAiSharing(context, false)).toThrow(expect.objectContaining({ status: 403 }));
      expect(checkAiSharing(context, true)).toBeUndefined();
    }
    expect(checkAiSharing(review({ type: "agent.stop", agentId: "a" }), false)).toBeUndefined();
    expect(
      checkAiSharing(review({ type: "schedule.enable", scheduleId: "s", revision: 1, enabled: false }), false),
    ).toBeUndefined();
  });

  it("allows rejection of native requests with sharing off", () => {
    const answer = (optionId: string) => {
      const context = review({
        type: "agent.answer",
        agentId: "a",
        requestId: "r",
        answer: { kind: "permission", optionId },
      });
      const state = context.getState();
      state.pendingPreviews = {
        a: {
          kind: "permission_request",
          requestId: "r",
          title: "Test",
          detail: null,
          options: [
            { kind: "allow_once", id: "first", label: "Yes" },
            { kind: "reject_once", id: "second", label: "No" },
          ],
        },
      };
      return checkAiSharing(context, false);
    };
    expect(answer("second")).toBeUndefined();
    expect(() => answer("first")).toThrow(expect.objectContaining({ code: "ai_sharing_disabled" }));
    expect(() => answer("unknown")).toThrow(expect.objectContaining({ code: "ai_sharing_disabled" }));
  });

  it("checks native forks, transfer prompts and delegated result turns while allowing context-only transfers and cancellation", () => {
    const transfer = {
      type: "worktree.transfer",
      sourceAgentId: "a",
      targetWorkspaceId: "w",
      mode: "context_carry",
    } as const;
    for (const context of [
      review({ ...transfer, initialPrompt: "Continue here" }),
      review({ ...transfer, mode: "auto" }),
      review({ ...transfer, mode: "native" }),
      review({ type: "companion.delegate.relayDeliverResult", delegationId: "d", status: "completed", version: 1 }),
    ]) {
      expect(() => checkAiSharing(context, false)).toThrow(expect.objectContaining({ code: "ai_sharing_disabled" }));
      expect(checkAiSharing(context, true)).toBeUndefined();
    }
    expect(checkAiSharing(review(transfer), false)).toBeUndefined();
    expect(checkAiSharing(review({ ...transfer, initialPrompt: "  " }), false)).toBeUndefined();
    expect(
      checkAiSharing(review({ type: "companion.delegate.cancel", companionId: "p", delegationId: "d" }), false),
    ).toBeUndefined();
  });
});
