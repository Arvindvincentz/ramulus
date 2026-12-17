// Unified cross-surface navigator for `ramulus://` URIs, Native Session IDs, `artifact:` links,
// and Companion/Orchestration references across Workbench, Companion, History, Spec, Plans, Computer,
// and Settings.

import type { HostStore } from "@ramulus/client";
import {
  type CompanionArtifact,
  type CompanionMessageRef,
  companionFsWorkspaceId,
  companionMessageRefToRamulusUri,
  extractHostIdFromScopeKey,
  isCompanionFsWorkspaceId,
  parseRamulusUri,
  type RamulusUriTarget,
  splitHostScope,
  unscopeIdentifier,
} from "@ramulus/core";
import { resolveCompanionFromList, toCompanionRef } from "../companion/companion-ref.ts";
import { openCompanionViewTab } from "../companion/keys.ts";
import { useHistoryUi } from "../destinations/history/store.ts";
import { useSpecUi } from "../destinations/spec/store.ts";
import type { OpenBesideOption, ShellApi } from "../shell/api.ts";
import { agentKey, browserKey, computerKey, diffKey, fileKey, graphKey, termKey } from "../workbench/keys.ts";
import { requestFileJump } from "../workbench/model/file-sessions.ts";
import { resolveReferenceWorkspace } from "./file-reference.ts";
import { lookupNativeSession } from "./native-sessions.ts";
import { nativeSessionsForNavigation } from "./ramulus-entities.ts";

// HostDirectory scopes contain [hostId, epoch, grantId]. Only the first part belongs in a link.
function matchesId(id: string, requested: string, hostId?: string, localHostId?: string) {
  if (id !== requested && unscopeIdentifier(id) !== requested) return false;
  if (!hostId) return true;
  const scope = splitHostScope(id).sourceKey;
  return (extractHostIdFromScopeKey(scope) ?? localHostId) === hostId;
}

export function findDeepLinkAgent(store: HostStore, agentId: string, hostId?: string) {
  const { agents, workspaces, host } = store.getState();
  return agents.find((a) => {
    if (!matchesId(a.id, agentId)) return false;
    if (!hostId) return true;
    const owner =
      workspaces.find((w) => w.id === a.workspaceId)?.hostId ??
      store.directory?.sourceForWorkspace(a.workspaceId)?.host?.id;
    return matchesId(a.id, agentId, hostId, owner ?? host?.id);
  });
}

export function findDeepLinkCompanion(store: HostStore, companionId: string, hostId?: string) {
  const st = store.getState();
  const companions = st.allCompanions ?? st.companions ?? [];
  return companions.find(
    (p) =>
      matchesId(p.companionId, companionId, hostId, p.hostId) ||
      (p.slug === companionId && (!hostId || p.hostId === hostId)),
  );
}

