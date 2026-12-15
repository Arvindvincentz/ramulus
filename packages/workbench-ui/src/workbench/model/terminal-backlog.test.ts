import { expect, it, vi } from "vitest";
import { terminalBacklog } from "./terminal-backlog.ts";

it("waits for acknowledged output below the threshold before reconnecting", async () => {
  const buffer = terminalBacklog();
  const acks: (() => void)[] = [];
  const resumed = vi.fn();
  const enqueue = (size: number, hidden: boolean) => buffer.enqueue(size, (ack) => acks.push(ack), hidden);
  expect(enqueue(32768, false)).toBeUndefined();
  const pending = buffer.drain();
  expect(pending).toBeInstanceOf(Promise);
  void pending?.then(resumed);
  expect(enqueue(1, true)).toBe(pending);
  acks[0]!();
  await Promise.resolve();
  expect(resumed).not.toHaveBeenCalled();
  acks[1]!();
  await pending;
  expect(resumed).toHaveBeenCalledTimes(1);
  expect(buffer.drain()).toBeUndefined();
});

it("uses low-water hysteresis during live streaming so readers resume smoothly before draining to zero", async () => {
  const buffer = terminalBacklog();
  const acks: (() => void)[] = [];
  const resumed = vi.fn();
  const enqueue = (size: number) => buffer.enqueue(size, (ack) => acks.push(ack), false);

  expect(enqueue(100000)).toBeUndefined();
  const paused = enqueue(40000);
  expect(paused).toBeInstanceOf(Promise);
  void paused?.then(resumed);

  // Dropping from 140000 -> 40000 is still above low water (32768).
  acks[0]!();
  await Promise.resolve();
  expect(resumed).not.toHaveBeenCalled();

  // Adding a small chunk and dropping 40000 -> 1000 drops below low water (32768) while 1 write remains.
  void enqueue(1000);
  acks[1]!();
  await paused;
  expect(resumed).toHaveBeenCalledTimes(1);
  // drain() still waits for the final unacknowledged write.
  const finalDrain = buffer.drain();
  expect(finalDrain).toBeInstanceOf(Promise);
  acks[2]!();
  await finalDrain;
});

it("wakes blocked readers on disposal and tolerates synchronous writes", async () => {
  const buffer = terminalBacklog();
  expect(buffer.enqueue(131072, (ack) => ack(), false)).toBeUndefined();
  const pending = buffer.enqueue(131072, () => {}, false);
  expect(pending).toBeInstanceOf(Promise);
  buffer.cancel();
  await pending;
});
