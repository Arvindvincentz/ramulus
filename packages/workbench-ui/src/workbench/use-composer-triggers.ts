// Shared fuzzy trigger candidate builder, substring highlighter, and grouping engine
// powering `@` (files / agents / worktrees), `/` (Host actions / UI controls / native Agent commands / skills),
// and `#` (staged / unstaged Git diffs) across both Composer and DesignChatPane.
import type {
  Agent,
  AgentState,
  BrowserSession,
  ChangedFile,
  ComputerSession,
  ExecutorInfo,
  FileEntry,
  Mention,
  PermissionMode,
  SlashCommand,
  TerminalInfo,
  Workspace,
} from "@ramulus/core";
import { isGoalCommand } from "@ramulus/core";
import { useMemo } from "react";
import type { T } from "../i18n.tsx";
import type { IconName } from "../icons.tsx";
import { formatWorkspacePath } from "../model/tree.ts";
import type { ComposerTrigger, TriggerKind } from "./ComposerEditor.tsx";
import { attentionKey, stateKey } from "./labels.ts";
import {
  agentMentionToken,
  fileMentionToken,
  formatMentionSubPath,
  fuzzyScore,
  fuzzyScoreLower,
  unscopeHostId,
} from "./model/mentions.ts";
import { collectAllRuntimeSessions } from "./model/runtime-sessions.ts";

export interface HighlightSpan {
  text: string;
  match: boolean;
}

/** Computes crisp contiguous/subsequence match spans for `<mark class="tp-hl">` rendering. */
export function buildHighlightSpans(target: string, query: string): HighlightSpan[] {
  const q = query.trim().toLowerCase();
  if (!q || !target) return [{ text: target, match: false }];
  const lower = target.toLowerCase();
  const exactIdx = lower.indexOf(q);
  if (exactIdx >= 0) {
    const spans: HighlightSpan[] = [];
    if (exactIdx > 0) spans.push({ text: target.slice(0, exactIdx), match: false });
    spans.push({ text: target.slice(exactIdx, exactIdx + q.length), match: true });
    if (exactIdx + q.length < target.length) spans.push({ text: target.slice(exactIdx + q.length), match: false });
    return spans;
  }
  const matched = new Set<number>();
  let qi = 0;
  for (let ti = 0; ti < lower.length && qi < q.length; ti++) {
    if (lower[ti] === q[qi]) {
      matched.add(ti);
      qi++;
    }
  }
  if (qi !== q.length) return [{ text: target, match: false }];
  const spans: HighlightSpan[] = [];
  let curText = "";
  let curMatch = matched.has(0);
  for (let i = 0; i < target.length; i++) {
    const m = matched.has(i);
    if (m === curMatch) {
      curText += target[i];
    } else {
      if (curText) spans.push({ text: curText, match: curMatch });
      curText = target[i] ?? "";
      curMatch = m;
    }
  }
  if (curText) spans.push({ text: curText, match: curMatch });
  return spans;
}

type TriggerGroupId =
  | "attention"
  | "sessions"
  | "files"
  | "agents"
  | "worktrees"
  | "matters"
  | "workspaces"
  | "companions"
  | "actions"
  | "native"
  | "skills"
  | "staged"
  | "unstaged";

export interface TriggerCandidate {
  kind: Mention["kind"];
  group: TriggerGroupId;
  key: string;
  /** Primary display name (without leading `@`/`/`). */
  label: string;
  /** Secondary description or relative directory path. */
  sub: string;
  /** Full untruncated detail shown in desktop footer preview. */
  detail?: string;
  ref: string;
  token: string;
  invokeText?: string;
  icon: IconName;
  /** Semantic tone class for the concentric icon tile & badge. */
  tone: "command" | "control" | "skill" | "file" | "agent" | "worktree" | "git";
  badge?: string;
  badgeTone?: "brand" | "muted" | "live" | "git-a" | "git-m" | "git-d";
  argumentHint?: string | null;
  matchedAlias?: string;
  gitStatus?: ChangedFile["status"];
  additions?: number | null;
  deletions?: number | null;
  agent?: Agent;
  agentState?: AgentState;
  sortTime?: number;
  /** Backing SlashCommand metadata when trigger kind is `/`. */
  slashCommand?: SlashCommand;
  disabledReason?: string;
  score: number;
}

