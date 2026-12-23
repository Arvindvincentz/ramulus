// Tier-4 frosted glass modal for previewing video, audio, and PDF chat attachments
// via signed HTTP Range stream tickets (with Blob fallback over Relay/fixtures).
import type { AttachmentRef } from "@ramulus/core";
import { useContext, useMemo } from "react";
import { createPortal } from "react-dom";
import { formatUserError } from "../../errors.ts";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { resolveLocalWorkspaceFilePath } from "../../model/file-reveal.ts";
import { ShellContext } from "../../shell/context.ts";
import { useOptionalOverlays } from "../../ui/overlays.tsx";
import {
  buildAttachmentMediaPreviewRequest,
  classifyMediaAttachmentKind,
  type GlobalMediaPreviewKind,
} from "./MediaPreviewOverlay.tsx";
import { MediaPreviewOverlayModal } from "./MediaPreviewOverlayModal.tsx";

export type AttachmentPreviewKind = GlobalMediaPreviewKind;

export function attachmentPreviewKind(att: AttachmentRef): AttachmentPreviewKind | null {
  return classifyMediaAttachmentKind(att);
}

export function AttachmentPreviewModal({
  attachment,
  workspaceId,
  onClose,
  onOpenFile,
}: {
  attachment: AttachmentRef | null;
  workspaceId?: string | undefined;
  onClose: () => void;
  onOpenFile?: ((path: string) => void) | undefined;
}) {
  const t = useT();
  const shell = useContext(ShellContext);
  const host = useHostStore();
  const ctxOverlays = useOptionalOverlays();
  const overlays = shell?.overlays ?? ctxOverlays;

  const request = useMemo(() => {
    if (!attachment) return null;
    return buildAttachmentMediaPreviewRequest(attachment, host.client, {
      platform: shell?.platform,
      revealPath: resolveLocalWorkspaceFilePath(host, workspaceId, attachment.sourcePath),
      onOpenFile,
      onDownloadError: (err) => overlays?.toast(formatUserError(err, t), { kind: "err" }),
    });
  }, [attachment, host, workspaceId, onOpenFile, overlays, shell?.platform, t]);

  if (!request || typeof document === "undefined") return null;

  return createPortal(
    <MediaPreviewOverlayModal key={request.id} request={request} platform={shell?.platform} onClose={onClose} />,
    document.body,
  );
}
