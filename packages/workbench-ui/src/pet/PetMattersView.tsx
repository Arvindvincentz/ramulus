import "./pet-dest-styles.ts";
import type { Agent, PetDelegation, PetMatter, PetRef, PetSummary, PetWorkerSession } from "@ramulus/core";
import { DEFAULT_PET_APPEARANCE } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Markdown } from "../markdown.tsx";
import { useShell } from "../shell/context.ts";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { WizardFooter, WizardOptionCard, WizardOptionGroup, WizardSection } from "../ui/Wizard.tsx";
import { agentKey, graphKey } from "../workbench/keys.ts";
import { PetAvatar } from "./PetAvatar.tsx";
import { PetOfflineBanner } from "./PetCreateWizard.tsx";
import {
  type PetDelegationTarget,
  rawPetId,
  resolvePetFromList,
  toPetRef,
  usePetActions,
  usePetDelegations,
  usePetFiles,
  usePetMatters,
  usePetSummary,
  usePetsDirectory,
  usePetWorkers,
} from "./use-pet.ts";

function CreateMatterDialog({
  onSubmit,
  onClose,
}: {
  onSubmit: (input: { title: string; notes: string }) => Promise<boolean>;
  onClose: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <div className="wiz-form">
      <div className="wiz-body">
        <WizardSection title={t("common.name")}>
          <input
            className="input"
            placeholder={t("pet.matters.newPlaceholder")}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </WizardSection>

        <WizardSection title={t("pet.matters.newPrompt")}>
          <textarea className="input" rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </WizardSection>
      </div>

      <WizardFooter
        onCancel={onClose}
        primaryType="button"
        primaryLabel={t("pet.matters.create")}
        primaryDisabled={!title.trim() || busy}
        onPrimary={() => {
          if (!title.trim()) return;
          setBusy(true);
          void onSubmit({ title: title.trim(), notes: notes.trim() })
            .then((ok) => {
              if (ok) onClose();
            })
            .finally(() => setBusy(false));
        }}
      />
    </div>
  );
}

function StartWorkerDialog({
  onSubmit,
  onClose,
}: {
  onSubmit: (input: { title: string; brief: string }) => Promise<boolean>;
  onClose: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <div className="wiz-form">
      <div className="wiz-body">
        <WizardSection title={t("common.name")}>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
        </WizardSection>

        <WizardSection title={t("pet.worker.title")}>
          <textarea className="input" rows={4} value={brief} onChange={(e) => setBrief(e.target.value)} />
        </WizardSection>
      </div>

      <WizardFooter
        onCancel={onClose}
        primaryType="button"
        primaryLabel={t("pet.worker.start")}
        primaryDisabled={!title.trim() || !brief.trim() || busy}
        onPrimary={() => {
          if (!title.trim() || !brief.trim()) return;
          setBusy(true);
          void onSubmit({ title: title.trim(), brief: brief.trim() })
            .then((ok) => {
              if (ok) onClose();
            })
            .finally(() => setBusy(false));
        }}
      />
    </div>
  );
}

