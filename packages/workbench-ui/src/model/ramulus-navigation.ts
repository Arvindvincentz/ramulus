// Unified cross-surface navigator for `ramulus://` URIs, Native Session IDs, `artifact:` links,
// and Companion/Orchestration references across Workbench, Companion, History, Spec, Plans, Computer,
// and Settings.
import type { HostStore } from "@ramulus/client";
import {
  type CompanionArtifact,
  type CompanionMessageRef,
  companionFsWorkspaceId,
  companionMessageRefToRamulusUri,
  isCompanionFsWorkspaceId,
  parseRamulusUri,
  type RamulusUriTarget,
  unscopeIdentifier,
} from "@ramulus/core";
import { resolveCompanionFromList, toCompanionRef } from "../companion/companion-ref.ts";
import { openCompanionViewTab } from "../companion/keys.ts";
import { useHistoryUi } from "../destinations/history/store.ts";
import { useSpecUi } from "../destinations/spec/store.ts";
import type { OpenBesideOption, ShellApi } from "../shell/api.ts";
import { agentKey, browserKey, computerKey, diffKey, fileKey, graphKey, termKey } from "../workbench/keys.ts";
import { requestFileJump } from "../workbench/model/file-sessions.ts";
import { parsePathWithLocation } from "../workbench/rich/workspace-href.ts";
import { lookupNativeSession } from "./native-sessions.ts";
import { nativeSessionsForNavigation } from "./ramulus-entities.ts";

export function findDeepLinkAgent(store: HostStore, agentId: string, hostId?: string) {
  const agents = store.getState().agents;
  const rawAgentId = unscopeIdentifier(agentId);
  const exact = agents.find((a) => a.id === agentId);
  if (exact) return exact;
  if (hostId) {
    const directScoped = agents.find((a) => a.id === `${hostId}~${rawAgentId}`);
    if (directScoped) return directScoped;
  }
  const suffix = `~${encodeURIComponent(rawAgentId)}`;
  const matches = agents.filter(
    (a) => a.id === rawAgentId || a.id.endsWith(suffix) || unscopeIdentifier(a.id) === rawAgentId,
  );
  if (matches.length === 0) return undefined;
  if (hostId) {
    const byHost = matches.find((a) => {
      const src = store.directory?.sourceForWorkspace(a.workspaceId);
      const ws = store.getState().workspaces.find((w) => w.id === a.workspaceId);
      return src?.key === hostId || src?.host?.id === hostId || ws?.hostId === hostId;
    });
    if (byHost) return byHost;
  }
  return matches[0];
}

export function findDeepLinkCompanion(store: HostStore, companionId: string, hostId?: string) {
  const st = store.getState();
  const companions = st.allCompanions ?? st.companions ?? [];
  const exact = companions.find((p) => p.companionId === companionId && (!hostId || p.hostId === hostId));
  if (exact) return exact;
  const suffix = `~${encodeURIComponent(companionId)}`;
  const matches = companions.filter(
    (p) =>
      p.companionId === companionId ||
      p.companionId.endsWith(suffix) ||
      unscopeIdentifier(p.companionId) === companionId,
  );
  if (matches.length === 0) return undefined;
  if (hostId) {
    const byHost = matches.find((p) => p.hostId === hostId);
    if (byHost) return byHost;
  }
  return matches[0];
}

export function findDeepLinkSchedule(store: HostStore, scheduleId: string, hostId?: string) {
  const schedules = store.getState().schedules ?? [];
  const exact = schedules.find((s) => s.id === scheduleId);
  if (exact) return exact;
  const suffix = `~${encodeURIComponent(scheduleId)}`;
  const matches = schedules.filter(
    (s) => s.id === scheduleId || s.id.endsWith(suffix) || unscopeIdentifier(s.id) === scheduleId,
  );
  if (matches.length === 0) return undefined;
  if (hostId) {
    const byHost = matches.find((s) => {
      const src = s.workspaceId ? store.directory?.sourceForWorkspace(s.workspaceId) : undefined;
      return src?.key === hostId || src?.host?.id === hostId;
    });
    if (byHost) return byHost;
  }
  return matches[0];
}

