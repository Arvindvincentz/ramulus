// Following a reply can write scrollTop every frame. Keep the timestamp
// off the DOM while sharing it with the keyboard and virtualizer.
const threadScrollWrites = new WeakMap<HTMLElement, number>();

export function markThreadScrollWrite(scroller: HTMLElement, at = Date.now()) {
  threadScrollWrites.set(scroller, at);
}

export function lastThreadScrollWrite(scroller: HTMLElement | null): number {
  return scroller ? (threadScrollWrites.get(scroller) ?? 0) : 0;
}

// Keyboard lift and composer expansion must target the same layers, including when
// a Companion stream is mounted inside its host and when a jump button is hidden.
export function findDockThread(stage: HTMLElement | null) {
  const wrap = stage?.classList.contains("companion-talk-stage")
    ? stage.querySelector<HTMLElement>(".companion-stream-wrap")
    : stage?.querySelector<HTMLElement>(":scope > .scroll-stage");
  const scroller = wrap
    ? wrap.querySelector<HTMLElement>(":scope > :is(.scroll, .companion-stream-scroll)")
    : (stage?.querySelector<HTMLElement>(":scope > :is(.mob-create-scroll, .ds-chat-scroll)") ?? null);
  const scrollInner =
    scroller?.querySelector<HTMLElement>(":scope > :is(.col, .companion-stream-inner, .mob-create-body)") ?? null;
  const floatingPills = wrap
    ? [...wrap.querySelectorAll<HTMLElement>(":scope > :is(.jump-dock, .conv-fork-dock, .conv-history-bar)")]
    : [];
  return { scroller, scrollInner, floatingPills, scrollClipEl: wrap ?? scroller };
}

// scrollHeight includes unused space below a short conversation. Include the
// scroller's padding (notably the phone header clearance) in the contact point.
export function threadContentHeight(scroller: HTMLElement, inner: HTMLElement) {
  const style = getComputedStyle(scroller);
  return (
    inner.offsetHeight + (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0)
  );
}
