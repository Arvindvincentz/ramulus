import "./companion-dest-styles.ts";
import { memoryPreferenceSection, normalizeMemoryPath, renderDefaultMemoryMd } from "@ramulus/companion";
import type {
  CompanionMemoryFileContent,
  CompanionMemoryRun,
  CompanionMemoryTopicFile,
  CompanionRef,
  CompanionSummary,
} from "@ramulus/core";
import { formatDate, formatDateTime, formatList } from "@ramulus/i18n/runtime";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell, useTabHidden } from "../shell/context.ts";
import { newId } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { WizardFooter, WizardSection, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import { sameCompanionRef, useCompanionActions, useCompanionMemory, useCompanionsDirectory } from "./use-companion.ts";

type Memory = ReturnType<typeof useCompanionMemory>;

function WriteMemoryDialog({
  file,
  loaded,
  memory,
  core,
  onClose,
  onSaved,
}: {
  file: CompanionMemoryTopicFile | undefined;
  loaded: CompanionMemoryFileContent | null;
  memory: Memory;
  core: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState(loaded?.frontmatter.title ?? file?.title ?? "");
  const preferences = core ? memoryPreferenceSection(loaded?.content ?? renderDefaultMemoryMd()) : null;
  const [content, setContent] = useState(preferences?.content ?? (core ? loaded?.content : loaded?.body) ?? "");
  const [pinned, setPinned] = useState(loaded?.frontmatter.pinned ?? false);
  const [expires, setExpires] = useState(loaded?.frontmatter.expires ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const alertRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) alertRef.current?.scrollIntoView({ block: "nearest" });
  }, [error]);

  const canSave = Boolean((core || title.trim()) && (content.trim() || preferences?.content));
  const save = async () => {
    if (!canSave || busy) return;
    const name = title.trim();
    // Keep the existing path on rename. Never use a new note to replace a namesake.
    const relPath = file?.relPath ?? (core ? "MEMORY.md" : (normalizeMemoryPath(name) ?? `memory/${newId("note")}.md`));
    if (
      !file &&
      memory.overview?.files.some(
        (f) => f.relPath.toLowerCase() === relPath.toLowerCase() || (!core && f.tier === "warm" && f.title === name),
      )
    ) {
      setError(t("companion.memory.duplicateName"));
      return;
    }
    setBusy(true);
    setError(null);
    const failure = await memory.writeMemory({
      tier: core ? "hot" : "warm",
      relPath,
      mode: "replace",
      content: preferences ? preferences.replace(content) : content.trim(),
      ...(!core ? { title: name, indexSummary: name, pinned, expires: expires || null } : {}),
    });
    if (failure) {
      setError(failure);
      setBusy(false);
      return;
    }
    onSaved();
    onClose();
  };

  return (
    <form
      className="wiz-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="wiz-body">
        {!core ? (
          <WizardSection title={t("common.name")}>
            <input
              className="input"
              aria-label={t("common.name")}
              placeholder={t("companion.memory.namePlaceholder")}
              value={title}
              maxLength={160}
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
            />
          </WizardSection>
        ) : null}
        <WizardSection title={t("companion.memory.content")}>
          <textarea
            className="input"
            aria-label={t("companion.memory.content")}
            rows={8}
            value={content}
            disabled={busy}
            placeholder={t("companion.memory.contentPlaceholder")}
            onChange={(event) => setContent(event.target.value)}
          />
        </WizardSection>
        {!core ? (
          <Disclosure variant="section" summary={t("companion.memory.options")} bodyClassName="companion-memory-list">
            <WizardToggleList>
              <WizardToggleRow
                icon="pin"
                title={t("companion.memory.pin")}
                checked={pinned}
                disabled={busy}
                onChange={setPinned}
              />
            </WizardToggleList>
            <WizardSection title={t("companion.memory.expiresOn")}>
              <input
                className="input"
                type="date"
                value={expires}
                aria-label={t("companion.memory.expiresOn")}
                disabled={busy}
                onChange={(event) => setExpires(event.target.value)}
              />
            </WizardSection>
          </Disclosure>
        ) : null}
        {error ? (
          <div ref={alertRef} className="notice err" role="alert">
            {error}
          </div>
        ) : null}
      </div>
      <WizardFooter
        onCancel={onClose}
        cancelDisabled={busy}
        primaryLabel={t("common.save")}
        primaryDisabled={!canSave}
        primaryBusy={busy}
      />
    </form>
  );
}

export interface CompanionWorkspaceMemoryViewProps {
  companionRef?: CompanionRef | null;
}

