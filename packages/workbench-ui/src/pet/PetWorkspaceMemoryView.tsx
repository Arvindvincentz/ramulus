import "./pet-dest-styles.ts";
import type {
  PetCompactionProposal,
  PetMemoryConfidence,
  PetMemoryEntry,
  PetMemoryImportance,
  PetMemoryTier,
  PetRef,
} from "@ramulus/core";
import { useMemo, useRef, useState } from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { WizardFooter, WizardSection } from "../ui/Wizard.tsx";
import { PetOfflineBanner } from "./PetCreateWizard.tsx";
import {
  rawPetId,
  resolvePetFromList,
  usePetActions,
  usePetMemory,
  usePetSummary,
  usePetsDirectory,
} from "./use-pet.ts";

const MEMORY_TIERS: readonly PetMemoryTier[] = ["hot", "warm", "archive"];
const MEMORY_IMPORTANCE: readonly PetMemoryImportance[] = ["critical", "high", "normal", "ephemeral"];
const MEMORY_CONFIDENCE: readonly PetMemoryConfidence[] = ["user_confirmed", "observed", "inferred"];

function UpsertMemoryDialog({
  initialTier,
  existing,
  onSave,
  onClose,
}: {
  initialTier: PetMemoryTier;
  existing?: PetMemoryEntry | undefined;
  onSave: (input: {
    tier: PetMemoryTier;
    topic: string;
    text: string;
    importance: PetMemoryImportance;
    confidence: PetMemoryConfidence;
    supersedes?: string;
  }) => Promise<boolean>;
  onClose: () => void;
}) {
  const t = useT();
  const [memTier, setMemTier] = useState<PetMemoryTier>(existing?.tier ?? initialTier);
  const [topic, setTopic] = useState(existing?.topic ?? "");
  const [text, setText] = useState(existing?.text ?? "");
  const [importance, setImportance] = useState<PetMemoryImportance>(existing?.importance ?? "normal");
  const [confidence, setConfidence] = useState<PetMemoryConfidence>(existing?.confidence ?? "user_confirmed");
  const [busy, setBusy] = useState(false);

  return (
    <div className="wiz-form">
      <div className="wiz-body">
        <WizardSection title={t("pet.memory")}>
          <fieldset className="seg" aria-label={t("pet.memory")}>
            {MEMORY_TIERS.map((tierOpt) => (
              <button
                key={tierOpt}
                type="button"
                aria-pressed={memTier === tierOpt}
                onClick={() => setMemTier(tierOpt)}
              >
                {t(`pet.memory.tier.${tierOpt}`)}
              </button>
            ))}
          </fieldset>
        </WizardSection>

        <WizardSection title={t("pet.memory.namePlaceholder")}>
          <input className="input" value={topic} onChange={(e) => setTopic(e.target.value)} />
        </WizardSection>

        <WizardSection title={t("pet.memory.contentPlaceholder")}>
          <textarea className="input" rows={4} value={text} onChange={(e) => setText(e.target.value)} />
        </WizardSection>

        <WizardSection title={t("pet.memory.imp.normal")}>
          <fieldset className="seg" aria-label={t("pet.memory.imp.normal")}>
            {MEMORY_IMPORTANCE.map((imp) => (
              <button key={imp} type="button" aria-pressed={importance === imp} onClick={() => setImportance(imp)}>
                {t(`pet.memory.imp.${imp}`)}
              </button>
            ))}
          </fieldset>
        </WizardSection>

        <WizardSection title={t("pet.memory.conf.user_confirmed")}>
          <fieldset className="seg" aria-label={t("pet.memory.conf.user_confirmed")}>
            {MEMORY_CONFIDENCE.map((conf) => (
              <button key={conf} type="button" aria-pressed={confidence === conf} onClick={() => setConfidence(conf)}>
                {t(`pet.memory.conf.${conf}`)}
              </button>
            ))}
          </fieldset>
        </WizardSection>
      </div>

      <WizardFooter
        onCancel={onClose}
        primaryType="button"
        primaryLabel={t("common.save")}
        primaryDisabled={!topic.trim() || !text.trim() || busy}
        onPrimary={() => {
          if (!topic.trim() || !text.trim()) return;
          setBusy(true);
          void onSave({
            tier: memTier,
            topic: topic.trim(),
            text: text.trim(),
            importance,
            confidence,
            ...(existing?.id ? { supersedes: existing.id } : {}),
          })
            .then((ok) => {
              if (ok) onClose();
            })
            .finally(() => setBusy(false));
        }}
      />
    </div>
  );
}