function openFileTabDirect(
  api: ShellApi,
  opts: {
    workspaceId: string;
    path: string;
    line?: number | undefined;
    col?: number | undefined;
    endLine?: number | undefined;
    anchor?: string | undefined;
    beside: OpenBesideOption;
    preferCompanionStage?: boolean | undefined;
  },
): void {
  const parsed = parsePathWithLocation(opts.path);
  const cleanPath = parsed.path.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  if (!cleanPath) return;
  const line = opts.line ?? parsed.location.line;
  const col = opts.col ?? parsed.location.col;
  const endLine = opts.endLine ?? parsed.location.endLine;
  const anchor = opts.anchor ?? parsed.location.anchor;
  if (line !== undefined || anchor) {
    requestFileJump(opts.workspaceId, cleanPath, { line, col, endLine, anchor });
  }
  api.openTab(fileKey(opts.workspaceId, cleanPath), {
    dest: isCompanionFsWorkspaceId(opts.workspaceId) || opts.preferCompanionStage ? "companion" : "workbench",
    beside: opts.beside,
  });
}

export interface OpenRamulusUriOptions {
  store?: HostStore | undefined;
  paneId?: string | undefined;
  beside?: OpenBesideOption | undefined;
  activeWorkspaceId?: string | null | undefined;
  artifacts?: readonly CompanionArtifact[] | undefined;
  onPreviewArtifact?: ((artifact: CompanionArtifact) => void) | undefined;
}

/**
 * Navigates to any `ramulus://...` or `artifact:...` target inside the Workbench.
 * Returns `true` when the URI was recognized and dispatched.
 */