export function CompanionWorkspaceMemoryView({ companionRef }: CompanionWorkspaceMemoryViewProps) {
  const { allCompanions, primaryCompanion } = useCompanionsDirectory();
  const companion = companionRef
    ? allCompanions.find((item) => sameCompanionRef(companionRef, item))
    : primaryCompanion;
  return companion ? (
    <MemoryPage
      key={JSON.stringify([companion.hostId, companion.dataEpoch, companion.companionId])}
      companion={companion}
    />
  ) : null;
}

function MemoryPage({ companion }: { companion: CompanionSummary }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const conn = useConnectionOverview();
  const { companionId } = companion;
  const { exec, openFile, openPanel } = useCompanionActions();
  const memory = useCompanionMemory(companion);
  const { overview, files, snapshots, loading, error, refresh } = memory;
  const [archived, setArchived] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [draggingInbox, setDraggingInbox] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inboxInputRef = useRef<HTMLInputElement>(null);
  const hidden = useTabHidden();
  const editorRead = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    if (hidden) return;
    return () => editorRead.current?.abort();
  }, [hidden]);

  const q = filterText.trim().toLowerCase();
  const visibleFiles = files.filter(
    (file) =>
      (file.tier === "archive") === archived &&
      (!q || `${file.relPath} ${file.topic} ${file.title} ${file.summary}`.toLowerCase().includes(q)),
  );
  const disabled = !conn.online || busy || !overview || loading || Boolean(error);

  const openEditor = async (file?: CompanionMemoryTopicFile, core = file?.tier === "hot") => {
    setErrorMsg(null);
    let loaded: CompanionMemoryFileContent | null = null;
    if (file) {
      const request = new AbortController();
      editorRead.current = request;
      setBusy(true);
      try {
        loaded = await memory.readMemoryFile(file.relPath, request.signal);
        if (request.signal.aborted) return;
        if (!loaded) {
          setErrorMsg(t("companion.actionRequiresHost"));
          return;
        }
      } catch (err) {
        if (!request.signal.aborted) setErrorMsg(formatUserError(err, t));
        return;
      } finally {
        editorRead.current = null;
        setBusy(false);
      }
    }
    api.overlays.dialog(
      (close) => (
        <WriteMemoryDialog
          file={file}
          loaded={loaded}
          memory={memory}
          core={core}
          onClose={close}
          onSaved={() => {
            setArchived(false);
            setFilterText("");
            api.overlays.toast(t("companion.memory.saved"), { kind: "ok" });
          }}
        />
      ),
      { title: core ? t("companion.memory.tier.hot") : file ? file.title : t("companion.memory.new"), cls: "wiz" },
    );
  };

  const run = async (action: () => Promise<string | null>) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const failure = await action();
      if (failure) api.overlays.toast(failure, { kind: "err" });
    } finally {
      setBusy(false);
    }
  };

  const forget = async (file: CompanionMemoryTopicFile) => {
    if (
      await api.overlays.confirm({
        title: t("companion.memory.deleteConfirm", { title: file.title }),
        body: t("companion.memory.deleteBody"),
        ok: t("companion.memory.forget"),
        danger: true,
      })
    ) {
      await run(() => memory.deleteMemory(file.relPath));
    }
  };

  const showActions = (anchor: HTMLElement, file: CompanionMemoryTopicFile) => {
    const items: MenuItem[] = [
      {
        label: t("context.drawer.openFile"),
        icon: "file",
        sub: file.relPath,
        run: () => openFile(file.relPath, { companionId }),
      },
    ];
    if (file.tier === "warm") {
      items.push(
        {
          label: file.pinned ? t("companion.memory.unpin") : t("companion.memory.pin"),
          icon: "pin",
          disabled,
          run: () => void run(() => memory.pinMemory(file.relPath, !file.pinned)),
        },
        {
          label: t("companion.matters.archive"),
          icon: "archive",
          disabled,
          run: () => void run(() => memory.archiveMemory(file.relPath)),
        },
      );
    }
    api.overlays.menu(anchor, items, { align: "end" });
  };

  const restore = async (snapshot: CompanionMemoryRun) => {
    if (
      await api.overlays.confirm({
        title: t("companion.memory.restoreConfirm"),
        body: t("companion.memory.restoreBody", { files: formatList(snapshot.changedFiles, locale) }),
        ok: t("companion.memory.compact.rollback"),
        danger: true,
      })
    ) {
      await run(() => memory.rollbackMemoryRun(snapshot.runId));
    }
  };

  const handleUploadInbox = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || !companionId) return;
    setErrorMsg(null);
    const companionUploadFn = api.host.client.companion?.uploadAttachment;
    const targetWs = (api.host.getState().workspaces ?? [])[0]?.id ?? "";
    const wsUploadFn = api.host.client.uploadAttachment;
    if (!companionUploadFn && (!wsUploadFn || !targetWs)) {
      setErrorMsg(t("companion.actionRequiresHost"));
      return;
    }
    try {
      const uploaded = [];
      for (const file of Array.from(fileList)) {
        const isImg = file.type.startsWith("image/");
        const payload = {
          data: file,
          name: file.name || "file",
          mime: file.type || "application/octet-stream",
          kind: isImg ? ("image" as const) : ("file" as const),
        };
        const ref = companionUploadFn
          ? await companionUploadFn(companionId, payload)
          : wsUploadFn
            ? await wsUploadFn(targetWs, payload)
            : undefined;
        if (ref) uploaded.push(ref);
      }
      if (uploaded.length > 0) {
        const res = await exec("companion.send", {
          companionId,
          text: uploaded.map((a) => a.name).join(", "),
          attachments: uploaded,
          mode: "queue",
        });
        if (res.error) setErrorMsg(res.error);
      }
    } catch (err) {
      setErrorMsg(formatUserError(err, t));
    } finally {
      if (inboxInputRef.current) inboxInputRef.current.value = "";
    }
  };

  return (
    <div className="companion-doc-scroll">
      <div className="companion-doc">
        {!conn.online ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}
        <header className="companion-page-head">
          <div>
            <div className="eyebrow">
              <Icon name="lock" cls="xs" />
              <span>{t("companion.panel.memoryPrivateBadge")}</span>
            </div>
            <h1>{t("companion.memory")}</h1>
            <p className="lead">{t("companion.memory.lead")}</p>
          </div>
          <div className="companion-page-head-acts">
            <button
              type="button"
              className="ibtn"
              aria-label={t("companion.action.refresh")}
              data-tip={t("companion.action.refresh")}
              disabled={loading || busy}
              onClick={() => void refresh()}
            >
              <Icon name="reload" cls="sm" />
            </button>
            <button type="button" className="btn primary sm" disabled={disabled} onClick={() => void openEditor()}>
              <Icon name="plus" cls="xs" />
              <span>{t("companion.memory.new")}</span>
            </button>
          </div>
        </header>
        {errorMsg || error ? (
          <div className="notice err" role="alert">
            <span>{errorMsg ?? error}</span>
            <button
              type="button"
              className="btn xs ghost"
              disabled={loading}
              onClick={() => {
                setErrorMsg(null);
                void refresh();
              }}
            >
              {t("common.retry")}
            </button>
          </div>
        ) : null}

        <section className="companion-card" aria-label={t("companion.memory")} aria-busy={busy || loading}>
          <div className="companion-section-head">
            <fieldset className="seg" aria-label={t("companion.memory")}>
              <button type="button" aria-pressed={!archived} onClick={() => setArchived(false)}>
                {t("companion.memory.current")}
              </button>
              <button type="button" aria-pressed={archived} onClick={() => setArchived(true)}>
                {t("companion.memory.tier.archive")}
              </button>
            </fieldset>
            <input
              type="search"
              className="input companion-memory-search"
              aria-label={t("companion.memory.search")}
              value={filterText}
              placeholder={t("companion.memory.search")}
              onChange={(e) => setFilterText(e.target.value)}
            />
          </div>
          {loading && !overview ? (
            <SurfacePending variant="lines" labelKey="file.loading" />
          ) : visibleFiles.length === 0 ? (
            overview ? (
              <div className="empty-note">
                {t(q || archived ? "companion.search.noMatches" : "companion.memory.emptyBody")}
              </div>
            ) : null
          ) : (
            <div className="companion-memory-list">
              {visibleFiles.map((file) => (
                <article
                  key={file.relPath}
                  aria-label={file.title}
                  className={`companion-memory-entry${file.pinned ? " is-pinned" : ""}`}
                >
                  <div className="companion-memory-entry-top">
                    <div className="companion-memory-badges">
                      {file.secretWarning ? <Icon name="shield" cls="xs" /> : null}
                      <b>{file.title}</b>
                      {file.pinned ? <span className="tag">{t("companion.memory.pinned")}</span> : null}
                      {file.expires ? (
                        <span className="tag">
                          {t("companion.memory.expires", {
                            date: formatDate(new Date(`${file.expires}T00:00:00`), locale),
                          })}
                        </span>
                      ) : null}
                    </div>
                    <div className="companion-page-head-acts">
                      {file.tier !== "archive" ? (
                        <button
                          type="button"
                          className="btn xs ghost"
                          disabled={disabled}
                          onClick={() => void openEditor(file)}
                        >
                          {t("common.edit")}
                        </button>
                      ) : null}
                      {file.tier !== "hot" ? (
                        <button
                          type="button"
                          className="btn xs ghost"
                          disabled={disabled}
                          onClick={() => void forget(file)}
                        >
                          {t("companion.memory.forget")}
                        </button>
                      ) : null}
                      {file.tier === "warm" ? (
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("common.more")}
                          data-tip={t("common.more")}
                          onClick={(event) => showActions(event.currentTarget, file)}
                        >
                          <Icon name="more" cls="xs" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="ibtn sm"
                          aria-label={t("context.drawer.openFile")}
                          data-tip={t("context.drawer.openFile")}
                          onClick={() => openFile(file.relPath, { companionId })}
                        >
                          <Icon name="file" cls="xs" />
                        </button>
                      )}
                    </div>
                  </div>
                  {file.summary ? <p>{file.summary}</p> : null}
                </article>
              ))}
            </div>
          )}
        </section>

        {snapshots.length > 0 ? (
          <Disclosure variant="card" summary={t("companion.memory.history")} bodyClassName="companion-memory-list">
            {snapshots.map((snapshot) => (
              <div key={snapshot.runId} className="companion-memory-entry-top">
                <div className="companion-memory-version">
                  <b>{formatDateTime(snapshot.createdAt, locale)}</b>
                  <span className="muted">{formatList(snapshot.changedFiles, locale)}</span>
                </div>
                <button type="button" className="btn xs" disabled={disabled} onClick={() => void restore(snapshot)}>
                  <Icon name="undo" cls="xs" />
                  <span>{t("companion.memory.compact.rollback")}</span>
                </button>
              </div>
            ))}
          </Disclosure>
        ) : null}

        <Disclosure variant="card" summary={t("common.more")} bodyClassName="companion-memory-list">
          <div className="companion-page-head-acts">
            {!files.some((file) => file.tier === "hot") ? (
              <button
                type="button"
                className="btn sm"
                disabled={disabled}
                onClick={() =>
                  void openEditor(
                    overview?.files.find((file) => file.tier === "hot"),
                    true,
                  )
                }
              >
                {t("companion.memory.tier.hot")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn sm"
              disabled={disabled}
              onClick={() => void run(() => memory.organizeMemory("sweep"))}
            >
              {t("companion.memory.sweep")}
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={disabled}
              onClick={() => void run(() => memory.organizeMemory("extract"))}
            >
              <Icon name="spark" cls="xs" />
              <span>{t("companion.memory.compact.run")}</span>
            </button>
          </div>
          <div className="companion-section-head">
            <div>
              <h2>{t("companion.inspector.fileTree")}</h2>
              <span className="muted mono" style={{ fontSize: "var(--text-caption)", overflowWrap: "anywhere" }}>
                {companion.workspacePath}
              </span>
            </div>
            <div className="companion-page-head-acts">
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("MEMORY.md", { companionId: companion.companionId })}
              >
                <Icon name="file" cls="xs" />
                <span>MEMORY.md</span>
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("SOUL.md", { companionId: companion.companionId })}
              >
                <Icon name="file" cls="xs" />
                <span>SOUL.md</span>
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("AGENTS.md", { companionId: companion.companionId })}
              >
                <Icon name="file" cls="xs" />
                <span>AGENTS.md</span>
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  openPanel("files");
                  api.setRight(true);
                }}
              >
                <Icon name="folderOpen" cls="xs" />
                <span>{t("companion.panel.files")}</span>
              </button>
            </div>
          </div>

          <label
            className={`companion-dropzone${draggingInbox ? " is-drag" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDraggingInbox(true);
            }}
            onDragLeave={() => setDraggingInbox(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDraggingInbox(false);
              void handleUploadInbox(e.dataTransfer.files);
            }}
          >
            <div>
              <b>inbox/</b>
              <div className="muted" style={{ fontSize: "var(--text-caption)" }}>
                {t("comp.attachFiles")}
              </div>
            </div>
            <div>
              <input
                ref={inboxInputRef}
                type="file"
                multiple
                hidden
                onChange={(e) => void handleUploadInbox(e.target.files)}
              />
              <span className="btn sm">
                <Icon name="importData" cls="xs" />
                <span>{t("comp.attachFiles")}</span>
              </span>
            </div>
          </label>
        </Disclosure>
      </div>
    </div>
  );
}
