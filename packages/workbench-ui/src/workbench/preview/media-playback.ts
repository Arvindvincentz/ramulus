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

// GenUI also embeds this function in its offline frame. Keep it self-contained.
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
  let buffer: SourceBuffer | undefined;
  let pending: { index: number; controller: AbortController } | undefined;
  let appended: number | undefined;
  let stopped = false;
  const cancel = () => {
    pending?.controller.abort();
    pending = undefined;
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
    if (stopped || !buffer || buffer.updating || source.readyState === "closed") return;
    try {
      const current = Math.min(last, Math.floor(media.currentTime / partSeconds));
      const end = Math.min(last, current + (media.paused ? 0 : 2));
      if (pending && (pending.index < current || pending.index > end)) cancel();
      if (pending) return;
      const ranges = buffer.buffered;
      if (appended !== undefined) {
        const start = appended * partSeconds;
        if (!contains(ranges, start + Math.min(0.04, (duration - start) / 2))) {
          decodeError();
          return;
        }
        appended = undefined;
      }
      const keepFrom = Math.max(0, current - 2) * partSeconds;
      const keepUntil = (current + 4) * partSeconds;
      if (ranges.length && ranges.start(0) < keepFrom - 0.05) {
        buffer.remove(0, keepFrom);
        return;
      }
      if (ranges.length && ranges.end(ranges.length - 1) > keepUntil + 0.05) {
        buffer.remove(keepUntil, Infinity);
        return;
      }
      for (let index = current; index <= end; index++) {
        const start = index * partSeconds;
        if (contains(ranges, start + Math.min(0.04, (duration - start) / 2))) continue;
        const controller = new AbortController();
        pending = { index, controller };
        void playback.readPart(index, controller.signal).then(
          (bytes) => {
            if (controller.signal.aborted || !buffer) return;
            pending = undefined;
            try {
              buffer.timestampOffset = start;
              buffer.appendWindowStart = 0;
              buffer.appendWindowEnd = start + partSeconds + 0.001;
              buffer.appendWindowStart = Math.max(0, start - 0.001);
              appended = index;
              buffer.appendBuffer(bytes);
            } catch {
              decodeError();
            }
          },
          () => {
            if (controller.signal.aborted) return;
            stop();
            fail("preview.mediaReadFailed");
          },
        );
        return;
      }
      if (end === last && source.readyState === "open") source.endOfStream();
    } catch {
      decodeError();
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
  const events = ["play", "pause", "seeking", "timeupdate", "waiting"];
  for (const event of events) media.addEventListener(event, pump);
  source.addEventListener("sourceopen", open);
  source.addEventListener("startstreaming", pump);
  if (source.readyState === "open") open();
  return stop;
}