export interface TriggerSection {
  id: TriggerGroupId;
  label: string;
  items: TriggerCandidate[];
}

export interface LinkedControlState {
  execLabel?: string | null;
  modelLabel?: string | null;
  effortLabel?: string | null;
  fast?: boolean;
  perm: PermissionMode;
  permLabel: string;
}

export interface UseComposerTriggersInput {
  trigger: ComposerTrigger | null;
  t: T;
  workspaceId: string;
  currentAgentId?: string | undefined;
  files: FileEntry[] | null;
  openFilePaths: ReadonlySet<string>;
  gitChangedFiles: readonly ChangedFile[];
  allAgents: readonly Agent[];
  allExecutors: readonly ExecutorInfo[];
  allWorkspaces: readonly Workspace[];
  allTerminals?: readonly TerminalInfo[] | undefined;
  allBrowserSessions?: readonly BrowserSession[] | undefined;
  allComputerSessions?: readonly ComputerSession[] | undefined;
  currentWsObj: Workspace | undefined;
  slashCommands: readonly SlashCommand[];
  exec: ExecutorInfo | undefined;
  running: boolean;
  hasConversation: boolean;
  linkedControl: LinkedControlState;
}

function slashIcon(cmd: SlashCommand): IconName {
  if (cmd.id === "host:genui") return "sparkles";
  if (cmd.source === "library_skill" || cmd.source === "agent_skill") return "spark";
  if (cmd.source === "agent_prompt") return "sparkles";
  if (cmd.hostAction === "compact") return "collapseAll";
  if (isGoalCommand(cmd)) return "goal";
  if (cmd.hostAction === "review") return "checks";
  if (cmd.hostAction === "fork") return "branch";
  if (cmd.hostAction === "reset_session") return "reset";
  if (cmd.hostAction === "rename") return "edit";
  if (cmd.id === "ui:agent" || (cmd.execution === "ui_control" && cmd.name === "agent")) return "agent";
  if (cmd.uiControl === "model") return "sliders";
  if (cmd.uiControl === "effort") return "bolt";
  if (cmd.uiControl === "fast") return "bolt";
  if (cmd.uiControl === "permissions") return "shield";
  if (cmd.uiControl === "context") return "context";
  return "term";
}

function localizedSlashMeta(cmd: SlashCommand, t: T): { description: string; argumentHint: string | null } {
  if (cmd.id === "host:genui") {
    return { description: t("composer.slash.genui.desc"), argumentHint: t("composer.slash.genui.hint") };
  }
  if (cmd.hostAction === "compact") {
    return { description: t("composer.slash.compact.desc"), argumentHint: t("composer.slash.compact.hint") };
  }
  if (cmd.hostAction === "goal") return { description: t("goal.command"), argumentHint: t("goal.hint") };
  if (cmd.hostAction === "review") {
    return { description: t("composer.slash.review.desc"), argumentHint: t("composer.slash.review.hint") };
  }
  if (cmd.hostAction === "fork") {
    return { description: t("composer.slash.fork.desc"), argumentHint: t("composer.slash.fork.hint") };
  }
  if (cmd.hostAction === "reset_session") {
    return { description: t("composer.slash.clear.desc"), argumentHint: null };
  }
  if (cmd.hostAction === "rename") {
    return { description: t("composer.slash.rename.desc"), argumentHint: t("composer.slash.rename.hint") };
  }
  if (cmd.id === "ui:agent" || (cmd.execution === "ui_control" && cmd.name === "agent")) {
    return { description: t("composer.slash.agent.desc"), argumentHint: t("composer.slash.agent.hint") };
  }
  if (cmd.uiControl === "model") {
    return { description: t("composer.slash.model.desc"), argumentHint: t("composer.slash.model.hint") };
  }
  if (cmd.uiControl === "effort") {
    return { description: t("composer.slash.effort.desc"), argumentHint: t("composer.slash.effort.hint") };
  }
  if (cmd.uiControl === "fast") {
    return { description: t("composer.slash.fast.desc"), argumentHint: cmd.argumentHint ?? "[on | off]" };
  }
  if (cmd.uiControl === "permissions") {
    return { description: t("composer.slash.permissions.desc"), argumentHint: cmd.argumentHint ?? null };
  }
  if (cmd.uiControl === "context") {
    return { description: t("context.slashDesc"), argumentHint: null };
  }
  return {
    description: cmd.description || (cmd.displayName ?? ""),
    argumentHint: cmd.argumentHint ?? null,
  };
}

