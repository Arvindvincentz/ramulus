// Unified cross-surface navigator for `ramulus://` URIs, Native Session IDs, `artifact:` links,
// and Pet/Orchestration references across Workbench, Pet, History, Spec, Plans, Computer,
// and Settings.
import type { HostStore } from "@ramulus/client";
import {
  isPetFsWorkspaceId,
  type PetArtifact,
  type PetMessageRef,
  parseRamulusUri,
  petFsWorkspaceId,
  petMessageRefToRamulusUri,
  type RamulusUriTarget,
  unscopeIdentifier,
} from "@ramulus/core";
import { useHistoryUi } from "../destinations/history/store.ts";
import { useKnowledgeUi } from "../destinations/knowledge/store.ts";
import { openPetViewTab } from "../pet/keys.ts";
import { resolvePetFromList, toPetRef } from "../pet/pet-ref.ts";
import type { OpenBesideOption, ShellApi } from "../shell/api.ts";
import { agentKey, browserKey, computerKey, diffKey, fileKey, graphKey, termKey } from "../workbench/keys.ts";
import { requestFileJump } from "../workbench/model/file-sessions.ts";
import { parsePathWithLocation } from "../workbench/rich/workspace-href.ts";
import { lookupNativeSession } from "./native-sessions.ts";
import { nativeSessionsForNavigation } from "./ramulus-entities.ts";

export function findDeepLinkAgent(store: HostStore, agentId: string, hostId?: string) {
  const agents = store.getState().agents;
  const exact = agents.find((a) => a.id === agentId);
  if (exact) return exact;
  if (hostId) {
    const directScoped = agents.find((a) => a.id === `${hostId}~${agentId}`);
    if (directScoped) return directScoped;
  }
  const suffix = `~${encodeURIComponent(agentId)}`;
  const matches = agents.filter((a) => a.id.endsWith(suffix));
  if (matches.length === 0) return undefined;
  if (hostId) {
    const byHost = matches.find((a) => {
      const src = store.directory?.sourceForWorkspace(a.workspaceId);
      return src?.key === hostId || src?.host?.id === hostId;
    });
    if (byHost) return byHost;
  }
  return matches[0];
}

export function findDeepLinkPet(store: HostStore, petId: string, hostId?: string) {
  const st = store.getState();
  const pets = st.allPets ?? st.pets ?? [];
  const exact = pets.find((p) => p.petId === petId && (!hostId || p.hostId === hostId));
  if (exact) return exact;
  const suffix = `~${encodeURIComponent(petId)}`;
  const matches = pets.filter(
    (p) => p.petId === petId || p.petId.endsWith(suffix) || unscopeIdentifier(p.petId) === petId,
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
    preferPetStage?: boolean | undefined;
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
    dest: isPetFsWorkspaceId(opts.workspaceId) || opts.preferPetStage ? "pet" : "workbench",
    beside: opts.beside,
  });
}