const HOT_MEMORY_BUDGET_BYTES = 4096;

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export interface PetWorkspaceMemoryViewProps {
  petRef?: PetRef | null;
}

export function PetWorkspaceMemoryView({ petRef }: PetWorkspaceMemoryViewProps) {
  const api = useShell();
  const t = useT();
  const conn = useConnectionOverview();

  const { allPets, primaryPet } = usePetsDirectory();
  const summaryState = usePetSummary(petRef);
  const pet = summaryState.pet ?? resolvePetFromList(allPets, petRef, primaryPet?.petId) ?? null;
  const petId = pet?.petId ?? (petRef ? rawPetId(petRef.petId) : null);
  const { exec, openFile, openPanel } = usePetActions();

  const [tier, setTier] = useState<PetMemoryTier | "all">("all");
  const [search, setSearch] = useState("");
  const [draggingInbox, setDraggingInbox] = useState(false);
  const [secretError, setSecretError] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busyCompaction, setBusyCompaction] = useState(false);
  const [conflictChoices, setConflictChoices] = useState<
    Record<string, Record<string, "keep_existing" | "accept_incoming" | "keep_both">>
  >({});

  const inboxInputRef = useRef<HTMLInputElement>(null);

  const {
    entries,
    hotMemory,
    compactions,
    loading: memLoading,
    error: memError,
    refresh: refreshMem,
    upsertMemory,
    pinMemory,
    forgetMemory,
    compactRun,
    compactApply,
    compactRollback,
  } = usePetMemory(petId, {
    ...(tier !== "all" ? { tier } : {}),
    ...(search.trim() ? { q: search.trim() } : {}),
  });

  const hotUsedBytes = useMemo(() => {
    if (hotMemory?.markdown) return utf8Bytes(hotMemory.markdown);
    return entries.filter((e) => e.tier === "hot").reduce((sum, e) => sum + utf8Bytes(`${e.topic}\n${e.text}`), 0);
  }, [entries, hotMemory?.markdown]);

  const hotRatio = Math.min(1, hotUsedBytes / HOT_MEMORY_BUDGET_BYTES);
  const hotPct = Math.min(100, Math.round(hotRatio * 100));

  const openUpsertMemoryDialog = (existing?: PetMemoryEntry) => {
    api.overlays.dialog(
      (close) => (
        <UpsertMemoryDialog
          initialTier={tier === "all" ? "warm" : tier}
          existing={existing}
          onClose={close}
          onSave={async (input) => {
            setSecretError(null);
            setErrorMsg(null);
            const res = await upsertMemory(input);
            if (res.error) {
              if (res.error.toLowerCase().includes("secret")) {
                setSecretError(t("pet.memory.secretBlocked"));
              } else {
                setErrorMsg(res.error);
              }
              return false;
            }
            return true;
          }}
        />
      ),
      { title: existing ? t("common.edit") : t("pet.memory.upsert"), cls: "wiz" },
    );
  };

  const handleRunCompaction = async (dryRun: boolean) => {
    setBusyCompaction(true);
    setErrorMsg(null);
    try {
      const res = await compactRun(dryRun);
      if (res.error) setErrorMsg(res.error);
    } finally {
      setBusyCompaction(false);
    }
  };

  const handleUploadInbox = async (files: FileList | null) => {
    if (!files || files.length === 0 || !petId) return;
    setErrorMsg(null);
    const petUploadFn = api.host.client.pet?.uploadAttachment;
    const targetWs = (api.host.getState().workspaces ?? [])[0]?.id ?? "";
    const wsUploadFn = api.host.client.uploadAttachment;
    if (!petUploadFn && (!wsUploadFn || !targetWs)) {
      setErrorMsg(t("pet.actionRequiresHost"));
      return;
    }
    try {
      const uploaded = [];
      for (const file of Array.from(files)) {
        const isImg = file.type.startsWith("image/");
        const payload = {
          data: file,
          name: file.name || "file",
          mime: file.type || "application/octet-stream",
          kind: isImg ? ("image" as const) : ("file" as const),
        };
        const ref = petUploadFn
          ? await petUploadFn(petId, payload)
          : wsUploadFn
            ? await wsUploadFn(targetWs, payload)
            : undefined;
        if (ref) uploaded.push(ref);
      }
      if (uploaded.length > 0) {
        const res = await exec("pet.send", {
          petId,
          text: uploaded.map((a) => a.name).join(", "),
          attachments: uploaded,
          mode: "queue",
        });
        if (res.error) setErrorMsg(res.error);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t("pet.err.uploadFailed"));
    } finally {
      if (inboxInputRef.current) inboxInputRef.current.value = "";
    }
  };

  if (!pet) return null;

  return (
    <div className="pet-doc-scroll">
      <div className="pet-doc">
        {!conn.online ? (
          <PetOfflineBanner message={conn.tipText || conn.statusText || t("pet.hostOfflineBanner")} />
        ) : null}

        <header className="pet-page-head">
          <div>
            <div className="eyebrow">
              <Icon name="folder" cls="xs" />
              <span>{t("pet.view.workspace")}</span>
            </div>
            <h1>{t("pet.workspace")}</h1>
            <p className="lead">{t("pet.memory.lead")}</p>
          </div>
          <div className="pet-page-head-acts">
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                void refreshMem();
              }}
            >
              <Icon name="reload" cls="xs" />
              <span>{t("pet.action.refresh")}</span>
            </button>
            <button type="button" className="btn primary sm" onClick={() => openUpsertMemoryDialog()}>
              <Icon name="plus" cls="xs" />
              <span>{t("pet.memory.upsert")}</span>
            </button>
          </div>
        </header>

        {secretError ? (
          <div className="pet-secret-alert" role="alert">
            <Icon name="shield" cls="xs" />
            <span style={{ flex: 1 }}>{secretError}</span>
            <button type="button" className="btn xs ghost" onClick={() => setSecretError(null)}>
              {t("common.close")}
            </button>
          </div>
        ) : null}

        {errorMsg || memError ? (
          <div className="notice err" role="alert">
            <span>{errorMsg ?? memError}</span>
            {errorMsg ? (
              <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
                {t("common.close")}
              </button>
            ) : null}
          </div>
        ) : null}

        {/* 1. Hot Memory Health Card & Compaction */}
        <section className="pet-memory-health">
          <div className="pet-memory-health-top">
            <div>
              <h2>{t("pet.memory.hotBudget", { used: hotUsedBytes, limit: HOT_MEMORY_BUDGET_BYTES })}</h2>
              <span className="muted" style={{ fontSize: "var(--text-caption)" }}>
                MEMORY.md ({formatBytes(hotUsedBytes)} / 4.0 KiB)
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span className={`tag num${hotRatio >= 1 ? " err" : hotRatio >= 0.8 ? " att" : " ok"}`}>
                {formatBytes(hotUsedBytes)} / 4.0 KiB ({hotPct}%)
              </span>
              <button
                type="button"
                className="btn sm"
                disabled={busyCompaction}
                onClick={() => void handleRunCompaction(true)}
              >
                {t("pet.memory.compact.dryRun")}
              </button>
              <button
                type="button"
                className="btn sm primary"
                disabled={busyCompaction}
                onClick={() => void handleRunCompaction(false)}
              >
                <Icon name="spark" cls="xs" />
                <span>{t("pet.memory.compact.run")}</span>
              </button>
            </div>
          </div>

          <div className="pet-budget-track">
            <div
              className="pet-budget-fill"
              data-status={hotRatio >= 1 ? "over_100" : hotRatio >= 0.8 ? "warn_80" : "ok"}
              style={{ width: `${hotPct}%` }}
            />
          </div>
        </section>

        {/* 2. Semantic Compaction Proposals & Diff Review */}
        {compactions.length > 0 ? (
          <section className="pet-card">
            <div className="pet-section-head">
              <h2>{t("pet.memory.compact.title")}</h2>
              <span className="tag num">{compactions.length}</span>
            </div>
            {compactions.map((prop: PetCompactionProposal) => {
              const resolutions = conflictChoices[prop.proposalId] ?? {};
              return (
                <div key={prop.proposalId} className="pet-card is-subtle" style={{ padding: 12 }}>
                  <div className="pet-section-head">
                    <div>
                      <b>{t("pet.memory.compact.mergedCount", { n: prop.mergedCount })}</b>
                      <div className="muted" style={{ fontSize: "var(--text-caption)" }}>
                        {t(`pet.memory.compact.status.${prop.status}`)} ·{" "}
                        {t("pet.memory.compact.archivedCount", { n: prop.deterministicArchivedIds.length })}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      {prop.status === "pending" ? (
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() => void compactApply(prop.proposalId, resolutions)}
                        >
                          {t("pet.memory.compact.apply")}
                        </button>
                      ) : null}
                      {prop.status === "applied" ? (
                        <button type="button" className="btn sm" onClick={() => void compactRollback(prop.proposalId)}>
                          <Icon name="undo" cls="xs" />
                          <span>{t("pet.memory.compact.rollback")}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {prop.conflicts.length > 0 ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <span className="muted" style={{ fontSize: "var(--text-caption)" }}>
                        {t("pet.memory.compact.conflicts", { n: prop.conflicts.length })}
                      </span>
                      {prop.conflicts.map((conflict) => {
                        const chosen = resolutions[conflict.conflictId] ?? "keep_existing";
                        return (
                          <div key={conflict.conflictId} className="pet-memory-entry">
                            <div className="pet-memory-entry-top">
                              <b>{conflict.existing.topic}</b>
                              <div className="seg">
                                <button
                                  type="button"
                                  aria-pressed={chosen === "keep_existing"}
                                  onClick={() =>
                                    setConflictChoices((prev) => ({
                                      ...prev,
                                      [prop.proposalId]: {
                                        ...(prev[prop.proposalId] ?? {}),
                                        [conflict.conflictId]: "keep_existing",
                                      },
                                    }))
                                  }
                                >
                                  {t("pet.memory.compact.keepExisting")}
                                </button>
                                <button
                                  type="button"
                                  aria-pressed={chosen === "accept_incoming"}
                                  onClick={() =>
                                    setConflictChoices((prev) => ({
                                      ...prev,
                                      [prop.proposalId]: {
                                        ...(prev[prop.proposalId] ?? {}),
                                        [conflict.conflictId]: "accept_incoming",
                                      },
                                    }))
                                  }
                                >
                                  {t("pet.memory.compact.acceptIncoming")}
                                </button>
                                <button
                                  type="button"
                                  aria-pressed={chosen === "keep_both"}
                                  onClick={() =>
                                    setConflictChoices((prev) => ({
                                      ...prev,
                                      [prop.proposalId]: {
                                        ...(prev[prop.proposalId] ?? {}),
                                        [conflict.conflictId]: "keep_both",
                                      },
                                    }))
                                  }
                                >
                                  {t("pet.memory.compact.keepBoth")}
                                </button>
                              </div>
                            </div>
                            <span className="muted" style={{ fontSize: "var(--text-caption)" }}>
                              {conflict.reason}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}

                  {prop.fileDiffs.length > 0 ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                      {prop.fileDiffs.map((diff) => (
                        <div key={diff.filePath}>
                          <div className="muted mono" style={{ fontSize: "var(--text-caption)", marginBottom: 4 }}>
                            {diff.filePath}
                          </div>
                          <div className="pet-compaction-diff">
                            <pre className="pet-compaction-pane is-old">{diff.oldText}</pre>
                            <pre className="pet-compaction-pane is-new">{diff.newText}</pre>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </section>
        ) : null}

        {/* 3. Three-Tier Memory Browser */}
        <section className="pet-card">
          <div className="pet-section-head">
            <h2>{t("pet.memory")}</h2>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <div className="seg">
                {(["all", "hot", "warm", "archive"] as const).map((tierVal) => (
                  <button key={tierVal} type="button" aria-pressed={tier === tierVal} onClick={() => setTier(tierVal)}>
                    {tierVal === "all" ? t("pet.studio.cat.all") : t(`pet.memory.tier.${tierVal}`)}
                  </button>
                ))}
              </div>
              <input
                className="input"
                style={{ width: 200, height: 32 }}
                value={search}
                placeholder={t("pet.memory.search")}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>

          {memLoading && entries.length === 0 ? (
            <div className="empty-note">{t("conv.loading")}</div>
          ) : entries.length === 0 ? (
            <div className="empty-note">{t("pet.memory.emptyBody")}</div>
          ) : (
            <div className="pet-memory-list">
              {entries.map((entry) => (
                <article key={entry.id} className={`pet-memory-entry${entry.pinned ? " is-pinned" : ""}`}>
                  <div className="pet-memory-entry-top">
                    <div className="pet-memory-badges">
                      <b>{entry.topic}</b>
                      <span className="tag">{t(`pet.memory.tier.${entry.tier}`)}</span>
                      {entry.pinned ? <span className="tag ok">{t("pet.memory.pinned")}</span> : null}
                      <span className="tag">{t(`pet.memory.imp.${entry.importance}`)}</span>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="btn xs ghost"
                        onClick={() => void pinMemory(entry.id, !entry.pinned)}
                      >
                        <Icon name="pin" cls="xs" />
                        <span>{entry.pinned ? t("pet.memory.unpin") : t("pet.memory.pin")}</span>
                      </button>
                      <button type="button" className="btn xs ghost" onClick={() => openUpsertMemoryDialog(entry)}>
                        <Icon name="edit" cls="xs" />
                      </button>
                      <button type="button" className="btn xs danger ghost" onClick={() => void forgetMemory(entry.id)}>
                        <Icon name="trash" cls="xs" />
                      </button>
                    </div>
                  </div>
                  <p style={{ fontSize: "var(--text-nav)", lineHeight: 1.5, whiteSpace: "pre-wrap" }}>{entry.text}</p>
                </article>
              ))}
            </div>
          )}
        </section>

        {/* 4. Pet Directory Shortcuts & inbox/ Dropzone (reuses Workbench FilesPanel + FileView) */}
        <section className="pet-card">
          <div className="pet-section-head">
            <div>
              <h2>{t("pet.inspector.fileTree")}</h2>
              <span className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                {pet.workspacePath}
              </span>
            </div>
            <div className="pet-page-head-acts">
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("MEMORY.md", { petId: pet.petId })}
              >
                <Icon name="file" cls="xs" />
                <span>MEMORY.md</span>
              </button>
              <button type="button" className="btn xs ghost" onClick={() => openFile("SOUL.md", { petId: pet.petId })}>
                <Icon name="file" cls="xs" />
                <span>SOUL.md</span>
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openFile("AGENTS.md", { petId: pet.petId })}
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
                <span>{t("pet.panel.files")}</span>
              </button>
            </div>
          </div>

          <label
            className={`pet-dropzone${draggingInbox ? " is-drag" : ""}`}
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
        </section>
      </div>
    </div>
  );
}