function StartDelegationDialog({
  options,
  allPets,
  onSubmit,
  onClose,
}: {
  options: readonly (PetDelegationTarget | PetSummary)[];
  allPets: readonly PetSummary[];
  onSubmit: (input: { title: string; brief: string; target: PetDelegationTarget | PetSummary }) => Promise<boolean>;
  onClose: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [brief, setBrief] = useState("");
  const [selectedTargetId, setSelectedTargetId] = useState(options[0]?.petId ?? "");
  const [busy, setBusy] = useState(false);

  const selected = options.find((o) => o.petId === selectedTargetId) ?? options[0] ?? null;

  return (
    <div className="wiz-form">
      <div className="wiz-body">
        <WizardSection title={t("common.name")}>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
        </WizardSection>

        <WizardSection title={t("pet.delegate.title")}>
          <WizardOptionGroup mode="radio" label={t("pet.delegate.title")}>
            {options.map((tgt) => {
              const fullPet = allPets.find((p) => p.petId === tgt.petId);
              return (
                <WizardOptionCard
                  key={tgt.petId}
                  selected={selectedTargetId === tgt.petId}
                  onSelect={() => setSelectedTargetId(tgt.petId)}
                  leading={<PetAvatar appearance={fullPet?.appearance ?? DEFAULT_PET_APPEARANCE} size={28} />}
                  title={tgt.name}
                  description={tgt.hostId}
                  compact
                />
              );
            })}
          </WizardOptionGroup>
        </WizardSection>

        <WizardSection title={t("pet.matters.newPrompt")}>
          <textarea className="input" rows={4} value={brief} onChange={(e) => setBrief(e.target.value)} />
        </WizardSection>
      </div>

      <WizardFooter
        onCancel={onClose}
        primaryType="button"
        primaryLabel={t("pet.delegate.start")}
        primaryDisabled={!title.trim() || !brief.trim() || !selected || busy}
        onPrimary={() => {
          if (!title.trim() || !brief.trim() || !selected) return;
          setBusy(true);
          void onSubmit({ title: title.trim(), brief: brief.trim(), target: selected })
            .then((ok) => {
              if (ok) onClose();
            })
            .finally(() => setBusy(false));
        }}
      />
    </div>
  );
}

function stripMatterFrontmatter(raw: string): string {
  const match = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/);
  return match ? raw.slice(match[0].length).trimStart() : raw;
}

function slugifyMatter(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `matter-${Math.random().toString(36).slice(2, 6)}`;
}

export interface PetMattersViewProps {
  petRef?: PetRef | null;
}

