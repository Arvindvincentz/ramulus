import type { AttachmentRef, Item, Turn, TurnInput } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { formatInterruptedPriorTurnsEnvelope, selectPriorInterruptedTurns } from "./interrupted-carry.ts";

function makeAtt(id: string, name: string, sha256 = id.padEnd(64, "a").slice(0, 64)): AttachmentRef {
  return {
    id,
    kind: "image",
    name,
    mime: "image/png",
    size: 1024,
    sha256,
    width: 687,
    height: 118,
  };
}

function makeTurn(index: number, patch: Partial<Turn> = {}): Turn {
  return {
    id: `t-${index}`,
    agentId: "a-1",
    index,
    status: "interrupted",
    startedAt: index * 1000,
    endedAt: index * 1000 + 500,
    message: "Stopped",
    executor: "agy",
    model: null,
    interruptionKind: "user_stop",
    nativeDispatched: false,
    ...patch,
  };
}

function makeUserMsg(
  turnId: string,
  text: string,
  attachments?: AttachmentRef[],
  mentions: Item["kind"] extends never ? never : Array<{ kind: "file"; label: string; ref: string }> = [],
): Item {
  return {
    id: `i-u-${turnId}`,
    agentId: "a-1",
    turnId,
    order: 0,
    createdAt: 1000,
    kind: "user_message",
    text,
    mentions,
    ...(attachments?.length ? { attachments } : {}),
  };
}

function prior(turns: Turn[]) {
  return (before: number, limit: number) =>
    turns
      .filter((t) => t.index < before)
      .reverse()
      .slice(0, limit);
}

