// Interactive Orchestration Graph editing primitives:
// cycle-safe connection validation, compact Add-Node popover/dialog form,
// and inline unlaunched-node editor for confirm-graph & live DAG adjustment.
import type { ExecutorId, ExecutorInfo, PermissionMode, WorktreeInlineCreateSpec } from "@ramulus/core";
import { useMemo, useState } from "react";
import { useT } from "../i18n.tsx";
import { ExecMark, Icon } from "../icons.tsx";
import type { EnrichedGraph, EnrichedGraphNode } from "./model/delegation-graph.ts";

export interface AddGraphNodeInput {
  title: string;
  objective: string;
  executor?: ExecutorId | undefined;
  permissionMode?: PermissionMode;
  dependsOn: string[];
  gate: "auto" | "human";
  createWorktree: WorktreeInlineCreateSpec | null;
}

export interface UpdateGraphNodeInput {
  assignmentId: string;
  title?: string | undefined;
  objective?: string | undefined;
  executor?: ExecutorId | undefined;
  permissionMode?: PermissionMode | undefined;
  gate?: "auto" | "human" | "coordinator" | undefined;
  createWorktree?: WorktreeInlineCreateSpec | null | undefined;
  dependsOn?: string[] | undefined;
}

/** True when a node represents an unlaunched Assignment whose brief, execution config, or dependencies can be edited in place. */
export function isEditableUnlaunchedNode(item: EnrichedGraphNode): boolean {
  if (item.isRoot || !item.node.assignmentId) return false;
  if (item.node.agentId || item.assignment?.toAgent) return false;
  const st = item.assignment?.status ?? item.displayStatus;
  return st === "pending_deps" || st === "pending_gate" || st === "queued";
}

/** True when a node can act as an upstream dependency source for another unlaunched Assignment. */
export function canBeDependencySource(item: EnrichedGraphNode): boolean {
  if (item.isRoot || !item.node.assignmentId) return false;
  const st = item.assignment?.status ?? item.displayStatus;
  return st !== "failed" && st !== "cancelled" && st !== "unknown";
}

/** Walks upstream dependencies from `startId` to test whether `candidateId` is already an ancestor (cycle guard). */
function isUpstreamAncestor(graph: EnrichedGraph, startId: string, candidateId: string): boolean {
  const visited = new Set<string>();
  const stack: string[] = [startId];
  while (stack.length > 0) {
    const curId = stack.pop();
    if (!curId || visited.has(curId)) continue;
    visited.add(curId);
    const cur = graph.nodesById.get(curId);
    if (!cur) continue;
    for (const depId of cur.dependencyIds) {
      if (depId === candidateId) return true;
      if (!visited.has(depId)) stack.push(depId);
    }
  }
  return false;
}

/**
 * Computes every valid drag-to-connect target node ID when dragging from `sourceNodeId`'s output port.
 * Excludes self, already-connected edges, already-launched targets, and any target that would create a DAG cycle.
 */
export function computeValidConnectTargets(graph: EnrichedGraph, sourceNodeId: string): Set<string> {
  const source = graph.nodesById.get(sourceNodeId);
  const valid = new Set<string>();
  if (!source || !canBeDependencySource(source)) return valid;
  const sourceAsgnId = source.node.assignmentId;
  if (!sourceAsgnId) return valid;

  for (const candidate of graph.nodes) {
    if (candidate.id === sourceNodeId) continue;
    if (!isEditableUnlaunchedNode(candidate)) continue;
    const existingDeps = candidate.assignment?.dependsOn ?? candidate.dependencyIds;
    if (existingDeps.includes(sourceAsgnId) || candidate.dependencyIds.includes(sourceNodeId)) continue;
    if (isUpstreamAncestor(graph, sourceNodeId, candidate.id)) continue;
    valid.add(candidate.id);
  }
  return valid;
}

/**
 * Computes every valid upstream node that an editable target node can add as a prerequisite dependency.
 */
