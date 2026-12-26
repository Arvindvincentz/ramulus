// Kept dependency-free so a decode worker can import it without loading the protocol schemas.
export type ViewerRefreshRate = 60 | 90 | 120;

/** Schedule against an absolute cadence. A slightly late frame must not push every subsequent
 * deadline back, and waking after a stall must not build credit for a burst of stale frames. */
export class ViewerFramePacer {
  private deadline = -Infinity;
  private interval = 0;

  reset(): void {
    this.deadline = -Infinity;
  }

  remainingMs(now: number, interval: number): number {
    if (interval !== this.interval || now + interval / 4 >= this.deadline) return 0;
    return this.deadline - now;
  }

  /** Pass decoder-ready time even if drawing had to wait for the next refresh. */
  advance(now: number, interval: number): void {
    const onTime = interval === this.interval && Math.abs(now - this.deadline) <= interval / 2;
    this.deadline = (onTime ? this.deadline : now) + interval;
    this.interval = interval;
  }
}

/** Keep just the newest full frame while pacing JPEGs or waiting for a blocked socket.
 * A timer delivers the trailing update even if the compositor goes idle immediately afterwards. */
export class BrowserFramePump<T extends object> {
  private readonly pacer = new ViewerFramePacer();
  private readonly write: (frame: T) => boolean;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: T | null = null;
  private blocked = false;
  private closed = false;
  private interval = 1000 / 120;

  constructor(write: (frame: T) => boolean) {
    this.write = write;
  }

  /** Use null when an upstream compositor already paces this viewer. */
  setRate(hz: ViewerRefreshRate | null): void {
    this.interval = hz === null ? 0 : 1000 / hz;
    this.flush();
  }

  push(frame: T, limit?: ViewerRefreshRate | null): boolean {
    if (this.closed) return false;
    this.pending = frame;
    if (limit === undefined) this.flush();
    else this.setRate(limit);
    return !this.blocked;
  }

  drain(): void {
    this.blocked = false;
    this.flush();
  }

  discardPending(): void {
    this.pending = null;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.pacer.reset();
  }

  close(): void {
    this.closed = true;
    this.discardPending();
  }

  private flush(): void {
    if (this.blocked || !this.pending) return;
    const now = performance.now();
    const interval = this.interval;
    const wait = this.pacer.remainingMs(now, interval);
    if (wait > 0) {
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, Math.ceil(wait));
      return;
    }
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const frame = this.pending;
    this.pending = null;
    this.pacer.advance(now, interval);
    this.blocked = !this.write(frame);
  }
}