function slashBadge(
  cmd: SlashCommand,
  t: T,
  linked: LinkedControlState,
): { badge?: string; badgeTone?: TriggerCandidate["badgeTone"] } {
  if ((cmd.id === "ui:agent" || (cmd.execution === "ui_control" && cmd.name === "agent")) && linked.execLabel) {
    return { badge: linked.execLabel, badgeTone: "live" };
  }
  if (cmd.uiControl === "model" && linked.modelLabel) {
    return { badge: linked.modelLabel, badgeTone: "live" };
  }
  if (cmd.uiControl === "effort" && linked.effortLabel) {
    return { badge: linked.effortLabel, badgeTone: "live" };
  }
  if (cmd.uiControl === "fast") {
    return { badge: linked.fast ? "ON" : "OFF", badgeTone: linked.fast ? "brand" : "muted" };
  }
  if (cmd.uiControl === "permissions") {
    return { badge: linked.permLabel, badgeTone: "live" };
  }
  if (cmd.uiControl === "context") {
    return { badge: t("context.inspectShort"), badgeTone: "brand" };
  }
  if (cmd.source === "ramulus_action") return { badge: t("composer.trigger.badge.session"), badgeTone: "brand" };
  if (cmd.source === "library_skill") return { badge: t("composer.trigger.badge.library"), badgeTone: "brand" };
  if (cmd.source === "agent_extension") return { badge: t("composer.trigger.badge.extension"), badgeTone: "muted" };
  if (cmd.source === "agent_prompt") return { badge: t("composer.trigger.badge.prompt"), badgeTone: "muted" };
  if (cmd.source === "agent_skill") {
    if (cmd.scope === "project" || cmd.scope === "repo" || cmd.scope === "workspace") {
      return { badge: t("composer.trigger.badge.project"), badgeTone: "brand" };
    }
    if (cmd.scope === "user" || cmd.scope === "global") {
      return { badge: t("composer.trigger.badge.user"), badgeTone: "muted" };
    }
    return { badge: t("composer.trigger.badge.skill"), badgeTone: "muted" };
  }
  return { badge: t("composer.trigger.badge.native"), badgeTone: "muted" };
}

function gitStatusTone(status: ChangedFile["status"]): "git-a" | "git-m" | "git-d" {
  if (status === "A" || status === "U") return "git-a";
  if (status === "D") return "git-d";
  return "git-m";
}

