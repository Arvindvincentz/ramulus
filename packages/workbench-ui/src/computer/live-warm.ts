import type { ComputerClient, HostStore } from "@ramulus/client";
import type { ComputerLiveRunnerStatus, ComputerSession } from "@ramulus/core";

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

export function liveModelSelected(
  exec: { capabilities: { modelCatalog: boolean; imageInput?: boolean | undefined } } | undefined,
  model: string | null | undefined,
) {
  return !!exec?.capabilities.imageInput && (!exec.capabilities.modelCatalog || !!model?.trim());
}

/** Only explicit starts and input focus trigger this hint. The store owns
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
  if (caps?.imageInput && caps.resume) host.warmAgent?.(id);
}
