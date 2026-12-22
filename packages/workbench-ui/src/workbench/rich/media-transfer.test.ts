import { HostRequestError } from "@ramulus/client";
import { expect, it, vi } from "vitest";
import { MediaTransfer } from "./media-transfer.ts";

it("aborts only the unfinished chunk and resumes at the last validated offset", async () => {
  const notify = vi.fn();
  const transfer = new MediaTransfer(notify);
  const readChunk = vi.fn(async (offset: number, signal: AbortSignal) => {
    if (offset === 2 && readChunk.mock.calls.length === 2) {
      await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    }
    return new Uint8Array([offset, offset + 1]);
  });
  const reader = transfer.stream({ size: 4, body: new ReadableStream(), readChunk }).getReader();
  expect(readChunk).not.toHaveBeenCalled();
  expect((await reader.read()).value).toEqual(new Uint8Array([0, 1]));
  const pending = reader.read();
  await vi.waitFor(() => expect(readChunk).toHaveBeenCalledTimes(2));
  transfer.pause();
  expect(notify).toHaveBeenLastCalledWith({ state: "paused", received: 2, size: 4 });
  expect(readChunk.mock.calls[1]![1].aborted).toBe(true);
  transfer.resume();
  expect((await pending).value).toEqual(new Uint8Array([2, 3]));
  expect((await reader.read()).done).toBe(true);
  expect(readChunk.mock.calls.map(([offset]) => offset)).toEqual([0, 2, 2]);
  expect(notify).toHaveBeenLastCalledWith({ state: "saving", received: 4, size: 4 });
});

it("stops retries and waits for a user decision after an interruption", async () => {
  vi.useFakeTimers();
  try {
    const notify = vi.fn();
    const transfer = new MediaTransfer(notify);
    const readChunk = vi.fn().mockRejectedValue(new TypeError("offline"));
    const reader = transfer.stream({ size: 1, body: new ReadableStream(), readChunk }).getReader();
    const pending = reader.read();
    await vi.advanceTimersByTimeAsync(5000);
    expect(readChunk).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenLastCalledWith({ state: "interrupted", received: 0, size: 1 });
    transfer.cancel();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    vi.useRealTimers();
  }
});

it("never appends a different revision or retries a denied read", async () => {
  const transfer = new MediaTransfer(vi.fn());
  const readChunk = vi.fn().mockRejectedValue(new HostRequestError(409, "file_changed", "changed"));
  const reader = transfer.stream({ size: 1, body: new ReadableStream(), readChunk }).getReader();
  await expect(reader.read()).rejects.toMatchObject({ code: "file_changed" });
  expect(readChunk).toHaveBeenCalledOnce();
});