export function computeValidUpstreamCandidates(graph: EnrichedGraph, targetNodeId: string): EnrichedGraphNode[] {
  const target = graph.nodesById.get(targetNodeId);
  if (!target || !isEditableUnlaunchedNode(target)) return [];
  const existingDeps = new Set(target.assignment?.dependsOn ?? target.dependencyIds);
  const out: EnrichedGraphNode[] = [];
  for (const candidate of graph.nodes) {
    if (candidate.id === targetNodeId) continue;
    if (!canBeDependencySource(candidate)) continue;
    const candAsgnId = candidate.node.assignmentId;
    if (!candAsgnId || existingDeps.has(candAsgnId) || target.dependencyIds.includes(candidate.id)) continue;
    if (isUpstreamAncestor(graph, candidate.id, targetNodeId)) continue;
    out.push(candidate);
  }
  return out;
}

const PERM_CHOICES: readonly PermissionMode[] = ["read-only", "ask", "auto", "full"];

function permLabelKey(mode: PermissionMode): "perm.read-only" | "perm.ask" | "perm.auto" | "perm.full" {
  switch (mode) {
    case "read-only":
      return "perm.read-only";
    case "ask":
      return "perm.ask";
    case "auto":
      return "perm.auto";
    case "full":
      return "perm.full";
  }
}

