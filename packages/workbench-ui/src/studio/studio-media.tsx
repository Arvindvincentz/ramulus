import { useEffect, useMemo, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { saveMediaFile } from "../workbench/rich/media-actions.ts";

// Prefer the Host's Range ticket so seeking does not download the whole recording.
// Object URLs live only while this exact scoped media resource is mounted.
export function useStudioMedia(workspace: string, path: string | undefined, mode: "stream" | "thumbnail" = "stream") {
  const { host } = useShell();
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const source = useMemo(
    () => ({ workspace, path, host, t, attempt, mode }),
    [workspace, path, host, t, attempt, mode],
  );
  const [media, setMedia] = useState<{
    source: typeof source;
    url?: string;
    error?: string;
    fail?: () => void;
    retry?: () => void;
  }>();
  useEffect(() => {
    const { workspace, path, host, t, mode } = source;
    if (!path) return;
    const ac = new AbortController();
    let objectUrl: string | undefined;
    const fail = (error: string) => {
      if (!ac.signal.aborted) setMedia({ source, error, retry: () => setAttempt((n) => n + 1) });
    };
    const ready = (url: string) => setMedia({ source, url, fail: () => fail(t("studio.previewFailed")) });
    async function load(path: string) {
      if (mode === "stream") {
        const ticket = await host.client.createFileStreamTicket?.(workspace, path, ac.signal);
        if (ac.signal.aborted) return;
        if (ticket?.url) return ready(ticket.url);
      }
      // A missing thumbnail is preferable to downloading a full wallpaper for every card.
      const blob =
        mode === "thumbnail"
          ? await host.client.readFileThumbnail?.(workspace, path, { maxEdge: 512, signal: ac.signal })
          : await host.client.readFilePreview(workspace, path, ac.signal);
      if (!blob || ac.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      ready(objectUrl);
    }
    void load(path).catch((err) => fail(formatUserError(err, t)));
    return () => {
      ac.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [source]);
  return media?.source === source ? media : undefined;
}

export function MediaRetry({
  media,
  label,
}: {
  label?: string;
  media: { error?: string | undefined; retry?: (() => void) | undefined };
}) {
  const t = useT();
  return (
    <div className="vs-row vse-media-error" role="alert">
      <span>
        {label ? <strong>{label} · </strong> : null}
        {media.error}
      </span>
      <button className="btn sm" type="button" onClick={media.retry}>
        <Icon name="reload" cls="sm" />
        {t("common.retry")}
      </button>
    </div>
  );
}

export function Download({ workspace, path, label }: { workspace: string; path: string; label: string }) {
  const api = useShell();
  const t = useT();
  const [saving, setSaving] = useState(false);
  return (
    <button
      type="button"
      className="btn"
      disabled={saving}
      title={path}
      onClick={() => {
        setSaving(true);
        const client = api.host.client;
        void saveMediaFile({
          filename: path.split("/").at(-1) || path,
          platform: api.platform,
          overlays: api.overlays,
          t,
          loadStreamUrl: async () =>
            (await client.createFileStreamTicket?.(workspace, path, { download: true }))?.url ?? null,
          loadBlob: () => client.readFilePreview(workspace, path, undefined, undefined, { allowLarge: true }),
        }).finally(() => setSaving(false));
      }}
    >
      <Icon name="download" cls="sm" />
      {label}
    </button>
  );
}
