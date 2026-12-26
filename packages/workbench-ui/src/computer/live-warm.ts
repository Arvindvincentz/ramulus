import type { ComputerClient, HostStore } from "@ramulus/client";
import type {
  CommandInput,
  ComputerLiveRunnerStatus,
  ComputerSession,
  ExecutorInfo,
  PermissionPrefs,
} from "@ramulus/core";
import { supportsLiveObservations, unscopeIdentifier } from "@ramulus/core";
import {
  type ComposerMemoryPrefs,
  resolveInitialExecutor,
  resolvePreferredModelConfig,
} from "../state/composer-memory.ts";
import { resolvePermission } from "../state/permissions.ts";
import { defaultModel } from "../workbench/model/composer.ts";

/** Before media starts an explicitly configured realtime route can supply
 * its own model. Never read keys or infer availability from a previous run. */
export async function hasLiveProvider(client: ComputerClient, signal?: AbortSignal): Promise<boolean> {
  const config = await client.getLiveCredentials?.(signal).catch(() => null);
  if (!config) return false;
  switch (config.preferredProvider) {
    case "standard_agent":
      return false;
    case "openai_realtime":
      return config.openai.configured;
    case "gemini_live":
      return config.gemini.configured;
    case "open_vlm":
      return config.openVlm.configured;
    default:
      return config.openai.configured || config.gemini.configured || config.openVlm.configured;
  }
}

export function liveModelSelected(exec: ExecutorInfo | undefined, model: string | null | undefined) {
  return (
    !!exec &&
    supportsLiveObservations(exec.id, exec.capabilities) &&
    (!exec.capabilities.modelCatalog || !!model?.trim())
  );
}

/** Resolve the default Standard Live recipient without creating an Agent yet. */
export function defaultLiveDraft(input: {
  workspaceId: string;
  executors: readonly ExecutorInfo[];
  prefs: ComposerMemoryPrefs;
  permissionPrefs: PermissionPrefs;
}): CommandInput<"agent.create"> | null {
  const candidates = input.executors.filter(
    (exec) =>
      supportsLiveObservations(exec.id, exec.capabilities) &&
      (exec.readiness.status === "ready" || exec.readiness.status === "partial"),
  );
  if (candidates.length === 0) return null;
  const resolved = resolveInitialExecutor({
    prefs: input.prefs,
    executors: candidates,
    workspaceId: input.workspaceId,
  });
  const exec = resolved.executor;
  if (!exec) return null;
  const preferred = resolvePreferredModelConfig({
    prefs: input.prefs,
    exec,
    workspaceId: input.workspaceId,
  });
  // Standard Live requires a concrete image-capable recipient before sending.
  const { model, effort } = preferred.model ? preferred : defaultModel(exec);
  const fast = preferred.fast;
  const permissionMode = resolvePermission({
    prefs: input.permissionPrefs,
    surface: "workbench",
    workspaceId: unscopeIdentifier(input.workspaceId),
    executor: exec,
  }).effective;
  return {
    workspaceId: input.workspaceId,
    executor: exec.id,
    model,
    effort,
    fast,
    permissionMode,
    text: "",
    mentions: [],
    parentId: null,
    guidanceScenario: "computer_live",
  };
}

/** A ready share or input focus can trigger this hint. The store owns
 * connection policy and throttling, and the Host owns native session reuse. */
export function warmLiveAgent(
  host: HostStore,
  session: ComputerSession | null | undefined,
  loop: ComputerLiveRunnerStatus | null,
  acceptedAgentId?: string,
) {
  const id = session?.agentId ?? acceptedAgentId;
  if (
    !id ||
    !session?.workspaceId ||
    session.mode !== "live" ||
    session.preempted ||
    session.state === "stopped" ||
    session.state === "closed" ||
    !loop?.running ||
    !loop.liveRunId ||
    loop.sessionId !== session.id ||
    loop.effectiveProvider !== "standard_agent" ||
    loop.state !== "listening"
  )
    return;

  const state = host.getState();
  const agent = state.agents.find((item) => item.id === id && item.workspaceId === session.workspaceId);
  if (!agent?.nativeRef || agent.state !== "idle" || agent.archived || agent.nativeSubagent) return;
  const executors = host.executorsForWorkspace?.(session.workspaceId) ?? state.executors;
  const caps = executors.find((item) => item.id === agent.executor)?.capabilities;
  if (!caps?.resume || !supportsLiveObservations(agent.executor, caps) || !host.warmAgent) return;
  host.warmAgent(id);
  return true;
}
