// E2EE Swap-Machine Blueprints & Portable Synced Assets Restore Drawer inside CloudSyncCard.
import { useEffect, useMemo, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { type PortableSyncSnapshot, readPortableSyncSnapshot } from "../model/use-cloud-e2ee-sync.ts";
import { saveClientFile } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";

type PortableTab = "workspace_blueprints" | "library" | "companion_personas";

function isSafeCloneUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return /^https:\/\/[^\s"'`]+$/i.test(trimmed) || /^git@[A-Za-z0-9._-]+:[^\s"'`]+$/.test(trimmed);
}

export function PortableAssetsPanel() {
  const api = useShell();
  const t = useT();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<PortableTab>("workspace_blueprints");
  const [snapshot, setSnapshot] = useState<PortableSyncSnapshot>(() => readPortableSyncSnapshot(api.platform));

  useEffect(() => {
    const refresh = () => setSnapshot(readPortableSyncSnapshot(api.platform));
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key.startsWith("ramulus.cloud.")) refresh();
    };
    if (open) refresh();
    window.addEventListener("storage", onStorage);
    window.addEventListener("ramulus:cloud-sync-updated", refresh);
    window.addEventListener("ramulus:cloud-auth-updated", refresh);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("ramulus:cloud-sync-updated", refresh);
      window.removeEventListener("ramulus:cloud-auth-updated", refresh);
    };
  }, [open, api.platform]);

  const counts = useMemo(
    () => ({
      workspace_blueprints: Object.keys(snapshot.workspace_blueprints).length,
      library: Object.keys(snapshot.library).length,
      companion_personas: Object.keys(snapshot.companion_personas).length,
    }),
    [snapshot],
  );
  const totalCount = counts.workspace_blueprints + counts.library + counts.companion_personas;

  const handleExportJson = () => {
    void saveClientFile(
      {
        filename: "ramulus-portable-sync-snapshot.json",
        text: JSON.stringify({ exportedAt: new Date().toISOString(), ...snapshot }, null, 2),
        mimeType: "application/json;charset=utf-8",
      },
      api.platform,
    ).then(() => {
      api.overlays.toast(t("cloudSync.portableExported"), { kind: "ok" });
    });
  };

  const tabs: Array<{ id: PortableTab; label: string; count: number }> = [
    { id: "workspace_blueprints", label: t("cloudSync.portableTabWorkspaces"), count: counts.workspace_blueprints },
    { id: "library", label: t("cloudSync.portableTabLibrary"), count: counts.library },
    { id: "companion_personas", label: t("cloudSync.portableTabCompanions"), count: counts.companion_personas },
  ];

  const activeEntries = Object.entries(snapshot[tab]);

  return (
    <Disclosure
      summary={`${t("cloudSync.portableTitle")}${totalCount > 0 ? ` (${totalCount})` : ""}`}
      open={open}
      onToggle={setOpen}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 10 }}>
        <div
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}
        >
          <p className="rm-sync-sub" style={{ margin: 0, flex: "1 1 220px" }}>
            {t("cloudSync.portableSub")}
          </p>
          {totalCount > 0 ? (
            <button type="button" className="btn xs ghost" onClick={handleExportJson}>
              <Icon name="download" cls="xs" />
              <span>{t("cloudSync.portableExportCta")}</span>
            </button>
          ) : null}
        </div>

        <div
          role="tablist"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 6,
          }}
        >
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={`btn xs ${tab === item.id ? "primary" : "ghost"}`}
              onClick={() => setTab(item.id)}
            >
              <span>{item.label}</span>
              <span style={{ opacity: 0.78 }}>{item.count}</span>
            </button>
          ))}
        </div>

        {activeEntries.length === 0 ? (
          <div className="rm-sync-panel">
            <span className="rm-sync-sub">{t("cloudSync.portableEmpty")}</span>
          </div>
        ) : (
          <div className="rm-sync-ns-list">
            {tab === "workspace_blueprints" &&
              activeEntries.map(([id, rec]) => {
                const name = typeof rec.name === "string" && rec.name ? rec.name : id;
                const branch = typeof rec.defaultBranch === "string" ? rec.defaultBranch : null;
                const remoteUrl = isSafeCloneUrl(rec.remoteUrl) ? rec.remoteUrl : null;
                const schedulesCount = Array.isArray(rec.schedules) ? rec.schedules.length : 0;
                return (
                  <div key={id} className="rm-sync-ns-row">
                    <div className="rm-sync-ns-copy">
                      <span className="rm-sync-ns-title">
                        {name}
                        {branch ? ` · ${branch}` : ""}
                      </span>
                      <span className="rm-sync-ns-sub">
                        {remoteUrl || t("cloudSync.portableNoRemote")}
                        {schedulesCount > 0
                          ? ` · ${t("cloudSync.portableSchedulesCount", { count: schedulesCount })}`
                          : ""}
                      </span>
                    </div>
                    <div className="rm-sync-acts">
                      {remoteUrl ? (
                        <>
                          <button
                            type="button"
                            className="btn xs primary"
                            onClick={() => {
                              api.actions.addWorkspace(null, {
                                initialMode: "clone",
                                initialCloneUrl: remoteUrl,
                                initialCloneBranch: branch,
                              });
                            }}
                          >
                            <Icon name="download" cls="xs" />
                            <span>{t("cloudSync.portableCloneNow")}</span>
                          </button>
                          <button
                            type="button"
                            className="btn xs ghost"
                            onClick={() => {
                              void writeClipboardText(`git clone ${remoteUrl}`).then(() => {
                                api.overlays.toast(t("cloudSync.portableCloneCopied"), { kind: "ok" });
                              });
                            }}
                          >
                            <Icon name="copy" cls="xs" />
                            <span>{t("cloudSync.portableCopyClone")}</span>
                          </button>
                        </>
                      ) : null}
                    </div>
                  </div>
                );
              })}

            {tab === "library" &&
              activeEntries.map(([id, rec]) => {
                const name = typeof rec.name === "string" && rec.name ? rec.name : id;
                const kind = typeof rec.kind === "string" ? rec.kind : "asset";
                const desc = typeof rec.description === "string" ? rec.description : "";
                return (
                  <div key={id} className="rm-sync-ns-row">
                    <div className="rm-sync-ns-copy">
                      <span className="rm-sync-ns-title">
                        {name} · <code>{kind}</code>
                      </span>
                      {desc ? <span className="rm-sync-ns-sub">{desc}</span> : null}
                    </div>
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => {
                        const text = typeof rec.content === "string" ? rec.content : JSON.stringify(rec, null, 2);
                        void writeClipboardText(text).then(() => {
                          api.overlays.toast(t("cloudSync.portableCopied"), { kind: "ok" });
                        });
                      }}
                    >
                      <Icon name="copy" cls="xs" />
                      <span>{t("cloudSync.portableCopy")}</span>
                    </button>
                  </div>
                );
              })}

            {tab === "companion_personas" &&
              activeEntries.map(([id, rec]) => {
                const name = typeof rec.name === "string" && rec.name ? rec.name : id;
                const persona = rec.persona as { slug?: unknown } | undefined;
                const slug = typeof persona?.slug === "string" ? persona.slug : null;
                return (
                  <div key={id} className="rm-sync-ns-row">
                    <div className="rm-sync-ns-copy">
                      <span className="rm-sync-ns-title">{name}</span>
                      {slug ? <span className="rm-sync-ns-sub">@{slug}</span> : null}
                    </div>
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => {
                        void writeClipboardText(JSON.stringify(rec, null, 2)).then(() => {
                          api.overlays.toast(t("cloudSync.portableCopied"), { kind: "ok" });
                        });
                      }}
                    >
                      <Icon name="copy" cls="xs" />
                      <span>{t("cloudSync.portableCopy")}</span>
                    </button>
                  </div>
                );
              })}
          </div>
        )}
      </div>
    </Disclosure>
  );
}
