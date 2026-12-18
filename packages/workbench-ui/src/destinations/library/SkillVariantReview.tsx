import { useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { useShell } from "../../shell/context.ts";
import type { AggregatedNativeItem } from "./aggregate.ts";
import { rawLibraryId } from "./target-catalog.ts";

export function SkillVariantReview({
  group,
  changed,
  disabled,
}: {
  group: AggregatedNativeItem;
  changed: () => void;
  disabled: boolean;
}) {
  const t = useT();
  const api = useShell();
  return (
    <button
      type="button"
      className="btn xs"
      disabled={disabled}
      onClick={() =>
        api.overlays.dialog((close) => <Review group={group} changed={changed} close={close} />, {
          title: t("library.variant.title"),
          sub: group.name,
          cls: "library-editor-dialog",
        })
      }
    >
      {t("library.variant.title")}
    </button>
  );
}

function Review({ group, changed, close }: { group: AggregatedNativeItem; changed: () => void; close: () => void }) {
  const host = useHostStore();
  const t = useT();
  const api = useShell();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const library = useHostTree((s) => s.library.find((e) => rawLibraryId(e.id) === group.libraryEntryId)?.resource);
  const item = group.primary;
  const importedAs = item.meta?.skillImportedAs;
  const files = [
    ["+", item.meta?.skillAdded],
    ["−", item.meta?.skillRemoved],
    ["~", item.meta?.skillChanges],
  ].flatMap(([symbol, paths]) => (paths ? paths.split("\n").map((path) => `${symbol} ${path}`) : []));
  const copy = async () => {
    if (busy || importedAs || !host.client.librarySkillsInstall) return;
    setBusy(true);
    setError("");
    try {
      const res = await host.client.librarySkillsInstall({
        source: item.path,
        subpaths: [""],
        targets: [],
        coexistOnConflict: true,
        replaceExisting: false,
        linkLocal: false,
      });
      const added = res.installed[0];
      if (!added) {
        setError(t("library.market.alreadyInstalled", { name: item.name }));
        return;
      }
      api.overlays.toast(t("library.market.installedToast", { name: added.name }), { kind: "ok" });
      changed();
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="lib-modal-shell">
      <div className="lib-modal-scroll">
        {library?.kind === "skill" ? (
          <div className="lib-template-card">
            <strong>{library.name}</strong>
            <p>{library.description}</p>
          </div>
        ) : item.meta?.skillReference ? (
          <div className="lib-template-card">
            <strong className="mono">{item.meta.skillReference}</strong>
          </div>
        ) : null}
        <div className="lib-template-card">
          <strong className="mono">{item.path}</strong>
          <p>{item.summary}</p>
        </div>
        <h3>{t("library.variant.files")}</h3>
        {files.length ? (
          <pre className="lib-code-preview">
            {files.join("\n")}
            {Number(item.meta?.skillChangeCount) > files.length ? "\n…" : ""}
          </pre>
        ) : (
          <p>{t("library.variant.unknown")}</p>
        )}
        {importedAs ? (
          <p>{t("library.market.alreadyInstalled", { name: importedAs })}</p>
        ) : host.client.librarySkillsInstall ? (
          <p className="dim">{t("library.variant.explain")}</p>
        ) : null}
        {error ? (
          <div role="alert" className="notice err">
            {error}
          </div>
        ) : null}
      </div>
      <div className="dlg-f">
        <button type="button" className="btn" onClick={close} disabled={busy}>
          {t("library.variant.keep")}
        </button>
        {!importedAs && host.client.librarySkillsInstall ? (
          <button type="button" className="btn primary" disabled={busy} onClick={() => void copy()}>
            {busy ? <span className="spin" /> : null}
            {t("library.skill.copyLocal")}
          </button>
        ) : null}
      </div>
    </div>
  );
}