export function PetMattersView({ petRef }: PetMattersViewProps) {
  const api = useShell();
  const t = useT();
  const conn = useConnectionOverview();
  const petActiveMatterSlug = useUi((s) => s.petActiveMatterSlug);

  const { allPets, primaryPet } = usePetsDirectory();
  const summaryState = usePetSummary(petRef);
  const pet = summaryState.pet ?? resolvePetFromList(allPets, petRef, primaryPet?.petId) ?? null;
  const petId = pet?.petId ?? (petRef ? rawPetId(petRef.petId) : null);

  const { matters, createMatter, updateMatter, resolveMatter, archiveMatter, refresh } = usePetMatters(petId);
  const { workers, startWorker, sendWorker, stopWorker, archiveWorker } = usePetWorkers(petId);
  const { delegations, targets, refreshTargets, startDelegation, replyDelegation, cancelDelegation } =
    usePetDelegations(petId);
  const { openMatter, setView, openFile } = usePetActions();

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filterStatus, setFilterStatus] = useState<"all" | "active" | "archived">("active");
  const [editingMd, setEditingMd] = useState(false);
  const [mdDraft, setMdDraft] = useState("");
  const [savingMd, setSavingMd] = useState(false);
  const [workerReplyDrafts, setWorkerReplyDrafts] = useState<Record<string, string>>({});
  const [delegationReplyDrafts, setDelegationReplyDrafts] = useState<Record<string, string>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    void refreshTargets();
  }, [refreshTargets]);

  const visibleMatters = useMemo(() => {
    if (filterStatus === "all") return matters;
    if (filterStatus === "archived") return matters.filter((m) => m.status === "archived" || m.status === "resolved");
    return matters.filter((m) => m.status === "active" || m.status === "blocked");
  }, [filterStatus, matters]);

  const activeMatter = useMemo<PetMatter | null>(() => {
    if (selectedId) {
      const hit = matters.find((m) => m.matterId === selectedId);
      if (hit) return hit;
    }
    if (petActiveMatterSlug) {
      const slugHit = matters.find((m) => m.slug === petActiveMatterSlug || m.matterId === petActiveMatterSlug);
      if (slugHit) return slugHit;
    }
    return visibleMatters[0] ?? matters[0] ?? null;
  }, [matters, petActiveMatterSlug, selectedId, visibleMatters]);

  const matterFile = usePetFiles(petId, activeMatter?.fileRelPath ?? "");
  const matterMdText = matterFile.result?.kind === "file" ? (matterFile.result.file.text ?? "") : "";

  const linkedWorkers = useMemo<PetWorkerSession[]>(() => {
    if (!activeMatter) return [];
    return workers.filter((w) => w.matterId === activeMatter.matterId && w.status !== "archived");
  }, [activeMatter, workers]);

  const linkedDelegations = useMemo<PetDelegation[]>(() => {
    if (!activeMatter) return [];
    return delegations.filter((d) => d.matterId === activeMatter.matterId);
  }, [activeMatter, delegations]);

  const linkedAgents = useMemo<Agent[]>(() => {
    if (!activeMatter) return [];
    const coordIds = new Set<string>();
    if (activeMatter.coordinationId) coordIds.add(activeMatter.coordinationId);
    for (const w of linkedWorkers) if (w.coordinationId) coordIds.add(w.coordinationId);
    for (const d of linkedDelegations) if (d.coordinationId) coordIds.add(d.coordinationId);
    const linkedIds = new Set(activeMatter.linkedAgentRefs.map((r) => r.agentId));
    const allAgents = Object.values(api.host.getState().agents ?? {}) as Agent[];
    return allAgents.filter((a) => linkedIds.has(a.id) || (a.coordinationId && coordIds.has(a.coordinationId)));
  }, [activeMatter, api.host, linkedDelegations, linkedWorkers]);

  const openCreateMatterDialog = () => {
    api.overlays.dialog(
      (close) => (
        <CreateMatterDialog
          onClose={close}
          onSubmit={async ({ title, notes }) => {
            if (!petId) return false;
            const res = await createMatter({
              title,
              slug: slugifyMatter(title),
              ...(notes ? { notes } : {}),
            });
            if (res.error) {
              setErrorMsg(res.error);
              return false;
            }
            await refresh();
            return true;
          }}
        />
      ),
      { title: t("pet.matters.newTitle"), cls: "wiz" },
    );
  };

  const openStartWorkerDialog = () => {
    if (!activeMatter || !petId) return;
    api.overlays.dialog(
      (close) => (
        <StartWorkerDialog
          onClose={close}
          onSubmit={async ({ title, brief }) => {
            const res = await startWorker({
              matterId: activeMatter.matterId,
              title,
              brief,
            });
            if (res.error) {
              setErrorMsg(res.error);
              return false;
            }
            return true;
          }}
        />
      ),
      { title: t("pet.worker.start"), cls: "wiz" },
    );
  };

  const openStartDelegationDialog = () => {
    if (!activeMatter || !petId) return;
    const eligibleTargets = targets.filter((tgt) => tgt.eligible && tgt.petId !== petId);
    const fallbackPets = allPets.filter((p) => p.petId !== petId);
    if (eligibleTargets.length === 0 && fallbackPets.length === 0) {
      setErrorMsg(t("pet.switcher.empty"));
      return;
    }

    const options = eligibleTargets.length > 0 ? eligibleTargets : fallbackPets;
    api.overlays.dialog(
      (close) => (
        <StartDelegationDialog
          options={options}
          allPets={allPets}
          onClose={close}
          onSubmit={async ({ title, brief, target }) => {
            const res = await startDelegation({
              matterId: activeMatter.matterId,
              title,
              brief,
              toPet: toPetRef(target),
            });
            if (res.error) {
              setErrorMsg(res.error);
              return false;
            }
            return true;
          }}
        />
      ),
      { title: t("pet.delegate.start"), cls: "wiz" },
    );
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
              <Icon name="goal" cls="xs" />
              <span>{pet.name}</span>
            </div>
            <h1>{t("pet.matters")}</h1>
          </div>
          <div className="pet-page-head-acts">
            <div className="seg">
              <button type="button" aria-pressed={filterStatus === "active"} onClick={() => setFilterStatus("active")}>
                {t("pet.matter.status.active")}
              </button>
              <button
                type="button"
                aria-pressed={filterStatus === "archived"}
                onClick={() => setFilterStatus("archived")}
              >
                {t("pet.matters.archived")}
              </button>
              <button type="button" aria-pressed={filterStatus === "all"} onClick={() => setFilterStatus("all")}>
                {t("pet.studio.cat.all")}
              </button>
            </div>
            <button type="button" className="btn primary sm" onClick={openCreateMatterDialog}>
              <Icon name="plus" cls="xs" />
              <span>{t("pet.matters.new")}</span>
            </button>
          </div>
        </header>

        {errorMsg ? (
          <div className="notice err">
            <span>{errorMsg}</span>
            <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
              {t("common.close")}
            </button>
          </div>
        ) : null}

        {visibleMatters.length === 0 ? (
          <EmptyState
            surface="stage"
            scene="pet-companion"
            title={t("pet.noMatters")}
            body={t("pet.matters.emptyLead")}
            actions={
              <button type="button" className="btn sm primary" onClick={openCreateMatterDialog}>
                <Icon name="plus" cls="xs" />
                <span>{t("pet.matters.create")}</span>
              </button>
            }
          />
        ) : (
          <div className="pet-matters-layout">
            <div className="pet-matter-list" role="listbox" aria-label={t("pet.matters")}>
              {visibleMatters.map((matter) => (
                <button
                  key={matter.matterId}
                  type="button"
                  className="pet-matter-item"
                  aria-current={activeMatter?.matterId === matter.matterId ? "true" : undefined}
                  onClick={() => {
                    setSelectedId(matter.matterId);
                    openMatter(matter.slug);
                    setEditingMd(false);
                  }}
                >
                  <div className="pet-matter-item-head">
                    <b>{matter.title}</b>
                    <span className={`tag${matter.status === "blocked" ? " att" : ""}`}>
                      {t(`pet.matter.status.${matter.status}`)}
                    </span>
                  </div>
                  <span className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                    {matter.fileRelPath}
                  </span>
                </button>
              ))}
            </div>

            {activeMatter ? (
              <div className="pet-matter-detail">
                <section className="pet-card">
                  <div className="pet-section-head">
                    <div>
                      <h2>{activeMatter.title}</h2>
                      <div className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                        /{activeMatter.slug}
                      </div>
                    </div>
                    <div className="pet-page-head-acts">
                      <button
                        type="button"
                        className="btn sm primary"
                        onClick={() => {
                          openMatter(activeMatter.slug);
                          setView("talk");
                        }}
                      >
                        <Icon name="comment" cls="xs" />
                        <span>{t("pet.talk")}</span>
                      </button>
                      {activeMatter.coordinationId ? (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => {
                            if (activeMatter.coordinationId) {
                              api.openTab(graphKey(activeMatter.coordinationId));
                            }
                          }}
                        >
                          <Icon name="tree" cls="xs" />
                          <span>{t("pet.matter.openGraph")}</span>
                        </button>
                      ) : null}
                      {activeMatter.status === "active" || activeMatter.status === "blocked" ? (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => void resolveMatter(activeMatter.matterId)}
                        >
                          <Icon name="check" cls="xs" />
                          <span>{t("pet.matter.resolve")}</span>
                        </button>
                      ) : null}
                      {activeMatter.status !== "archived" ? (
                        <button
                          type="button"
                          className="btn sm ghost"
                          onClick={() => void archiveMatter(activeMatter.matterId)}
                        >
                          <Icon name="archive" cls="xs" />
                          <span>{t("pet.matters.archive")}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <div className="pet-section-head">
                    <span className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                      {activeMatter.fileRelPath}
                    </span>
                    <div className="pet-page-head-acts">
                      {activeMatter.fileRelPath ? (
                        <button
                          type="button"
                          className="btn xs ghost"
                          onClick={() => openFile(activeMatter.fileRelPath, { petId: pet.petId })}
                        >
                          <Icon name="file" cls="xs" />
                          <span>MATTER.md</span>
                        </button>
                      ) : null}
                      {!editingMd ? (
                        <button
                          type="button"
                          className="btn xs ghost"
                          onClick={() => {
                            setMdDraft(matterMdText || `# ${activeMatter.title}\n`);
                            setEditingMd(true);
                          }}
                        >
                          <Icon name="edit" cls="xs" />
                          <span>{t("common.edit")}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {editingMd ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <textarea
                        className="input mono"
                        rows={8}
                        value={mdDraft}
                        onChange={(e) => setMdDraft(e.target.value)}
                      />
                      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                        <button
                          type="button"
                          className="btn sm"
                          disabled={savingMd}
                          onClick={() => setEditingMd(false)}
                        >
                          {t("common.cancel")}
                        </button>
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={savingMd}
                          onClick={async () => {
                            setSavingMd(true);
                            try {
                              const res = await updateMatter(activeMatter.matterId, { notes: mdDraft });
                              if (res.error) setErrorMsg(res.error);
                              else {
                                setEditingMd(false);
                                await matterFile.refresh(activeMatter.fileRelPath);
                              }
                            } finally {
                              setSavingMd(false);
                            }
                          }}
                        >
                          {t("common.save")}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="pet-matter-md-box prose-a">
                      <Markdown text={stripMatterFrontmatter(matterMdText) || `# ${activeMatter.title}`} />
                    </div>
                  )}
                </section>

                <section className="pet-card">
                  <div className="pet-section-head">
                    <h3>{t("pet.inspector.workers")}</h3>
                    <button type="button" className="btn sm" onClick={openStartWorkerDialog}>
                      <Icon name="plus" cls="xs" />
                      <span>{t("pet.worker.start")}</span>
                    </button>
                  </div>
                  {linkedWorkers.length === 0 ? (
                    <div className="empty-note">{t("pet.inspector.emptyRadar")}</div>
                  ) : (
                    <div className="pet-linked-grid">
                      {linkedWorkers.map((w) => {
                        const draft = workerReplyDrafts[w.workerId] ?? "";
                        return (
                          <div key={w.workerId} className="pet-linked-card">
                            <div className="pet-matter-item-head">
                              <b>{w.title}</b>
                              <span
                                className={`tag${w.status === "running" ? " run" : w.status === "failed" ? " err" : ""}`}
                              >
                                {t(`pet.worker.status.${w.status}`)}
                              </span>
                            </div>
                            <span className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                              {w.executor} · {w.scratchRelDir}
                            </span>
                            {w.reportSummary || w.latestProgress ? (
                              <span style={{ fontSize: "var(--text-caption)" }}>
                                {w.reportSummary ?? w.latestProgress}
                              </span>
                            ) : null}
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                              {w.coordinationId ? (
                                <button
                                  type="button"
                                  className="btn xs ghost"
                                  onClick={() => {
                                    if (w.coordinationId) {
                                      api.openTab(graphKey(w.coordinationId));
                                    }
                                  }}
                                >
                                  {t("pet.matter.openGraph")}
                                </button>
                              ) : null}
                              {w.status === "running" || w.status === "queued" ? (
                                <button
                                  type="button"
                                  className="btn xs danger ghost"
                                  onClick={() => void stopWorker(w.workerId)}
                                >
                                  {t("pet.worker.stop")}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn xs ghost"
                                  onClick={() => void archiveWorker(w.workerId)}
                                >
                                  {t("pet.worker.archive")}
                                </button>
                              )}
                            </div>
                            {w.status === "running" ? (
                              <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                                <input
                                  className="input"
                                  style={{ height: 30, fontSize: "var(--text-caption)" }}
                                  placeholder={t("pet.worker.send")}
                                  value={draft}
                                  onChange={(e) =>
                                    setWorkerReplyDrafts((prev) => ({ ...prev, [w.workerId]: e.target.value }))
                                  }
                                />
                                <button
                                  type="button"
                                  className="btn xs primary"
                                  disabled={!draft.trim()}
                                  onClick={() => {
                                    void sendWorker(w.workerId, draft.trim()).then((r) => {
                                      if (!r.error) {
                                        setWorkerReplyDrafts((prev) => ({ ...prev, [w.workerId]: "" }));
                                      }
                                    });
                                  }}
                                >
                                  {t("pet.worker.send")}
                                </button>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                <section className="pet-card">
                  <div className="pet-section-head">
                    <h3>{t("pet.inspector.delegations")}</h3>
                    <button type="button" className="btn sm" onClick={openStartDelegationDialog}>
                      <Icon name="plus" cls="xs" />
                      <span>{t("pet.delegate.start")}</span>
                    </button>
                  </div>
                  {linkedDelegations.length === 0 ? (
                    <div className="empty-note">{t("pet.inspector.emptyRadar")}</div>
                  ) : (
                    <div className="pet-linked-grid">
                      {linkedDelegations.map((del) => {
                        const replyDraft = delegationReplyDrafts[del.delegationId] ?? "";
                        const live =
                          del.status === "pending_delivery" ||
                          del.status === "accepted" ||
                          del.status === "running" ||
                          del.status === "needs_input";
                        return (
                          <div key={del.delegationId} className="pet-linked-card">
                            <div className="pet-matter-item-head">
                              <b>{del.title}</b>
                              <span
                                className={`tag${del.status === "needs_input" ? " att" : del.status === "failed" ? " err" : ""}`}
                              >
                                {t(`pet.delegate.status.${del.status}`)}
                              </span>
                            </div>
                            <span className="muted" style={{ fontSize: "var(--text-caption)" }}>
                              {t(`pet.delegate.mode.${del.transportMode}`)}
                            </span>
                            {del.needsInputPrompt ? (
                              <div className="notice att" style={{ padding: "6px 9px" }}>
                                <span>{del.needsInputPrompt}</span>
                              </div>
                            ) : null}
                            {del.status === "needs_input" ? (
                              <div style={{ display: "flex", gap: 6 }}>
                                <input
                                  className="input"
                                  style={{ height: 30, fontSize: "var(--text-caption)" }}
                                  placeholder={t("pet.delegate.reply")}
                                  value={replyDraft}
                                  onChange={(e) =>
                                    setDelegationReplyDrafts((prev) => ({
                                      ...prev,
                                      [del.delegationId]: e.target.value,
                                    }))
                                  }
                                />
                                <button
                                  type="button"
                                  className="btn xs primary"
                                  disabled={!replyDraft.trim()}
                                  onClick={() => {
                                    void replyDelegation(del.delegationId, replyDraft.trim()).then((r) => {
                                      if (!r.error) {
                                        setDelegationReplyDrafts((prev) => ({
                                          ...prev,
                                          [del.delegationId]: "",
                                        }));
                                      }
                                    });
                                  }}
                                >
                                  {t("pet.delegate.reply")}
                                </button>
                              </div>
                            ) : null}
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                              {del.coordinationId ? (
                                <button
                                  type="button"
                                  className="btn xs ghost"
                                  onClick={() => {
                                    if (del.coordinationId) {
                                      api.openTab(graphKey(del.coordinationId));
                                    }
                                  }}
                                >
                                  {t("pet.matter.openGraph")}
                                </button>
                              ) : null}
                              {live ? (
                                <button
                                  type="button"
                                  className="btn xs danger ghost"
                                  onClick={() => void cancelDelegation(del.delegationId)}
                                >
                                  {t("pet.delegate.cancel")}
                                </button>
                              ) : null}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {linkedAgents.length > 0 ? (
                  <section className="pet-card">
                    <div className="pet-section-head">
                      <h3>{t("pet.cfg.src.agents")}</h3>
                    </div>
                    <div className="pet-linked-grid">
                      {linkedAgents.map((agent) => (
                        <button
                          key={agent.id}
                          type="button"
                          className="pet-linked-card"
                          style={{ textAlign: "left" }}
                          onClick={() => api.openTab(agentKey(agent.id))}
                        >
                          <div className="pet-matter-item-head">
                            <b>{agent.title}</b>
                            <span className="tag">{agent.state}</span>
                          </div>
                          <span className="muted mono" style={{ fontSize: "var(--text-caption)" }}>
                            {agent.executor}
                          </span>
                        </button>
                      ))}
                    </div>
                  </section>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