export function findDeepLinkSchedule(store: HostStore, scheduleId: string, hostId?: string) {
  const state = store.getState();
  return state.schedules?.find((s) => matchesId(s.id, scheduleId, hostId, state.host?.id));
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
  // The URI parser already decoded the path and separated the fragment. A literal # or % belongs to the filename.
  const cleanPath = opts.path.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  if (!cleanPath) return;
  const { line, col, endLine, anchor } = opts;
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

  const missingTarget = () => {
    api.overlays.toast(api.t("err.notFound"), { kind: "err" });
    return true;
  };
  switch (target.kind) {
    case "agent": {
      const matched = findDeepLinkAgent(store, target.agentId, target.hostId);
      if (target.hostId && !matched) return missingTarget();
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
      const ws = state.workspaces.find((w) => matchesId(w.id, target.workspaceId, target.hostId, w.hostId));
      if (target.hostId && !ws) return missingTarget();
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
      const proj = state.projects.find((p) => matchesId(p.id, target.projectId, target.hostId, state.host?.id));
      if (target.hostId && !proj) return missingTarget();
      api.openTab(`project:${proj?.id ?? target.projectId}`, { dest: stageDest, beside: besideOpt });
      return true;
    }

    case "coordination": {
      const matchedCoord =
        state.assignments?.find((a) =>
          matchesId(a.coordinationId, target.coordinationId, target.hostId, state.host?.id),
        )?.coordinationId ??
        state.agents.find(
          (a) => a.coordinationId && matchesId(a.coordinationId, target.coordinationId, target.hostId, state.host?.id),
        )?.coordinationId;
      if (target.hostId && !matchedCoord) return missingTarget();
      api.openTab(graphKey(matchedCoord ?? target.coordinationId), { dest: stageDest, beside: besideOpt });
      return true;
    }

    case "assignment": {
      const asgn = state.assignments?.find((item) =>
        matchesId(item.id, target.assignmentId, target.hostId, state.host?.id),
      );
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
      const rep = state.reports?.find((item) => matchesId(item.id, target.reportId, target.hostId, state.host?.id));
      if (rep?.agentId) {
        const matched = findDeepLinkAgent(store, rep.agentId);
        api.openTab(agentKey(matched?.id ?? rep.agentId), { dest: stageDest, beside: besideOpt });
      } else if (rep?.coordinationId) {
        api.openTab(graphKey(rep.coordinationId), { dest: stageDest, beside: besideOpt });
      } else if (target.assignmentId) {
        return openRamulusUri(
          api,
          { kind: "assignment", assignmentId: target.assignmentId, hostId: target.hostId },
          opts,
        );
      }
      return true;
    }

    case "question": {
      const xq = state.crossQuestions?.find((item) =>
        matchesId(item.id, target.questionId, target.hostId, state.host?.id),
      );
      if (xq?.toAgent?.agentId) {
        const matched = findDeepLinkAgent(store, xq.toAgent.agentId, xq.toAgent.hostId);
        api.openTab(agentKey(matched?.id ?? xq.toAgent.agentId), { dest: stageDest, beside: besideOpt });
      } else if (xq?.coordinationId) {
        api.openTab(graphKey(xq.coordinationId), { dest: stageDest, beside: besideOpt });
      }
      return true;
    }

    case "worktree_op": {
      const op = state.worktreeOps?.find((item) =>
        matchesId(item.id, target.operationId, target.hostId, state.host?.id),
      );
      if (op?.workspaceId) {
        return openRamulusUri(api, { kind: "workspace", workspaceId: op.workspaceId }, opts);
      }
      return true;
    }

    case "companion": {
      const companions = state.allCompanions ?? state.companions ?? [];
      const requested = target.companionId
        ? findDeepLinkCompanion(store, target.companionId, target.hostId)
        : undefined;
      if (target.hostId && target.companionId && !requested) return missingTarget();
      const matched =
        requested ??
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
        const specId = target.specId;
        const sp = state.specs?.find((s) => matchesId(s.id, specId, target.hostId, state.host?.id));
        if (target.hostId && !sp) return missingTarget();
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
        if (target.hostId && !matched) return missingTarget();
        api.openTab(`schedule:${matched?.id ?? target.scheduleId}`, { dest: "plans", beside: besideOpt });
      } else {
        api.go("plans");
      }
      return true;
    }

    case "run": {
      const matchedRun = state.runs?.find((r) => matchesId(r.id, target.runId, target.hostId, state.host?.id));
      if (target.hostId && !matchedRun) return missingTarget();
      api.openTab(`run:${matchedRun?.id ?? target.runId}`, { dest: "plans", beside: besideOpt });
      return true;
    }

    case "computer": {
      const matchedCs = state.computerSessions?.find((x) =>
        matchesId(x.id, target.sessionId, target.hostId, state.host?.id),
      );
      if (target.hostId && !matchedCs) return missingTarget();
      if (matchedCs?.workspaceId && !stayInCompanion) api.setWs(matchedCs.workspaceId);
      api.openTab(computerKey(matchedCs?.id ?? target.sessionId), { dest: stageDest, beside: besideOpt });
      return true;
    }

    case "terminal": {
      const tm = state.terminals?.find((x) => matchesId(x.id, target.terminalId, target.hostId, state.host?.id));
      if (target.hostId && !tm) return missingTarget();
      if (tm?.workspaceId && !stayInCompanion) api.setWs(tm.workspaceId);
      api.openTab(termKey(tm?.id ?? target.terminalId), { dest: stageDest, beside: besideOpt });
      return true;
    }

    case "browser": {
      const br = state.browserSessions?.find((x) => matchesId(x.id, target.sessionId, target.hostId, state.host?.id));
      if (target.hostId && !br) return missingTarget();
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
        if (target.companionId && unscopeIdentifier(companion.companionId) !== target.companionId) continue;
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
      const wsId = target.workspaceId
        ? resolveReferenceWorkspace(state, target.workspaceId, target.hostId)
        : opts.activeWorkspaceId;
      if (target.hostId && !wsId) return missingTarget();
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
      const workspaceId = resolveReferenceWorkspace(state, target.workspaceId, target.hostId);
      if (!workspaceId) return missingTarget();
      api.openTab(diffKey(workspaceId, target.area ?? "unstaged", target.path ?? ""), {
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