export function GraphAddNodeForm({
  graph,
  rootWorkspaceId,
  executors,
  initialDependsOn,
  isStagedDraft,
  busy,
  onSubmit,
  onCancel,
}: {
  graph: EnrichedGraph;
  rootWorkspaceId: string;
  executors: readonly ExecutorInfo[];
  initialDependsOn?: readonly string[] | undefined;
  isStagedDraft: boolean;
  busy?: boolean;
  onSubmit: (input: AddGraphNodeInput) => Promise<boolean>;
  onCancel: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [executor, setExecutor] = useState<string>("");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>();
  const [wtMode, setWtMode] = useState<"same" | "new">("same");
  const [branch, setBranch] = useState("");
  const [selectedDeps, setSelectedDeps] = useState<string[]>(() => [...(initialDependsOn ?? [])]);
  const [holdGate, setHoldGate] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const readyExecutors = useMemo(
    () => executors.filter((e) => e.readiness.status === "ready" || e.readiness.status === "partial"),
    [executors],
  );
  const upstreamChoices = useMemo(
    () => graph.nodes.filter((n) => canBeDependencySource(n) && Boolean(n.node.assignmentId)),
    [graph.nodes],
  );

  const toggleDep = (asgnId: string) => {
    setSelectedDeps((prev) => (prev.includes(asgnId) ? prev.filter((id) => id !== asgnId) : [...prev, asgnId]));
  };

  const canSubmit = title.trim().length > 0 && !busy && !submitting;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle || submitting) return;
    setSubmitting(true);
    try {
      const cleanBranch = branch.trim();
      const autoSlug = cleanTitle
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 28);
      const createWorktree: WorktreeInlineCreateSpec | null =
        wtMode === "new"
          ? {
              sourceWorkspaceId: rootWorkspaceId,
              branch: cleanBranch || `feat/${autoSlug || `task-${Date.now().toString(36).slice(-4)}`}`,
              createBranch: true,
              carryChanges: "none",
              includeUntracked: true,
              runBootstrap: true,
            }
          : null;
      const ok = await onSubmit({
        title: cleanTitle,
        objective: objective.trim() || cleanTitle,
        ...(executor ? { executor } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        dependsOn: selectedDeps,
        gate: holdGate ? "human" : "auto",
        createWorktree,
      });
      if (ok) onCancel();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className="graph-edit-form" onSubmit={(e) => void handleSubmit(e)}>
      <div className="graph-edit-field">
        <input
          type="text"
          className="input graph-edit-input"
          placeholder={t("graph.nodeTitlePlaceholder")}
          value={title}
          maxLength={160}
          disabled={submitting}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>

      <div className="graph-edit-field">
        <textarea
          className="input graph-edit-textarea"
          rows={2}
          placeholder={t("graph.nodeObjectivePlaceholder")}
          value={objective}
          maxLength={4000}
          disabled={submitting}
          onChange={(e) => setObjective(e.target.value)}
        />
      </div>

      {readyExecutors.length > 0 ? (
        <div className="graph-edit-field">
          <span className="graph-edit-k">{t("plans.executor")}</span>
          <div className="graph-edit-pills">
            <button
              type="button"
              className={`graph-edit-pill${executor === "" ? " is-active" : ""}`}
              aria-pressed={executor === ""}
              onClick={() => setExecutor("")}
            >
              <Icon name="sparkles" cls="xs" />
              <span>{t("graph.executorAuto")}</span>
            </button>
            {readyExecutors.map((ex) => (
              <button
                key={ex.id}
                type="button"
                className={`graph-edit-pill${executor === ex.id ? " is-active" : ""}`}
                aria-pressed={executor === ex.id}
                onClick={() => setExecutor(ex.id)}
              >
                <ExecMark executor={ex.id} />
                <span>{ex.name}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="graph-edit-row-2">
        <div className="graph-edit-field">
          <span className="graph-edit-k">{t("perm.pickerTitle")}</span>
          <fieldset className="graph-edit-seg" aria-label={t("perm.pickerTitle")}>
            <button
              type="button"
              aria-pressed={permissionMode === undefined}
              className={`graph-edit-seg-btn${permissionMode === undefined ? " is-active" : ""}`}
              onClick={() => setPermissionMode(undefined)}
            >
              {t("draft.orch.defaultShort")}
            </button>
            {PERM_CHOICES.map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={permissionMode === mode}
                className={`graph-edit-seg-btn${permissionMode === mode ? " is-active" : ""}`}
                onClick={() => setPermissionMode(mode)}
              >
                {t(permLabelKey(mode))}
              </button>
            ))}
          </fieldset>
        </div>

        <div className="graph-edit-field">
          <span className="graph-edit-k">{t("graph.inspector.workspace")}</span>
          <fieldset className="graph-edit-seg" aria-label={t("graph.inspector.workspace")}>
            <button
              type="button"
              aria-pressed={wtMode === "same"}
              className={`graph-edit-seg-btn${wtMode === "same" ? " is-active" : ""}`}
              onClick={() => setWtMode("same")}
            >
              {t("graph.worktreeOption.same")}
            </button>
            <button
              type="button"
              aria-pressed={wtMode === "new"}
              className={`graph-edit-seg-btn${wtMode === "new" ? " is-active" : ""}`}
              onClick={() => setWtMode("new")}
            >
              <Icon name="branch" cls="xs" />
              <span>{t("graph.worktreeOption.new")}</span>
            </button>
          </fieldset>
        </div>
      </div>

      {wtMode === "new" ? (
        <div className="graph-edit-field">
          <input
            type="text"
            className="input graph-edit-input mono"
            placeholder={t("graph.worktreeBranchPlaceholder")}
            value={branch}
            disabled={submitting}
            onChange={(e) => setBranch(e.target.value)}
          />
        </div>
      ) : null}

      {upstreamChoices.length > 0 ? (
        <div className="graph-edit-field">
          <span className="graph-edit-k">{t("graph.dependsOn")}</span>
          <div className="graph-edit-pills">
            {upstreamChoices.map((u) => {
              const asgnId = u.node.assignmentId;
              if (!asgnId) return null;
              const active = selectedDeps.includes(asgnId);
              return (
                <button
                  key={asgnId}
                  type="button"
                  className={`graph-edit-pill${active ? " is-active" : ""}`}
                  aria-pressed={active}
                  onClick={() => toggleDep(asgnId)}
                >
                  <Icon name={active ? "check" : "link"} cls="xs" />
                  <span className="ell">{u.node.title}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {!isStagedDraft ? (
        <button
          type="button"
          role="switch"
          aria-checked={holdGate}
          className={`graph-edit-switch${holdGate ? " is-on" : ""}`}
          disabled={submitting}
          onClick={() => setHoldGate((v) => !v)}
        >
          <span>{t("graph.gateHold")}</span>
          <span className="graph-edit-switch-track" aria-hidden="true" />
        </button>
      ) : null}

      <div className="graph-edit-foot">
        <button type="button" className="btn xs ghost" disabled={submitting} onClick={onCancel}>
          {t("common.cancel")}
        </button>
        <button type="submit" className="btn xs primary" disabled={!canSubmit}>
          {submitting ? <span className="spin" /> : <Icon name="plus" cls="xs" />}
          <span>{t("graph.addNode")}</span>
        </button>
      </div>
    </form>
  );
}

export function GraphNodeInlineEditor({
  item,
  rootWorkspaceId,
  executors,
  onSave,
  onCancel,
}: {
  item: EnrichedGraphNode;
  rootWorkspaceId: string | null;
  executors: readonly ExecutorInfo[];
  onSave: (input: UpdateGraphNodeInput) => Promise<boolean>;
  onCancel: () => void;
}) {
  const t = useT();
  const asgn = item.assignment;
  const asgnId = item.node.assignmentId ?? "";
  const [title, setTitle] = useState(asgn?.title ?? item.node.title);
  const [objective, setObjective] = useState(asgn?.context.objective ?? "");
  const [executor, setExecutor] = useState<string>(asgn?.executor ?? item.node.executor);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(asgn?.permissionMode ?? "auto");
  const initialWtBranch = asgn?.pendingCreateWorktree?.branch ?? asgn?.remoteCreateWorktree?.branch ?? "";
  const [wtMode, setWtMode] = useState<"same" | "new">(initialWtBranch ? "new" : "same");
  const [branch, setBranch] = useState(initialWtBranch);
  const [holdGate, setHoldGate] = useState(asgn?.gate === "human" && !asgn.graphConfirmGate);
  const [saving, setSaving] = useState(false);

  const readyExecutors = useMemo(
    () => executors.filter((e) => e.readiness.status === "ready" || e.readiness.status === "partial"),
    [executors],
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!asgnId || !title.trim() || saving) return;
    setSaving(true);
    try {
      const cleanTitle = title.trim();
      const cleanObjective = objective.trim() || cleanTitle;
      const cleanBranch = branch.trim();
      const hasWtChange = (wtMode === "new") !== Boolean(initialWtBranch) || cleanBranch !== initialWtBranch;
      const nextCreateWt: WorktreeInlineCreateSpec | null | undefined = !hasWtChange
        ? undefined
        : wtMode === "new"
          ? {
              sourceWorkspaceId: rootWorkspaceId ?? asgn?.targetWorkspaceId ?? item.node.workspaceId,
              branch:
                cleanBranch ||
                `feat/${cleanTitle
                  .toLowerCase()
                  .replaceAll(/[^a-z0-9]+/g, "-")
                  .replace(/^-+|-+$/g, "")
                  .slice(0, 28)}`,
              createBranch: true,
              carryChanges: "none",
              includeUntracked: true,
              runBootstrap: true,
            }
          : null;
      const ok = await onSave({
        assignmentId: asgnId,
        title: cleanTitle,
        objective: cleanObjective,
        ...(executor && executor !== (asgn?.executor ?? item.node.executor) ? { executor } : {}),
        ...(permissionMode !== (asgn?.permissionMode ?? "auto") ? { permissionMode } : {}),
        ...(asgn?.graphConfirmGate ? {} : { gate: holdGate ? "human" : "auto" }),
        ...(nextCreateWt !== undefined ? { createWorktree: nextCreateWt } : {}),
      });
      if (ok) onCancel();
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="graph-edit-form is-inline" onSubmit={(e) => void handleSubmit(e)}>
      <div className="graph-edit-field">
        <input
          type="text"
          className="input graph-edit-input"
          placeholder={t("graph.nodeTitlePlaceholder")}
          value={title}
          maxLength={160}
          disabled={saving}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>

      <div className="graph-edit-field">
        <textarea
          className="input graph-edit-textarea"
          rows={3}
          placeholder={t("graph.nodeObjectivePlaceholder")}
          value={objective}
          maxLength={4000}
          disabled={saving}
          onChange={(e) => setObjective(e.target.value)}
        />
      </div>

      {readyExecutors.length > 0 ? (
        <div className="graph-edit-field">
          <span className="graph-edit-k">{t("plans.executor")}</span>
          <div className="graph-edit-pills">
            {readyExecutors.map((ex) => (
              <button
                key={ex.id}
                type="button"
                className={`graph-edit-pill${executor === ex.id ? " is-active" : ""}`}
                aria-pressed={executor === ex.id}
                onClick={() => setExecutor(ex.id)}
              >
                <ExecMark executor={ex.id} />
                <span>{ex.name}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="graph-edit-field">
        <span className="graph-edit-k">{t("perm.pickerTitle")}</span>
        <fieldset className="graph-edit-seg" aria-label={t("perm.pickerTitle")}>
          {PERM_CHOICES.map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={permissionMode === mode}
              className={`graph-edit-seg-btn${permissionMode === mode ? " is-active" : ""}`}
              onClick={() => setPermissionMode(mode)}
            >
              {t(permLabelKey(mode))}
            </button>
          ))}
        </fieldset>
      </div>

      {!asgn?.toAgent &&
      (!item.node.workspaceId || Boolean(initialWtBranch) || item.node.scope === "same-workspace") ? (
        <div className="graph-edit-field">
          <span className="graph-edit-k">{t("graph.inspector.workspace")}</span>
          <fieldset className="graph-edit-seg" aria-label={t("graph.inspector.workspace")}>
            <button
              type="button"
              aria-pressed={wtMode === "same"}
              className={`graph-edit-seg-btn${wtMode === "same" ? " is-active" : ""}`}
              onClick={() => setWtMode("same")}
            >
              {t("graph.worktreeOption.same")}
            </button>
            <button
              type="button"
              aria-pressed={wtMode === "new"}
              className={`graph-edit-seg-btn${wtMode === "new" ? " is-active" : ""}`}
              onClick={() => setWtMode("new")}
            >
              <Icon name="branch" cls="xs" />
              <span>{t("graph.worktreeOption.new")}</span>
            </button>
          </fieldset>
          {wtMode === "new" ? (
            <input
              type="text"
              className="input graph-edit-input mono"
              placeholder={t("graph.worktreeBranchPlaceholder")}
              value={branch}
              disabled={saving}
              onChange={(e) => setBranch(e.target.value)}
            />
          ) : null}
        </div>
      ) : null}

      {!asgn?.graphConfirmGate ? (
        <button
          type="button"
          role="switch"
          aria-checked={holdGate}
          className={`graph-edit-switch${holdGate ? " is-on" : ""}`}
          disabled={saving}
          onClick={() => setHoldGate((v) => !v)}
        >
          <span>{t("graph.gateHold")}</span>
          <span className="graph-edit-switch-track" aria-hidden="true" />
        </button>
      ) : null}

      <div className="graph-edit-foot">
        <button type="button" className="btn xs ghost" disabled={saving} onClick={onCancel}>
          {t("common.cancel")}
        </button>
        <button type="submit" className="btn xs primary" disabled={saving || !title.trim()}>
          {saving ? <span className="spin" /> : <Icon name="check" cls="xs" />}
          <span>{t("graph.saveNode")}</span>
        </button>
      </div>
    </form>
  );
}
