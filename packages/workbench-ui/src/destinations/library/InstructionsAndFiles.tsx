import { newCommandId } from "@ramulus/client";
import {
  type EffectiveLibraryPreview,
  type ExecutorId,
  type GlobalAgentFileContent,
  type GlobalAgentFileEntry,
  type LibraryEntry,
  LibraryResource,
} from "@ramulus/core";
import { type KeyboardEvent, useCallback, useEffect, useId, useMemo, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { useWorkspaceFiles } from "../../model/workspace-files.ts";
import { copyClientText } from "../../platform-io.ts";
import { useFormTier, useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { useOverlays } from "../../ui/overlays.tsx";
import { WizardSection, WizardToggleList, WizardToggleRow } from "../../ui/Wizard.tsx";
import { fileKey } from "../../workbench/keys.ts";
import { canonicalAssetSlug } from "./aggregate.ts";
import { ProjectSyncSection } from "./ProjectSyncSection.tsx";
import { SkillMarkdownDocument } from "./SkillFilesModal.tsx";
import {
  ALL_LIBRARY_EXECUTORS,
  EXECUTOR_NAMES,
  estimateTokens,
  LibraryError,
  type NativeStatusSummary,
  useLibraryMutation,
  useLibraryScope,
  useLibrarySettings,
} from "./shared.tsx";

export const EXPANDED_AGENT_FILES: ReadonlyArray<{
  path: string;
  readers: readonly string[];
  starter: string;
}> = [
  {
    path: "AGENTS.md",
    readers: [
      "Codex",
      "OpenCode",
      "Pi",
      "Grok Build",
      "Goose",
      "GitHub Copilot",
      "Cline",
      "Qoder",
      "Oh My Pi",
      "DeepSeek Harness",
      "Kilo",
      "Factory Droid",
      "MiniMax Code",
      "Devin",
      "Gemini CLI",
      "Antigravity",
      "Ramulus",
    ],
    starter:
      "# AGENTS.md\n\n## Build & Test\n- Run tests before finishing.\n\n## Conventions\n- Keep changes minimal and well-typed.\n",
  },
  {
    path: "AGENTS.override.md",
    readers: ["Codex", "Pi"],
    starter: "# AGENTS.override.md\n\nLocal overrides that take precedence over AGENTS.md.\n",
  },
  {
    path: "CLAUDE.md",
    readers: ["Claude Code", "Pi", "Grok Build", "Ramulus"],
    starter: "# CLAUDE.md\n\nProject context and working conventions for Claude Code.\n",
  },
  {
    path: "CLAUDE.local.md",
    readers: ["Claude Code"],
    starter: "# CLAUDE.local.md\n\nPersonal, untracked Claude Code notes for this repository.\n",
  },
  {
    path: ".claude/CLAUDE.md",
    readers: ["Claude Code"],
    starter: "# Claude Local Notes\n\nAdditional Claude Code instructions scoped to this repository.\n",
  },
  {
    path: "GEMINI.md",
    readers: ["Gemini CLI", "Antigravity"],
    starter: "# GEMINI.md\n\nProject guidelines for Gemini CLI and Antigravity.\n",
  },
  {
    path: ".goosehints",
    readers: ["Goose"],
    starter: "# Goose Hints\n\nRepository guidance for Goose.\n",
  },
  {
    path: ".cursorrules",
    readers: ["Grok Build"],
    starter: "# Grok Build / Cursor Rules\n\nLegacy compatibility coding conventions for Grok Build.\n",
  },
  {
    path: ".clinerules",
    readers: ["Cline"],
    starter: "# Cline Rules\n\nProject rules and conventions for Cline.\n",
  },
  {
    path: ".github/copilot-instructions.md",
    readers: ["GitHub Copilot"],
    starter: "# GitHub Copilot Instructions\n\nRepository rules for GitHub Copilot.\n",
  },
];

function rawExecId(id: string): string {
  const sep = id.indexOf("~");
  if (sep < 0) return id;
  try {
    return decodeURIComponent(id.slice(sep + 1));
  } catch {
    return id.slice(sep + 1);
  }
}

function useInstalledSortedExecutors(): {
  installed: readonly ExecutorId[];
  rest: readonly ExecutorId[];
  all: readonly ExecutorId[];
} {
  const hostExecutors = useHostTree((s) => s.executors);
  return useMemo(() => {
    const readySet = new Set<string>();
    for (const ex of hostExecutors) {
      if (ex.kind === "external" && ex.readiness.status === "ready") {
        readySet.add(rawExecId(ex.id));
      }
    }
    const installed: ExecutorId[] = [];
    const rest: ExecutorId[] = [];
    for (const ex of ALL_LIBRARY_EXECUTORS) {
      if (readySet.has(ex)) installed.push(ex);
      else rest.push(ex);
    }
    return { installed, rest, all: [...installed, ...rest] };
  }, [hostExecutors]);
}

export function EffectivePreviewModal({
  workspaceId,
  initialExecutor = "claude",
  close,
}: {
  workspaceId: string;
  initialExecutor?: ExecutorId;
  close: () => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const { all: sortedExecutors } = useInstalledSortedExecutors();
  const [executor, setExecutor] = useState<ExecutorId>(initialExecutor);
  const [preview, setPreview] = useState<EffectiveLibraryPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!host.client.libraryEffective) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    host.client
      .libraryEffective(workspaceId, executor)
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [host, workspaceId, executor]);

  const totalTokens = useMemo(
    () => (preview?.instructionBlocks ?? []).reduce((sum, b) => sum + b.tokens, 0),
    [preview],
  );

  const fullPromptText = useMemo(() => (preview?.instructionBlocks ?? []).map((b) => b.text).join("\n\n"), [preview]);

  const onTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) return;
    const tabs = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    if (tabs.length < 2) return;
    const idx = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    let nextIdx = idx;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabs.length - 1;
    const nextBtn = tabs[nextIdx];
    nextBtn?.focus();
    nextBtn?.click();
  };

  return (
    <div className="lib-modal-shell">
      <div className="lib-modal-scroll">
        <div
          className="lib-agent-strip"
          role="tablist"
          aria-label={t("library.effective.agentLabel")}
          onKeyDown={onTabKeyDown}
        >
          {sortedExecutors.map((ex) => {
            const active = executor === ex;
            return (
              <button
                key={ex}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                className={`lib-agent-pill${active ? " is-active" : ""}`}
                onClick={() => setExecutor(ex)}
              >
                <ExecLogo executor={ex} />
                <span>{EXECUTOR_NAMES[ex] ?? ex}</span>
              </button>
            );
          })}
        </div>

        {loading ? <p className="empty-note">{t("library.loading")}</p> : null}
        {error ? <div className="notice err">{error}</div> : null}

        {preview && !loading ? (
          <div className="lib-sync-stack">
            <div className="lib-effective-summary">
              <span className="orch-pill is-run num">{t("library.tokens", { count: totalTokens })}</span>
              <span className="orch-chip">
                {t("library.effective.setLabel", { id: preview.activeInstructionSetId })}
              </span>
              <span className="orch-chip num">{t("library.effective.skillsChip", { n: preview.skills.length })}</span>
              <span className="orch-chip num">{t("library.effective.mcpChip", { n: preview.servers.length })}</span>
              <span className="orch-chip num">{t("library.effective.hooksChip", { n: preview.hooks.length })}</span>
              {preview.subagents.length > 0 ? (
                <span className="orch-chip num">
                  {t("library.effective.subagentsChip", { n: preview.subagents.length })}
                </span>
              ) : null}
              {preview.deduplicatedByNativeSync.length > 0 ? (
                <span className="orch-pill is-muted num">
                  {t("library.effective.nativeSyncChip", { n: preview.deduplicatedByNativeSync.length })}
                </span>
              ) : null}
            </div>

            {preview.instructionBlocks.length === 0 ? (
              <p className="empty-note">{t("library.noMatches")}</p>
            ) : (
              ((blocks) => {
                const seen = new Map<string, number>();
                return blocks.map((b) => {
                  const base = `${b.source}:${b.label}`;
                  const occ = (seen.get(base) ?? 0) + 1;
                  seen.set(base, occ);
                  const sourceLabel =
                    b.source === "global_native_file"
                      ? t("library.instr.source.global_native_file")
                      : b.source === "native_file"
                        ? t("library.instr.source.native_file")
                        : b.source === "global"
                          ? t("library.instr.source.global")
                          : b.source === "workspace"
                            ? t("library.instr.source.workspace")
                            : b.source;
                  return (
                    <div key={`${base}#${occ}`} className="lib-template-card">
                      <div className="lib-template-head">
                        <span>
                          <strong className="mono">{b.label}</strong>
                          <span
                            className={`orch-pill lib-inline-pill ${b.source === "global_native_file" ? "is-run" : "is-muted"}`}
                          >
                            {sourceLabel}
                          </span>
                        </span>
                        <span className="dim num">{t("library.tokens", { count: b.tokens })}</span>
                      </div>
                      <pre className="lib-code-preview">{b.text}</pre>
                    </div>
                  );
                });
              })(preview.instructionBlocks)
            )}

            {preview.skills.length > 0 ? (
              <div className="lib-effective-chips">
                <span className="dim">{t("library.effective.skillsLabel")}</span>
                {preview.skills.map((s) => (
                  <span key={s.name} className="orch-chip mono">
                    {s.name}
                    {s.routed ? t("library.effective.routedSuffix") : ""}
                  </span>
                ))}
              </div>
            ) : null}

            {preview.servers.length > 0 ? (
              <div className="lib-effective-chips">
                <span className="dim">{t("library.effective.mcpLabel")}</span>
                {preview.servers.map((m) => (
                  <span key={m.name} className="orch-chip mono">
                    {m.name} · {m.routed ? t("library.effective.routerLabel") : m.transport}
                  </span>
                ))}
              </div>
            ) : null}

            {preview.subagents.length > 0 ? (
              <div className="lib-effective-chips">
                <span className="dim">{t("library.effective.subagentsLabel")}</span>
                {preview.subagents.map((sub) => (
                  <span key={sub.name} className="orch-chip mono">
                    {sub.name}
                    {sub.model ? ` · ${sub.model}` : ""}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="dlg-f">
        <button
          type="button"
          className="btn ghost"
          disabled={!fullPromptText}
          onClick={() =>
            void copyClientText(fullPromptText, api.platform).then((ok) => {
              if (ok) api.overlays.toast(t("set.copied"), { kind: "ok" });
            })
          }
        >
          <Icon name="copy" cls="xs" />
          <span>{t("common.copy")}</span>
        </button>
        <span className="sp" />
        <button type="button" className="btn primary" onClick={close}>
          {t("wizard.done")}
        </button>
      </div>
    </div>
  );
}

export function InstructionSetsBar({
  onPreviewEffective,
  forceOpen,
  onForceOpenHandled,
}: {
  onPreviewEffective: () => void;
  forceOpen?: boolean | undefined;
  onForceOpenHandled?: (() => void) | undefined;
}) {
  const t = useT();
  const overlays = useOverlays();
  const settings = useLibrarySettings();
  const scope = useLibraryScope();
  const mutation = useLibraryMutation(null);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");

  useEffect(() => {
    if (forceOpen) {
      setAdding(true);
      onForceOpenHandled?.();
    }
  }, [forceOpen, onForceOpenHandled]);

  const sets = settings.instructionSets;
  const activeId = settings.activeInstructionSetId;
  const compact = sets.length <= 1 && !adding;

  const switchSet = (setId: string) => {
    if (setId === activeId) return;
    void mutation.perform({
      type: "library.settings.update",
      commandId: newCommandId(),
      settings: { ...settings, activeInstructionSetId: setId },
    });
  };

  const createSet = async () => {
    const label = newName.trim();
    if (!label) return;
    const id =
      label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 48) || `set-${Date.now()}`;
    if (sets.some((s) => s.id === id)) {
      setAdding(false);
      setNewName("");
      return;
    }
    const ok = await mutation.perform({
      type: "library.settings.update",
      commandId: newCommandId(),
      settings: {
        ...settings,
        instructionSets: [...sets, { id, name: label }],
        activeInstructionSetId: id,
      },
    });
    if (ok) {
      setAdding(false);
      setNewName("");
    }
  };

  const deleteActiveSet = async () => {
    if (activeId === "default") return;
    const cur = sets.find((s) => s.id === activeId);
    const ok = await overlays.confirm({
      title: t("common.delete"),
      body: cur?.name ?? activeId,
      danger: true,
    });
    if (!ok) return;
    const nextSets = sets.filter((s) => s.id !== activeId);
    await mutation.perform({
      type: "library.settings.update",
      commandId: newCommandId(),
      settings: {
        ...settings,
        instructionSets: nextSets,
        activeInstructionSetId: nextSets[0]?.id ?? "default",
      },
    });
  };

  return (
    <div className={`lib-sets-bar${compact ? " is-compact" : ""}`}>
      <div className="lib-sets-pills">
        {sets.length > 1 ? (
          <>
            <span className="dim">{t("library.instr.sets")}:</span>
            {sets.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-pressed={s.id === activeId}
                className={`lib-set-pill${s.id === activeId ? " is-active" : ""}`}
                disabled={mutation.locked}
                onClick={() => switchSet(s.id)}
              >
                {s.name}
              </button>
            ))}
          </>
        ) : null}
        {adding ? (
          <form
            className="lib-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void createSet();
            }}
          >
            <input
              className="input sm"
              aria-label={t("library.instr.newSet")}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={t("library.instr.newSet")}
              maxLength={48}
            />
            <button type="submit" className="btn xs primary" disabled={mutation.locked || !newName.trim()}>
              {t("common.save")}
            </button>
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => {
                setAdding(false);
                setNewName("");
              }}
            >
              {t("common.cancel")}
            </button>
          </form>
        ) : (
          <button type="button" className="btn xs ghost" onClick={() => setAdding(true)}>
            <Icon name="plus" cls="xs" />
            <span>{t("library.instr.newSet")}</span>
          </button>
        )}
        {sets.length > 1 && activeId !== "default" ? (
          <button
            type="button"
            className="ibtn sm"
            title={t("common.delete")}
            aria-label={t("common.delete")}
            onClick={() => void deleteActiveSet()}
          >
            <Icon name="trash" cls="xs" />
          </button>
        ) : null}
      </div>

      {scope.workspace ? (
        <button type="button" className="btn xs" onClick={onPreviewEffective}>
          <Icon name="read" cls="xs" />
          <span>{t("library.instr.previewEffective")}</span>
        </button>
      ) : null}
    </div>
  );
}

