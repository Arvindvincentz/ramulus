// Shared per-conversation account, isolated profile, and Vault credential resolution & menu builder.
// Used by Conversation (explicit non-default badges, error-card retry switcher, context menu),
// agentMenuItems (topbar/tab/sidebar menus), and Right Inspector without cluttering normal threads.
import {
  type AccountPool,
  type AccountPoolMember,
  type AccountSummary,
  type Agent,
  type AgentAuthOverride,
  type AgentProfile,
  type ExecutorBinding,
  type ExecutorInfo,
  getProviderLinks,
  type HostCredential,
  isExecutorCompatibleWithProvider,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import { formatUserError } from "../../errors.ts";
import { runCommand } from "../../host.tsx";
import type { T } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { rawExecutorKey } from "../../state/permissions.ts";
import type { MenuItem } from "../../ui/overlays.tsx";

export const EMPTY_AGENT_PROFILES: readonly AgentProfile[] = [];
export const EMPTY_VAULT_CREDENTIALS: readonly HostCredential[] = [];
export const EMPTY_EXECUTOR_BINDINGS: readonly ExecutorBinding[] = [];
export const EMPTY_ACCOUNT_POOLS: readonly AccountPool[] = [];
export const EMPTY_AUTH_ACCOUNTS: readonly AccountSummary[] = [];

export interface ResolveAgentAuthInput {
  agent: Agent | null | undefined;
  workspace: Workspace | null | undefined;
  exec: ExecutorInfo | null | undefined;
  profiles: readonly AgentProfile[];
  credentials: readonly HostCredential[];
  bindings: readonly ExecutorBinding[];
  pools?: readonly AccountPool[];
  hostKey: string;
  canRun: boolean;
  t: T;
}

export interface ResolvedAgentAuth {
  hostKey: string;
  execRawId: string;
  exec: ExecutorInfo | null;
  isolatedProfile: AgentProfile | null;
  isolatedProfileName: string | null;
  /** Login must use the same profile as the current turn, including inherited scopes. */
  loginProfileId: string | null;
  customCredential: HostCredential | null;
  customCredentialLabel: string | null;
  effectivePool: AccountPool | null;
  activePoolMemberLabel: string | null;
  matchingPools: readonly AccountPool[];
  matchingProfiles: readonly AgentProfile[];
  matchingCredentials: readonly HostCredential[];
  nativeAccounts: readonly AccountSummary[];
  switchableNativeAccounts: readonly AccountSummary[];
  activeNativeAccount: AccountSummary | null;
  /** Effective default account/binding label used when `agent.authBindingOverride` is unset. */
  defaultDetail: string;
  /** True when a concrete default account/binding name is known (not just generic fallback). */
  hasKnownDefaultAccount: boolean;
  /** Display label of the effective account/override for Inspector rows. */
  activeLabel: string;
  /** Compact right-aligned summary for overflow menus. */
  menuSummary: string;
  /** True when this conversation has an explicit non-default profile or Vault credential override. */
  hasExplicitOverride: boolean;
  /** True when this conversation can switch accounts/profiles/credentials. */
  canSwitch: boolean;
  /** Optional provider billing/quota URL for error recovery links. */
  billingUrl: string | null;
}

export function resolveAgentAuth(input: ResolveAgentAuthInput): ResolvedAgentAuth {
  const { agent, workspace, exec, profiles, credentials, bindings, hostKey, canRun, t } = input;
  const pools = input.pools ?? EMPTY_ACCOUNT_POOLS;
  const execRawId = agent?.executor ? (rawExecutorKey(agent.executor) ?? "") : "";
  const override = agent?.authBindingOverride ?? null;

  const isolatedProfile =
    override?.kind === "isolated_profile" ? (profiles.find((p) => p.id === override.profileId) ?? null) : null;
  const isolatedProfileName = isolatedProfile?.name ?? null;

  const customCredential =
    override?.kind === "host_credential" ? (credentials.find((c) => c.id === override.credentialId) ?? null) : null;
  const customCredentialLabel = customCredential?.label ?? null;

  const matchingPools = execRawId ? pools.filter((p) => p.executor === execRawId) : EMPTY_ACCOUNT_POOLS;
  const matchingProfiles = execRawId ? profiles.filter((p) => p.executor === execRawId) : EMPTY_AGENT_PROFILES;
  const matchingCredentials = execRawId
    ? credentials.filter((c) => isExecutorCompatibleWithProvider(execRawId, c.provider, c.kind))
    : EMPTY_VAULT_CREDENTIALS;

  const nativeAccounts = exec?.auth?.accounts ?? EMPTY_AUTH_ACCOUNTS;
  const switchableNativeAccounts =
    exec?.auth?.canSwitchAccount && nativeAccounts.length > 1
      ? nativeAccounts.filter((a) => a.source !== "host_vault")
      : EMPTY_AUTH_ACCOUNTS;
  const activeNativeAccount = nativeAccounts.find((a) => a.isActive) ?? null;

  const rawWsId = workspace ? unscopeIdentifier(workspace.id) : null;
  const rawProjectId = workspace ? unscopeIdentifier(workspace.projectId) : null;
  const execBindings = execRawId ? bindings.filter((b) => b.executor === execRawId) : EMPTY_EXECUTOR_BINDINGS;
  const effBinding =
    (rawWsId
      ? execBindings.find((b) => b.scope.kind === "workspace" && unscopeIdentifier(b.scope.workspaceId) === rawWsId)
      : undefined) ??
    (rawProjectId
      ? execBindings.find((b) => b.scope.kind === "project" && unscopeIdentifier(b.scope.projectId) === rawProjectId)
      : undefined) ??
    execBindings.find((b) => b.scope.kind === "executor_default");

  let resolvedDefaultName: string | null =
    activeNativeAccount?.email ??
    activeNativeAccount?.displayName ??
    nativeAccounts[0]?.email ??
    nativeAccounts[0]?.displayName ??
    null;
  if (effBinding?.target.kind === "host_credential") {
    const credId = effBinding.target.credentialId;
    const cred = credentials.find((c) => c.id === credId);
    if (cred) resolvedDefaultName = cred.label;
  } else if (effBinding?.target.kind === "isolated_profile") {
    const profId = effBinding.target.profileId;
    const prof = profiles.find((p) => p.id === profId);
    if (prof) resolvedDefaultName = prof.name;
  } else if (effBinding?.target.kind === "account_pool") {
    const poolId = effBinding.target.poolId;
    const pool = pools.find((p) => p.id === poolId);
    if (pool) resolvedDefaultName = t("newAgent.authOverridePool", { name: pool.name });
  }

  const effectivePoolId =
    override?.kind === "account_pool"
      ? override.poolId
      : !override && effBinding?.target.kind === "account_pool"
        ? effBinding.target.poolId
        : !override && agent?.poolLease?.poolId
          ? agent.poolLease.poolId
          : null;
  const effectivePool = effectivePoolId ? (pools.find((p) => p.id === effectivePoolId) ?? null) : null;
  const leasedTarget =
    effectivePool?.id === agent?.poolLease?.poolId
      ? effectivePool?.members.find((member) => member.id === agent?.poolLease?.memberId)?.target
      : null;
  const loginTarget = leasedTarget ?? override ?? effBinding?.target;
  const loginProfileId = loginTarget?.kind === "isolated_profile" ? loginTarget.profileId : null;
  const activePoolMemberLabel =
    effectivePool && agent?.poolLease?.poolId === effectivePool.id
      ? (agent.poolLease.label ?? effectivePool.members.find((m) => m.id === agent.poolLease?.memberId)?.label ?? null)
      : null;

  const hasKnownDefaultAccount = Boolean(resolvedDefaultName);
  const defaultDetail = resolvedDefaultName ?? t("newAgent.authEffectiveNative");
  const hasExplicitOverride = Boolean(
    isolatedProfileName || customCredentialLabel || override?.kind === "account_pool",
  );
  const poolDisplayLabel = effectivePool
    ? activePoolMemberLabel
      ? t("conv.poolBadge", { member: activePoolMemberLabel, pool: effectivePool.name })
      : t("conv.poolBadgeUnleased", { pool: effectivePool.name })
    : null;
  const activeLabel = isolatedProfileName
    ? t("flow.isolatedBadge", { name: isolatedProfileName })
    : (customCredentialLabel ?? poolDisplayLabel ?? resolvedDefaultName ?? t("newAgent.authOverrideDefault"));
  const menuSummary =
    isolatedProfileName ??
    customCredentialLabel ??
    activePoolMemberLabel ??
    effectivePool?.name ??
    resolvedDefaultName ??
    t("newAgent.authOverrideDefault");

  const canSwitch = Boolean(
    agent &&
      !agent.nativeSubagent &&
      canRun &&
      !agent.archived &&
      !workspace?.archived &&
      !workspace?.unavailable &&
      (matchingPools.length > 0 ||
        matchingProfiles.length > 0 ||
        matchingCredentials.length > 0 ||
        switchableNativeAccounts.length > 1 ||
        Boolean(agent.authBindingOverride) ||
        Boolean(effectivePool)),
  );

  const links = getProviderLinks(customCredential?.provider ?? execRawId);
  const billingUrl = links.billingUrl ?? links.apiKeyUrl ?? null;

  return {
    hostKey,
    execRawId,
    exec: exec ?? null,
    isolatedProfile,
    isolatedProfileName,
    loginProfileId,
    customCredential,
    customCredentialLabel,
    effectivePool,
    activePoolMemberLabel,
    matchingPools,
    matchingProfiles,
    matchingCredentials,
    nativeAccounts,
    switchableNativeAccounts,
    activeNativeAccount,
    defaultDetail,
    hasKnownDefaultAccount,
    activeLabel,
    menuSummary,
    hasExplicitOverride,
    canSwitch,
    billingUrl,
  };
}

export function resolveAgentAuthFromApi(api: ShellApi, agent: Agent, opts?: { canRun?: boolean }): ResolvedAgentAuth {
  const rootState = api.host.getState();
  const workspace = rootState.workspaces.find((w) => w.id === agent.workspaceId);
  const source = workspace ? api.host.directory?.sourceForWorkspace(workspace.id) : undefined;
  const hostKey = source?.key ?? "local";
  const hostState = api.host.directory?.hostState?.(hostKey) ?? rootState;
  const exec = rootState.executors.find((e) => e.id === agent.executor);
  const canRun =
    opts?.canRun ?? (!agent.nativeSubagent && (!source?.capabilities || source.capabilities.includes("operate")));

  return resolveAgentAuth({
    agent,
    workspace,
    exec,
    profiles: hostState.agentProfiles ?? rootState.agentProfiles ?? EMPTY_AGENT_PROFILES,
    credentials: hostState.vaultCredentials ?? rootState.vaultCredentials ?? EMPTY_VAULT_CREDENTIALS,
    bindings: hostState.executorBindings ?? rootState.executorBindings ?? EMPTY_EXECUTOR_BINDINGS,
    pools: hostState.accountPools ?? rootState.accountPools ?? EMPTY_ACCOUNT_POOLS,
    hostKey,
    canRun,
    t: api.t,
  });
}

function openAccountsSettingsPage(api: ShellApi): void {
  if (typeof api.openSettings === "function") {
    api.openSettings("providers");
    return;
  }
  api.ui.getState().set(() => ({ settings: "providers" }));
}

export async function applyAgentAuthOverride(
  api: ShellApi,
  agent: Agent,
  nextOverride: AgentAuthOverride | null,
  displayLabel: string | null,
  opts?: { onSwitched?: () => void },
): Promise<boolean> {
  const latest = api.host.getState().agents.find((x) => x.id === agent.id) ?? agent;
  const r = await runCommand(api.host, "agent.configure", {
    agentId: latest.id,
    model: latest.model,
    effort: latest.effort,
    ...(latest.fast !== undefined ? { fast: latest.fast } : {}),
    permissionMode: latest.permissionMode,
    authBindingOverride: nextOverride,
  });
  if (r.error) {
    api.overlays.toast(r.error, { kind: "err" });
    return false;
  }
  api.overlays.toast(
    displayLabel ? api.t("conv.authSwitchedToast", { label: displayLabel }) : api.t("conv.authSwitchDefaultToast"),
    { kind: "ok" },
  );
  opts?.onSwitched?.();
  return true;
}

export function buildAgentAuthMenuItems(
  api: ShellApi,
  agent: Agent,
  auth: ResolvedAgentAuth,
  opts?: {
    noAlternatesFallback?: boolean;
    forRecovery?: boolean;
    onSwitched?: () => void;
    onOpenAccounts?: () => void;
  },
): MenuItem[] {
  const t = api.t;
  const openAccounts = opts?.onOpenAccounts ?? (() => openAccountsSettingsPage(api));
  const curOverride = agent.authBindingOverride ?? null;
  const targetClient = api.host.directory?.clientForHost?.(auth.hostKey) ?? api.host.client;
  const forRecovery = Boolean(opts?.forRecovery);

  const hasAnyOption =
    auth.matchingPools.length > 0 ||
    auth.matchingProfiles.length > 0 ||
    auth.matchingCredentials.length > 0 ||
    auth.switchableNativeAccounts.length > 1 ||
    Boolean(curOverride) ||
    Boolean(auth.effectivePool);

  if (!hasAnyOption && opts?.noAlternatesFallback) {
    return [
      {
        label: t("conv.authSwitchNoAlternates"),
        icon: "key",
        run: openAccounts,
      },
    ];
  }

  const acctHealthRank = (status: AccountSummary["status"] | undefined): number => {
    if (status === "active" || status === "available") return 2;
    if (status === "rate_limited") return 0;
    if (status === "expired" || status === "invalid") return -1;
    return 1;
  };
  const acctStatusTag = (status: AccountSummary["status"] | undefined): string | null => {
    if (status === "rate_limited") return t("accounts.statusRateLimited");
    if (status === "expired") return t("accounts.statusExpired");
    if (status === "invalid") return t("newAgent.authCredInvalid");
    return null;
  };

  const sortedNative = [...auth.switchableNativeAccounts].sort((a, b) => {
    const aCurrent = !curOverride && Boolean(a.isActive);
    const bCurrent = !curOverride && Boolean(b.isActive);
    const rankDiff = acctHealthRank(b.status) - acctHealthRank(a.status);
    if (rankDiff !== 0) return rankDiff;
    if (forRecovery && aCurrent !== bCurrent) return Number(aCurrent) - Number(bCurrent);
    return Number(bCurrent) - Number(aCurrent);
  });

  const sortedProfiles = [...auth.matchingProfiles].sort((a, b) => {
    const aCurrent = curOverride?.kind === "isolated_profile" && curOverride.profileId === a.id;
    const bCurrent = curOverride?.kind === "isolated_profile" && curOverride.profileId === b.id;
    const rankDiff = acctHealthRank(b.lastAccountSummary?.status) - acctHealthRank(a.lastAccountSummary?.status);
    if (rankDiff !== 0) return rankDiff;
    if (forRecovery && aCurrent !== bCurrent) return Number(aCurrent) - Number(bCurrent);
    return Number(bCurrent) - Number(aCurrent);
  });

  const sortedCreds = [...auth.matchingCredentials].sort((a, b) => {
    const aCurrent = curOverride?.kind === "host_credential" && curOverride.credentialId === a.id;
    const bCurrent = curOverride?.kind === "host_credential" && curOverride.credentialId === b.id;
    const credScore = (c: HostCredential) =>
      (c.verifyStatus === "invalid" ? -2 : c.verifyStatus === "ok" ? 3 : 1) + (c.kind === "custom_gateway" ? 1 : 0);
    const scoreDiff = credScore(b) - credScore(a);
    if (scoreDiff !== 0) return scoreDiff;
    if (forRecovery && aCurrent !== bCurrent) return Number(aCurrent) - Number(bCurrent);
    return Number(bCurrent) - Number(aCurrent);
  });

  // During rate-limit / auth recovery, highlight the single best healthy non-current alternate.
  let recommendedKey: string | null = null;
  if (forRecovery) {
    const bestNative = sortedNative.find(
      (a) => !(!curOverride && Boolean(a.isActive)) && acctHealthRank(a.status) >= 1,
    );
    const bestProfile = sortedProfiles.find(
      (p) =>
        !(curOverride?.kind === "isolated_profile" && curOverride.profileId === p.id) &&
        acctHealthRank(p.lastAccountSummary?.status) >= 1,
    );
    const bestCred = sortedCreds.find(
      (c) =>
        !(curOverride?.kind === "host_credential" && curOverride.credentialId === c.id) && c.verifyStatus !== "invalid",
    );
    if (bestNative) recommendedKey = `native:${bestNative.id}`;
    else if (bestProfile) recommendedKey = `profile:${bestProfile.id}`;
    else if (bestCred) recommendedKey = `cred:${bestCred.id}`;
  }

  const items: MenuItem[] = [];

  if (auth.effectivePool && auth.effectivePool.members.some((m) => m.enabled)) {
    const activePool = auth.effectivePool;
    const now = Date.now();
    const resolveMemberTitle = (m: AccountPoolMember): string => {
      if (m.label?.trim()) return m.label.trim();
      const target = m.target;
      if (target.kind === "isolated_profile") {
        return auth.matchingProfiles.find((p) => p.id === target.profileId)?.name ?? target.profileId;
      }
      if (target.kind === "host_credential") {
        return auth.matchingCredentials.find((c) => c.id === target.credentialId)?.label ?? target.credentialId;
      }
      return t("accounts.poolMemberNativeDefault");
    };
    for (const member of activePool.members.filter((m) => m.enabled)) {
      const label = resolveMemberTitle(member);
      const h = activePool.health?.[member.id];
      const coolingDown = h?.status === "cooling_down" && h.cooldownUntil !== null && h.cooldownUntil > now;
      const statusSub =
        h?.status === "invalid"
          ? t("conv.poolInvalidTag")
          : coolingDown
            ? t("conv.poolCoolingDownTag")
            : t("conv.poolMembersSection", { pool: activePool.name });
      items.push({
        label,
        sub: statusSub,
        icon: "bolt",
        checked: agent.poolLease?.poolId === activePool.id && agent.poolLease.memberId === member.id,
        run: async () => {
          const r = await runCommand(api.host, "agent.switchAccount", {
            agentId: agent.id,
            poolId: activePool.id,
            memberId: member.id,
          });
          if (r.error) {
            api.overlays.toast(r.error, { kind: "err" });
            return;
          }
          api.overlays.toast(t("conv.poolSwitchedToast", { member: label }), { kind: "ok" });
          opts?.onSwitched?.();
        },
      });
    }
    items.push({ sep: true });
  }

  items.push({
    label: t("newAgent.authEffectiveDefault", { detail: auth.defaultDetail }),
    checked: !curOverride,
    run: () => {
      void applyAgentAuthOverride(
        api,
        agent,
        null,
        null,
        opts?.onSwitched ? { onSwitched: opts.onSwitched } : undefined,
      );
    },
  });

  if (auth.matchingPools.length > 0) {
    items.push({ sep: true });
    for (const pool of auth.matchingPools) {
      const label = t("newAgent.authOverridePool", { name: pool.name });
      items.push({
        label,
        sub: t("accounts.poolMemberCount", { count: pool.members.length }),
        icon: "bolt",
        checked: curOverride?.kind === "account_pool" && curOverride.poolId === pool.id,
        run: () => {
          void applyAgentAuthOverride(
            api,
            agent,
            { kind: "account_pool", poolId: pool.id },
            label,
            opts?.onSwitched ? { onSwitched: opts.onSwitched } : undefined,
          );
        },
      });
    }
  }

  if (sortedNative.length > 1 && targetClient.agentAuth && auth.execRawId) {
    items.push({ sep: true });
    for (const acct of sortedNative) {
      const acctLabel = acct.email ?? acct.displayName ?? acct.id;
      const isRec = recommendedKey === `native:${acct.id}`;
      const statusTag = acctStatusTag(acct.status);
      const subParts = [isRec ? t("accounts.statusRecommended") : null, statusTag, acct.provider, acct.plan].filter(
        Boolean,
      );
      items.push({
        label: acctLabel,
        sub: subParts.join(" · ") || t("newAgent.authNativeSection"),
        checked: !curOverride && Boolean(acct.isActive),
        run: async () => {
          try {
            await targetClient.agentAuth?.switchAccount(auth.execRawId, {
              accountId: acct.id,
              ...(acct.provider ? { provider: acct.provider } : {}),
            });
            if (curOverride) {
              await applyAgentAuthOverride(
                api,
                agent,
                null,
                acctLabel,
                opts?.onSwitched ? { onSwitched: opts.onSwitched } : undefined,
              );
            } else {
              api.overlays.toast(
                t("newAgent.authSwitchedNative", { name: auth.exec?.name ?? auth.execRawId, account: acctLabel }),
                { kind: "ok" },
              );
              opts?.onSwitched?.();
            }
          } catch (err) {
            api.overlays.toast(formatUserError(err, t), { kind: "err" });
          }
        },
      });
    }
  }

  if (sortedProfiles.length > 0) {
    items.push({ sep: true });
    for (const p of sortedProfiles) {
      const isRec = recommendedKey === `profile:${p.id}`;
      const statusTag = acctStatusTag(p.lastAccountSummary?.status);
      const acctSub = p.lastAccountSummary?.email ?? p.lastAccountSummary?.displayName ?? null;
      const sub =
        [isRec ? t("accounts.statusRecommended") : null, statusTag, acctSub].filter(Boolean).join(" · ") || null;
      const label = t("newAgent.authOverrideProfile", { name: p.name });
      items.push({
        label,
        ...(sub ? { sub } : {}),
        checked: curOverride?.kind === "isolated_profile" && curOverride.profileId === p.id,
        run: () => {
          void applyAgentAuthOverride(
            api,
            agent,
            { kind: "isolated_profile", profileId: p.id },
            label,
            opts?.onSwitched ? { onSwitched: opts.onSwitched } : undefined,
          );
        },
      });
    }
  }

  if (sortedCreds.length > 0) {
    items.push({ sep: true });
    for (const c of sortedCreds.slice(0, 12)) {
      const isRec = recommendedKey === `cred:${c.id}`;
      const label = t("newAgent.authOverrideCred", { name: c.label });
      const sub = [
        isRec ? t("accounts.statusRecommended") : null,
        c.provider,
        c.verifyStatus === "invalid" ? t("newAgent.authCredInvalid") : null,
      ]
        .filter(Boolean)
        .join(" · ");
      items.push({
        label,
        sub,
        checked: curOverride?.kind === "host_credential" && curOverride.credentialId === c.id,
        run: () => {
          void applyAgentAuthOverride(
            api,
            agent,
            { kind: "host_credential", credentialId: c.id },
            label,
            opts?.onSwitched ? { onSwitched: opts.onSwitched } : undefined,
          );
        },
      });
    }
  }

  items.push({ sep: true });
  items.push({
    label: t("flow.switchAccountOrVault"),
    icon: "key",
    run: openAccounts,
  });

  return items;
}
