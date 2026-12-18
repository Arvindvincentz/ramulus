import { type Agent, type ExecutorBinding, type ExecutorId, selectLibraryAccount } from "@ramulus/core";
import type { CommandStore } from "../ports.ts";

export function findEffectiveBinding(
  repo: Pick<CommandStore, "workspace" | "executorBindings">,
  workspaceId: string,
  executor: ExecutorId,
): ExecutorBinding | null {
  const bindings = repo.executorBindings(executor);
  if (bindings.length === 0) return null;
  if (workspaceId) {
    const wsMatch = bindings.find((b) => b.scope.kind === "workspace" && b.scope.workspaceId === workspaceId);
    if (wsMatch) return wsMatch;
    const ws = repo.workspace(workspaceId);
    if (ws) {
      const projMatch = bindings.find((b) => b.scope.kind === "project" && b.scope.projectId === ws.projectId);
      if (projMatch) return projMatch;
    }
  }
  return bindings.find((b) => b.scope.kind === "executor_default") ?? null;
}

/** Read the same account scope as launch, without materializing credentials or acquiring a pool lease. */
export function libraryAccountSnapshot(repo: CommandStore, agent: Agent) {
  const snapshot = repo.libraryAdoption(agent.id);
  if (!snapshot?.accountAdditions) return { adoption: snapshot, profileId: undefined };
  const target = agent.authBindingOverride ?? findEffectiveBinding(repo, agent.workspaceId, agent.executor)?.target;
  const key = agent.poolLease?.targetKey;
  const id =
    target?.kind === "isolated_profile"
      ? target.profileId
      : target?.kind === "account_pool" && key?.startsWith("profile:")
        ? key.slice("profile:".length)
        : undefined;
  const profileId = id && repo.agentProfile(id)?.executor === agent.executor ? id : undefined;
  return { adoption: selectLibraryAccount(snapshot, profileId), profileId };
}
