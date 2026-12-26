// A native steer may restart inference. Keep observing locally while the
// model is busy, and let a tool start or finish reopen the fast path.
export class LivePacing {
  private last = -Infinity;
  private burst = 0;
  private lastWasInput = false;

  progress() {
    this.burst = 0;
  }

  ready(now: number, input: boolean) {
    // Give a new action receipt or settled gesture priority over motion.
    // Continuous input must also leave time for inference to finish.
    const gap = !this.burst || (input && !this.lastWasInput) ? 350 : (input ? 750 : 1500) * 2 ** (this.burst - 1);
    return now - this.last >= gap;
  }

  accepted(now: number, input: boolean) {
    this.last = now;
    this.burst = input && !this.lastWasInput ? 1 : Math.min(5, this.burst + 1);
    this.lastWasInput = input;
  }
}
