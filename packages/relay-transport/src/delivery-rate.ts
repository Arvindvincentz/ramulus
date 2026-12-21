// A bulk transfer can queue its sibling's credit frames. Sample incoming
// bytes before the credits take that return trip. Both counters and clocks
// are session local. Only an integer rate in bytes/ms leaves the receiver.
const MAX_RATE = 65536;
const SAMPLE_GAP_MS = 1000;
const MAX_TRACKING_GAIN = 1.16;
const QUEUE_TARGET_MS = 18;
export class DeliveryRate {
  private first: number | undefined;
  private bytes = 0;
  private readonly recent: number[] = [];
  private last = 0;
  private estimate = 0;
  record(bytes: number) {
    const now = performance.now();
    if (this.first === undefined || now - this.last > SAMPLE_GAP_MS) {
      this.first = this.last = now;
      this.bytes = this.estimate = 0;
      this.recent.length = 0;
      return;
    }
    this.last = now;
    this.bytes += bytes;
    const elapsed = now - this.first;
    // Sample several records. Bound the byte interval on fast links so a
    // short cold flight can demonstrate that it needs a larger window.
    if (this.bytes < 96 * 1024 || (elapsed < 160 && this.bytes < 192 * 1024)) return;
    const sample = this.bytes / Math.max(1, elapsed);
    // One idle interval can split a flight. Two consecutive low samples
    // mean the old high rate should no longer hold the window open.
    const previous = this.recent.at(-1);
    const drop = this.estimate * 0.55;
    if (previous !== undefined && previous < drop && sample < drop) {
      this.recent.length = 0;
      this.recent.push(previous);
    }
    this.recent.push(sample);
    if (this.recent.length > 6) this.recent.shift();
    // Keep a recent high rate across brief stalls, rejecting the largest
    // burst once there is a second sample to compare it with.
    const sorted = [...this.recent].sort((a, b) => b - a);
    this.estimate = sorted[1] ?? sorted[0] ?? 0;
    this.first = now;
    this.bytes = 0;
  }
  get rate() {
    return performance.now() - this.last > SAMPLE_GAP_MS ? 0 : Math.round(Math.min(MAX_RATE, this.estimate));
  }
}

/** A credit always starts with the consumed byte count. The optional
 * second word is advisory only and never increases the granted bytes. */
export function encodeCredit(bytes: number, rate?: number) {
  const payload = new Uint8Array(rate === undefined ? 4 : 8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, bytes);
  if (rate !== undefined) view.setUint32(4, rate);
  return payload;
}
export function decodeCredit(payload: Uint8Array, negotiated: boolean) {
  if (payload.byteLength !== 4 && !(negotiated && payload.byteLength === 8)) return;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const rate = payload.byteLength === 8 ? view.getUint32(4) : undefined;
  if (rate !== undefined && rate > MAX_RATE) return;
  return { bytes: view.getUint32(0), rate };
}

/** Shared only by file producers sending in the same direction. Never
 * sleep in the writer, a terminal stream or the credit return path. */
export class RecordPacer {
  private next = 0;
  reset() {
    this.next = 0;
  }
  wait(bytes: number, rate: number, maxWait: number, signal: AbortSignal) {
    if (!rate) return;
    signal.throwIfAborted();
    const now = performance.now();
    const due = Math.min(now + maxWait, Math.max(this.next, now));
    this.next = due + bytes / rate;
    if (due - now < 2) return;
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, due - now);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
}

export class DuplexPacer {
  private readonly schedule = new RecordPacer();
  private rate = 0;
  private gain = 1;
  private peak = 0;
  private reversePeak = 0;
  private since = 0;
  private best = Infinity;
  private last = -Infinity;
  get active() {
    return performance.now() - this.last < 1200;
  }
  feedback(rate: number, mark: { at: number; bytes: number } | undefined, rtt: number, reverse = 0) {
    const now = performance.now();
    if (!this.active) {
      this.schedule.reset();
      this.rate = 0;
      this.peak = 0;
      this.reversePeak = 0;
      this.since = now;
      this.best = Infinity;
      this.gain = 1;
    }
    this.last = now;
    // A deliberate drain lowers the observed throughput. Feeding that
    // reduction back into the next drain can starve a busy group. Accept
    // changes larger than twice the normal 6% reduction plus rounding.
    if (rate && (this.gain >= 1 || rate > this.rate || rate < this.rate * 0.87)) this.rate = rate;
    // A recovery probe targets the previous peak. New rate samples can
    // arrive before the next gain update, so trim the multiplier now.
    if (this.gain > MAX_TRACKING_GAIN && this.rate) {
      this.gain = Math.min(this.gain, Math.max(1, this.peak / this.rate));
    }
    this.peak = Math.max(this.peak, rate);
    if (mark && this.rate) {
      const baseline = Number.isFinite(rtt) ? rtt : 100;
      this.best = Math.min(this.best, now - mark.at - baseline - mark.bytes / this.rate);
      if (now - this.since >= Math.max(250, baseline * 2)) {
        // A delayed return path can inflate the observed wait. Limit the
        // reduction so both senders do not keep slowing each other down.
        this.gain = Math.max(0.94, Math.min(MAX_TRACKING_GAIN, 1 + (QUEUE_TARGET_MS - this.best) / 500));
        // When the queue drains following a large drop, a modest gain
        // alone would keep measuring our own slow schedule. Let the next
        // interval test a fraction of the earlier capacity using file data.
        if (this.peak > 1.6 * this.rate && this.best < 12) this.gain = Math.min(2.25, this.peak / this.rate);
        this.best = Infinity;
        this.since = now;
      }
    }
    // If the return path is slower it can hold several credits behind
    // a file record. Use the peak from this overlap so that a sudden dip
    // in both directions cannot immediately increase the window.
    this.reversePeak = Math.max(this.reversePeak, reverse);
    if (!this.rate) return 512 * 1024;
    const returnMs =
      this.reversePeak > 0 && this.rate > 1.5 * this.reversePeak ? Math.min(180, (192 * 1024) / this.reversePeak) : 0;
    // Reserve a short scheduling allowance and three small grants in
    // addition to the bytes in transit. Allow probing only when both
    // the producer and the window can use the higher rate.
    const flightMs = Number.isFinite(rtt) ? Math.min(260, rtt + 28 + returnMs) : 260;
    const flight = this.rate * Math.max(1, this.gain) * flightMs;
    let target = Math.max(288 * 1024, flight + 96 * 1024);
    // The peer's slower rate report may still be stuck in the queue.
    // An old local timestamp can cancel the extra allowance immediately.
    // Per-stream credit floors remain in force while the queue drains.
    if (mark && now - mark.at - rtt > Math.max(180, returnMs + 90)) {
      target = Math.min(target, Math.max(128 * 1024, this.rate * rtt));
    }
    return Math.round(Math.min(4 * 1024 * 1024, target));
  }
  wait(bytes: number, signal: AbortSignal) {
    if (!this.rate || this.rate > 8000) return;
    return this.schedule.wait(bytes, Math.max(160, this.rate * this.gain), 250, signal);
  }
}
