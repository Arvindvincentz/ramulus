import type { HostClient } from "@ramulus/client";
import { type AttachmentRef, splitHostScope } from "@ramulus/core";
import { type DraftMaterial, draftBlobStore } from "../../state/draft-store.ts";
import { attachmentTransfers } from "../rich/attachment-queue.ts";

type UploadedMaterial = Extract<DraftMaterial, { kind: "image" | "file" | "capture" }> & { ref: AttachmentRef };

export function needsAttachmentCopy(material: DraftMaterial, workspaceId: string): material is UploadedMaterial {
  return Boolean(
    "ref" in material && material.ref && material.refWorkspaceId && material.refWorkspaceId !== workspaceId,
  );
}

/** The Host binds each upload ID to one workspace, even when worktrees share the same files. */
export async function copyDraftAttachments(
  client: HostClient,
  materials: DraftMaterial[],
  workspaceId: string,
  signal: AbortSignal,
  missingMessage: string,
): Promise<DraftMaterial[]> {
  return Promise.all(
    materials.map(async (material) => {
      if (!needsAttachmentCopy(material, workspaceId)) return material;
      const { id, kind, name, mime, sha256 } = material.ref;
      if (!client.uploadAttachment || splitHostScope(id).sourceKey !== splitHostScope(workspaceId).sourceKey) {
        throw new Error(missingMessage);
      }
      const release = await attachmentTransfers.acquire(signal);
      try {
        // A preview URL may point at a thumbnail. Only use the saved upload or the full Host original.
        const local =
          material.kind !== "capture" && material.blobKey ? await draftBlobStore.get(material.blobKey) : null;
        const data = local ?? (await client.readAttachment?.(id, { variant: "full", signal }));
        if (!data) throw new Error(missingMessage);
        signal.throwIfAborted();
        const ref = await client.uploadAttachment(
          workspaceId,
          {
            kind,
            name,
            mime,
            sha256,
            data,
            width: material.ref.width ?? null,
            height: material.ref.height ?? null,
            lqip: material.ref.lqip ?? null,
            sourcePath: material.ref.sourcePath ?? null,
            lineStart: material.ref.lineStart ?? null,
            lineEnd: material.ref.lineEnd ?? null,
            lineCount: material.ref.lineCount ?? null,
            language: material.ref.language ?? null,
            url: material.ref.url ?? null,
            selector: material.ref.selector ?? null,
          },
          signal,
        );
        return { ...material, ref, refWorkspaceId: workspaceId };
      } finally {
        release();
      }
    }),
  );
}
