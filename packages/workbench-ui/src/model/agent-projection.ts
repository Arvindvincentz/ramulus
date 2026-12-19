import type { Agent } from "@ramulus/core";
import { useRef } from "react";
import { useHostTree } from "../host.tsx";

const VOLATILE_AGENT_KEYS = new Set(["usage", "lastContextUsage"]);

function sameStableAgent(a: Agent, b: Agent): boolean {
  if (a === b) return true;
  if (a.id !== b.id) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  let stableKeyCount = 0;
  for (const key of aKeys) {
    if (VOLATILE_AGENT_KEYS.has(key)) continue;
    stableKeyCount += 1;
    if (!Object.hasOwn(b, key) || !Object.is(a[key as keyof Agent], b[key as keyof Agent])) return false;
  }
  if (stableKeyCount !== bKeys.filter((key) => !VOLATILE_AGENT_KEYS.has(key)).length) return false;
  return true;
}

/**
 * Keeps Agent list consumers stable when only live usage telemetry changes.
 * Consumers still receive a new projection when any identity, status, attention or
 * other non-usage Agent field changes.
 */
export function createStableAgentSelector(): (state: { agents: readonly Agent[] }) => readonly Agent[] {
  let previous: { source: readonly Agent[]; value: readonly Agent[] } | null = null;
  return (state: { agents: readonly Agent[] }): readonly Agent[] => {
    const source = state.agents;
    if (previous?.source === source) return previous.value;

    const previousById = new Map<string, Agent>();
    if (previous) {
      for (const agent of previous.value) previousById.set(agent.id, agent);
    }

    let changed = !previous || previous.value.length !== source.length;
    const value = source.map((agent, index) => {
      if (previous?.value[index]?.id !== agent.id) changed = true;
      const prior = previousById.get(agent.id);
      if (prior && sameStableAgent(prior, agent)) return prior;
      changed = true;
      return agent;
    });
    const stableValue = !changed && previous ? previous.value : value;
    previous = { source, value: stableValue };
    return stableValue;
  };
}

export function useStableAgents(): readonly Agent[] {
  const selectorRef = useRef(createStableAgentSelector());
  return useHostTree(selectorRef.current);
}