export interface OpenRamulusUriOptions {
  store?: HostStore | undefined;
  paneId?: string | undefined;
  beside?: OpenBesideOption | undefined;
  activeWorkspaceId?: string | null | undefined;
  artifacts?: readonly PetArtifact[] | undefined;
  onPreviewArtifact?: ((artifact: PetArtifact) => void) | undefined;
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
  const stayInPet = api.ui.getState().dest === "pet";
  const stageDest = stayInPet ? "pet" : "workbench";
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
      if (owner?.kind === "pet") {
        api.ui.getState().set(() => ({ selectedPetRef: toPetRef(owner.pet) }));
        openPetViewTab(api, "talk", { petId: owner.pet.petId });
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
      } else if (stayInPet) {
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
      api.openTab(graphKey(target.coordinationId), { dest: stageDest, beside: besideOpt });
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

    case "pet": {
      const pets = state.allPets ?? state.pets ?? [];
      const matched =
        (target.petId
          ? pets.find(
              (p) =>
                (p.petId === target.petId || p.slug === target.petId || unscopeIdentifier(p.petId) === target.petId) &&
                (!target.hostId || p.hostId === target.hostId),
            )
          : null) ?? resolvePetFromList(pets, api.ui.getState().selectedPetRef, state.primaryPetId);
      if (matched) {
        api.ui.getState().set(() => ({ selectedPetRef: toPetRef(matched) }));
        openPetViewTab(api, "talk", { petId: matched.petId });
      } else {
        api.go("pet");
      }
      return true;
    }

    case "matter": {
      openPetViewTab(api, "matters", { matterSlug: target.slugOrId, ...(target.petId ? { petId: target.petId } : {}) });
      return true;
    }

    case "spec": {
      const ku = useKnowledgeUi.getState();
      if (target.sourceId && target.changeId) {
        ku.selectSpecChange(target.sourceId, target.changeId, target.relPath ?? "proposal.md");
      } else if (target.changeId) {
        const sc = state.specChanges?.find(
          (c) => c.id === target.changeId || unscopeIdentifier(c.id) === unscopeIdentifier(target.changeId ?? ""),
        );
        if (sc) ku.selectSpecChange(sc.sourceId, sc.id, target.relPath ?? sc.files[0]?.relPath ?? "proposal.md");
        else if (target.relPath) ku.selectSpecFile(target.relPath);
      } else if (target.relPath) {
        ku.selectSpecFile(target.relPath);
      }
      api.go("spec");
      return true;
    }

    case "plan": {
      if (target.scheduleId) {
        api.openTab(`schedule:${target.scheduleId}`, { dest: "plans", beside: besideOpt });
      } else {
        api.go("plans");
      }
      return true;
    }

    case "run": {
      api.openTab(`run:${target.runId}`, { dest: "plans", beside: besideOpt });
      return true;
    }

    case "computer": {
      api.openTab(computerKey(target.sessionId), { dest: stageDest, beside: besideOpt });
      return true;
    }

    case "terminal": {
      const tm = store
        .getState()
        .terminals?.find(
          (x) => x.id === target.terminalId || unscopeIdentifier(x.id) === unscopeIdentifier(target.terminalId),
        );
      if (tm?.workspaceId && !stayInPet) api.setWs(tm.workspaceId);
      api.openTab(termKey(tm?.id ?? target.terminalId), { dest: stageDest, beside: besideOpt });
      return true;
    }

    case "browser": {
      const br = store
        .getState()
        .browserSessions?.find(
          (x) => x.id === target.sessionId || unscopeIdentifier(x.id) === unscopeIdentifier(target.sessionId),
        );
      if (br?.workspaceId && !stayInPet) api.setWs(br.workspaceId);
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
      // Fallback: check Pet artifact maps across active Pets
      const allPets = state.allPets ?? state.pets ?? [];
      for (const pet of allPets) {
        const list = state.petArtifacts?.[pet.petId] ?? [];
        const found = list.find((a) => a.name.toLowerCase() === needle || a.artifactId.toLowerCase() === needle);
        if (found) {
          if (opts.onPreviewArtifact) {
            opts.onPreviewArtifact(found);
          } else {
            openFileTabDirect(api, {
              workspaceId: petFsWorkspaceId(pet.petId),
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
          preferPetStage: stayInPet,
        });
      } else {
        const pets = state.allPets ?? state.pets ?? [];
        const activePet = resolvePetFromList(pets, api.ui.getState().selectedPetRef, state.primaryPetId);
        if (activePet) {
          openFileTabDirect(api, {
            workspaceId: petFsWorkspaceId(activePet.petId),
            path: target.path,
            ...(target.line !== undefined ? { line: target.line } : {}),
            beside: besideOpt,
            preferPetStage: true,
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
      if (target.petId) {
        return openRamulusUri(api, { kind: "pet", hostId: target.hostId, petId: target.petId }, opts);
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

/** Dispatches a structured `PetMessageRef` through the unified `ramulus://` router. */
export function openPetRefUnified(api: ShellApi, ref: PetMessageRef, store: HostStore = api.host): void {
  if (ref.kind === "delegation") {
    api.ui.getState().set((s) => ({ dest: "pet", rtab: { ...s.rtab, pet: "activity" } }));
    api.go("pet");
    api.setRight(true);
    return;
  }
  openRamulusUri(api, petMessageRefToRamulusUri(ref), { store, beside: true });
}
