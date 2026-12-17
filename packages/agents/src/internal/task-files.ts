import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { AgentEvent, NativeTasks } from "@ramulus/core";

export async function readTaskFile(path: string, limit: number, offset?: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (offset === undefined && stat.size > limit)) return null;
    const start = Math.max(offset ?? 0, stat.size - limit);
    if (start > stat.size) return null;
    const bytes = Buffer.alloc(stat.size - start);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
    if (bytesRead !== bytes.length) return null;
    return { bytes, start, ino: stat.ino };
  } finally {
    await file.close();
  }
}

export interface TaskSource {
  read(): Promise<NativeTasks["tasks"]>;
  observe?(callId: string): void;
}

/** Serialize reads and coalesce tool updates. Only active jobs need ongoing observation. */
export class TaskFiles {
  #timer?: NodeJS.Timeout;
  #disposed = false;
  #reading = false;
  #dirty = false;
  #last = "[]";
  #retry = false;
  readonly #source: TaskSource;
  readonly #nativeId: string;
  readonly #emit: (event: AgentEvent) => void;

  constructor(source: TaskSource, nativeId: string, emit: (event: AgentEvent) => void) {
    this.#source = source;
    this.#nativeId = nativeId;
    this.#emit = emit;
  }

  dispose() {
    this.#disposed = true;
    clearTimeout(this.#timer);
  }

  refresh(callId?: string) {
    if (this.#disposed) return;
    if (callId && this.#source.observe) {
      this.#source.observe(callId);
      // A Kimi tool update can arrive before the journal append is flushed.
      this.#retry = true;
    }
    if (this.#reading) {
      this.#dirty = true;
      return;
    }
    this.#schedule(100);
  }

  #schedule(ms: number) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#read(), ms);
    this.#timer.unref();
  }

  async #read() {
    this.#reading = true;
    const tasks = await this.#source.read().catch(() => []);
    this.#reading = false;
    if (this.#disposed) return;
    if (this.#dirty) {
      this.#dirty = false;
      this.#schedule(100);
      return;
    }
    const key = JSON.stringify(tasks);
    if (this.#last !== key) {
      this.#last = key;
      this.#emit({ type: "tasks.updated", nativeId: this.#nativeId, tasks });
    }
    if (this.#retry) {
      this.#retry = false;
      this.#schedule(700);
    } else if (tasks.length) this.#schedule(3000);
  }
}
