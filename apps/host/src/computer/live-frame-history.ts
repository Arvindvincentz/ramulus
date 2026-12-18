import { randomUUID } from "node:crypto";

// A frame item includes its anchor. Never store its pixels, a transcript or
// another participant's item ID here. Map order is send order, even if a
// compatible server acknowledges several images out of order.
export class LiveFrameHistory {
  private readonly frames = new Map<string, boolean>();
  private readonly deleting = new Map<string, string>();
  private latest?: string;
  private reference: string | undefined;
  private result: string | undefined;
  private awaitingResult = false;
  private supported = true;

  // Keep the view that "this" referred to while newer views arrive.
  rememberReference() {
    this.reference = this.latest;
  }

  expectActionResult() {
    this.awaitingResult = true;
  }

  sent(id: string) {
    if (!this.supported) return;
    this.frames.set(id, false);
    this.latest = id;
    if (this.awaitingResult) {
      this.result = id;
      this.awaitingResult = false;
    }
    // Bound bookkeeping even when IDs aren't echoed or writes stall.
    // Leave those items to the provider's own truncation policy.
    if (this.frames.size > 24) {
      for (const key of this.frames.keys()) {
        if (key !== this.reference && key !== this.result) {
          this.frames.delete(key);
          break;
        }
      }
    }
  }

  acknowledge(id: string, send: (event: Record<string, string>) => boolean) {
    if (this.frames.get(id) !== false) return;
    this.frames.set(id, true);
    const confirmed = [...this.frames].filter(([, ready]) => ready);
    for (const [key] of confirmed.slice(0, -3)) {
      if (key === this.reference || key === this.result) continue;
      const eventId = randomUUID();
      if (!send({ type: "conversation.item.delete", item_id: key, event_id: eventId })) break;
      this.frames.delete(key);
      this.deleting.set(eventId, key);
      if (this.deleting.size > 32) {
        const oldest = this.deleting.keys().next().value;
        if (oldest) this.deleting.delete(oldest);
      }
    }
  }

  deleted(id: string) {
    this.frames.delete(id);
    for (const [event, target] of this.deleting) {
      if (target === id) this.deleting.delete(event);
    }
  }

  rejected(eventId: string, code: string) {
    if (!this.deleting.delete(eventId)) return false;
    if (code === "item_not_found" || code === "conversation_item_not_found") return true;
    // Keep the first protocol error visible. Don't repeat an unsupported
    // cleanup request for every image on a compatibility endpoint.
    if (code === "unsupported_event" || code === "unknown_event" || code === "invalid_event") {
      this.supported = false;
      this.frames.clear();
    }
    return false;
  }
}
