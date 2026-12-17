import type { ComputerLiveEmergencyStopPayload } from "../platform.ts";

type Delivery = NonNullable<ComputerLiveEmergencyStopPayload["delivery"]>;
interface StopProgress {
  id: string;
  delivery: Delivery;
  sessionId: string;
  triggeredAt: number;
}

/** One active request for the viewed window. Keep recently retired IDs so
 * duplicate notifications cannot stop a newly resumed view a second time. */
export class StopProgressTracker {
  current: StopProgress | null = null;
  private latest = -1;
  private readonly seen = new Set<string>();

  retire() {
    this.current = null;
  }

  begin(id: string, sessionId: string, triggeredAt: number): boolean {
    if (!id || !Number.isFinite(triggeredAt) || triggeredAt < this.latest || this.seen.has(id)) return false;
    this.latest = triggeredAt;
    this.seen.add(id);
    if (this.seen.size > 64) {
      const first = this.seen.values().next().value;
      if (first) this.seen.delete(first);
    }
    this.current = { id, delivery: "pending", sessionId, triggeredAt };
    return true;
  }

  settle(id: string, delivery: "unknown" | "confirmed") {
    if (
      !this.current ||
      id !== this.current.id ||
      this.current.delivery === "confirmed" ||
      delivery === this.current.delivery
    )
      return false;
    this.current = { ...this.current, delivery };
    return true;
  }

  receive(event: ComputerLiveEmergencyStopPayload, sessionId: string, local: boolean): Delivery | null {
    if (
      event.source === "global_shortcut"
        ? !local || event.sessionId !== "all"
        : event.source !== "live_capsule" || event.sessionId !== sessionId || event.sessionId === "all"
    )
      return null;
    if (!event.requestId || !event.delivery) {
      // Older desktops only sent a broadcast. Block local input, but require
      // an explicit retry before presenting a successful Host confirmation.
      const legacy = `legacy-${event.triggeredAt}`;
      if (event.delivery && event.delivery !== "pending") return null;
      if (!this.begin(legacy, event.sessionId, event.triggeredAt)) return null;
      this.settle(legacy, "unknown");
      return "unknown";
    }
    if (event.delivery === "pending") {
      return this.begin(event.requestId, event.sessionId, event.triggeredAt) ? "pending" : null;
    }
    if (
      (event.delivery !== "confirmed" && event.delivery !== "unknown") ||
      this.current?.sessionId !== event.sessionId ||
      this.current.triggeredAt !== event.triggeredAt
    )
      return null;
    return this.settle(event.requestId, event.delivery) ? event.delivery : null;
  }
}
