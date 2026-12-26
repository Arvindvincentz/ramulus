// The source and display have independent clocks. Two adjacent decoded images
// smooth out a jittery arrival, but can leave the viewer one refresh behind
// indefinitely when the clocks settle. Correct only a persistent surplus.
export class ViewerBacklog {
  private ahead = 0;
  private correctedAt = -Infinity;

  reset() {
    this.correctedAt = -Infinity;
    this.ahead = 0;
  }

  catchUp(now: number, first: number, next: number | undefined, interval: number): boolean {
    if (next === undefined || now - next < interval / 5) this.ahead = 0;
    else this.ahead++;
    const age = now - first;
    // Correct at most once a second during normal playback. Never hold an
    // expired frame after a long stall just to honor this cooldown.
    if (next === undefined || age <= interval) return false;
    if (age <= 2 * interval && (this.ahead < 6 || now - this.correctedAt < 1_000)) return false;
    this.ahead = 0;
    this.correctedAt = now;
    return true;
  }
}