describe("selectPriorInterruptedTurns & formatInterruptedPriorTurnsEnvelope", () => {
  it("follows empty failures across pages and stops at an already carried boundary", () => {
    const reads: number[] = [];
    const read = prior(
      Array.from({ length: 24 }, (_, i) => makeTurn(i + 1, { status: "failed", nativeDispatched: false })),
    );
    const plan = selectPriorInterruptedTurns({
      turnsBefore: (before, limit) => {
        reads.push(limit);
        return read(before, limit);
      },
      itemsForTurn: (id) => (["t-12", "t-13", "t-14"].includes(id) ? [makeUserMsg(id, id)] : []),
      currentTurn: makeTurn(25, { status: "running" }),
      currentInput: { text: "now", mentions: [] },
      executor: "agy",
      carriedBoundaryTurnId: "t-13",
    });
    expect(reads).toEqual([1, 8, 8]);
    expect(plan.entries.map((e) => e.text)).toEqual(["t-14"]);
  });

  it.each(["cancelled", "interrupted", "steered", "legacy"] as const)(
    "does not automatically include a %s Live request in the next turn",
    (kind) => {
      const image = makeAtt("frame", "preview.png");
      const user = makeUserMsg("t-2", "Share this chart", [image]);
      if (user.kind !== "user_message") throw new Error("Missing user message");
      const live: Item[] = [{ ...user, computerLiveInput: true }];
      if (kind === "steered") live.unshift(makeUserMsg("t-2", "Ordinary kickoff"));
      if (kind === "legacy") {
        live[0] = user;
        live.push({
          kind: "error",
          id: "error-2",
          agentId: "a-1",
          turnId: "t-2",
          createdAt: 2000,
          order: 1,
          code: "live_input_cancelled",
          message: "Stopped",
          retryable: false,
        });
      }
      const stopped = kind === "interrupted" || kind === "steered";
      const plan = selectPriorInterruptedTurns({
        turnsBefore: prior([
          makeTurn(1),
          makeTurn(2, { status: stopped ? "interrupted" : "failed", nativeDispatched: stopped }),
          makeTurn(3),
        ]),
        itemsForTurn: (id) => (id === "t-2" ? live : [makeUserMsg(id, "An even older interrupted task")]),
        currentTurn: makeTurn(4, { status: "running", endedAt: null }),
        currentInput: { text: "What is next?", mentions: [] },
        executor: "agy",
      });
      expect(plan.entries.map((e) => e.turn.id)).toEqual(["t-3"]);
      expect(plan.attachmentsToCarry).toEqual([]);
    },
  );

  it("carries an interrupted undelivered turn's text and image into the next turn", () => {
    const img = makeAtt("att-1", "image.png");
    const t1 = makeTurn(1, { status: "interrupted", nativeDispatched: false });
    const t2 = makeTurn(2, { status: "running", endedAt: null, message: null, nativeDispatched: undefined });
    const itemsByTurn: Record<string, Item[]> = {
      "t-1": [makeUserMsg("t-1", "我觉得这东西就不要显示了", [img])],
    };
    const currentInput: TurnInput = { text: "这个是手机h5看到的", mentions: [] };

    const plan = selectPriorInterruptedTurns({
      turnsBefore: prior([t1, t2]),
      itemsForTurn: (id) => itemsByTurn[id] ?? [],
      currentTurn: t2,
      currentInput,
      executor: "agy",
    });

    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0]?.reason).toBe("before_delivery");
    expect(plan.entries[0]?.text).toBe("我觉得这东西就不要显示了");
    expect(plan.attachmentsToCarry).toEqual([img]);

    const envelope = formatInterruptedPriorTurnsEnvelope(plan.entries, new Set([img.id]), currentInput.text);
    expect(envelope).toContain("<interrupted_prior_turns>");
    expect(envelope).toContain("[Turn 1 — interrupted before delivery]");
    expect(envelope).toContain("我觉得这东西就不要显示了");
    expect(envelope).toContain("image.png (id: att-1)");
    expect(envelope).toContain("Treat the latest user message below as authoritative");
    expect(envelope.endsWith("这个是手机h5看到的")).toBe(true);
  });

  it("carries a dispatched zero-output interrupted turn when it had attachments, or when follow-up is attachment-only", () => {
    const img1 = makeAtt("att-1", "shot1.png");
    const img2 = makeAtt("att-2", "shot2.png");

    // Case A: Dispatched 0-output turn with image -> follow-up text
    const t1 = makeTurn(1, { status: "interrupted", nativeDispatched: true, message: null });
    const t2 = makeTurn(2, { status: "running", endedAt: null, message: null });
    const planWithImg = selectPriorInterruptedTurns({
      turnsBefore: prior([t1, t2]),
      itemsForTurn: (id) => (id === "t-1" ? [makeUserMsg("t-1", "去掉这个横幅", [img1])] : []),
      currentTurn: t2,
      currentInput: { text: "手机端的", mentions: [] },
      executor: "agy",
    });
    expect(planWithImg.entries).toHaveLength(1);
    expect(planWithImg.entries[0]?.reason).toBe("before_response");
    expect(planWithImg.attachmentsToCarry).toEqual([img1]);

    // Case B: Dispatched 0-output text-only turn -> follow-up is image-only (empty text)
    const planImgOnlyFollowUp = selectPriorInterruptedTurns({
      turnsBefore: prior([t1, t2]),
      itemsForTurn: (id) => (id === "t-1" ? [makeUserMsg("t-1", "我觉得这东西就不要显示了")] : []),
      currentTurn: t2,
      currentInput: { text: "", mentions: [], attachments: [img2] },
      executor: "agy",
    });
    expect(planImgOnlyFollowUp.entries).toHaveLength(1);
    expect(planImgOnlyFollowUp.entries[0]?.text).toBe("我觉得这东西就不要显示了");
    const formatted = formatInterruptedPriorTurnsEnvelope(planImgOnlyFollowUp.entries, new Set([img2.id]), "");
    expect(formatted).toContain("我觉得这东西就不要显示了");
    expect(formatted).toContain("no additional text");

    // Case C: Dispatched 0-output text-only turn -> follow-up has non-empty text (should NOT inject noise)
    const planTextToText = selectPriorInterruptedTurns({
      turnsBefore: prior([t1, t2]),
      itemsForTurn: (id) => (id === "t-1" ? [makeUserMsg("t-1", "initial slow task")] : []),
      currentTurn: t2,
      currentInput: { text: "queued second", mentions: [] },
      executor: "agy",
    });
    expect(planTextToText.entries).toHaveLength(0);
    expect(planTextToText.attachmentsToCarry).toEqual([]);
  });

  it("stops walking at completed turns, turns with native output, session reset notes, or poison failures", () => {
    const img = makeAtt("att-old", "old.png");
    const t1 = makeTurn(1, { status: "interrupted", nativeDispatched: false });
    const t2WithOutput = makeTurn(2, { status: "interrupted", nativeDispatched: true });
    const t3 = makeTurn(3, { status: "running", endedAt: null });

    const withOutputPlan = selectPriorInterruptedTurns({
      turnsBefore: prior([t1, t2WithOutput, t3]),
      itemsForTurn: (id) =>
        id === "t-1"
          ? [makeUserMsg("t-1", "older", [img])]
          : id === "t-2"
            ? [
                makeUserMsg("t-2", "worked on it", [img]),
                {
                  id: "i-a-2",
                  agentId: "a-1",
                  turnId: "t-2",
                  order: 1,
                  createdAt: 2000,
                  kind: "agent_message",
                  text: "Started inspecting...",
                  streaming: false,
                },
              ]
            : [],
      currentTurn: t3,
      currentInput: { text: "follow up", mentions: [] },
      executor: "agy",
    });
    expect(withOutputPlan.entries).toHaveLength(0);

    // Session reset note blocks carry-forward across /clear
    const resetPlan = selectPriorInterruptedTurns({
      turnsBefore: prior([t1, makeTurn(2, { status: "running", endedAt: null })]),
      itemsForTurn: (id) =>
        id === "t-1"
          ? [
              makeUserMsg("t-1", "before clear", [img]),
              {
                id: "i-note-1",
                agentId: "a-1",
                turnId: "t-1",
                order: 1,
                createdAt: 1500,
                kind: "note",
                text: "Native session reset; the next message will start a fresh native session",
              },
            ]
          : [],
      currentTurn: makeTurn(2, { status: "running", endedAt: null }),
      currentInput: { text: "fresh start", mentions: [] },
      executor: "agy",
    });
    expect(resetPlan.entries).toHaveLength(0);

    // Poison failure (invalid_request) does not re-attach broken payload
    const poisonTurn = makeTurn(1, { status: "failed", nativeDispatched: false, message: "Bad image" });
    const poisonPlan = selectPriorInterruptedTurns({
      turnsBefore: prior([poisonTurn, makeTurn(2, { status: "running", endedAt: null })]),
      itemsForTurn: (id) =>
        id === "t-1"
          ? [
              makeUserMsg("t-1", "check image", [img]),
              {
                id: "i-err-1",
                agentId: "a-1",
                turnId: "t-1",
                order: 1,
                createdAt: 1500,
                kind: "error",
                code: "invalid_request",
                message: "Bad image",
                retryable: false,
              },
            ]
          : [],
      currentTurn: makeTurn(2, { status: "running", endedAt: null }),
      currentInput: { text: "try without image", mentions: [] },
      executor: "agy",
    });
    expect(poisonPlan.entries).toHaveLength(0);
  });

  it("deduplicates exact retries and attachments sharing sha256, and preserves chronological order across multiple turns", () => {
    const sharedSha = "b".repeat(64);
    const att1 = makeAtt("att-1", "screen.png", sharedSha);
    const att1Dup = makeAtt("att-2", "screen-copy.png", sharedSha);
    const att3 = makeAtt("att-3", "extra.png", "c".repeat(64));

    const t1 = makeTurn(1, { status: "interrupted", nativeDispatched: false });
    const t2 = makeTurn(2, { status: "failed", nativeDispatched: false, message: "Network offline" });
    const t3 = makeTurn(3, { status: "running", endedAt: null });

    const plan = selectPriorInterruptedTurns({
      turnsBefore: prior([t1, t2, t3]),
      itemsForTurn: (id) =>
        id === "t-1"
          ? [makeUserMsg("t-1", "first context", [att1])]
          : id === "t-2"
            ? [
                makeUserMsg("t-2", "second context", [att1Dup, att3]),
                {
                  id: "i-err-2",
                  agentId: "a-1",
                  turnId: "t-2",
                  order: 1,
                  createdAt: 2200,
                  kind: "error",
                  code: "network_error",
                  message: "Network offline",
                  retryable: true,
                },
              ]
            : [],
      currentTurn: t3,
      currentInput: { text: "now go ahead", mentions: [], attachments: [att1Dup] },
      executor: "agy",
    });

    expect(plan.entries.map((e) => e.turn.index)).toEqual([1, 2]);
    // att1 shares sha256 with currentInput's att1Dup -> only att3 is added
    expect(plan.attachmentsToCarry.map((a) => a.id)).toEqual(["att-3"]);

    // Exact duplicate retry omits the prior turn altogether
    const dupPlan = selectPriorInterruptedTurns({
      turnsBefore: prior([t1, makeTurn(2, { status: "running", endedAt: null })]),
      itemsForTurn: (id) => (id === "t-1" ? [makeUserMsg("t-1", "first context", [att1])] : []),
      currentTurn: makeTurn(2, { status: "running", endedAt: null }),
      currentInput: { text: "first context", mentions: [], attachments: [att1Dup] },
      executor: "agy",
    });
    expect(dupPlan.entries).toHaveLength(0);
    expect(dupPlan.attachmentsToCarry).toEqual([]);
  });
});
