import { randomUUID } from "node:crypto";
import type { ComputerLiveRunnerStatus } from "@ramulus/core";

/** Local correlation only. Neither identifier is included in status or telemetry. */
export interface LiveFeedbackRef {
  responseId?: string | undefined;
  requestId?: string | undefined;
}

type Input = { started: number; source: "speech" | "text" | "tagged" | "standard"; overlapped: boolean };
const MAX_PENDING = 64;
const MAX_AGE_MS = 120_000;

/** One ledger per Live generation. A provider response ID deduplicates its
 * deltas, but only an echoed request ID establishes which input it answered. */
export class LiveFeedback {
  private readonly pending = new Map<string, Input>();
  private readonly responses = new Map<string, { first?: number; done?: boolean; requestId?: string }>();
  private matched = 0;
  private estimated = 0;
  private missing = 0;
  private cancelled = 0;
  // A weak stream has no request identity. The next completion is the
  // earliest boundary at which serial observations become useful again.
  private waitForBoundary = false;
  private weakCompleted = false;

  private expire(now: number) {
    for (const [id, input] of this.pending) {
      if (now - input.started < MAX_AGE_MS) continue;
      this.miss(id);
    }
  }

  coverage(): NonNullable<ComputerLiveRunnerStatus["feedbackCoverage"]> {
    this.expire(performance.now());
    return {
      matched: this.matched,
      estimated: this.estimated,
      missing: this.missing,
      cancelled: this.cancelled,
      pending: this.pending.size,
    };
  }

  begin(source: Input["source"], started = performance.now()): string {
    this.expire(started);
    const overlapped = this.pending.size > 0;
    for (const entry of this.pending.values()) entry.overlapped = true;
    if (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest) this.miss(oldest);
    }
    const id = randomUUID();
    this.pending.set(id, { started, source, overlapped });
    return id;
  }

  miss(id: string) {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    this.missing++;
    if (entry.source === "text" || entry.source === "speech") this.waitForBoundary = true;
  }

  cancel(keepSpeech = false, requestId?: string) {
    this.expire(performance.now());
    for (const [id, entry] of this.pending) {
      if ((requestId && id !== requestId) || (keepSpeech && entry.source === "speech")) continue;
      this.pending.delete(id);
      this.cancelled++;
      if (entry.source === "text" || entry.source === "speech") this.waitForBoundary = true;
    }
  }

  newConnection() {
    this.responses.clear();
    this.weakCompleted = false;
    this.waitForBoundary = false;
  }

  private match(id: string, at: number, estimate = false): number | undefined {
    const entry = this.pending.get(id);
    if (!entry || at < entry.started) return;
    this.pending.delete(id);
    this.matched++;
    if (estimate) this.estimated++;
    return at - entry.started;
  }

  /** An echoed input followed by a new message establishes order, not a
   * provider response ID. Keep such measurements in the estimated count. */
  standard(id: string, afterEcho = false): number | undefined {
    const at = performance.now();
    this.expire(at);
    const entry = this.pending.get(id);
    if (!entry) return;
    if (!entry.overlapped) return this.match(id, at, true);
    if (afterEcho) {
      for (const [key, other] of this.pending) {
        if (other.source === "standard" && other.started < entry.started) this.miss(key);
      }
      return this.match(id, at, true);
    }
    for (const key of this.pending.keys()) this.miss(key);
  }

  private missUntagged() {
    for (const [id, input] of this.pending) {
      if (input.source === "text" || input.source === "speech") this.miss(id);
    }
  }

  private serial(at: number): number | undefined {
    // Late deltas from an interrupted or already measured weak turn cannot
    // consume the next input before the previous turn's boundary.
    if (this.waitForBoundary) return;
    const only = this.pending.entries().next().value;
    if (!only || only[1].started > at) return;
    if (only[1].overlapped || this.pending.size !== 1) {
      this.missUntagged();
      return;
    }
    if (only[1].source === "tagged" || only[1].source === "standard") return;
    this.waitForBoundary = true;
    return this.match(only[0], at, true);
  }

  private response(id: string) {
    if (this.responses.size >= 128 && !this.responses.has(id)) {
      const oldest = this.responses.keys().next().value;
      if (oldest) this.responses.delete(oldest);
    }
    const info = this.responses.get(id) ?? {};
    this.responses.set(id, info);
    return info;
  }

  first({ responseId, requestId }: LiveFeedbackRef): number | undefined {
    const at = performance.now();
    this.expire(at);
    if (responseId) {
      const info = this.response(responseId);
      if (info.done || info.first !== undefined) return;
      info.first = at;
      if (requestId) info.requestId = requestId;
      // Some servers only echo response.metadata on response.done.
      if (!requestId) return;
    }
    if (!requestId) this.weakCompleted = false;
    return requestId ? this.match(requestId, at) : this.serial(at);
  }

  complete({ responseId, requestId }: LiveFeedbackRef): { elapsed?: number | undefined } | undefined {
    this.expire(performance.now());
    if (!responseId && !requestId) {
      // Repeated unlabelled completion signals are indistinguishable until
      // the stream produces new output. Never close a newer input twice.
      if (this.weakCompleted) return;
      this.weakCompleted = true;
    }
    const info = responseId ? this.response(responseId) : undefined;
    if (info?.done) return;
    if (info) {
      info.done = true;
      requestId = info.requestId ?? requestId;
    }
    let elapsed: number | undefined;
    if (requestId) {
      if (info?.first !== undefined) elapsed = this.match(requestId, info.first);
      else this.miss(requestId);
    } else {
      if (info?.first !== undefined) elapsed = this.serial(info.first);
      else if (!this.waitForBoundary && !responseId) this.missUntagged();
      this.waitForBoundary = false;
    }
    return { elapsed };
  }
}
