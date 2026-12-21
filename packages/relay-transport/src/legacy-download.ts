// A legacy WebSocket Host can queue 512 KiB per GET and double it on
// the first grant. Hold only the accounting for already consumed bytes.
// The actual response is always delivered immediately to its reader.
export interface DownloadConsumer {
  received(bytes: number): void;
  consumed(bytes: number): void;
  close(): void;
}

interface Flow {
  remaining: number;
  flight: number;
  pending: number;
  granted: boolean;
  send: (bytes: number) => void;
}

const INITIAL = 512 * 1024;
const BATCH = 128 * 1024;
const QUIET_MS = 120;
const HEADER_GUARD_MS = 400;
const MAX_STAGGER_MS = 3000;
const FAST_REUSE_MS = 15_000;

export class LegacyDownloadCredits {
  private readonly flows = new Set<Flow>();
  private readonly requests = new Map<number, () => void>();
  private opening: number | undefined;
  private headerTimer: ReturnType<typeof setTimeout> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastData = 0;
  private sampleAt: number | undefined;
  private sampled = 0;
  private target = 0;
  private quietMs = QUIET_MS;
  private rtt = Infinity;
  private bypass = false;
  private fastUntil = 0;

  get competing() {
    return this.requests.size > 0;
  }

  get pacing() {
    return this.target > 0 && !this.bypass;
  }

  /** Only file requests participate. A slow handler cannot keep another
   * file from starting or hold up grants for unrelated response bodies. */
  before(id: number) {
    if (this.bypass || performance.now() < this.fastUntil) return;
    if (this.opening === undefined && this.flows.size === 0) {
      this.reserve(id);
      return;
    }
    return new Promise<void>((resolve) => {
      const release = () => {
        this.requests.delete(id);
        clearTimeout(deadline);
        resolve();
      };
      const deadline = setTimeout(release, MAX_STAGGER_MS);
      this.requests.set(id, release);
      this.pump();
    });
  }

  private reserve(id: number) {
    this.opening = id;
    this.headerTimer = setTimeout(() => {
      this.opening = undefined;
      this.headerTimer = undefined;
      this.pump();
    }, HEADER_GUARD_MS);
  }

  release(id: number) {
    this.requests.get(id)?.();
    if (this.opening !== id) return;
    clearTimeout(this.headerTimer);
    this.headerTimer = undefined;
    this.opening = undefined;
    this.pump();
  }

  allowAll() {
    for (const ready of this.requests.values()) ready();
  }

  private advance() {
    const next = this.requests.entries().next().value;
    if (!next) return false;
    this.reserve(next[0]);
    next[1]();
    return true;
  }

  open(bytes: number, rtt: number, send: (grant: number) => void): DownloadConsumer {
    const flow: Flow = { remaining: bytes, flight: INITIAL, pending: 0, granted: false, send };
    this.flows.add(flow);
    this.rtt = Math.min(this.rtt, Math.max(1, rtt));
    return {
      received: (size) => {
        if (this.bypass) return;
        flow.remaining = Math.max(0, flow.remaining - size);
        flow.flight = Math.max(0, flow.flight - size);
        const now = performance.now();
        this.lastData = now;
        if (this.sampleAt === undefined) this.sampleAt = now;
        else this.sampled += size;
        if (!this.target && this.sampled >= BATCH / 2) {
          const elapsed = now - this.sampleAt;
          // Keep high-rate transfers on the receiver's ordinary schedule.
          if (elapsed < 10) {
            this.bypass = true;
            this.fastUntil = now + FAST_REUSE_MS;
            this.allowAll();
            for (const item of this.flows) if (item.pending) this.grant(item, item.pending);
            return;
          }
          this.fastUntil = 0;
          // A slow link can take longer than the base guard just to
          // deliver one 64 KiB block. Leave room for two such blocks.
          this.quietMs = Math.max(QUIET_MS, Math.min(1500, Math.ceil((elapsed * BATCH) / this.sampled) + 24));
          // Cover one measured round trip plus a small scheduling margin.
          this.target = Math.max(
            BATCH,
            Math.min(2 * INITIAL, Math.ceil((this.sampled / elapsed) * Math.min(300, this.rtt)) + 48 * 1024),
          );
        }
        this.pump();
      },
      consumed: (grant) => {
        if (!this.flows.has(flow)) return;
        flow.pending += grant;
        if (this.bypass || !this.target) this.grant(flow, flow.pending);
        else this.pump();
      },
      close: () => {
        if (!this.flows.delete(flow)) return;
        if (!this.flows.size) {
          clearTimeout(this.timer);
          this.timer = undefined;
          this.target = 0;
          this.sampleAt = undefined;
          this.sampled = 0;
          this.rtt = Infinity;
          this.bypass = false;
        }
        this.pump();
      },
    };
  }

  private grant(flow: Flow, bytes: number) {
    flow.pending -= bytes;
    flow.flight += bytes + (flow.granted ? 0 : INITIAL);
    flow.granted = true;
    flow.send(bytes);
  }

  private pump(quiet = false) {
    if (this.bypass) return;
    if (!this.flows.size) {
      if (this.opening === undefined) this.advance();
      return;
    }
    if (!this.target) return;
    let outstanding = 0;
    let ready: Flow | undefined;
    for (const flow of this.flows) {
      outstanding += Math.min(flow.remaining, flow.flight);
      if (!ready && flow.pending >= BATCH) ready = flow;
    }
    // Start the next cold GET before refilling an active one. Once the
    // group is running, rotate grants so a paused reader owns no turn.
    if (this.opening === undefined && outstanding <= this.target && this.advance()) {
      if (ready) this.arm();
      return;
    }
    if (!ready) return;
    if (quiet || (this.opening === undefined && outstanding <= this.target)) {
      this.grant(ready, BATCH);
      this.flows.delete(ready);
      this.flows.add(ready);
    }
    this.arm();
  }

  // A sender may use a different window or stop at a record boundary.
  // Silence invalidates the estimate and permits one real consumed grant.
  private arm() {
    if (this.timer !== undefined) return;
    const tick = () => {
      this.timer = undefined;
      const delay = this.lastData + this.quietMs - performance.now();
      if (delay > 0) {
        this.timer = setTimeout(tick, delay);
        return;
      }
      for (const flow of this.flows) flow.flight = 0;
      this.lastData = performance.now();
      this.pump(true);
    };
    this.timer = setTimeout(tick, this.quietMs);
  }
}
