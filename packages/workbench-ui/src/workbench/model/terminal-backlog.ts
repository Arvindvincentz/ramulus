/** xterm parses asynchronously. Applies high/low-water hysteresis during live streaming
 * to avoid sawtooth drain-to-zero stalls, while `drain()` waits for all writes already
 * handed to xterm before reconnecting or closing so cursor replay stays exact. */
export function terminalBacklog() {
  let units = 0;
  let writes = 0;
  let drainResume: (() => void) | undefined;
  let drained: Promise<void> | undefined;
  let pressureResume: (() => void) | undefined;
  let pressured: Promise<void> | undefined;
  let pressureLowUnits = 0;
  let pressureLowWrites = 0;

  function releaseDrain() {
    drainResume?.();
    drainResume = undefined;
    drained = undefined;
  }

  function releasePressure() {
    pressureResume?.();
    pressureResume = undefined;
    pressured = undefined;
  }

  function releaseAll() {
    releasePressure();
    releaseDrain();
  }

  function drain() {
    if (!writes) return;
    drained ??= new Promise<void>((resolve) => {
      drainResume = resolve;
    });
    return drained;
  }

  return {
    enqueue(length: number, write: (ack: () => void) => void, hidden: boolean) {
      units += length;
      writes++;
      const ack = () => {
        units = Math.max(0, units - length);
        writes--;
        if (writes <= 0) {
          writes = 0;
          releaseAll();
          return;
        }
        if (pressured && units <= pressureLowUnits && writes <= pressureLowWrites) {
          releasePressure();
        }
      };
      try {
        write(ack);
      } catch (error) {
        ack();
        throw error;
      }
      const highUnits = hidden ? 32768 : 131072;
      if (units >= highUnits || writes >= 512) {
        if (drained) return drained;
        pressureLowUnits = Math.floor(highUnits / 4);
        pressureLowWrites = 128;
        pressured ??= new Promise<void>((resolve) => {
          pressureResume = resolve;
        });
        return pressured;
      }
    },
    drain,
    cancel: releaseAll,
  };
}
