// Zero-Knowledge Encrypted Share Links Panel (`https://ramulus.app/s/<id>#k=<key>`).
// Encrypts snapshots locally with a random AES-256-GCM key kept solely inside the URL `#k=` fragment.
import { type CloudClient, encryptShareSnapshot, loadStoredCloudSession } from "@ramulus/client";
import { type CloudShareKind, type CloudShareSummary, RAMULUS_URLS } from "@ramulus/core";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";
import { Seg } from "./controls.tsx";

export interface EncryptedSharesPanelProps {
  cloud: CloudClient;
  ensureAccessToken: () => Promise<string | null>;
}

export function EncryptedSharesPanel({ cloud, ensureAccessToken }: EncryptedSharesPanelProps) {
  const api = useShell();
  const t = useT();
  const [open, setOpen] = useState(false);
  const [shares, setShares] = useState<CloudShareSummary[]>([]);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [kind, setKind] = useState<CloudShareKind>("markdown");
  const isPaidPlan = (loadStoredCloudSession()?.user.plan ?? "free") !== "free";
  const [ttlDays, setTtlDays] = useState(7);
  const [busy, setBusy] = useState(false);
  const [lastUrl, setLastUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadShares = useCallback(async () => {
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      setShares(await cloud.listEncryptedShares(token));
    } catch {
      // Non-fatal
    }
  }, [cloud, ensureAccessToken]);

  useEffect(() => {
    if (open) void loadShares();
  }, [open, loadShares]);

  const handleCreateShare = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!content.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      const enc = await encryptShareSnapshot({
        kind,
        title: title.trim() || t("cloudSync.shareDefaultTitle"),
        content,
      });
      const res = await cloud.createEncryptedShare(token, {
        kind,
        ciphertext: enc.ciphertext,
        iv: enc.iv,
        ttlDays,
      });
      const shareUrl = `${api.platform.distribution === "nightly" ? RAMULUS_URLS.webAppNightly : RAMULUS_URLS.webApp}${res.sharePath}#k=${enc.fragmentKey}`;
      setLastUrl(shareUrl);
      setTitle("");
      setContent("");
      await writeClipboardText(shareUrl);
      api.overlays.toast(t("cloudSync.shareCopied"), { kind: "ok" });
      await loadShares();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteShare = async (id: string) => {
    setBusy(true);
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      await cloud.deleteEncryptedShare(token, id);
      setShares((prev) => prev.filter((s) => s.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-setting="cloudSync.sharesTitle">
      <Disclosure summary={t("cloudSync.sharesTitle")} open={open} onToggle={setOpen}>
        <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 10 }}>
          <p className="rm-sync-sub" style={{ margin: 0 }}>
            {t("cloudSync.sharesSub")}
          </p>
          {error ? (
            <div className="rm-sync-alert" role="alert">
              {error}
            </div>
          ) : null}

          <form className="rm-sync-panel" onSubmit={(e) => void handleCreateShare(e)}>
            <div className="rm-sync-form-row">
              <input
                type="text"
                className="input"
                placeholder={t("cloudSync.shareTitlePlaceholder")}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                disabled={busy}
              />
            </div>
            <div className="rm-sync-form-row" style={{ justifyContent: "space-between" }}>
              <Seg<CloudShareKind>
                label={t("cloudSync.sharesTitle")}
                value={kind}
                disabled={busy}
                options={[
                  ["markdown", "Markdown"],
                  ["spec", "Spec"],
                  ["turn", "Turn"],
                  ["genui", "GenUI"],
                ]}
                onChange={setKind}
              />
              <Seg<string>
                label="TTL"
                value={String(ttlDays)}
                disabled={busy}
                options={
                  isPaidPlan
                    ? [
                        ["1", "1d"],
                        ["7", "7d"],
                        ["30", "30d"],
                        ["90", "90d"],
                      ]
                    : [
                        ["1", "1d"],
                        ["7", "7d"],
                      ]
                }
                onChange={(v) => setTtlDays(Number(v))}
              />
            </div>
            <textarea
              className="input"
              rows={3}
              required
              placeholder={t("cloudSync.shareContentPlaceholder")}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              disabled={busy}
              style={{ resize: "vertical", minHeight: 72 }}
            />
            <div className="rm-sync-acts">
              <button type="submit" className="btn sm primary" disabled={busy || !content.trim()}>
                <Icon name="lock" cls="xs" />
                <span>{t("cloudSync.shareCreateCta")}</span>
              </button>
            </div>
          </form>

          {lastUrl ? (
            <div className="rm-sync-recovery-box">
              <code style={{ fontSize: 11.5 }}>{lastUrl}</code>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  void writeClipboardText(lastUrl);
                  api.overlays.toast(t("cloudSync.shareCopied"), { kind: "ok" });
                }}
              >
                <Icon name="copy" cls="xs" />
              </button>
            </div>
          ) : null}

          {shares.length > 0 ? (
            <div className="rm-sync-ns-list">
              {shares.map((s) => (
                <div key={s.id} className="rm-sync-ns-row">
                  <div className="rm-sync-ns-copy">
                    <span className="rm-sync-ns-title">
                      <code>/s/{s.id}</code> · {s.kind}
                    </span>
                    <span className="rm-sync-ns-sub">
                      {t("cloudSync.shareMeta", {
                        size: `${Math.max(1, Math.round(s.sizeBytes / 1024))} KB`,
                        expires: new Date(s.expiresAt).toLocaleDateString(),
                      })}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn xs ghost"
                    style={{ color: "var(--status-error)" }}
                    disabled={busy}
                    onClick={() => void handleDeleteShare(s.id)}
                  >
                    {t("cloudSync.shareRevoke")}
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </Disclosure>
    </div>
  );
}
