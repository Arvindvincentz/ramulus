import { RecordPacer } from "./delivery-rate.ts";

// Estimate a slow uplink from consumed bytes and the age of acknowledged
// data records. A control request on an idle pipe supplies a propagation
// reference. Only the file producers wait, never the shared mux writer.
export class UploadPacer {
  private reference = Infinity;
  private expires = 0;
  private readonly samples: number[] = [];
  private since: number | undefined;
  private recordBytes = 0;
  private consumed = 0;
  private lag = Infinity;
  private rate = 0;
  private readonly schedule = new RecordPacer();
  private capacity = 0;

  get idleRtt() {
    return performance.now() < this.expires ? this.reference : Infinity;
  }

  sample(ms: number) {
    const now = performance.now();
    if (ms > 0 && Number.isFinite(ms)) {
      if (now >= this.expires) this.samples.length = 0;
      this.samples.push(ms);
      if (this.samples.length > 3) this.samples.shift();
      this.reference = Math.min(...this.samples);
      this.expires = now + 60_000;
    }
  }
  start() {
    this.since = undefined;
    this.consumed = 0;
    this.lag = Infinity;
    this.rate = 0;
    this.capacity = 0;
    this.schedule.reset();
  }
  grant(bytes: number, at: number, recordBytes: number) {
    const now = performance.now();
    if (!Number.isFinite(this.reference) || now >= this.expires) {
      this.rate = 0;
      return;
    }
    if (this.since === undefined) {
      this.since = now;
      return;
    }
    this.consumed += bytes;
    const age = now - at - this.reference;
    if (age < this.lag) {
      this.recordBytes = recordBytes;
      this.lag = age;
    }
    const span = now - this.since;
    if (span < 350 || this.consumed < 128 * 1024) return;
    const observed = this.consumed / span;
    // Credit age includes the record's own transmission time. When
    // there is a queue, the receiver's delivery rate estimates capacity.
    // Keep it across a drain so that pacing cannot lock in a slower rate.
    const queue = this.lag - Math.min(120, this.recordBytes / observed);
    if (observed > 8000) {
      this.rate = 0;
      this.capacity = 0;
    } else if (queue > 45 || this.rate) {
      if (!this.capacity) this.capacity = observed;
      else if (queue > 12) this.capacity = 0.65 * this.capacity + 0.35 * observed;
      else this.capacity = Math.max(this.capacity, observed);
      const gain = Math.max(0.75, Math.min(1.07, 1 + (28 - queue) / span));
      this.rate = Math.min(1.15 * observed, Math.max(0.75 * observed, this.capacity * gain));
    }
    this.since = now;
    this.consumed = 0;
    this.lag = Infinity;
  }
  wait(bytes: number, signal: AbortSignal) {
    if (!this.rate) return;
    return this.schedule.wait(bytes, Math.max(200, this.rate), 200, signal);
  }
}
