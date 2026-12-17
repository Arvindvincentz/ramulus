import { useEffect, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { saveMediaFile } from "../workbench/rich/media-actions.ts";

// Prefer the Host's Range ticket so seeking does not download the whole recording.
// Object URLs live only while this exact scoped media resource is mounted.
export function useStudioMedia(workspace: string, path: string | undefined) {
  const { host } = useShell();
  const t = useT();
  const [media, setMedia] = useState<{ path: string; url?: string; error?: string }>();
  useEffect(() => {
    if (!path) return;
    const ac = new AbortController();
    let objectUrl: string | undefined;
    async function load(path: string) {
      const ticket = await host.client.createFileStreamTicket?.(workspace, path, ac.signal);
      if (ac.signal.aborted) return;
      if (ticket?.url) return setMedia({ path, url: ticket.url });
      const blob = await host.client.readFilePreview(workspace, path, ac.signal);
      if (ac.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setMedia({ path, url: objectUrl });
    }
    void load(path).catch((err) => {
      if (!ac.signal.aborted) setMedia({ path, error: formatUserError(err, t) });
    });
    return () => {
      ac.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [workspace, path, host, t]);
  return media?.path === path ? media : undefined;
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