let nextAddendumRowId = 0;
function makeAddendumRowId(): string {
  nextAddendumRowId += 1;
  return `addendum-${nextAddendumRowId}`;
}

export function InstructionEditorModal({ entry, close }: { entry?: LibraryEntry | undefined; close: () => void }) {
  const t = useT();
  const api = useShell();
  const overlays = useOverlays();
  const settings = useLibrarySettings();
  const mutation = useLibraryMutation(null);
  const existing = entry?.resource.kind === "instruction" ? entry.resource : null;
  const bodyFieldId = useId();

  const [name, setName] = useState(existing?.name ?? "");
  const [order, setOrder] = useState(existing?.order ?? 0);
  const [setId, setSetId] = useState(existing?.setId ?? settings.activeInstructionSetId);
  const [linkedFile, setLinkedFile] = useState(existing?.linkedFile ?? "");
  const [text, setText] = useState(existing?.text ?? "");
  const [bodyMode, setBodyMode] = useState<"edit" | "preview">("edit");
  const [note, setNote] = useState(entry?.note ?? "");
  const [localOnly, setLocalOnly] = useState(Boolean(entry?.localOnly));
  const [offHere, setOffHere] = useState(Boolean(entry?.offHere));
  const [addenda, setAddenda] = useState<Array<{ id: string; executor: ExecutorId; body: string }>>(() =>
    Object.entries(existing?.executorAddenda ?? {}).map(([ex, body]) => ({
      id: makeAddendumRowId(),
      executor: ex as ExecutorId,
      body,
    })),
  );
  const [validation, setValidation] = useState<string | null>(null);

  const tokens = useMemo(() => estimateTokens(text), [text]);
  const usedAddendumExecutors = useMemo(() => new Set(addenda.map((row) => row.executor)), [addenda]);
  const nextAvailableExecutor = useMemo(
    () => ALL_LIBRARY_EXECUTORS.find((ex) => !usedAddendumExecutors.has(ex)) ?? null,
    [usedAddendumExecutors],
  );
  const hasMultipleSets = settings.instructionSets.length > 1;

  const submit = async () => {
    const cleanAddenda: Record<string, string> = {};
    for (const row of addenda) {
      if (row.body.trim()) cleanAddenda[row.executor] = row.body.trim();
    }
    const draft = {
      kind: "instruction" as const,
      name: name.trim(),
      order: Number(order) || 0,
      text,
      setId,
      ...(linkedFile.trim() ? { linkedFile: linkedFile.trim() } : {}),
      ...(Object.keys(cleanAddenda).length ? { executorAddenda: cleanAddenda } : {}),
    };
    const parsed = LibraryResource.safeParse(draft);
    if (!parsed.success) {
      setValidation(t("library.invalid.instruction"));
      return;
    }
    setValidation(null);
    const commandId = newCommandId();
    const saved = await mutation.perform(
      entry
        ? {
            type: "library.update",
            commandId,
            entryId: entry.id,
            revision: entry.revision,
            resource: parsed.data,
            note: note.trim() || null,
            localOnly,
            offHere,
          }
        : {
            type: "library.add",
            commandId,
            resource: parsed.data,
            ...(note.trim() ? { note: note.trim() } : {}),
            ...(localOnly ? { localOnly: true } : {}),
            ...(offHere ? { offHere: true } : {}),
          },
    );
    if (saved) close();
  };

  return (
    <form
      className="library-editor"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          if (!mutation.locked) void submit();
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (!mutation.locked) void submit();
      }}
    >
      <div className="library-editor-body">
        <fieldset disabled={mutation.locked}>
          <div className="lib-form-grid-2">
            <label className="field">
              <span className="lbl">{t("common.name")}</span>
              <input
                className="input"
                required
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <div className={hasMultipleSets ? "lib-form-grid-2" : undefined}>
              <label className="field">
                <span className="lbl">{t("library.order")}</span>
                <input
                  className="input"
                  type="number"
                  min={0}
                  max={10_000}
                  value={order}
                  onChange={(e) => setOrder(Number(e.target.value))}
                />
              </label>
              {hasMultipleSets ? (
                <label className="field">
                  <span className="lbl">{t("library.instr.sets")}</span>
                  <select className="input" value={setId} onChange={(e) => setSetId(e.target.value)}>
                    {settings.instructionSets.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>
          </div>

          <div className="field">
            <div className="lib-subhead">
              <label htmlFor={bodyFieldId} className="lbl">
                {t("library.instructionBody")}
              </label>
              <div className="acts">
                <span className="orch-pill is-muted num">{t("library.tokens", { count: tokens })}</span>
                <div className="lib-seg" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={bodyMode === "edit"}
                    className={`lib-seg-btn${bodyMode === "edit" ? " is-active" : ""}`}
                    onClick={() => setBodyMode("edit")}
                  >
                    {t("library.editor.source")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={bodyMode === "preview"}
                    className={`lib-seg-btn${bodyMode === "preview" ? " is-active" : ""}`}
                    onClick={() => setBodyMode("preview")}
                  >
                    {t("library.editor.preview")}
                  </button>
                </div>
              </div>
            </div>
            {bodyMode === "preview" ? (
              <SkillMarkdownDocument text={text} className="lib-editor-preview" />
            ) : (
              <textarea
                id={bodyFieldId}
                className="input mono"
                rows={9}
                maxLength={32_768}
                required
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            )}
          </div>

          <WizardSection title={t("library.hook.options")}>
            <div className="field">
              <span className="lbl">{t("library.instr.linkedFile")}</span>
              <div className="lib-path-input-row">
                <input
                  className="input mono lib-row-copy"
                  aria-label={t("library.instr.linkedFile")}
                  placeholder="/Users/you/prompts/team-rules.md"
                  value={linkedFile}
                  onChange={(e) => setLinkedFile(e.target.value)}
                />
                {api.platform.pickFolder ? (
                  <button
                    type="button"
                    className="btn sm"
                    aria-label={t("library.browseEllipsis")}
                    onClick={async () => {
                      const picked = await api.platform.pickFolder?.();
                      if (picked) {
                        setLinkedFile(picked.endsWith(".md") ? picked : `${picked}/AGENTS.md`);
                      }
                    }}
                  >
                    <Icon name="folder" cls="xs" />
                    <span>{t("library.browseEllipsis")}</span>
                  </button>
                ) : null}
              </div>
              {linkedFile.trim() ? (
                <span className="help lib-linked-note">{t("library.files.linkedOverridesNote")}</span>
              ) : (
                <span className="help">{t("library.instr.linkedFileHelp")}</span>
              )}
            </div>
            <label className="field">
              <span className="lbl">{t("library.note")}</span>
              <input className="input" maxLength={240} value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
            <WizardToggleList cls="lib-editor-toggles">
              <WizardToggleRow
                title={t("library.wysiwyg.localOnly")}
                description={t("library.wysiwyg.localOnlyDesc")}
                checked={localOnly}
                disabled={mutation.locked}
                onChange={setLocalOnly}
              />
              <WizardToggleRow
                title={t("library.wysiwyg.offHereToggle")}
                checked={offHere}
                disabled={mutation.locked}
                onChange={setOffHere}
              />
            </WizardToggleList>
          </WizardSection>

          <Disclosure
            variant="section"
            className="library-hook-options"
            open={addenda.length > 0 || undefined}
            summary={t("library.instr.addenda")}
          >
            <div className="lib-sync-stack">
              <span className="help">{t("library.instr.addendaHelp")}</span>
              {addenda.map((row) => {
                const availableOptions = ALL_LIBRARY_EXECUTORS.filter(
                  (ex) => ex === row.executor || !usedAddendumExecutors.has(ex),
                );
                return (
                  <div key={row.id} className="lib-ref-row">
                    <div className="lib-ref-head">
                      <select
                        className="input sm"
                        aria-label={t("library.effective.agentLabel")}
                        value={row.executor}
                        onChange={(e) =>
                          setAddenda((prev) =>
                            prev.map((x) => (x.id === row.id ? { ...x, executor: e.target.value as ExecutorId } : x)),
                          )
                        }
                      >
                        {availableOptions.map((ex) => (
                          <option key={ex} value={ex}>
                            {EXECUTOR_NAMES[ex] ?? ex}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="ibtn sm"
                        aria-label={t("library.remove")}
                        onClick={() => setAddenda((prev) => prev.filter((x) => x.id !== row.id))}
                      >
                        <Icon name="trash" cls="xs" />
                      </button>
                    </div>
                    <textarea
                      className="input mono"
                      rows={3}
                      value={row.body}
                      onChange={(e) =>
                        setAddenda((prev) => prev.map((x) => (x.id === row.id ? { ...x, body: e.target.value } : x)))
                      }
                    />
                  </div>
                );
              })}
              <button
                type="button"
                className="btn xs"
                disabled={!nextAvailableExecutor}
                onClick={() => {
                  if (!nextAvailableExecutor) return;
                  setAddenda((prev) => [
                    ...prev,
                    { id: makeAddendumRowId(), executor: nextAvailableExecutor, body: "" },
                  ]);
                }}
              >
                <Icon name="plus" cls="xs" />
                <span>{t("library.instr.addenda")}</span>
              </button>
            </div>
          </Disclosure>
        </fieldset>

        {validation ? <div className="notice err">{validation}</div> : null}
        <LibraryError mutation={mutation} done={close} />
      </div>

      <div className="dlg-f">
        {entry ? (
          <button
            type="button"
            className="btn ghost"
            disabled={mutation.locked}
            onClick={async () => {
              if (!(await overlays.confirm({ title: t("library.remove"), body: entry.resource.name, danger: true })))
                return;
              if (
                await mutation.perform({
                  type: "library.remove",
                  commandId: newCommandId(),
                  entryId: entry.id,
                  revision: entry.revision,
                })
              )
                close();
            }}
          >
            {t("library.remove")}
          </button>
        ) : null}
        <span className="sp" />
        <button type="button" className="btn" onClick={close}>
          {t("common.cancel")}
        </button>
        <button type="submit" className="btn primary" disabled={mutation.locked}>
          {t("common.save")}
        </button>
      </div>
    </form>
  );
}

export function AgentFilesSection({
  title,
  nativeStatus,
  headerSwitch,
  onOpenNativeSync,
  onRefreshNative,
}: {
  title: string;
  lead?: string | undefined;
  nativeStatus: NativeStatusSummary | null;
  headerSwitch?: React.ReactNode;
  onOpenNativeSync: (initialTab?: "sync" | "conflicts" | "inventory") => void;
  onRefreshNative?: () => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const entries = useHostTree((state) => state.library);
  const overlays = useOverlays();
  const scope = useLibraryScope();
  const isMobile = useFormTier() === "mobile";
  const workspace = scope.workspace;
  const workspaceId = workspace?.id ?? null;
  const mode: "workspace" | "global" = scope.isGlobal ? "global" : "workspace";
  const wsFiles = useWorkspaceFiles(workspaceId, mode === "workspace" && Boolean(workspaceId));

  const [globalFiles, setGlobalFiles] = useState<GlobalAgentFileEntry[] | null>(null);
  const [loadingGlobal, setLoadingGlobal] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [writingGlobalExec, setWritingGlobalExec] = useState<ExecutorId | null>(null);
  const [bringingKey, setBringingKey] = useState<string | null>(null);

  const refreshGlobalFiles = useCallback(async () => {
    if (!host.client.libraryGlobalFiles) return;
    setLoadingGlobal(true);
    setGlobalError(null);
    try {
      const list = await host.client.libraryGlobalFiles();
      setGlobalFiles(list);
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingGlobal(false);
    }
  }, [host.client]);

  useEffect(() => {
    if (mode === "global") {
      void refreshGlobalFiles();
    }
  }, [mode, refreshGlobalFiles]);

  const allEntries = wsFiles.files ?? [];
  const loading =
    mode === "workspace" && Boolean(workspaceId) && wsFiles.files === null && !wsFiles.error && wsFiles.live;

  const found = useMemo(
    () =>
      EXPANDED_AGENT_FILES.map((spec) => {
        const lower = spec.path.toLowerCase();
        const match =
          allEntries.find((e) => e.kind === "file" && e.path.toLowerCase() === lower) ??
          (!spec.path.includes("/")
            ? allEntries.find((e) => e.kind === "file" && !e.path.includes("/") && e.name.toLowerCase() === lower)
            : null) ??
          null;
        return { ...spec, entry: match };
      }),
    [allEntries],
  );

  const existing = found.filter((f) => f.entry !== null);
  const missing = found.filter((f) => f.entry === null);
  const [creatingFiles, setCreatingFiles] = useState<Set<string>>(() => new Set());

  const existingGlobal = useMemo(() => (globalFiles ?? []).filter((f) => f.exists), [globalFiles]);
  const missingGlobal = useMemo(() => (globalFiles ?? []).filter((f) => !f.exists), [globalFiles]);

  const managedInstructionSlugs = useMemo(() => {
    const set = new Set<string>();
    for (const e of entries) {
      if (e.resource.kind !== "instruction") continue;
      set.add(canonicalAssetSlug(e.resource.name));
      set.add(e.resource.name.toLowerCase());
    }
    return set;
  }, [entries]);

  const isGlobalFileInLibrary = useCallback(
    (item: GlobalAgentFileEntry) =>
      managedInstructionSlugs.has(canonicalAssetSlug(`${item.executor}-instructions`)) ||
      managedInstructionSlugs.has(`${item.executor} instructions`.toLowerCase()),
    [managedInstructionSlugs],
  );

  const importableGlobalFiles = useMemo(
    () => existingGlobal.filter((item) => (item.size ?? 0) > 0 && !isGlobalFileInLibrary(item)),
    [existingGlobal, isGlobalFileInLibrary],
  );

  const isWorkspaceFileInLibrary = useCallback(
    (relPath: string) => {
      if (!workspace) return false;
      const displayName = `${workspace.name} · ${relPath}`;
      return (
        managedInstructionSlugs.has(displayName.toLowerCase()) ||
        managedInstructionSlugs.has(canonicalAssetSlug(displayName))
      );
    },
    [managedInstructionSlugs, workspace],
  );

  const inferExecutorForFile = (filePath: string): ExecutorId => {
    const lower = filePath.toLowerCase();
    if (lower.includes("claude")) return "claude";
    if (lower.includes("gemini")) return "gemini";
    if (lower.includes("goose")) return "goose";
    if (lower.includes("grok") || lower.includes("cursor")) return "grok";
    if (lower.includes("cline")) return "cline";
    if (lower.includes("copilot")) return "copilot";
    if (lower.includes("kiro")) return "kiro";
    if (lower.includes("kimi")) return "kimi";
    if (lower.includes("codebuddy")) return "codebuddy";
    if (lower.includes("hermes")) return "hermes";
    if (lower.includes("antigravity") || /(?:^|[/._-])agy(?:$|[/._-])/.test(lower)) return "agy";
    if (lower.includes("devin")) return "devin";
    if (lower.includes("qoder")) return "qoder";
    if (lower.includes("oh-my-pi") || /(?:^|[/._-])omp(?:$|[/._-])/.test(lower)) return "omp";
    if (lower.includes("deepseek")) return "deepseek-harness";
    if (lower.includes("kilo")) return "kilo";
    if (lower.includes("droid")) return "factory-droid";
    if (lower.includes("minimax")) return "minimax-code";
    return "codex";
  };

  const importableWorkspaceFiles = useMemo(
    () =>
      existing.filter((spec) => spec.entry && (spec.entry.size ?? 1) > 0 && !isWorkspaceFileInLibrary(spec.entry.path)),
    [existing, isWorkspaceFileInLibrary],
  );

  const bringInGlobalFiles = async (items: GlobalAgentFileEntry[], key: string) => {
    if ((!host.client.libraryNativeImportBatch && !host.client.libraryNativeImport) || items.length === 0) return;
    setBringingKey(key);
    try {
      if (host.client.libraryNativeImportBatch && items.length > 1) {
        const res = await host.client.libraryNativeImportBatch(
          items.map((item) => ({
            executor: item.executor,
            kind: "instruction" as const,
            name: `${item.executor}-instructions`,
            targetExecutors: [item.executor],
          })),
        );
        if (res.imported.length > 0) {
          api.overlays.toast(
            res.skipped.length > 0
              ? t("library.found.bringAllPartial", { imported: res.imported.length, skipped: res.skipped.length })
              : t("library.found.bringAllDone", { count: res.imported.length }),
            { kind: "ok" },
          );
        } else if (res.skipped.length > 0) {
          api.overlays.toast(res.skipped[0]?.reason ?? t("library.files.skipped"), { kind: "info" });
        }
      } else if (host.client.libraryNativeImport) {
        let count = 0;
        for (const item of items) {
          await host.client.libraryNativeImport(
            item.executor,
            "instruction",
            `${item.executor}-instructions`,
            undefined,
            { targetExecutors: [item.executor] },
          );
          count += 1;
        }
        api.overlays.toast(
          items.length === 1 && items[0]
            ? t("library.nativeSync.imported", { name: items[0].displayPath })
            : t("library.found.bringAllDone", { count }),
          { kind: "ok" },
        );
      }
      await refreshGlobalFiles();
      onRefreshNative?.();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBringingKey(null);
    }
  };

  const bringInWorkspaceFiles = async (paths: string[], key: string) => {
    if (!workspace || !host.client.libraryProjectImportOwn || paths.length === 0) return;
    setBringingKey(key);
    try {
      const res = await host.client.libraryProjectImportOwn(workspace.id, {
        scope: "workspace",
        items: paths.map((p) => {
          const exec = inferExecutorForFile(p);
          return { kind: "instruction" as const, executor: exec, name: p, path: p, targetExecutors: [exec] };
        }),
      });
      if (res.imported.length > 0) {
        api.overlays.toast(
          res.skipped.length > 0
            ? t("library.found.bringAllPartial", { imported: res.imported.length, skipped: res.skipped.length })
            : t("library.projects.bringInDone", { count: res.imported.length }),
          { kind: "ok" },
        );
      } else if (res.skipped.length > 0) {
        api.overlays.toast(res.skipped[0]?.reason ?? t("library.files.skipped"), { kind: "info" });
      }
      onRefreshNative?.();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBringingKey(null);
    }
  };

  const createExplicitFile = async (spec: (typeof EXPANDED_AGENT_FILES)[number], useStarter: boolean) => {
    if (!workspace || creatingFiles.has(spec.path)) return;
    setCreatingFiles((prev) => new Set(prev).add(spec.path));
    try {
      await host.client.createFile(workspace.id, spec.path, "file", {
        text: useStarter ? spec.starter : `# ${spec.path}\n\n`,
      });
      if (host.invalidateWorkspaceFiles) host.invalidateWorkspaceFiles(workspace.id);
      else void wsFiles.retry();
      api.openTab(fileKey(workspace.id, spec.path), { dest: "workbench", beside: true });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setCreatingFiles((prev) => {
        const next = new Set(prev);
        next.delete(spec.path);
        return next;
      });
    }
  };

  const openWriteBlockDialog = (filePath: string) => {
    if (!workspace || !host.client.libraryAgentFilesWriteBlock) return;
    const defaultExec = inferExecutorForFile(filePath);
    overlays.dialog(
      (close) => (
        <WriteBlockModal
          workspaceId={workspace.id}
          filePath={filePath}
          initialExecutor={defaultExec}
          onDone={() => {
            if (host.invalidateWorkspaceFiles) host.invalidateWorkspaceFiles(workspace.id);
            else void wsFiles.retry();
            close();
          }}
          close={close}
        />
      ),
      { title: t("library.files.writeBlockTitle", { file: filePath }), cls: "wide library-editor-dialog" },
    );
  };

  const openGlobalEditor = (item: GlobalAgentFileEntry) => {
    overlays.dialog(
      (close) => (
        <GlobalFileEditorModal
          item={item}
          onSaved={() => {
            void refreshGlobalFiles();
          }}
          close={close}
        />
      ),
      {
        title: t("library.files.globalEditorTitle", {
          agent: EXECUTOR_NAMES[item.executor] ?? item.name,
          path: item.displayPath,
        }),
        cls: "wide library-editor-dialog",
      },
    );
  };

  const writeGlobalBlock = async (item: GlobalAgentFileEntry) => {
    if (!host.client.libraryGlobalFileWriteBlock || writingGlobalExec) return;
    const ok = await overlays.confirm({
      title: t("library.files.writeBlockTitle", { file: item.displayPath }),
      body: t("library.files.writeBlockBody", {
        file: item.displayPath,
        agent: EXECUTOR_NAMES[item.executor] ?? item.name,
      }),
      ok: t("library.files.globalWriteBlock"),
    });
    if (!ok) return;
    setWritingGlobalExec(item.executor);
    try {
      const res = await host.client.libraryGlobalFileWriteBlock(item.executor);
      api.overlays.toast(t("library.files.globalWriteBlockDone", { path: res.displayPath }), { kind: "ok" });
      await refreshGlobalFiles();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setWritingGlobalExec(null);
    }
  };

  return (
    <section className="doc library-page">
      <div className="head-row">
        <div className="lib-head-title-group">
          <h1>{title}</h1>
          {headerSwitch}
        </div>
        <button
          type="button"
          className={`lib-sync-pill${nativeStatus?.conflicts ? " is-warn" : nativeStatus?.enabled ? " is-on" : ""}`}
          onClick={() => onOpenNativeSync("sync")}
        >
          <span className="lib-sync-dot" aria-hidden="true" />
          <span>
            {nativeStatus?.conflicts
              ? t("library.nativeSync.pillConflicts", { count: nativeStatus.conflicts })
              : nativeStatus?.enabled
                ? t("library.syncShort")
                : t("library.wysiwyg.paused")}
          </span>
        </button>
      </div>

      <div className="lib-files-toolbar">
        <div className="lib-seg" role="tablist" aria-label={t("library.scope.label")}>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "workspace"}
            className={`lib-seg-btn${mode === "workspace" ? " is-active" : ""}`}
            onClick={() => {
              if (workspace) scope.setScope(workspace.id);
            }}
            disabled={!workspace}
          >
            {t("library.files.tabWorkspace")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "global"}
            className={`lib-seg-btn${mode === "global" ? " is-active" : ""}`}
            onClick={() => scope.setScope("global")}
          >
            {t("library.files.tabGlobal")}
          </button>
        </div>

        {mode === "workspace" ? (
          !isMobile ? (
            <label className="lib-scope-select">
              <Icon name="work" cls="xs" />
              <select
                className="input sm"
                aria-label={t("library.workspace")}
                value={workspace?.id ?? ""}
                disabled={!workspace}
                onChange={(e) => scope.setScope(e.target.value)}
              >
                {scope.available.map(({ id, name, projectId }) => (
                  <option key={id} value={id}>
                    {scope.projects.find((p) => p.id === projectId)?.name ?? ""} / {name}
                  </option>
                ))}
              </select>
            </label>
          ) : null
        ) : (
          <div className="acts">
            <button type="button" className="btn xs" onClick={() => onOpenNativeSync("inventory")}>
              <Icon name="importData" cls="xs" />
              <span>{t("library.files.globalScanAll")}</span>
            </button>
            <button
              type="button"
              className="btn xs icon"
              aria-label={t("library.nativeSync.inventoryScan")}
              title={t("library.nativeSync.inventoryScan")}
              disabled={loadingGlobal}
              onClick={() => void refreshGlobalFiles()}
            >
              {loadingGlobal ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
            </button>
          </div>
        )}
      </div>

      {mode === "global" ? (
        <>
          <ProjectSyncSection onChanged={onRefreshNative} />

          <div className="lib-subhead lib-files-subhead">
            <div className="lib-inline-title">
              <h2 className="dsec lib-dsec-tight">{t("library.files.globalTitle")}</h2>
              {globalFiles ? (
                <span className="orch-pill is-muted num">
                  {existingGlobal.length}/{globalFiles.length}
                </span>
              ) : null}
            </div>
            {importableGlobalFiles.length > 1 &&
            (host.client.libraryNativeImportBatch || host.client.libraryNativeImport) ? (
              <button
                type="button"
                className="btn xs lib-soft-btn"
                disabled={bringingKey !== null}
                onClick={() => void bringInGlobalFiles(importableGlobalFiles, "global:all")}
              >
                {bringingKey === "global:all" ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                <span>{t("library.files.bringInAll", { count: importableGlobalFiles.length })}</span>
              </button>
            ) : null}
          </div>
          {globalError ? <div className="notice err">{globalError}</div> : null}
          {loadingGlobal && !globalFiles ? (
            <p className="empty-note">{t("library.loading")}</p>
          ) : existingGlobal.length > 0 ? (
            <ul className="library-rows">
              {existingGlobal.map((item) => {
                const extraList = Object.entries(item.extraPaths);
                return (
                  <li key={item.executor} className="lib-expandable-item">
                    <div className="lib-expandable-row">
                      <button type="button" className="library-entry" onClick={() => openGlobalEditor(item)}>
                        <span className="library-tile">
                          <ExecLogo executor={item.executor} />
                        </span>
                        <span className="library-entry-copy">
                          <strong className="lib-entry-title-wrap">
                            <span>{EXECUTOR_NAMES[item.executor] ?? item.name}</span>
                            <span className="orch-pill is-muted lib-inline-pill mono">{item.displayPath}</span>
                            {item.hasRamulusBlock ? (
                              <span className="orch-pill is-run lib-inline-pill">
                                {t("library.files.globalRamulusBlock")}
                              </span>
                            ) : null}
                            {item.nativeSyncEnabled ? (
                              <span className="orch-pill is-muted lib-inline-pill">
                                {t("library.files.globalSyncing")}
                              </span>
                            ) : null}
                          </strong>
                          <small>
                            {item.path}
                            {item.size != null ? ` · ${item.size} B` : ""}
                          </small>
                        </span>
                      </button>
                      <div className="acts">
                        {host.client.libraryNativeImport ? (
                          isGlobalFileInLibrary(item) ? (
                            <span className="orch-pill is-run lib-inline-pill">{t("library.files.inLibrary")}</span>
                          ) : (item.size ?? 0) > 0 ? (
                            <button
                              type="button"
                              className="btn xs lib-soft-btn"
                              disabled={bringingKey !== null}
                              onClick={() => void bringInGlobalFiles([item], `global:${item.executor}`)}
                            >
                              {bringingKey === `global:${item.executor}` ? (
                                <span className="spin" />
                              ) : (
                                <Icon name="importData" cls="xs" />
                              )}
                              <span>{t("library.found.bringIn")}</span>
                            </button>
                          ) : null
                        ) : null}
                        {host.client.libraryGlobalFileWriteBlock ? (
                          <button
                            type="button"
                            className="btn xs"
                            disabled={writingGlobalExec === item.executor}
                            onClick={() => void writeGlobalBlock(item)}
                          >
                            {writingGlobalExec === item.executor ? (
                              <span className="spin" />
                            ) : (
                              <Icon name="sparkles" cls="xs" />
                            )}
                            <span>{t("library.files.writeBlock")}</span>
                          </button>
                        ) : null}
                        <button type="button" className="btn xs" onClick={() => openGlobalEditor(item)}>
                          <Icon name="edit" cls="xs" />
                          <span>{t("library.files.globalEdit")}</span>
                        </button>
                      </div>
                    </div>
                    {extraList.length > 0 ? (
                      <Disclosure
                        className="lib-global-paths-details"
                        summary={t("library.files.globalPaths", { count: extraList.length })}
                      >
                        <div className="lib-global-extra-list">
                          {extraList.map(([k, p]) => {
                            const kindLabel =
                              k === "mcp"
                                ? "MCP"
                                : k === "skill"
                                  ? "Skills"
                                  : k === "hook"
                                    ? "Hooks"
                                    : k === "profile"
                                      ? "Profiles"
                                      : k;
                            return (
                              <div key={k} className="lib-sync-path-row">
                                <span className="orch-cap">{kindLabel}</span>
                                <code className="mono ell">{p}</code>
                              </div>
                            );
                          })}
                        </div>
                      </Disclosure>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState surface="doc" scene="files" title={t("library.files.globalEmpty")} />
          )}

          {missingGlobal.length > 0 ? (
            <div className="lib-agent-files-missing">
              <div className="lib-subhead">
                <h3>{t("library.files.globalMissingTitle")}</h3>
                <span className="orch-pill is-muted num">{missingGlobal.length}</span>
              </div>
              <div className="lib-agent-file-grid">
                {missingGlobal.map((item) => (
                  <div key={item.executor} className="lib-mini-card">
                    <div className="orch-title-row">
                      <span className="lib-sync-agent-id">
                        <ExecLogo executor={item.executor} />
                        <strong>{EXECUTOR_NAMES[item.executor] ?? item.name}</strong>
                      </span>
                    </div>
                    <small className="mono dim ell" title={item.path}>
                      {item.displayPath}
                    </small>
                    <div className="acts lib-card-acts">
                      <button type="button" className="btn xs" onClick={() => openGlobalEditor(item)}>
                        <Icon name="plus" cls="xs" />
                        <span>{t("library.files.globalCreate")}</span>
                      </button>
                      {host.client.libraryGlobalFileWriteBlock ? (
                        <button
                          type="button"
                          className="btn xs ghost"
                          disabled={writingGlobalExec === item.executor}
                          onClick={() => void writeGlobalBlock(item)}
                        >
                          <Icon name="sparkles" cls="xs" />
                          <span>{t("library.files.writeBlock")}</span>
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <>
          <ProjectSyncSection focusWorkspaceId={workspaceId} onChanged={onRefreshNative} />

          <div className="lib-subhead">
            <h2 className="dsec lib-dsec-tight">{t("library.agentFilesTitle")}</h2>
            {importableWorkspaceFiles.length > 1 && host.client.libraryProjectImportOwn ? (
              <button
                type="button"
                className="btn xs lib-soft-btn"
                disabled={bringingKey !== null}
                onClick={() =>
                  void bringInWorkspaceFiles(
                    importableWorkspaceFiles.map((s) => s.entry?.path ?? s.path),
                    "ws:all",
                  )
                }
              >
                {bringingKey === "ws:all" ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                <span>{t("library.files.bringInAll", { count: importableWorkspaceFiles.length })}</span>
              </button>
            ) : null}
          </div>
          {loading ? (
            <p className="empty-note">{t("library.loading")}</p>
          ) : existing.length ? (
            <ul className="library-rows">
              {existing.map((spec) => {
                const entryPath = spec.entry?.path;
                return (
                  <li key={spec.path} className="lib-flat-row">
                    <button
                      type="button"
                      className="library-entry"
                      onClick={() =>
                        workspace &&
                        entryPath !== undefined &&
                        api.openTab(fileKey(workspace.id, entryPath), { dest: "workbench", beside: true })
                      }
                    >
                      <span className="library-tile">
                        <Icon name="file" cls="sm" />
                      </span>
                      <span className="library-entry-copy">
                        <strong className="mono lib-entry-title-wrap">
                          <span>{spec.path}</span>
                          {spec.readers.slice(0, 3).map((r) => (
                            <span key={r} className="orch-pill is-muted lib-inline-pill">
                              {r}
                            </span>
                          ))}
                          {spec.readers.length > 3 ? (
                            <span className="orch-pill is-muted lib-inline-pill num" title={spec.readers.join(", ")}>
                              +{spec.readers.length - 3}
                            </span>
                          ) : null}
                        </strong>
                        <small>
                          {workspace?.path}/{entryPath}
                          {spec.entry?.size != null ? ` · ${spec.entry.size} B` : ""}
                        </small>
                      </span>
                    </button>
                    <div className="acts">
                      {host.client.libraryProjectImportOwn && entryPath !== undefined ? (
                        isWorkspaceFileInLibrary(entryPath) ? (
                          <span className="orch-pill is-run lib-inline-pill">{t("library.files.inLibrary")}</span>
                        ) : (
                          <button
                            type="button"
                            className="btn xs lib-soft-btn"
                            disabled={bringingKey !== null}
                            onClick={() => void bringInWorkspaceFiles([entryPath], `ws:${entryPath}`)}
                          >
                            {bringingKey === `ws:${entryPath}` ? (
                              <span className="spin" />
                            ) : (
                              <Icon name="importData" cls="xs" />
                            )}
                            <span>{t("library.found.bringIn")}</span>
                          </button>
                        )
                      ) : null}
                      {host.client.libraryAgentFilesWriteBlock ? (
                        <button type="button" className="btn xs" onClick={() => openWriteBlockDialog(spec.path)}>
                          <Icon name="sparkles" cls="xs" />
                          <span>{t("library.files.writeBlock")}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn xs"
                        onClick={() =>
                          workspace &&
                          entryPath !== undefined &&
                          api.openTab(fileKey(workspace.id, entryPath), { dest: "workbench", beside: true })
                        }
                      >
                        <Icon name="edit" cls="xs" />
                        <span>{t("library.openInEditor")}</span>
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState surface="doc" scene="files" title={t("library.agentFilesEmpty")} />
          )}

          {workspace && missing.length > 0 ? (
            <div className="lib-agent-files-missing">
              <div className="lib-subhead">
                <h3>{t("library.files.missingHeading")}</h3>
                <span className="orch-pill is-muted num">{missing.length}</span>
              </div>
              <div className="lib-agent-file-grid">
                {missing.map((spec) => {
                  const creating = creatingFiles.has(spec.path);
                  return (
                    <div key={spec.path} className="lib-mini-card">
                      <div className="orch-title-row">
                        <strong className="mono">{spec.path}</strong>
                        <span className="dim" title={spec.readers.join(", ")}>
                          {spec.readers.length > 4
                            ? `${spec.readers.slice(0, 3).join(", ")} +${spec.readers.length - 3}`
                            : spec.readers.join(", ")}
                        </span>
                      </div>
                      <div className="acts lib-card-acts">
                        <button
                          type="button"
                          className="btn xs"
                          disabled={creating || !wsFiles.live}
                          onClick={() => void createExplicitFile(spec, true)}
                        >
                          {creating ? <span className="spin" /> : <Icon name="plus" cls="xs" />}
                          <span>{t("library.createAgentFile", { name: spec.path })}</span>
                        </button>
                        {host.client.libraryAgentFilesWriteBlock ? (
                          <button
                            type="button"
                            className="btn xs ghost"
                            disabled={creating || !wsFiles.live}
                            onClick={() => openWriteBlockDialog(spec.path)}
                          >
                            <Icon name="sparkles" cls="xs" />
                            <span>{t("library.files.writeBlock")}</span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function GlobalFileEditorModal({
  item,
  onSaved,
  close,
}: {
  item: GlobalAgentFileEntry;
  onSaved: () => void;
  close: () => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const [content, setContent] = useState<GlobalAgentFileContent | null>(null);
  const [text, setText] = useState("");
  const [viewMode, setViewMode] = useState<"edit" | "preview">("edit");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [writingBlock, setWritingBlock] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!host.client.libraryGlobalFileRead) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    host.client
      .libraryGlobalFileRead(item.executor)
      .then((res) => {
        if (!cancelled) {
          setContent(res);
          setText(res.text);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [host, item.executor]);

  const tokens = useMemo(() => (text.trim() ? estimateTokens(text) : 0), [text]);
  const dirty = content !== null && text !== content.text;

  const confirmDiscardIfDirty = useCallback(async (): Promise<boolean> => {
    if (!dirty) return true;
    return overlays.confirm({
      title: t("library.editor.unsavedTitle"),
      body: t("library.editor.unsavedBody"),
      ok: t("library.editor.discard"),
      danger: true,
    });
  }, [dirty, overlays, t]);

  const requestClose = async () => {
    if (!(await confirmDiscardIfDirty())) return;
    close();
  };

  const handleSave = async () => {
    if (!host.client.libraryGlobalFileWrite || saving) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await host.client.libraryGlobalFileWrite(item.executor, text);
      setContent(saved);
      setText(saved.text);
      api.overlays.toast(t("library.files.globalSaved", { path: saved.displayPath }), { kind: "ok" });
      onSaved();
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleWriteBlock = async () => {
    if (!host.client.libraryGlobalFileWriteBlock || writingBlock) return;
    if (!(await confirmDiscardIfDirty())) return;
    setWritingBlock(true);
    setError(null);
    try {
      const updated = await host.client.libraryGlobalFileWriteBlock(item.executor);
      setContent(updated);
      setText(updated.text);
      api.overlays.toast(t("library.files.globalWriteBlockDone", { path: updated.displayPath }), { kind: "ok" });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWritingBlock(false);
    }
  };

  const canSave = !loading && !saving && !writingBlock && (dirty || !content?.exists);

  return (
    <form
      className="library-editor"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          if (canSave) void handleSave();
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (canSave) void handleSave();
      }}
    >
      <div className="library-editor-body">
        <div className="lib-global-editor-head">
          <span className="lib-global-editor-path">
            <ExecLogo executor={item.executor} />
            <code className="mono">{item.path}</code>
            {dirty ? <span className="lib-unsaved-badge">{t("library.editor.unsavedBadge")}</span> : null}
          </span>
          <div className="acts">
            <span className="orch-pill is-muted num lib-global-editor-tokens">
              {t("library.tokens", { count: tokens })}
            </span>
            <div className="lib-seg" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "edit"}
                className={`lib-seg-btn${viewMode === "edit" ? " is-active" : ""}`}
                onClick={() => setViewMode("edit")}
              >
                {t("library.editor.source")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "preview"}
                className={`lib-seg-btn${viewMode === "preview" ? " is-active" : ""}`}
                onClick={() => setViewMode("preview")}
              >
                {t("library.editor.preview")}
              </button>
            </div>
          </div>
        </div>

        {loading ? (
          <p className="empty-note">{t("library.loading")}</p>
        ) : viewMode === "preview" ? (
          <SkillMarkdownDocument text={text} className="lib-editor-preview" />
        ) : (
          <label className="field">
            <textarea
              className="input mono"
              rows={16}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={`# ${EXECUTOR_NAMES[item.executor] ?? item.name}\n\n`}
            />
            <span className="help">{t("library.files.globalBackupHint")}</span>
          </label>
        )}

        {error ? <div className="notice err">{error}</div> : null}
      </div>

      <div className="dlg-f">
        {host.client.libraryGlobalFileWriteBlock ? (
          <button
            type="button"
            className="btn sm"
            disabled={loading || saving || writingBlock}
            onClick={() => void handleWriteBlock()}
          >
            {writingBlock ? <span className="spin" /> : <Icon name="sparkles" cls="xs" />}
            <span>{t("library.files.globalWriteBlock")}</span>
          </button>
        ) : null}
        <span className="sp" />
        <button type="button" className="btn" onClick={() => void requestClose()} disabled={saving || writingBlock}>
          {t("common.cancel")}
        </button>
        <button type="submit" className="btn primary" disabled={!canSave}>
          {saving ? <span className="spin" /> : null}
          <span>{t("common.save")}</span>
        </button>
      </div>
    </form>
  );
}

function WriteBlockModal({
  workspaceId,
  filePath,
  initialExecutor,
  onDone,
  close,
}: {
  workspaceId: string;
  filePath: string;
  initialExecutor: ExecutorId;
  onDone: () => void;
  close: () => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const { installed, rest } = useInstalledSortedExecutors();
  const [executor, setExecutor] = useState<ExecutorId>(initialExecutor);
  const [gitExclude, setGitExclude] = useState(true);
  const [busy, setBusy] = useState(false);

  const primaryAgents = useMemo(() => {
    const base = installed.length > 0 ? [...installed] : ALL_LIBRARY_EXECUTORS.slice(0, 6);
    if (!base.includes(executor)) base.unshift(executor);
    return base;
  }, [executor, installed]);

  const otherAgents = useMemo(
    () => (installed.length > 0 ? rest : ALL_LIBRARY_EXECUTORS.slice(6)).filter((ex) => !primaryAgents.includes(ex)),
    [installed.length, primaryAgents, rest],
  );

  const run = async () => {
    if (!host.client.libraryAgentFilesWriteBlock) return;
    setBusy(true);
    try {
      const res = await host.client.libraryAgentFilesWriteBlock(workspaceId, {
        file: filePath,
        executor,
        addToGitExclude: gitExclude,
      });
      api.overlays.toast(`${res.path} (${res.bytes} B)`, { kind: "ok" });
      onDone();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="library-editor">
      <div className="library-editor-body">
        <p className="dlg-confirm-copy">
          {t("library.files.writeBlockBody", {
            file: filePath,
            agent: EXECUTOR_NAMES[executor] ?? executor,
          })}
        </p>
        <div className="field lib-writeblock-agents">
          <span className="lbl">{t("library.effective.agentLabel")}</span>
          <fieldset className="lib-agent-picker-grid" aria-label={t("library.effective.agentLabel")}>
            {primaryAgents.map((ex) => {
              const active = executor === ex;
              return (
                <button
                  key={ex}
                  type="button"
                  aria-pressed={active}
                  className={`lib-agent-pill${active ? " is-active" : ""}`}
                  onClick={() => setExecutor(ex)}
                >
                  <ExecLogo executor={ex} />
                  <span>{EXECUTOR_NAMES[ex] ?? ex}</span>
                </button>
              );
            })}
          </fieldset>
          {otherAgents.length > 0 ? (
            <Disclosure
              variant="pill"
              className="lib-writeblock-more"
              summary={t("library.moreAgents", { count: otherAgents.length })}
            >
              <fieldset className="lib-agent-picker-grid" aria-label={t("library.effective.agentLabel")}>
                {otherAgents.map((ex) => {
                  const active = executor === ex;
                  return (
                    <button
                      key={ex}
                      type="button"
                      aria-pressed={active}
                      className={`lib-agent-pill${active ? " is-active" : ""}`}
                      onClick={() => setExecutor(ex)}
                    >
                      <ExecLogo executor={ex} />
                      <span>{EXECUTOR_NAMES[ex] ?? ex}</span>
                    </button>
                  );
                })}
              </fieldset>
            </Disclosure>
          ) : null}
        </div>
        <WizardToggleList cls="lib-editor-toggles">
          <WizardToggleRow
            title={t("library.files.gitExclude")}
            checked={gitExclude}
            disabled={busy}
            onChange={setGitExclude}
          />
        </WizardToggleList>
      </div>
      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className="btn" onClick={close} disabled={busy}>
          {t("common.cancel")}
        </button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void run()}>
          {busy ? <span className="spin" /> : null}
          <span>{t("library.files.writeBlock")}</span>
        </button>
      </div>
    </div>
  );
}
