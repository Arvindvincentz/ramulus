import { useState } from "react";
import { Icon } from "../../icons.tsx";
import type { SaveClientFileMode } from "../../platform.ts";
import type { ShellApi } from "../../shell/api.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import {
  canCopyFileNatively,
  canSaveAsNatively,
  copyMediaFile,
  resolveLocalWorkspaceFilePath,
  type SaveMediaFileOptions,
  saveMediaFile,
} from "./media-actions.ts";

/** Resolve at the point of use. A preview URL may have expired or contain converted playback parts. */
export function workspaceFileSource(api: ShellApi, ws: string, path: string): SaveMediaFileOptions {
  const { host, platform, overlays, t } = api;
  const openDownload = host.client.openFileDownload;
  return {
    filename: path.split("/").pop() || path,
    localPath: resolveLocalWorkspaceFilePath(host, ws, path),
    loadStreamUrl: async () => (await host.client.createFileStreamTicket?.(ws, path, { download: true }))?.url ?? null,
    openDownload: openDownload ? () => openDownload(ws, path) : undefined,
    loadBlob: () => host.client.readFilePreview(ws, path, undefined, undefined, { download: true, allowLarge: true }),
    platform,
    overlays,
    t,
  };
}

export function fileTransferMenu(source: SaveMediaFileOptions): MenuItem[] {
  const { platform, t } = source;
  const items: MenuItem[] = [];
  if (canCopyFileNatively(platform)) {
    items.push({ label: t("media.copyFile"), icon: "copy", run: () => void copyMediaFile(source) });
  }
  items.push({ label: t("preview.download"), icon: "download", run: () => void saveMediaFile(source) });
  if (canSaveAsNatively(platform)) {
    items.push({
      label: t("media.saveAs"),
      icon: "download",
      run: () => void saveMediaFile({ ...source, mode: "save-as" }),
    });
  }
  return items;
}

/** The revealed file is the source. The success toast reveals the newly saved copy. */
export function FileActions({
  source,
  revealPath = source.localPath,
  canDownload = true,
  labeled = false,
  tabIndex,
}: {
  source: SaveMediaFileOptions;
  revealPath?: string | null | undefined;
  canDownload?: boolean;
  labeled?: boolean;
  tabIndex?: number;
}) {
  const { t, platform } = source;
  const [saving, setSaving] = useState(false);
  const downloadLabel = t("preview.download");
  const save = async (mode: SaveClientFileMode) => {
    if (saving) return;
    setSaving(true);
    try {
      await saveMediaFile({ ...source, mode });
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      {canDownload ? (
        <button
          type="button"
          className={labeled ? "btn sm primary" : "ibtn sm file-quick-action"}
          tabIndex={tabIndex}
          aria-label={downloadLabel}
          data-tip={labeled ? undefined : downloadLabel}
          disabled={saving}
          aria-busy={saving || undefined}
          onClick={(event) => void save(event.altKey && canSaveAsNatively(platform) ? "save-as" : "downloads")}
        >
          {saving ? <span className="spin" /> : <Icon name="download" cls="sm" />}
          {labeled ? downloadLabel : null}
        </button>
      ) : null}
      <RevealFileButton t={t} platform={platform} path={revealPath} labeled={labeled} tabIndex={tabIndex} />
    </>
  );
}

export function RevealFileButton({
  t,
  platform,
  path,
  labeled = false,
  tabIndex,
}: {
  t: SaveMediaFileOptions["t"];
  platform: SaveMediaFileOptions["platform"];
  path: string | null | undefined;
  labeled?: boolean;
  tabIndex?: number | undefined;
}) {
  const env = useDeviceEnvironment();
  const reveal = platform?.revealPath;
  if (!path || !reveal) return null;
  const revealLabel = t(env.os === "macos" ? "sysPerm.drag.revealFinder" : "ws.reveal");
  return (
    <button
      type="button"
      className={labeled ? "btn sm" : "ibtn sm file-quick-action"}
      tabIndex={tabIndex}
      data-tip={labeled ? undefined : revealLabel}
      aria-label={revealLabel}
      onClick={() => reveal(path)}
    >
      <Icon name="revealFolder" cls="sm" />
      {labeled ? revealLabel : null}
    </button>
  );
}
