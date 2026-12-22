import type { FilePlayback } from "@ramulus/client";

export function playbackSource(kind: "audio" | "video", hasAudio = true) {
  const managed = (globalThis as typeof globalThis & { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource;
  const Source = globalThis.MediaSource ?? managed;
  const mime =
    kind === "audio"
      ? 'audio/mp4; codecs="mp4a.40.2"'
      : `video/mp4; codecs="avc1.42C01F${hasAudio ? ",mp4a.40.2" : ""}"`;
  return Source?.isTypeSupported?.(mime) ? { Source, mime, managed: Source === managed } : null;
}

// Both functions are also embedded in the offline GenUI frame. Keep them self-contained.
// Native timeupdate is too sparse for short clips. Only move the rail between
// updates, leaving React, labels and buffered-range reads at the native cadence.
export function followVideoProgress(video: HTMLVideoElement, rail: HTMLElement) {
  let frame: number | undefined;
  function stop() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    rail.style.removeProperty("--playing-position");
  }
  function paint() {
    if (!video.isConnected || video.paused || video.ended || video.seeking) {
      stop();
      return;
    }
    if (Number.isFinite(video.duration) && video.duration > 0) {
      rail.style.setProperty("--playing-position", `${(100 * video.currentTime) / video.duration}%`);
    }
    frame = requestAnimationFrame(paint);
  }
  function start() {
    if (frame === undefined) paint();
  }
  video.addEventListener("playing", start);
  video.addEventListener("pause", stop);
  video.addEventListener("waiting", stop);
  video.addEventListener("seeking", stop);
  if (!video.paused) start();
  return () => {
    stop();
    video.removeEventListener("playing", start);
    video.removeEventListener("pause", stop);
    video.removeEventListener("waiting", stop);
    video.removeEventListener("seeking", stop);
  };
}

export function attachMediaParts(
  media: HTMLMediaElement,
  source: MediaSource,
  mime: string,
  playback: FilePlayback,
  fail: (reason: "preview.mediaReadFailed" | "preview.mediaErrorDetail") => void,
) {
  function contains(ranges: TimeRanges, time: number) {
    for (let index = 0; index < ranges.length; index++) {
      if (ranges.start(index) <= time && time < ranges.end(index)) return true;
    }
    return false;
  }
  const { duration, partSeconds } = playback;
  const last = Math.ceil(duration / partSeconds) - 1;
  const maxConcurrentReads = 2;
  const prefetchAheadParts = 2;
  const maxPrefetchAheadParts = 4;
  const keepBehindParts = 2;
  const keepAheadParts = 8;
  const cacheLimit = 4;
  let buffer: SourceBuffer | undefined;
  let stopped = false;

  // A single dropped response should not tear down the decoder or invalidate
  // already buffered parts. Backoff belongs to the seek window too.
  const read = async (index: number, signal: AbortSignal) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await playback.readPart(index, signal);
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (
          signal.aborted ||
          attempt >= 2 ||
          (status && status >= 400 && status < 500 && status !== 408 && status !== 429)
        )
          throw err;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, 250 * (attempt + 1));
          signal.addEventListener("abort", done, { once: true });
        });
        signal.throwIfAborted();
      }
    }
  };
  const pending = new Map<number, AbortController>();
  const ready = new Map<number, ArrayBuffer>();
  const cache = new Map<number, ArrayBuffer>();
  let pumping = false;
  let pumpAgain = false;
  const probeTime = (index: number) => index * partSeconds + Math.min(0.04, (duration - index * partSeconds) / 2);
  const remember = (index: number, bytes: ArrayBuffer) => {
    cache.delete(index);
    cache.set(index, bytes);
    while (cache.size > cacheLimit) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  };
  const cancel = () => {
    for (const controller of pending.values()) controller.abort();
    pending.clear();
    ready.clear();
  };
  const cancelOutsideWindow = (current: number, end: number) => {
    for (const [index, controller] of pending) {
      if (index < current || index > end) {
        controller.abort();
        pending.delete(index);
      }
    }
    for (const index of ready.keys()) {
      if (index < current || index > end) ready.delete(index);
    }
  };
  const stop = () => {
    stopped = true;
    cancel();
    source.removeEventListener("sourceopen", open);
    source.removeEventListener("startstreaming", pump);
    buffer?.removeEventListener("updateend", pump);
    buffer?.removeEventListener("error", decodeError);
    for (const event of events) media.removeEventListener(event, pump);
  };
  const decodeError = () => {
    stop();
    fail("preview.mediaErrorDetail");
  };
  const pump = () => {
    if (pumping) {
      pumpAgain = true;
      return;
    }
    pumping = true;
    try {
      do {
        pumpAgain = false;
        if (stopped || !buffer || buffer.updating || source.readyState === "closed") continue;
        const current = Math.min(last, Math.max(0, Math.floor(media.currentTime / partSeconds)));
        const rate = Number.isFinite(media.playbackRate) && media.playbackRate > 0 ? media.playbackRate : 1;
        const ahead = media.paused
          ? 0
          : Math.min(maxPrefetchAheadParts, Math.max(prefetchAheadParts, Math.ceil(rate * prefetchAheadParts)));
        const end = Math.min(last, current + ahead);
        cancelOutsideWindow(current, end);
        const ranges = buffer.buffered;
        const keepFrom = Math.max(0, current - keepBehindParts) * partSeconds;
        const keepUntil = Math.min(duration, (current + keepAheadParts) * partSeconds);
        if (ranges.length && ranges.start(0) < keepFrom - 0.05) {
          buffer.remove(0, keepFrom);
          continue;
        }
        if (ranges.length && ranges.end(ranges.length - 1) > keepUntil + 0.05) {
          buffer.remove(keepUntil, Infinity);
          continue;
        }

        let firstMissing = -1;
        for (let index = current; index <= end; index++) {
          if (!contains(ranges, probeTime(index))) {
            firstMissing = index;
            break;
          }
        }
        if (firstMissing < 0) {
          // Removing stale ranges reopens an ended source. Always consult the
          // actual readyState so the decoder also drains after late eviction.
          if (end === last && pending.size === 0 && ready.size === 0) {
            if (source.readyState === "open") source.endOfStream();
          }
          continue;
        }

        const cached = cache.get(firstMissing);
        if (cached) {
          ready.set(firstMissing, cached);
        }
        const next = ready.get(firstMissing);
        if (next) {
          ready.delete(firstMissing);
          const start = firstMissing * partSeconds;
          try {
            buffer.timestampOffset = start;
            // Each setter validates against the other bound immediately. A distant
            // seek can put the entire new window beyond the previous one.
            buffer.appendWindowStart = 0;
            buffer.appendWindowEnd = start + partSeconds + 0.001;
            buffer.appendWindowStart = Math.max(0, start - 0.001);
            buffer.appendBuffer(next);
          } catch {
            decodeError();
          }
          continue;
        }

        for (let index = current; index <= end && pending.size < maxConcurrentReads; index++) {
          if (contains(ranges, probeTime(index)) || ready.has(index) || pending.has(index)) continue;
          const cachedPart = cache.get(index);
          if (cachedPart) {
            ready.set(index, cachedPart);
            continue;
          }
          const controller = new AbortController();
          pending.set(index, controller);
          void read(index, controller.signal).then(
            (bytes) => {
              if (controller.signal.aborted || stopped) return;
              pending.delete(index);
              remember(index, bytes);
              ready.set(index, bytes);
              pump();
            },
            () => {
              if (controller.signal.aborted || stopped) return;
              pending.delete(index);
              stop();
              fail("preview.mediaReadFailed");
            },
          );
        }
      } while (pumpAgain && !stopped);
    } catch {
      decodeError();
    } finally {
      pumping = false;
    }
  };
  const open = () => {
    if (buffer || stopped) return;
    try {
      source.duration = duration;
      buffer = source.addSourceBuffer(mime);
      buffer.addEventListener("updateend", pump);
      buffer.addEventListener("error", decodeError);
      pump();
    } catch {
      decodeError();
    }
  };
  const events = ["play", "pause", "seeking", "timeupdate", "waiting", "ratechange"];
  for (const event of events) media.addEventListener(event, pump);
  source.addEventListener("sourceopen", open);
  source.addEventListener("startstreaming", pump);
  if (source.readyState === "open") open();
  return stop;
}