export function openRamulusUri(
  api: ShellApi,
  hrefOrTarget: string | RamulusUriTarget,
  opts: OpenRamulusUriOptions = {},
): boolean {
  const target = typeof hrefOrTarget === "string" ? parseRamulusUri(hrefOrTarget) : hrefOrTarget;
  if (!target) return false;

  const store = opts.store ?? api.host;
  const state = store.getState();
  const stayInCompanion = api.ui.getState().dest === "companion";
  const stageDest = stayInCompanion ? "companion" : "workbench";
  const besideOpt: OpenBesideOption =
    opts.beside !== undefined ? opts.beside : opts.paneId ? { paneId: opts.paneId } : true;

  switch (target.kind) {
    case "agent": {
      const matched = findDeepLinkAgent(store, target.agentId, target.hostId);
      api.openTab(agentKey(matched?.id ?? target.agentId), { dest: stageDest, beside: besideOpt });
      return true;
    }

    case "session": {
      const sess = target.session;
      if (sess.kind === "ramulus") {
        const matched = findDeepLinkAgent(store, sess.agentId, sess.hostId);
        if (matched) {
          api.openTab(agentKey(matched.id), { dest: stageDest, beside: besideOpt });
        } else {
          const histUi = useHistoryUi.getState();
          const known =
            histUi.knownSessions[`ramulus:${sess.agentId}`] ??
            Object.values(histUi.knownSessions).find((s) => s.agentId === sess.agentId);
          if (known) {
            histUi.selectPreview(known);
          } else {
            histUi.selectPreviewByKey(`ramulus:${sess.agentId}`);
          }
          api.go("history");
        }
        return true;
      }

      const owner = lookupNativeSession(nativeSessionsForNavigation(state), sess);
      if (owner?.kind === "agent") {
        api.openTab(agentKey(owner.agent.id), { dest: stageDest, beside: besideOpt });
        return true;
      }
      if (owner?.kind === "companion") {
        api.ui.getState().set(() => ({ selectedCompanionRef: toCompanionRef(owner.companion) }));
        openCompanionViewTab(api, "talk", { companionId: owner.companion.companionId });
        return true;
      }

      // Unlinked native session -> jump to History searching by nativeId
      const histUi = useHistoryUi.getState();
      histUi.setQuery(sess.nativeId);
      histUi.commitQuery(sess.nativeId, false);
      api.go("history");
      return true;
    }

    case "workspace": {
      const rawWsId = unscopeIdentifier(target.workspaceId);
      const ws = state.workspaces.find((w) => w.id === target.workspaceId || unscopeIdentifier(w.id) === rawWsId);
      const targetWsId = ws?.id ?? target.workspaceId;
      const targetAgent = state.agents.find((a) => a.workspaceId === targetWsId && !a.archived && !a.parentId);
      if (targetAgent) {
        api.openTab(agentKey(targetAgent.id), { dest: stageDest, beside: besideOpt });
      } else if (stayInCompanion) {
        api.setRtab("workspaces");
        api.setRight(true);
      } else {
        api.actions.newAgent(targetWsId);
      }
      return true;
    }

    case "project": {
      const rawPid = unscopeIdentifier(target.projectId);
      const proj = state.projects.find((p) => p.id === target.projectId || unscopeIdentifier(p.id) === rawPid);
      api.openTab(`project:${proj?.id ?? target.projectId}`, { dest: stageDest, beside: besideOpt });
      return true;
    }

    case "coordination": {
      const rawCoordId = unscopeIdentifier(target.coordinationId);
      const matchedCoord =
        state.assignments?.find(
          (a) => a.coordinationId === target.coordinationId || unscopeIdentifier(a.coordinationId) === rawCoordId,
        )?.coordinationId ??
        state.agents.find(
          (a) =>
            a.coordinationId &&
            (a.coordinationId === target.coordinationId || unscopeIdentifier(a.coordinationId) === rawCoordId),
        )?.coordinationId;
      api.openTab(graphKey(matchedCoord ?? target.coordinationId), { dest: stageDest, beside: besideOpt });
      return true;
    }

    case "assignment": {
      const rawId = unscopeIdentifier(target.assignmentId);
      const asgn = state.assignments?.find((a) => a.id === target.assignmentId || unscopeIdentifier(a.id) === rawId);
      if (asgn?.toAgent?.agentId) {
        const matched = findDeepLinkAgent(store, asgn.toAgent.agentId, asgn.targetHostId);
        api.openTab(agentKey(matched?.id ?? asgn.toAgent.agentId), { dest: stageDest, beside: besideOpt });
      } else if (asgn?.coordinationId ?? target.coordinationId) {
        api.openTab(graphKey(asgn?.coordinationId ?? target.coordinationId ?? target.assignmentId), {
          dest: stageDest,
          beside: besideOpt,
        });
      }
      return true;
    }

    case "report": {
      const rawId = unscopeIdentifier(target.reportId);
      const rep = state.reports?.find((r) => r.id === target.reportId || unscopeIdentifier(r.id) === rawId);
      if (rep?.agentId) {
        const matched = findDeepLinkAgent(store, rep.agentId);
        api.openTab(agentKey(matched?.id ?? rep.agentId), { dest: stageDest, beside: besideOpt });
      } else if (rep?.coordinationId) {
        api.openTab(graphKey(rep.coordinationId), { dest: stageDest, beside: besideOpt });
      } else if (target.assignmentId) {
        return openRamulusUri(api, { kind: "assignment", assignmentId: target.assignmentId }, opts);
      }
      return true;
    }

    case "question": {
      const rawId = unscopeIdentifier(target.questionId);
      const xq = state.crossQuestions?.find((q) => q.id === target.questionId || unscopeIdentifier(q.id) === rawId);
      if (xq?.toAgent?.agentId) {
        const matched = findDeepLinkAgent(store, xq.toAgent.agentId, xq.toAgent.hostId);
        api.openTab(agentKey(matched?.id ?? xq.toAgent.agentId), { dest: stageDest, beside: besideOpt });
      } else if (xq?.coordinationId) {
        api.openTab(graphKey(xq.coordinationId), { dest: stageDest, beside: besideOpt });
      }
      return true;
    }

    case "worktree_op": {
      const rawId = unscopeIdentifier(target.operationId);
      const op = state.worktreeOps?.find((o) => o.id === target.operationId || unscopeIdentifier(o.id) === rawId);
      if (op?.workspaceId) {
        return openRamulusUri(api, { kind: "workspace", workspaceId: op.workspaceId }, opts);
      }
      return true;
    }

    case "companion": {
      const companions = state.allCompanions ?? state.companions ?? [];
      const matched =
        (target.companionId
          ? companions.find(
              (p) =>
                (p.companionId === target.companionId ||
                  p.slug === target.companionId ||
                  unscopeIdentifier(p.companionId) === target.companionId) &&
                (!target.hostId || p.hostId === target.hostId),
            )
          : null) ??
        resolveCompanionFromList(companions, api.ui.getState().selectedCompanionRef, state.primaryCompanionId);
      if (matched) {
        api.ui.getState().set(() => ({ selectedCompanionRef: toCompanionRef(matched) }));
        openCompanionViewTab(api, "talk", { companionId: matched.companionId });
      } else {
        api.go("companion");
      }
      return true;
    }

    case "matter": {
      openCompanionViewTab(api, "matters", {
        matterSlug: target.slugOrId,
        ...(target.companionId ? { companionId: target.companionId } : {}),
      });
      return true;
    }

    case "spec": {
      const su = useSpecUi.getState();
      if (target.specId) {
        const sp = state.specs?.find(
          (s) => s.id === target.specId || unscopeIdentifier(s.id) === unscopeIdentifier(target.specId ?? ""),
        );
        su.selectSpec(sp?.id ?? target.specId, target.relPath ?? null);
      } else if (target.relPath) {
        su.selectFile(target.relPath);
      }
      api.go("spec");
      return true;
    }

    case "plan": {
      if (target.scheduleId) {
        const matched = findDeepLinkSchedule(store, unscopeIdentifier(target.scheduleId), target.hostId);
        api.openTab(`schedule:${matched?.id ?? target.scheduleId}`, { dest: "plans", beside: besideOpt });
      } else {
        api.go("plans");
      }
      return true;
    }

    case "run": {
      const rawRunId = unscopeIdentifier(target.runId);
      const matchedRun = state.runs?.find((r) => r.id === target.runId || unscopeIdentifier(r.id) === rawRunId);
      api.openTab(`run:${matchedRun?.id ?? target.runId}`, { dest: "plans", beside: besideOpt });
      return true;
    }

    case "computer": {
      const rawSessionId = unscopeIdentifier(target.sessionId);
      const matchedCs = state.computerSessions?.find(
        (c) => c.id === target.sessionId || unscopeIdentifier(c.id) === rawSessionId,
      );
      if (matchedCs?.workspaceId && !stayInCompanion) api.setWs(matchedCs.workspaceId);
      api.openTab(computerKey(matchedCs?.id ?? target.sessionId), { dest: stageDest, beside: besideOpt });
      return true;
    }

    case "terminal": {
      const tm = store
        .getState()
        .terminals?.find(
          (x) => x.id === target.terminalId || unscopeIdentifier(x.id) === unscopeIdentifier(target.terminalId),
        );
      if (tm?.workspaceId && !stayInCompanion) api.setWs(tm.workspaceId);
      api.openTab(termKey(tm?.id ?? target.terminalId), { dest: stageDest, beside: besideOpt });
      return true;
    }

    case "browser": {
      const br = store
        .getState()
        .browserSessions?.find(
          (x) => x.id === target.sessionId || unscopeIdentifier(x.id) === unscopeIdentifier(target.sessionId),
        );
      if (br?.workspaceId && !stayInCompanion) api.setWs(br.workspaceId);
      api.openTab(browserKey(br?.id ?? target.sessionId), { dest: stageDest, beside: besideOpt });
      return true;
    }

    case "artifact": {
      const needle = target.target
        .replace(/^\.\//, "")
        .replace(/^artifacts\//, "")
        .trim()
        .toLowerCase();
      const matchedArt = opts.artifacts?.find(
        (a) => a.name.toLowerCase() === needle || a.artifactId.toLowerCase() === needle,
      );
      if (matchedArt && opts.onPreviewArtifact) {
        opts.onPreviewArtifact(matchedArt);
        return true;
      }
      // Fallback: check Companion artifact maps across active Companions
      const allCompanions = state.allCompanions ?? state.companions ?? [];
      for (const companion of allCompanions) {
        const list = state.companionArtifacts?.[companion.companionId] ?? [];
        const found = list.find((a) => a.name.toLowerCase() === needle || a.artifactId.toLowerCase() === needle);
        if (found) {
          if (opts.onPreviewArtifact) {
            opts.onPreviewArtifact(found);
          } else {
            openFileTabDirect(api, {
              workspaceId: companionFsWorkspaceId(companion.companionId),
              path: found.sourceRelPath ?? found.name,
              beside: besideOpt,
            });
          }
          return true;
        }
      }
      if (opts.activeWorkspaceId) {
        openFileTabDirect(api, { workspaceId: opts.activeWorkspaceId, path: target.target, beside: besideOpt });
      }
      return true;
    }

    case "file": {
      const wsId = target.workspaceId ?? opts.activeWorkspaceId;
      if (wsId) {
        openFileTabDirect(api, {
          workspaceId: wsId,
          path: target.path,
          ...(target.line !== undefined ? { line: target.line } : {}),
          ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
          ...(target.col !== undefined ? { col: target.col } : {}),
          ...(target.anchor ? { anchor: target.anchor } : {}),
          beside: besideOpt,
          preferCompanionStage: stayInCompanion,
        });
      } else {
        const companions = state.allCompanions ?? state.companions ?? [];
        const activeCompanion = resolveCompanionFromList(
          companions,
          api.ui.getState().selectedCompanionRef,
          state.primaryCompanionId,
        );
        if (activeCompanion) {
          openFileTabDirect(api, {
            workspaceId: companionFsWorkspaceId(activeCompanion.companionId),
            path: target.path,
            ...(target.line !== undefined ? { line: target.line } : {}),
            beside: besideOpt,
            preferCompanionStage: true,
          });
        }
      }
      return true;
    }

    case "diff": {
      api.openTab(diffKey(target.workspaceId, target.area ?? "unstaged", target.path ?? ""), {
        dest: stageDest,
        beside: besideOpt,
      });
      return true;
    }

    case "host": {
      if (target.agentId) {
        return openRamulusUri(api, { kind: "agent", hostId: target.hostId, agentId: target.agentId }, opts);
      }
      if (target.companionId) {
        return openRamulusUri(api, { kind: "companion", hostId: target.hostId, companionId: target.companionId }, opts);
      }
      api.openSettings("host", target.hostId);
      return true;
    }

    case "pair":
    case "invite":
    case "share":
      return false;
  }
}

/** Dispatches a structured `CompanionMessageRef` through the unified `ramulus://` router. */
export function openCompanionRefUnified(api: ShellApi, ref: CompanionMessageRef, store: HostStore = api.host): void {
  if (ref.kind === "delegation") {
    api.ui.getState().set((s) => ({ dest: "companion", rtab: { ...s.rtab, companion: "activity" } }));
    api.go("companion");
    api.setRight(true);
    return;
  }
  openRamulusUri(api, companionMessageRefToRamulusUri(ref), { store, beside: true });
}
