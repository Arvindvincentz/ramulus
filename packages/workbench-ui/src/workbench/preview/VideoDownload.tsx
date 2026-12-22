import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { SaveClientFileMode } from "../../platform.ts";
import { MediaTransfer } from "../rich/media-transfer.ts";

export function useVideoTransfer(key: string | null) {
  const transfer = useMemo(() => (key ? new MediaTransfer() : undefined), [key]);
  useEffect(() => () => transfer?.cancel(), [transfer]);
  return transfer;
}

// Subscribe here so progress updates never re-render the file or its player.
export function VideoDownload({
  transfer,
  fullscreen,
  save,
}: {
  transfer: MediaTransfer;
  fullscreen: boolean;
  save: (mode: SaveClientFileMode) => void;
}) {
  const t = useT();
  const progress = useSyncExternalStore(transfer.subscribe, transfer.getSnapshot);
  if (!progress)
    return fullscreen ? (
      <button
        className="preview-video-download preview-hud-btn"
        type="button"
        aria-label={t("preview.download")}
        onClick={() => save("downloads")}
      >
        <Icon name="download" />
      </button>
    ) : null;
  const paused = progress.state === "paused" || progress.state === "interrupted";
  const status = {
    running: "browser.downloading",
    paused: "state.paused",
    interrupted: "state.interrupted",
    retrying: "live.retrying",
    saving: "file.saving",
  } as const;
  const label = t(status[progress.state]);
  const percent = Math.floor((100 * progress.received) / progress.size);
  return (
    <div className="preview-video-download is-active">
      <span className="num">
        {label} {percent}%
      </span>
      {progress.state !== "saving" ? (
        <>
          <button
            className="preview-hud-btn"
            type="button"
            aria-label={t(paused ? "updater.resumeDownload" : "preview.pause")}
            onClick={() => (paused ? transfer.resume() : transfer.pause())}
          >
            <Icon name={paused ? "play" : "pause"} />
          </button>
          <button
            className="preview-hud-btn"
            type="button"
            aria-label={t("common.cancel")}
            onClick={() => transfer.cancel()}
          >
            <Icon name="x" />
          </button>
        </>
      ) : null}
    </div>
  );
}
