import type { HostSourceSummary } from "@ramulus/client";
import type { AgentProfile, UsageExecutorQuota } from "@ramulus/core";

export function accountQuotaResource(source?: HostSourceSummary) {
  const scope = source?.reference ?? source?.key ?? "local";
  return { key: `accountQuotas:${scope}`, staleTimeMs: 30_000 };
}

// Undefined is native. Null is an isolated row whose target is missing or ambiguous.
export function quotaProfile(
  q: Pick<UsageExecutorQuota, "profileId" | "profileName" | "executor" | "source">,
  profiles: readonly AgentProfile[],
): AgentProfile | null | undefined {
  if (q.profileId) return profiles.find((p) => p.id === q.profileId && p.executor === q.executor) ?? null;
  if (q.profileName) {
    const matches = profiles.filter((p) => p.executor === q.executor && p.name === q.profileName);
    return matches.length === 1 ? matches[0] : null;
  }
  return q.source === "isolated_profile" ? null : undefined;
}
