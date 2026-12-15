import { TERMINAL_INPUT_MAX_LENGTH } from "@ramulus/core";

interface Write {
  data: string;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface Queue {
  pending: Write[];
  length: number;
  draining: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface TerminalInputQueueOptions {
  /** Keystroke coalescing delay in ms (0 = immediate microtask on local Host; ~16ms on remote Hosts). */
  coalesceMs?: number | (() => number);
}

function isTransientTerminalError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (error instanceof DOMException && error.name === "TimeoutError") return true;
  if (error && typeof error === "object" && "status" in error && typeof error.status === "number") {
    return error.status >= 502 && error.status <= 504;
  }
  if (error instanceof Error) {
    const msg = error.message;
    if (
      msg === "Relay path unavailable" ||
      msg === "Relay channel closed" ||
      msg === "Relay channel disconnected" ||
      msg === "Relay channel cancelled" ||
      msg === "Relay HTTP channel timed out" ||
      msg.startsWith("Relay HTTP channel closed") ||
      msg === "Relay output buffer full" ||
      msg === "Relay input buffer full" ||
      msg === "Relay device disconnected"
    ) {
      return true;
    }
    if ("cause" in error && error.cause && error.cause !== error) {
      return isTransientTerminalError(error.cause);
    }
  }
  return false;
}

function shouldFlushImmediately(data: string): boolean {
  // Interactive control & navigation keys flush at 0ms even under weak-network coalescing
  // so Enter, Ctrl+C, Esc, Tab, and Backspace never feel sluggish on high-RTT links.
  return (
    data.length <= 4 &&
    (data.includes("\r") ||
      data.includes("\n") ||
      data.includes("\x03") ||
      data.includes("\x04") ||
      data.includes("\x1b") ||
      data.includes("\t") ||
      data.includes("\x7f"))
  );
}

/**
 * A single HTTP write at a time per terminal. An uncertain batch is never replayed.
 * Supports optional remote keystroke coalescing (with 0ms fast-flush for control keys) and
 * isolates transient batch failures so subsequent queued keystrokes can continue draining.
 */
export function createTerminalInputQueue(
  send: (id: string, data: string) => Promise<void>,
  options?: TerminalInputQueueOptions,
) {
  const queues = new Map<string, Queue>();
  const resolveCoalesceMs = () => {
    const raw = typeof options?.coalesceMs === "function" ? options.coalesceMs() : (options?.coalesceMs ?? 0);
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  };

  function scheduleDrain(id: string, queue: Queue, urgent = false) {
    if (queue.draining) return;
    if (urgent && queue.timer !== null) {
      clearTimeout(queue.timer);
      queue.timer = null;
    }
    if (queue.timer !== null) return;
    const delay = urgent ? 0 : resolveCoalesceMs();
    if (delay > 0) {
      queue.timer = setTimeout(() => {
        queue.timer = null;
        void drain(id, queue);
      }, delay);
    } else {
      queue.draining = true;
      queueMicrotask(() => void drain(id, queue));
    }
  }

  async function drain(id: string, queue: Queue) {
    queue.draining = true;
    try {
      while (queue.pending.length) {
        const batch: Write[] = [];
        let data = "";
        for (const write of queue.pending) {
          if (data.length + write.data.length > TERMINAL_INPUT_MAX_LENGTH) break;
          batch.push(write);
          data += write.data;
        }
        queue.pending.splice(0, batch.length);
        queue.length -= data.length;
        try {
          await send(id, data);
          for (const write of batch) write.resolve();
        } catch (error) {
          if (isTransientTerminalError(error)) {
            // Transient transport blip: reject only the failed batch and allow remaining queued writes to drain.
            for (const write of batch) write.reject(error);
            continue;
          }
          // Fatal rejection (e.g. 401 unauthorized / 404 closed terminal): reject batch + remaining backlog.
          for (const write of [...batch, ...queue.pending]) write.reject(error);
          queue.pending.length = 0;
          queue.length = 0;
          break;
        }
      }
    } finally {
      queue.draining = false;
      if (queue.pending.length > 0) {
        scheduleDrain(id, queue);
      } else if (queue.timer === null && queues.get(id) === queue) {
        queues.delete(id);
      }
    }
  }

  return (id: string, data: string): Promise<void> => {
    if (!data) return Promise.resolve();
    if (data.length > TERMINAL_INPUT_MAX_LENGTH) return Promise.reject(new Error("Terminal input is too large"));
    let queue = queues.get(id);
    if (!queue) {
      const next: Queue = { pending: [], length: 0, draining: false, timer: null };
      queues.set(id, next);
      queue = next;
    }
    const current = queue;
    if (current.length + data.length > 4 * TERMINAL_INPUT_MAX_LENGTH) {
      return Promise.reject(new Error("Terminal input queue is full"));
    }
    return new Promise<void>((resolve, reject) => {
      current.pending.push({ data, resolve, reject });
      current.length += data.length;
      scheduleDrain(id, current, shouldFlushImmediately(data));
    });
  };
}
