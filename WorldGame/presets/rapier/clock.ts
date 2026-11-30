/** Simulation time advances only in whole steps, independently of presentation frequency. */
export const TICK_RATE = 60;
export const FIXED_DT = 1 / TICK_RATE;

export class FixedClock {
  private previous = 0;
  private remainder = 0;

  reset(now: number) {
    this.previous = now;
    this.remainder = 0;
  }

  elapsed(now: number): number {
    // Discard time spent suspended rather than replaying a whole inactive tab in one frame.
    const milliseconds = Math.min(Math.max(now - this.previous, 0), 200);
    this.previous = now;
    this.remainder += milliseconds * TICK_RATE / 1000;
    const ticks = Math.floor(this.remainder);
    this.remainder -= ticks;
    return ticks;
  }
}