export function useComposerTriggers(input: UseComposerTriggersInput): {
  sections: TriggerSection[];
  flat: TriggerCandidate[];
  totalAvailable: number;
  kind: TriggerKind | null;
} {
  const {
    trigger,
    t,
    workspaceId,
    currentAgentId,
    files,
    openFilePaths,
    gitChangedFiles,
    allAgents,
    allExecutors,
    allWorkspaces,
    allTerminals,
    allBrowserSessions,
    allComputerSessions,
    currentWsObj,
    slashCommands,
    running,
    hasConversation,
    linkedControl,
  } = input;

  const changedByPath = useMemo(() => {
    const map = new Map<string, ChangedFile>();
    for (const f of gitChangedFiles) {
      if (!map.has(f.path)) map.set(f.path, f);
    }
    return map;
  }, [gitChangedFiles]);

  const indexedFiles = useMemo(
    () =>
      (files ?? []).map((f) => ({
        f,
        nameLower: f.name.toLowerCase(),
        pathLower: f.path.toLowerCase(),
      })),
    [files],
  );

  const triggerKind = trigger?.kind ?? null;
  const triggerQuery = trigger?.query ?? "";
  const triggerAtStart = trigger?.atStart ?? false;

  return useMemo(() => {
    if (!triggerKind) return { sections: [], flat: [], totalAvailable: 0, kind: null };
    const q = triggerQuery.trim();
    const qLower = q.toLowerCase();
    const hasQuery = q.length > 0;
    const boostMatch = (score: number, bonus: number) => (score >= 0 ? score + bonus : -1);

    if (triggerKind === "@") {
      const attention: TriggerCandidate[] = [];
      const topFiles: Array<{ f: (typeof indexedFiles)[number]["f"]; score: number }> = [];
      const TOP_FILE_LIMIT = 16;
      let minTopScore = -1;
      const agentItems: TriggerCandidate[] = [];
      const wtItems: TriggerCandidate[] = [];
      const sessionItems: TriggerCandidate[] = [];

      const liveSessions = collectAllRuntimeSessions(
        {
          terminals: allTerminals ? [...allTerminals] : [],
          browserSessions: allBrowserSessions ? [...allBrowserSessions] : [],
          computerSessions: allComputerSessions ? [...allComputerSessions] : [],
        },
        t,
      );
      for (const sess of liveSessions) {
        const s = Math.max(
          boostMatch(fuzzyScore(q, sess.title), 12),
          fuzzyScore(q, sess.subtitle),
          fuzzyScore(q, sess.kind),
          fuzzyScore(q, sess.id),
          fuzzyScore(q, sess.uri),
        );
        if (s < 0) continue;
        const sameWs = sess.workspaceId === workspaceId;
        sessionItems.push({
          kind: sess.kind,
          group: "sessions",
          key: `sess:${sess.tabKey}`,
          label: sess.title,
          sub: sess.subtitle,
          detail: `${sess.title} · ${sess.uri}`,
          ref: sess.uri,
          token: sess.uri,
          icon: sess.icon,
          tone: "control",
          badge: sess.stateLabel,
          badgeTone: sess.needsAttention ? "brand" : sess.active ? "live" : "muted",
          sortTime: sess.updatedAt,
          score: s + (sameWs ? 25 : 0) + (sess.needsAttention ? 10 : 0),
        });
      }

      for (const entry of indexedFiles) {
        const f = entry.f;
        const s = hasQuery
          ? Math.max(boostMatch(fuzzyScoreLower(qLower, entry.nameLower), 12), fuzzyScoreLower(qLower, entry.pathLower))
          : 13;
        if (s < 0) continue;
        const isOpen = openFilePaths.has(f.path);
        const git = changedByPath.get(f.path);
        const totalScore = s + (isOpen ? 55 : 0) + (git ? 35 : 0);
        if (isOpen || git) {
          attention.push({
            kind: "file",
            group: "attention",
            key: `f:${f.path}`,
            label: f.name,
            sub: formatMentionSubPath(f.path, f.name),
            detail: f.path,
            ref: f.path,
            token: fileMentionToken(f.path),
            icon: "file",
            tone: "file",
            ...(isOpen
              ? { badge: t("composer.trigger.badge.open"), badgeTone: "brand" as const }
              : git
                ? { badge: git.status, badgeTone: gitStatusTone(git.status), gitStatus: git.status }
                : {}),
            score: totalScore,
          });
          continue;
        }
        // Keep a bounded top-K list instead of allocating/sorting 20,000 TriggerCandidate objects per keystroke.
        if (topFiles.length < TOP_FILE_LIMIT) {
          topFiles.push({ f, score: totalScore });
          if (topFiles.length === TOP_FILE_LIMIT) {
            topFiles.sort((a, b) => b.score - a.score || a.f.name.localeCompare(b.f.name));
            minTopScore = topFiles.at(-1)?.score ?? -1;
          }
        } else {
          const tail = topFiles.at(-1);
          if (
            !tail ||
            totalScore > minTopScore ||
            (totalScore === minTopScore && f.name.localeCompare(tail.f.name) < 0)
          ) {
            topFiles[topFiles.length - 1] = { f, score: totalScore };
            for (let i = topFiles.length - 1; i > 0; i--) {
              const cur = topFiles[i];
              const prev = topFiles[i - 1];
              if (!cur || !prev) break;
              if (cur.score > prev.score || (cur.score === prev.score && cur.f.name.localeCompare(prev.f.name) < 0)) {
                topFiles[i] = prev;
                topFiles[i - 1] = cur;
              } else {
                break;
              }
            }
            minTopScore = topFiles.at(-1)?.score ?? -1;
          }
        }
      }

      const fileItems: TriggerCandidate[] = topFiles.map(({ f, score }) => ({
        kind: "file",
        group: "files",
        key: `f:${f.path}`,
        label: f.name,
        sub: formatMentionSubPath(f.path, f.name),
        detail: f.path,
        ref: f.path,
        token: fileMentionToken(f.path),
        icon: "file",
        tone: "file",
        score,
      }));

      const activeWsById = new Map(allWorkspaces.filter((w) => !w.archived).map((w) => [w.id, w]));
      const execNameById = new Map(allExecutors.map((e) => [e.id, e.name]));
      for (const a of allAgents) {
        if (a.archived || (currentAgentId && a.id === currentAgentId)) continue;
        const ws = activeWsById.get(a.workspaceId);
        if (!ws) continue;
        const execName = execNameById.get(a.executor) ?? unscopeHostId(a.executor);
        const stateLabel = a.attention ? t(attentionKey(a.attention)) : t(stateKey(a.state));
        const rawId = unscopeHostId(a.id);
        const s = Math.max(
          boostMatch(fuzzyScore(q, a.title), 10),
          fuzzyScore(q, ws.name),
          fuzzyScore(q, execName),
          fuzzyScore(q, rawId),
        );
        if (s < 0) continue;
        const sameWs = a.workspaceId === workspaceId;
        const sub = sameWs
          ? [execName, stateLabel].filter(Boolean).join(" · ")
          : [ws.name, execName].filter(Boolean).join(" · ");
        agentItems.push({
          kind: "agent",
          group: "agents",
          key: `a:${a.id}`,
          label: a.title,
          sub,
          detail: [a.title, sub].filter(Boolean).join(" · "),
          ref: a.id,
          token: agentMentionToken(a.id),
          icon: "agent",
          tone: "agent",
          agent: a,
          agentState: a.state,
          sortTime: a.updatedAt,
          score: s + (sameWs ? 25 : 0),
        });
      }

      if (currentWsObj?.git?.repoKey) {
        for (const w of allWorkspaces) {
          if (w.archived || w.id === currentWsObj.id || w.git?.repoKey !== currentWsObj.git?.repoKey) continue;
          const s = Math.max(
            boostMatch(fuzzyScore(q, w.name), 10),
            fuzzyScore(q, w.branch ?? ""),
            fuzzyScore(q, w.path),
          );
          if (s < 0) continue;
          const prettyPath = formatWorkspacePath(w.path);
          wtItems.push({
            kind: "worktree",
            group: "worktrees",
            key: `w:${w.id}`,
            label: w.name,
            sub: [w.branch, prettyPath].filter(Boolean).join(" · "),
            detail: w.path,
            ref: w.id,
            token: fileMentionToken(w.path),
            icon: "branch",
            tone: "worktree",
            ...(w.branch ? { badge: w.branch, badgeTone: "muted" as const } : {}),
            score: s,
          });
        }
      }

      attention.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
      sessionItems.sort((a, b) => b.score - a.score || (b.sortTime ?? 0) - (a.sortTime ?? 0));
      fileItems.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
      agentItems.sort((a, b) => b.score - a.score || (b.sortTime ?? 0) - (a.sortTime ?? 0));
      wtItems.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));

      const sections: TriggerSection[] = [];
      if (attention.length) {
        sections.push({ id: "attention", label: t("composer.trigger.group.attention"), items: attention.slice(0, 6) });
      }
      if (sessionItems.length) {
        sections.push({ id: "sessions", label: t("sessions.live"), items: sessionItems.slice(0, 6) });
      }
      if (fileItems.length) {
        const limit = attention.length === 0 && agentItems.length === 0 && wtItems.length === 0 ? 12 : 8;
        sections.push({ id: "files", label: t("composer.trigger.files"), items: fileItems.slice(0, limit) });
      }
      if (agentItems.length) {
        const limit = attention.length === 0 && fileItems.length === 0 ? 8 : hasQuery ? 6 : 5;
        sections.push({ id: "agents", label: t("composer.trigger.agents"), items: agentItems.slice(0, limit) });
      }
      if (wtItems.length) {
        sections.push({ id: "worktrees", label: t("composer.trigger.worktrees"), items: wtItems.slice(0, 4) });
      }
      if (hasQuery) {
        sections.sort((a, b) => (b.items[0]?.score ?? 0) - (a.items[0]?.score ?? 0));
      }
      const flat = sections.flatMap((s) => s.items);
      const totalAvailable =
        indexedFiles.length +
        allAgents.filter((a) => !a.archived && a.id !== currentAgentId).length +
        liveSessions.length;
      return { sections, flat, totalAvailable, kind: "@" };
    }

    if (triggerKind === "/") {
      const actions: TriggerCandidate[] = [];
      const nativeItems: TriggerCandidate[] = [];
      const skillItems: TriggerCandidate[] = [];
      let totalAvailable = 0;

      for (const cmd of slashCommands) {
        // Mid-sentence `/` only offers composable chips (skills & prompt templates), never leading session actions.
        if (!triggerAtStart && cmd.behavior !== "insert_chip") continue;
        // Skip conversation-only Host actions in brand-new drafts.
        if (cmd.requiresConversation && !hasConversation) continue;
        totalAvailable++;

        const { description, argumentHint } = localizedSlashMeta(cmd, t);
        const nameScore = fuzzyScore(q, cmd.name);
        const displayScore = cmd.displayName ? fuzzyScore(q, cmd.displayName) : -1;
        const descScore = description ? fuzzyScore(q, description) : -1;
        let aliasScore = -1;
        let matchedAlias: string | undefined;
        for (const alias of cmd.aliases ?? []) {
          const as = fuzzyScore(q, alias);
          if (as > aliasScore) {
            aliasScore = as;
            if (q && as > nameScore) matchedAlias = alias;
          }
        }
        const best = Math.max(
          nameScore >= 0 ? nameScore + 24 : -1,
          // Match the concept in either language without rewriting a runtime's command or aliases.
          isGoalCommand(cmd) ? Math.max(fuzzyScore(q, "goal"), fuzzyScore(q, t("goal.title"))) : -1,
          displayScore >= 0 ? displayScore + 18 : -1,
          aliasScore >= 0 ? aliasScore + 16 : -1,
          descScore >= 0 ? descScore : -1,
        );
        if (best < 0) continue;

        const isSkill = cmd.source === "library_skill" || cmd.source === "agent_skill";
        const isAction = cmd.source === "ramulus_action" || cmd.source === "ui_control";
        const group: TriggerGroupId = isAction ? "actions" : isSkill ? "skills" : "native";
        const boost = cmd.source === "library_skill" ? 18 : cmd.scope === "project" || cmd.scope === "repo" ? 10 : 0;
        const disabledReason =
          running && cmd.availableWhileRunning === false ? t("composer.trigger.waitIdle") : undefined;
        const { badge, badgeTone } = slashBadge(cmd, t, linkedControl);
        const invoke = cmd.invokeText ?? `/${cmd.name}`;

        const cand: TriggerCandidate = {
          kind: cmd.behavior === "arm_command" ? "command" : "skill",
          group,
          key: cmd.id,
          label: cmd.name,
          sub: description,
          detail: argumentHint ? `/${cmd.name} ${argumentHint}` : `/${cmd.name}`,
          ref: cmd.name,
          token: invoke,
          ...(cmd.invokeText ? { invokeText: cmd.invokeText } : {}),
          icon: slashIcon(cmd),
          tone:
            cmd.source === "ui_control"
              ? "control"
              : cmd.source === "ramulus_action" || cmd.behavior === "arm_command"
                ? "command"
                : "skill",
          ...(badge ? { badge } : {}),
          ...(badgeTone ? { badgeTone } : {}),
          argumentHint,
          ...(matchedAlias ? { matchedAlias } : {}),
          slashCommand: cmd,
          ...(disabledReason ? { disabledReason } : {}),
          score: best + boost,
        };

        if (group === "actions") actions.push(cand);
        else if (group === "skills") skillItems.push(cand);
        else nativeItems.push(cand);
      }

      if (q) {
        actions.sort((a, b) => b.score - a.score);
        nativeItems.sort((a, b) => b.score - a.score);
        skillItems.sort((a, b) => b.score - a.score);
      } else {
        skillItems.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
      }

      const sections: TriggerSection[] = [];
      if (actions.length) {
        sections.push({ id: "actions", label: t("composer.trigger.group.actions"), items: actions.slice(0, 12) });
      }
      if (nativeItems.length) {
        sections.push({ id: "native", label: t("composer.trigger.group.native"), items: nativeItems.slice(0, 18) });
      }
      if (skillItems.length) {
        sections.push({ id: "skills", label: t("composer.trigger.skills"), items: skillItems.slice(0, 18) });
      }
      if (hasQuery) {
        sections.sort((a, b) => (b.items[0]?.score ?? 0) - (a.items[0]?.score ?? 0));
      }
      const flat = sections.flatMap((s) => s.items);
      return { sections, flat, totalAvailable, kind: "/" };
    }

    if (triggerKind === "#") {
      const staged: TriggerCandidate[] = [];
      const unstaged: TriggerCandidate[] = [];
      for (const f of gitChangedFiles) {
        const name = f.path.split("/").pop() ?? f.path;
        const s = Math.max(boostMatch(fuzzyScore(q, name), 12), fuzzyScore(q, f.path));
        if (s < 0) continue;
        const cand: TriggerCandidate = {
          kind: "file",
          group: f.area === "staged" ? "staged" : "unstaged",
          key: `g:${f.area}:${f.path}`,
          label: name,
          sub: formatMentionSubPath(f.path, name),
          detail: f.path,
          ref: f.path,
          token: fileMentionToken(f.path),
          icon: "file",
          tone: "git",
          gitStatus: f.status,
          additions: f.additions,
          deletions: f.deletions,
          badge: f.status,
          badgeTone: gitStatusTone(f.status),
          score: s,
        };
        if (f.area === "staged") staged.push(cand);
        else unstaged.push(cand);
      }
      staged.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
      unstaged.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));

      const sections: TriggerSection[] = [];
      if (staged.length) {
        sections.push({ id: "staged", label: t("composer.trigger.group.staged"), items: staged.slice(0, 10) });
      }
      if (unstaged.length) {
        sections.push({ id: "unstaged", label: t("composer.trigger.group.unstaged"), items: unstaged.slice(0, 12) });
      }
      const flat = sections.flatMap((s) => s.items);
      return { sections, flat, totalAvailable: gitChangedFiles.length, kind: "#" };
    }

    return { sections: [], flat: [], totalAvailable: 0, kind: triggerKind };
  }, [
    triggerKind,
    triggerQuery,
    triggerAtStart,
    indexedFiles,
    openFilePaths,
    changedByPath,
    allAgents,
    allExecutors,
    currentAgentId,
    workspaceId,
    currentWsObj,
    allWorkspaces,
    allTerminals,
    allBrowserSessions,
    allComputerSessions,
    slashCommands,
    running,
    hasConversation,
    linkedControl,
    gitChangedFiles,
    t,
  ]);
}
