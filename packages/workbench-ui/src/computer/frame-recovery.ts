// A connected media transport can still have no playable frames. Ask for a fresh
// keyframe and keep the target visible through the authorized session inspect API.
export function watchComputerFrames(options: {
  firstPreviewMs?: number;
  requestKeyframe(): void;
  showPreview(signal: AbortSignal): Promise<void>;
  onError(error: unknown): boolean;
}) {
  let waiting = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextKeyframeAt = 0;
  let capture: AbortController | undefined;

  function cancel() {
    clearTimeout(timer);
    capture?.abort();
    capture = undefined;
  }

  function failed(error: unknown) {
    failures++;
    if (options.onError(error) && failures <= 2) {
      timer = setTimeout(preview, 2_000 * failures);
    }
  }

  async function preview() {
    if (performance.now() >= nextKeyframeAt) {
      options.requestKeyframe();
      nextKeyframeAt = performance.now() + 8_000;
    }
    const controller = new AbortController();
    capture = controller;
    const timeout = setTimeout(() => {
      if (capture !== controller) return;
      capture = undefined;
      controller.abort();
      failed(new DOMException("Timed out", "TimeoutError"));
    }, 8_000);
    try {
      await options.showPreview(controller.signal);
      if (capture === controller) {
        failures = 0;
        timer = setTimeout(preview, 1_000);
      }
    } catch (error) {
      if (capture === controller) failed(error);
    } finally {
      clearTimeout(timeout);
      if (capture === controller) capture = undefined;
    }
  }

  function schedule() {
    cancel();
    if (waiting && !document.hidden) {
      timer = setTimeout(preview, options.firstPreviewMs ?? 2_000);
    }
  }

  document.addEventListener("visibilitychange", schedule);
  return {
    wait() {
      if (waiting) return;
      waiting = true;
      nextKeyframeAt = 0;
      failures = 0;
      schedule();
    },
    stop() {
      if (!waiting) return false;
      waiting = false;
      cancel();
      return true;
    },
    dispose() {
      waiting = false;
      cancel();
      document.removeEventListener("visibilitychange", schedule);
    },
  };
}
