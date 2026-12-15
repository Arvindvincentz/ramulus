import { describe, expect, it } from "vitest";
import { flushRelayedAgentAck, JsonLineItemAckFloor, RelayedAgentAckCursor } from "./agent-relay-cursor.ts";

describe("RelayedAgentAckCursor & JsonLineItemAckFloor", () => {
  it("holds lines back to an open streamed item's start until closed, then releases after durable commit", async () => {
    const floor = new JsonLineItemAckFloor();
    const cursor = new RelayedAgentAckCursor();
    const sent: Array<{
      seq: number;
      keepFrom: number | null;
      held?: boolean;
      forced?: boolean;
      cutKeys?: readonly string[];
    }> = [];

    // seq 1: closed item (message)
    floor.observe(1, JSON.stringify({ type: "item_start", itemId: "m1" }));
    floor.observe(2, JSON.stringify({ type: "item_end", itemId: "m1" }));
    // seq 3-4: open tool call not yet finished
    floor.observe(3, JSON.stringify({ type: "tool_start", toolUseId: "tool-1" }));
    floor.observe(4, JSON.stringify({ type: "tool_delta", toolUseId: "tool-1", chunk: "part1" }));

    const p1 = await flushRelayedAgentAck(cursor, 4, {
      ackFloor: floor,
      durable: async () => true,
      ack: async (seq, keepFrom, flags) => {
        sent.push({ seq, keepFrom, ...flags });
      },
    });
    expect(p1).toEqual({ target: 4, keepFrom: 3, held: true, force: false, cutKeys: [] });
    expect(cursor.acked).toBe(4);
    expect(cursor.keepFrom).toBe(3);
    expect(cursor.releasedThrough).toBe(2);

    // Durable failure must NOT advance release floor or send ACK.
    const pFail = await flushRelayedAgentAck(cursor, 5, {
      ackFloor: floor,
      durable: async () => false,
      ack: async () => {
        throw new Error("should not be called when durable() returns false");
      },
    });
    expect(pFail).toBeNull();
    expect(cursor.acked).toBe(4);

    // Closing tool-1 at seq 5 allows full release through 5.
    floor.observe(5, JSON.stringify({ type: "tool_result", toolUseId: "tool-1" }));
    const p2 = await flushRelayedAgentAck(cursor, 5, {
      ackFloor: floor,
      durable: async () => true,
      ack: async (seq, keepFrom, flags) => {
        sent.push({ seq, keepFrom, ...flags });
      },
    });
    expect(p2).toEqual({ target: 5, keepFrom: null, held: false, force: false, cutKeys: [] });
    expect(cursor.releasedThrough).toBe(5);
    expect(cursor.keepFrom).toBeNull();
    expect(sent).toHaveLength(2);
  });

  it("handles backpressure forced cuts by reporting open cutKeys and releasing floor", async () => {
    const floor = new JsonLineItemAckFloor();
    const cursor = new RelayedAgentAckCursor();
    floor.observe(10, JSON.stringify({ type: "tool_start", toolUseId: "huge-tool" }));
    floor.observe(11, JSON.stringify({ type: "tool_delta", toolUseId: "huge-tool" }));

    cursor.ask(11);
    expect(cursor.forced).toBe(true);

    const plan = await flushRelayedAgentAck(cursor, 11, {
      ackFloor: floor,
      durable: async (force) => force,
      ack: async () => {},
    });
    expect(plan).toEqual({ target: 11, keepFrom: null, held: false, force: true, cutKeys: ["huge-tool"] });
    expect(cursor.releasedThrough).toBe(11);
    expect(cursor.forced).toBe(false);
    expect(floor.openCount()).toBe(0);
  });
});
