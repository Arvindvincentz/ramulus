export function createHolderIdleTimer(options: {
  idleExitMs: number;
  empty: () => boolean;
  requestDetach: () => boolean;
  exit: () => void;
}) {
  let timer: NodeJS.Timeout | null = null;
  let awaitingDetach = false;

  function clearIdleTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
    awaitingDetach = false;
  }

  function refreshIdleTimer() {
    clearIdleTimer();
    if (options.idleExitMs <= 0 || !options.empty()) return;
    timer = setTimeout(() => {
      timer = null;
      if (!options.empty()) return;
      if (!options.requestDetach()) return options.exit();
      refreshIdleTimer();
      awaitingDetach = true;
    }, options.idleExitMs);
    timer.unref();
  }

  function onClientDetached() {
    if (!awaitingDetach) return refreshIdleTimer();
    clearIdleTimer();
    if (options.empty()) options.exit();
  }

  return { clearIdleTimer, refreshIdleTimer, onClientDetached };
}
