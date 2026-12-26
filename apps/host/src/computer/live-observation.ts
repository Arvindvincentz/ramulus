import type { AgentLiveObservation, ComputerInputAction } from "@ramulus/core";

export type LiveDelivery = (view: AgentLiveObservation) => Promise<boolean>;
export type LiveActivity = {
  by: "human" | "agent";
  kind: string;
  result: "sent" | "confirmed" | "unknown" | "failed" | "denied" | "preempted" | "busy" | "stale" | "released";
  count?: number;
  at?: [number, number];
  scroll?: [number, number];
};

type Change = LiveActivity & { seq: number; time: number; merged?: number };

// The message contains the outcome and location, never key names, typed
// values, AX tokens, clipboard contents, or unfiltered driver payloads.
export function inputLocation(input: ComputerInputAction): Pick<LiveActivity, "at" | "scroll"> {
  if (input.kind === "drag") return { at: [input.toNx, input.toNy] };
  if (!("nx" in input)) return {};
  return { at: [input.nx, input.ny], ...(input.kind === "wheel" ? { scroll: [input.dx, input.dy] } : {}) };
}

export class LiveObservation {
  private events: Change[] = [];
  private readonly released: { id: string; until: number }[] = [];
  private sequence = 0;
  private sent = 0;
  private sampled = 0;
  readonly agentId: string;
  readonly send: LiveDelivery;
  constructor(agentId: string, send: LiveDelivery) {
    this.agentId = agentId;
    this.send = send;
  }

  // Native Viewer audit batches flush every 250 ms, often after a tap
  // released control. Keep only short-lived IDs on this subscription.
  releaseGesture(id: string, now: number) {
    this.released.push({ id, until: now + 1000 });
    if (this.released.length > 8) this.released.shift();
  }

  acceptsLateGesture(id: string, now: number) {
    return this.released.some((entry) => entry.id === id && now <= entry.until);
  }

  record(event: LiveActivity, time: number) {
    const prior = this.events.at(-1);
    const next: Change = { ...event, time, seq: ++this.sequence };
    if (
      prior &&
      prior.seq > this.sampled &&
      prior.by === event.by &&
      event.kind === prior.kind &&
      event.result === prior.result &&
      (event.kind === "input.pointer_move" || event.kind === "input.wheel")
    ) {
      next.merged = (prior.merged ?? 0) + 1;
      next.count = (prior.count ?? 1) + (event.count ?? 1);
      if (prior.scroll && event.scroll)
        next.scroll = [prior.scroll[0] + event.scroll[0], prior.scroll[1] + event.scroll[1]];
      this.events.pop();
    }
    this.events.push(next);
    if (this.events.length > 32) this.events.shift();
  }

  snapshot() {
    // Do not fold a later movement into a batch already being captured.
    this.sampled = this.sequence;
    const first = this.events[0];
    return {
      through: this.sequence,
      skipped: first ? Math.max(0, first.seq - 1 - this.sent - (first.merged ?? 0)) : 0,
      events: this.events.map(({ merged: _, ...event }) => event),
    };
  }

  acknowledge(through: number) {
    this.sent = through;
    this.events = this.events.filter((event) => event.seq > through);
  }
}
