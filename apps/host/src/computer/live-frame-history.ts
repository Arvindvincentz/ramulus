import { randomUUID } from "node:crypto";

// A frame item includes its anchor. Never store its pixels, a transcript or
// another participant's item ID here. Map order is send order, even if a
// compatible server acknowledges several images out of order.
export class LiveFrameHistory {
  private readonly frames = new Map<string, { ready: boolean; supplement: boolean }>();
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

  expectActionResult(alreadyDelivered = false) {
    if (alreadyDelivered) this.result = this.latest;
    this.awaitingResult = !alreadyDelivered;
  }

  sent(id: string, supplement = false) {
    if (!this.supported) return;
    this.frames.set(id, { ready: false, supplement });
    if (!supplement) this.latest = id;
    if (!supplement && this.awaitingResult) {
      this.result = id;
      this.awaitingResult = false;
    }
    // Bound bookkeeping even when IDs aren't echoed or writes stall.
    // Leave those items to the provider's own truncation policy.
    if (this.frames.size > 24) {
      for (const key of this.frames.keys()) {
        if (key !== this.reference && key !== this.result && key !== this.latest) {
          this.frames.delete(key);
          break;
        }
      }
    }
  }

  acknowledge(id: string, send: (event: Record<string, string>) => boolean) {
    const item = this.frames.get(id);
    if (!item || item.ready) return;
    item.ready = true;
    // A text-only observation supplements the last frame. Keep just the
    // newest such observation without displacing a visual reference.
    const confirmed = [...this.frames].filter(([, entry]) => entry.ready);
    const recent = confirmed.filter(([, entry]) => !entry.supplement).slice(-3);
    const latest = confirmed.at(-1)?.[0];
    for (const [key, entry] of confirmed) {
      if (entry.supplement ? key === latest : recent.some(([frame]) => frame === key)) continue;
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
