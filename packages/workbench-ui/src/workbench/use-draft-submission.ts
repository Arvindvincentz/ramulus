import { newCommandId } from "@ramulus/client";
import type { Receipt } from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { runCommand, useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { draftBlobStore } from "../state/draft-store.ts";
import { type DraftCommand, useUi, useUiStore } from "../state/ui-store.ts";

export interface SubmitMeta {
  rawDraft?: string;
  materialIds?: string[];
}

export function useDraftSubmission(
  target: string,
  onAccepted: ((receipt: Receipt) => string | undefined) | undefined,
  workspaceId: string,
) {
  const ui = useUiStore();
  const host = useHostStore();
  const t = useT();
  const live = useHostTree((s) => (host.connectionForWorkspace?.(workspaceId) ?? s.connection) === "live");
  const pending = useUi((s) => s.submissions[target]);
  const [error, setError] = useState<{ message: string; unknown: boolean } | null>(null);
  const [unrecorded, setUnrecorded] = useState(false);

  // Reset transient submission banners when switching composer targets without unmount.
  const [prevTarget, setPrevTarget] = useState(target);
  if (prevTarget !== target) {
    setPrevTarget(target);
    if (error !== null) setError(null);
    if (unrecorded) setUnrecorded(false);
  }

  async function submit(prepare?: (commandId: string) => DraftCommand, replay = false, meta?: SubmitMeta) {
    if ((host.connectionForWorkspace?.(workspaceId) ?? host.getState().connection) !== "live") return;
    const existing = ui.getState().submissions[target];
    if (existing?.sending || (existing && prepare)) return;
    const command = existing?.command ?? prepare?.(newCommandId());
    if (!command) return;

    const sentAt = existing?.sentAt ?? Date.now();
    const rawDraft = existing?.rawDraft ?? meta?.rawDraft;
    const materialIds = existing?.materialIds ?? meta?.materialIds;
    const isFreshSubmit = !existing && Boolean(prepare);

    // Snapshot & optimistically clear the composer immediately on a fresh submit so high-RTT sends feel instant,
    // holding the original draft & materials in closure to restore seamlessly if the Host rejects the command.
    const preState = ui.getState();
    const savedDraft = isFreshSubmit ? (preState.drafts[target] ?? "") : "";
    const savedTokens = isFreshSubmit ? (preState.draftTokens[target] ?? []) : [];
    const curPreMats = preState.draftMaterials[target] ?? [];
    const submittedIdSet = materialIds ? new Set(materialIds) : null;
    const optimisticRemovedMats = isFreshSubmit
      ? submittedIdSet
        ? curPreMats.filter((m) => submittedIdSet.has(m.id))
        : curPreMats
      : [];

    ui.getState().set((s) => {
      const nextSubmissions = {
        ...s.submissions,
        [target]: {
          command,
          sending: true,
          sentAt,
          ...(rawDraft !== undefined ? { rawDraft } : {}),
          ...(materialIds !== undefined ? { materialIds } : {}),
        },
      };
      if (!isFreshSubmit) return { submissions: nextSubmissions };
      const drafts = { ...s.drafts };
      delete drafts[target];
      const draftTokens = { ...s.draftTokens };
      delete draftTokens[target];
      const draftMaterials = { ...s.draftMaterials };
      const curMats = draftMaterials[target] ?? [];
      const keptMats = submittedIdSet ? curMats.filter((m) => !submittedIdSet.has(m.id)) : [];
      if (keptMats.length === 0) delete draftMaterials[target];
      else draftMaterials[target] = keptMats;
      return { submissions: nextSubmissions, drafts, draftTokens, draftMaterials };
    });
    setError(null);
    setUnrecorded(false);
    const { type, commandId, ...input } = command;
    const result =
      existing && host.recoverReceipt && !replay
        ? await host.recoverReceipt(command).then(
            (receipt) => {
              if (!receipt) setUnrecorded(true);
              return {
                receipt,
                error: receipt?.error ? formatUserError(receipt.error, t) : null,
                transportUnknown: !receipt,
              };
            },
            (err: unknown) => ({
              receipt: null,
              error: formatUserError(err, t),
              transportUnknown: true,
            }),
          )
        : await runCommand(host, type, input, commandId);
    const { receipt, error: message, transportUnknown } = result;
    if (ui.getState().submissions[target]?.command.commandId !== commandId) return;
    // Keep pending only on genuine transport uncertainty (or receipt-probe not found), NOT on definite 4xx rejections during replay.
    if (transportUnknown || (existing && !replay && !receipt)) {
      ui.getState().set((s) => ({
        submissions: {
          ...s.submissions,
          [target]: {
            command,
            sending: false,
            sentAt,
            ...(rawDraft !== undefined ? { rawDraft } : {}),
            ...(materialIds !== undefined ? { materialIds } : {}),
          },
        },
      }));
      if (message) setError({ message, unknown: true });
      return;
    }

    const missingAttachment = receipt?.error?.code === "attachment_not_found";
    const nextTarget = receipt?.status === "accepted" ? onAccepted?.(receipt) : undefined;
    ui.getState().set((s) => {
      const submissions = { ...s.submissions };
      delete submissions[target];
      if (receipt?.status !== "accepted") {
        // Definite rejection on a fresh submit: restore the submitted draft & materials if user hasn't typed a new draft.
        if (!isFreshSubmit) return { submissions };
        const drafts = { ...s.drafts };
        const draftTokens = { ...s.draftTokens };
        const draftMaterials = { ...s.draftMaterials };
        const curDraft = drafts[target] ?? "";
        if (curDraft || draftMaterials[target]?.length || draftTokens[target]?.length) return { submissions };
        if (savedDraft) {
          drafts[target] = savedDraft;
          if (savedTokens.length > 0) draftTokens[target] = savedTokens;
        }
        if (optimisticRemovedMats.length > 0) {
          const curMats = draftMaterials[target] ?? [];
          const curIds = new Set(curMats.map((m) => m.id));
          const toRestore = optimisticRemovedMats
            .filter((m) => !curIds.has(m.id))
            .map((m) => {
              // The Host may have reclaimed an unbound upload. Reuse the normal
              // upload queue only for local originals, never a preview or a thumbnail.
              if (missingAttachment && (m.kind === "image" || m.kind === "file") && m.blobKey && m.ref) {
                const { ref: _expired, ...local } = m;
                return { ...local, status: "uploading" as const };
              }
              return m;
            });
          if (toRestore.length > 0) draftMaterials[target] = [...toRestore, ...curMats];
        }
        return { submissions, drafts, draftTokens, draftMaterials };
      }

      // The optimistic clear already detached the submitted items. Anything in the
      // composer now belongs to the next message, even when the text is identical.
      for (const m of optimisticRemovedMats) {
        if (s.draftMaterials[target]?.some((current) => current.id === m.id)) continue;
        if ((m.kind === "image" || m.kind === "capture") && m.localUrl?.startsWith("blob:")) {
          try {
            URL.revokeObjectURL(m.localUrl);
          } catch {
            /* ignore */
          }
        }
        if ((m.kind === "image" || m.kind === "file") && m.blobKey) {
          void draftBlobStore.remove(m.blobKey);
        }
      }
      if (!nextTarget || nextTarget === target) return { submissions };
      const drafts = { ...s.drafts };
      const draftTokens = { ...s.draftTokens };
      const draftMaterials = { ...s.draftMaterials };
      const comp = { ...s.comp };

      if (drafts[nextTarget] === undefined && !draftMaterials[nextTarget] && !draftTokens[nextTarget]) {
        if (drafts[target] !== undefined) drafts[nextTarget] = drafts[target];
        if (draftTokens[target]) draftTokens[nextTarget] = draftTokens[target];
        if (draftMaterials[target]) draftMaterials[nextTarget] = draftMaterials[target];
        delete drafts[target];
        delete draftTokens[target];
        delete draftMaterials[target];
      }
      delete comp[target];
      return { submissions, drafts, draftTokens, draftMaterials, comp };
    });
    if (missingAttachment) setError({ message: t("composer.attach.missing"), unknown: false });
    else if (message) setError({ message, unknown: receipt?.error?.code === "outcome_unknown" });
  }

  function discard() {
    ui.getState().set((s) => {
      if (!s.submissions[target]) return {};
      const submissions = { ...s.submissions };
      delete submissions[target];
      return { submissions };
    });
    setError(null);
    setUnrecorded(false);
  }

  // Automatically reconcile pending unresolved submissions once the Host reconnects.
  const submitRef = useRef(submit);
  submitRef.current = submit;
  const prevLiveRef = useRef(live);
  useEffect(() => {
    const recovered = !prevLiveRef.current && live;
    prevLiveRef.current = live;
    if (recovered && pending && !pending.sending && host.recoverReceipt) {
      void submitRef.current();
    }
  }, [host.recoverReceipt, live, pending]);

  return { live, pending, error, setError, submit, discard, unrecorded, notFound: t("host.receiptNotFound") };
}
