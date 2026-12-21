import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentEvent, RequestAnswer } from "./agent-protocol.ts";
import { AgentPendingPreview, projectAgentPendingPreview } from "./events.ts";
import { Item, type ItemOf, projectQuestionAnswer } from "./items.ts";

describe("native question compatibility", () => {
  it("snapshots only offered fields and keeps secret values out of the answer history", () => {
    const field = { id: "key", prompt: "Key?", header: null, options: [], multiSelect: false, allowOther: true };
    const item = {
      kind: "question",
      id: "i1",
      agentId: "a1",
      turnId: "t1",
      requestId: "q1",
      order: 1,
      createdAt: 1,
      status: "pending",
      answers: null,
      replyPending: true,
      questions: [{ ...field, fieldKind: "secret" }, field, { ...field, id: "label" }, { ...field, id: "extra" }],
    } satisfies ItemOf<"question">;
    const answers = { key: ["private"], label: ["Preview"], extra: [], unknown: ["discard"] };
    const history = projectQuestionAnswer(item, answers);
    answers.label.push("Later edit");
    expect(history.answers).toEqual({ key: ["••••••"], label: ["Preview"], extra: [] });
    expect(history.replyPending).toBeUndefined();
    expect(answers.key).toEqual(["private"]);
    expect(projectQuestionAnswer(item, {})).toMatchObject({ status: "answered", answers: {} });
    expect(projectQuestionAnswer(item, null)).toMatchObject({ status: "cancelled", skipped: true, answers: null });
  });

  it("keeps skips distinct from empty form submissions across the wire", () => {
    const legacy = z.object({ kind: z.literal("question"), answers: z.record(z.string(), z.array(z.string())) });
    const skip = { kind: "question", answers: null };
    const empty = { kind: "question", answers: {} };
    const partial = { kind: "question", answers: { scope: [], label: ["Robin"] } };
    for (const answer of [skip, empty, partial]) expect(RequestAnswer.parse(answer)).toEqual(answer);
    expect(legacy.safeParse(skip).success).toBe(false);
    expect(legacy.parse(empty)).toEqual(empty);
    expect(RequestAnswer.safeParse({ kind: "question" }).success).toBe(false);
    expect(RequestAnswer.safeParse({ kind: "permission", answers: null }).success).toBe(false);
  });

  it("advertises skipping on blocking previews only when supported, and preserves old items", () => {
    const base = {
      requestId: "req-1",
      questions: [
        { id: "color", prompt: "Pick a color", header: null, options: [], multiSelect: false, allowOther: true },
      ],
    };
    const item = {
      ...base,
      kind: "question",
      id: "item-1",
      agentId: "agent-1",
      turnId: "turn-1",
      order: 1,
      createdAt: 1,
      status: "pending",
      answers: null,
    };
    expect(projectAgentPendingPreview(Item.parse(item))).toEqual({ ...base, kind: "question" });
    for (const skipPolicy of ["request", "individual"]) {
      const event = { ...base, type: "question.requested", skipPolicy };
      expect(AgentEvent.parse(event)).toEqual(event);
      const preview = projectAgentPendingPreview(Item.parse({ ...item, skipPolicy }));
      expect(AgentPendingPreview.parse(preview)).toEqual({ ...base, kind: "question", skipPolicy });
      for (const mode of ["message", "non_blocking"]) {
        expect(projectAgentPendingPreview(Item.parse({ ...item, mode, skipPolicy }))).toBeNull();
      }
      const skipped = { ...item, skipPolicy, status: "cancelled", skipped: true };
      expect(Item.parse(skipped)).toMatchObject(skipped);
      expect(projectAgentPendingPreview(Item.parse(skipped))).toBeNull();
    }
  });
});
