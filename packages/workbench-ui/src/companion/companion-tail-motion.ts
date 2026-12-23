// Keep the scroll position authoritative. Only the visual offset inside the
// bottom inset moves, so a new line is readable even on the first frame.
export function createTailMotion() {
  let target: HTMLElement | null = null;
  let frame: number | null = null;
  let time = 0;
  let offset = 0;
  let velocity = 0;
  let history: HTMLElement[] = [];
  let gap = 0;

  function cancel() {
    if (frame !== null) cancelAnimationFrame(frame);
    if (target) target.style.translate = "";
    for (const row of history) row.style.translate = "";
    history = [];
    gap = 0;
    target = null;
    frame = null;
    offset = velocity = 0;
  }

  function advance(now: number) {
    // Exact critically damped response, independent of refresh rate. Changing
    // the destination adds distance without resetting position or speed.
    const dt = Math.max(0, now - time);
    const rate = 0.039;
    const decay = Math.exp(-rate * dt);
    const impulse = (velocity + rate * offset) * dt;
    const next = (offset + impulse) * decay;
    if (gap) gap *= next / offset;
    offset = next;
    velocity = (velocity - rate * impulse) * decay;
    time = now;
  }

  function render() {
    if (!target || offset < 0.1) {
      cancel();
      return;
    }
    target.style.translate = `0 ${offset}px`;
    for (const row of history) row.style.translate = `0 ${gap}px`;
    frame ??= requestAnimationFrame(() => {
      frame = null;
      advance(performance.now());
      render();
    });
  }

  return {
    cancel,
    get offset() {
      return offset;
    },
    grow(inner: HTMLElement, distance: number, folding: boolean, inserted?: HTMLElement | null) {
      if (inner !== target) cancel();
      const now = performance.now();
      if (target) advance(now);
      target = inner;
      time = now;
      // Leave room for the folding composer. Large pastes and images must
      // never accumulate a backlog of motion beyond the scroll padding.
      const next = Math.min(offset + distance, folding ? 26 : 36);
      const excess = distance + offset - next;
      if (inserted && excess > 1 && !history.length) {
        // A new row also opens a gap between bubbles. Ease that space with
        // the same motion, keeping existing text clear of the arriving row.
        const rows = Array.from(inner.querySelectorAll<HTMLElement>(".companion-vrow, .companion-outbox-entry"));
        const index = rows.indexOf(inserted);
        const previous = rows[index - 1];
        if (previous) {
          let room =
            Number.parseFloat(getComputedStyle(previous).paddingBottom) +
            Number.parseFloat(getComputedStyle(inserted).paddingTop) -
            6;
          // Narrow panes reserve a footer for hover controls. Count it only
          // when hidden, below the bubble and outside the active hit area.
          const footer = previous.querySelector<HTMLElement>(".companion-msg-side-tools, .companion-msg-side-meta");
          if (footer && footer.offsetHeight && !previous.matches(":hover, :focus-within")) {
            const style = getComputedStyle(footer);
            if (
              footer.parentElement &&
              getComputedStyle(footer.parentElement).display === "contents" &&
              style.opacity === "0"
            )
              room += footer.offsetHeight;
          }
          if (room > 0) {
            gap = Math.min(room, excess);
            history = rows.slice(0, index);
          }
        }
      }
      offset = next;
      render();
    },
  };
}
