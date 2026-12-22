import { HostRequestError, type OriginalDownload } from "@ramulus/client";

export interface TransferProgress {
  state: "running" | "paused" | "retrying" | "interrupted" | "saving";
  received: number;
  size: number;
}

// Keep the destination open across interruptions. Only a validated chunk handed
// to the consumer advances the offset. No partial bytes enter the iframe.
export class MediaTransfer {
  private received = 0;
  private size = 0;
  private state: TransferProgress["state"] = "running";
  private active?: AbortController;
  private cancelled = false;
  private wake: (() => void) | undefined;

  private busy = false;
  private snapshot: TransferProgress | null = null;
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.snapshot;
  begin() {
    if (this.busy) return false;
    this.busy = true;
    this.cancelled = false;
    this.received = 0;
    return true;
  }
  finish() {
    this.busy = false;
    this.snapshot = null;
    for (const listener of this.listeners) listener();
  }

  private readonly notify: (progress: TransferProgress) => void;
  constructor(notify: (progress: TransferProgress) => void = () => {}) {
    this.notify = notify;
  }

  private update(state: TransferProgress["state"]) {
    this.state = state;
    this.snapshot = { state, received: this.received, size: this.size };
    this.notify(this.snapshot);
    for (const listener of this.listeners) listener();
  }

  pause() {
    if (this.cancelled || (this.state !== "running" && this.state !== "retrying")) return;
    this.update("paused");
    this.active?.abort();
    this.wake?.();
  }

  resume() {
    if (this.cancelled || (this.state !== "paused" && this.state !== "interrupted")) return;
    this.update("running");
    this.wake?.();
  }

  cancel() {
    this.cancelled = true;
    this.active?.abort();
    this.wake?.();
  }

  private wait(ms?: number) {
    return new Promise<void>((resolve) => {
      const timer = ms && setTimeout(() => this.wake?.(), ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
    });
  }

  stream(download: OriginalDownload): ReadableStream<Uint8Array> {
    const { size, readChunk } = download;
    if (!readChunk || !size) return download.body;
    this.size = size;
    this.update("running");
    return new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          let failures = 0;
          while (!this.cancelled) {
            if (this.state === "paused" || this.state === "interrupted") {
              await this.wait();
              failures = 0;
              continue;
            }
            const attempt = new AbortController();
            this.active = attempt;
            let bytes: Uint8Array;
            try {
              bytes = await readChunk(this.received, attempt.signal);
            } catch (error) {
              if (attempt.signal.aborted) continue;
              // Authorization, version and range errors require a fresh download.
              if (
                error instanceof HostRequestError &&
                error.status >= 400 &&
                error.status < 500 &&
                error.status !== 408 &&
                error.status !== 429
              )
                throw error;
              if (++failures > 2) {
                this.update("interrupted");
              } else {
                this.update("retrying");
                await this.wait(500 * failures);
              }
              continue;
            }
            if (attempt.signal.aborted) continue;
            if (!bytes.length || this.received + bytes.length > size) throw new Error("Invalid download length");
            controller.enqueue(bytes);
            this.received += bytes.length;
            this.update(this.received === size ? "saving" : "running");
            if (this.received === size) controller.close();
            return;
          }
          throw new DOMException("Download cancelled", "AbortError");
        },
        cancel: () => this.cancel(),
      },
      { highWaterMark: 0 },
    );
  }
}
