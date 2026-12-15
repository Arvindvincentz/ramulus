// Account Pools & Auto-Failover section + guided create/edit wizard.
import type { HostClient } from "@ramulus/client";
import {
  type AccountPool,
  type AccountPoolMember,
  type AccountPoolMemberHealth,
  type AccountPoolMemberTarget,
  type AccountPoolStrategy,
  type AgentProfile,
  type ExecutorBinding,
  type ExecutorInfo,
  type HostCredential,
  isExecutorCompatibleWithProvider,
  type Project,
  type UsageExecutorQuota,
  usageExecutorDisplayName,
  type Workspace,
} from "@ramulus/core";
import { useMemo, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { type T, useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import type { ShellApi } from "../../shell/api.ts";
import type { MenuItem } from "../../ui/overlays.tsx";
import {
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { SetSection } from "../controls.tsx";

function memberTargetKey(target: AccountPoolMemberTarget): string {
  if (target.kind === "isolated_profile") return `profile:${target.profileId}`;
  if (target.kind === "host_credential") return `credential:${target.credentialId}`;
  return "native_default";
}

function rawExecId(id: string): string {
  const idx = id.indexOf("~");
  if (idx < 0) return id;
  try {
    return decodeURIComponent(id.slice(idx + 1));
  } catch {
    return id.slice(idx + 1);
  }
}

function strategyLabel(t: T, strategy: AccountPoolStrategy): string {
  switch (strategy) {
    case "highest_headroom":
      return t("accounts.poolStrategyHeadroom");
    case "round_robin":
      return t("accounts.poolStrategyRoundRobin");
    default:
      return t("accounts.poolStrategyPriority");
  }
}

function formatCooldownClock(ts: number | null | undefined, locale: string): string {
  if (!ts || !Number.isFinite(ts)) return "";
  try {
    return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleTimeString();
  }
}

function execDisplayName(execId: string, executors: readonly ExecutorInfo[]): string {
  return executors.find((e) => rawExecId(e.id) === execId)?.name ?? usageExecutorDisplayName(execId);
}

function nativeAccountSubtitle(execId: string, executors: readonly ExecutorInfo[]): string {
  const ex = executors.find((e) => rawExecId(e.id) === execId);
  const activeAcct = ex?.auth?.accounts.find((a) => a.isActive) ?? ex?.auth?.accounts[0];
  return activeAcct?.email ?? activeAcct?.displayName ?? execDisplayName(execId, executors);
}

function describeTarget(
  target: AccountPoolMemberTarget,
  profiles: readonly AgentProfile[],
  credentials: readonly HostCredential[],
  t: T,
  explicitLabel?: string | null,
  executorId?: string,
  executors?: readonly ExecutorInfo[],
): { title: string; subtitle: string; kindLabel: string; profile: AgentProfile | null } {
  if (target.kind === "isolated_profile") {
    const prof = profiles.find((p) => p.id === target.profileId) ?? null;
    const title = explicitLabel?.trim() || prof?.name || target.profileId;
    const acct =
      prof?.lastAccountSummary?.email ??
      prof?.lastAccountSummary?.displayName ??
      prof?.authCredentialHint ??
      prof?.sourceHint ??
      "";
    return {
      title,
      subtitle: acct || t("accounts.poolMemberProfile"),
      kindLabel: t("accounts.poolMemberProfile"),
      profile: prof,
    };
  }
  if (target.kind === "host_credential") {
    const cred = credentials.find((c) => c.id === target.credentialId) ?? null;
    const title = explicitLabel?.trim() || cred?.label || target.credentialId;
    return {
      title,
      subtitle: cred ? `${cred.provider} · ${cred.hint}` : t("accounts.poolMemberApiKey"),
      kindLabel: t("accounts.poolMemberApiKey"),
      profile: null,
    };
  }
  const nativeTitle = explicitLabel?.trim() || t("accounts.poolMemberNativeDefault");
  const nativeSub =
    executorId && executors ? nativeAccountSubtitle(executorId, executors) : t("accounts.poolMemberNativeDefault");
  return {
    title: nativeTitle,
    subtitle: nativeSub,
    kindLabel: t("accounts.poolMemberNativeDefault"),
    profile: null,
  };
}

function pickWorstQuotaWindow(
  windows: readonly { label: string; usedPercent: number; textOnly?: boolean | undefined }[],
): { usedPercent: number; remainingPercent: number; windowLabel: string } | null {
  const pctWindows = windows.filter((w) => !w.textOnly && Number.isFinite(w.usedPercent));
  if (pctWindows.length === 0) return null;
  let worst = pctWindows[0];
  if (!worst) return null;
  for (const w of pctWindows) {
    if (w.usedPercent > worst.usedPercent) worst = w;
  }
  const usedPercent = Math.max(0, Math.min(100, Math.round(worst.usedPercent)));
  return {
    usedPercent,
    remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
    windowLabel: worst.label,
  };
}

function memberQuotaSummary(
  member: AccountPoolMember,
  poolExecutor: string,
  prof: AgentProfile | null,
  executors: readonly ExecutorInfo[],
  quotas?: readonly UsageExecutorQuota[],
): { usedPercent: number; remainingPercent: number; windowLabel: string } | null {
  if (member.target.kind === "isolated_profile") {
    const targetProfileId = member.target.profileId;
    const fromProfile = pickWorstQuotaWindow(prof?.lastAccountSummary?.rateLimits?.windows ?? []);
    if (fromProfile) return fromProfile;
    const matchedQuota = quotas?.find((q) => q.profileId === targetProfileId);
    return pickWorstQuotaWindow(matchedQuota?.windows ?? []);
  }
  if (member.target.kind === "native_default") {
    const matchedQuota = quotas?.find(
      (q) =>
        q.executor === poolExecutor &&
        q.profileId === null &&
        q.gatewayLabel === null &&
        q.source !== "host_vault" &&
        q.windows.some((w) => !w.textOnly),
    );
    const fromQuota = pickWorstQuotaWindow(matchedQuota?.windows ?? []);
    if (fromQuota) return fromQuota;
    const ex = executors.find((e) => rawExecId(e.id) === poolExecutor);
    const activeAcct = ex?.auth?.accounts.find((a) => a.isActive) ?? ex?.auth?.accounts[0];
    return pickWorstQuotaWindow(activeAcct?.rateLimits?.windows ?? []);
  }
  return null;
}

function effectiveHealthStatus(
  member: AccountPoolMember,
  health: AccountPoolMemberHealth | undefined,
  now: number,
): "disabled" | "invalid" | "cooling_down" | "healthy" {
  if (!member.enabled) return "disabled";
  if (!health) return "healthy";
  if (health.status === "invalid") return "invalid";
  if (health.status === "cooling_down" && health.cooldownUntil !== null && health.cooldownUntil > now) {
    return "cooling_down";
  }
  return "healthy";
}

interface DraftMember {
  id?: string;
  target: AccountPoolMemberTarget;
  enabled: boolean;
  label: string;
}

interface PoolWizardProps {
  api: ShellApi;
  client: HostClient;
  executors: readonly ExecutorInfo[];
  profiles: readonly AgentProfile[];
  credentials: readonly HostCredential[];
  existingPools?: readonly AccountPool[];
  existing?: AccountPool;
  initialExecutor?: string;
  close: () => void;
}

function AccountPoolWizard({
  api,
  client,
  executors,
  profiles,
  credentials,
  existingPools,
  existing,
  initialExecutor,
  close,
}: PoolWizardProps) {
  const t = useT();
  const isEdit = Boolean(existing);

  const executorChoices = useMemo(() => {
    const profileExecs = new Set(profiles.map((p) => p.executor));
    const map = new Map<string, { id: string; name: string; installed: boolean; hasProfiles: boolean }>();
    for (const ex of executors) {
      if (ex.kind !== "external") continue;
      const id = rawExecId(ex.id);
      const installed = ex.readiness.status !== "not-installed";
      if (!map.has(id)) {
        map.set(id, { id, name: ex.name, installed, hasProfiles: profileExecs.has(id) });
      }
    }
    for (const p of profiles) {
      if (!map.has(p.executor)) {
        map.set(p.executor, {
          id: p.executor,
          name: usageExecutorDisplayName(p.executor),
          installed: false,
          hasProfiles: true,
        });
      }
    }
    for (const fallback of [
      { id: "codex", name: "Codex" },
      { id: "claude", name: "Claude Code" },
      { id: "agy", name: "Antigravity" },
    ]) {
      if (!map.has(fallback.id)) {
        map.set(fallback.id, { ...fallback, installed: false, hasProfiles: profileExecs.has(fallback.id) });
      }
    }
    const preferredOrder = ["codex", "claude", "agy"];
    return [...map.values()].sort((a, b) => {
      const aActive = a.installed || a.hasProfiles ? 1 : 0;
      const bActive = b.installed || b.hasProfiles ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      const ai = preferredOrder.indexOf(a.id);
      const bi = preferredOrder.indexOf(b.id);
      if (ai >= 0 && bi >= 0) return ai - bi;
      if (ai >= 0) return -1;
      if (bi >= 0) return 1;
      return a.name.localeCompare(b.name);
    });
  }, [executors, profiles]);

  const defaultExecutor = existing?.executor ?? initialExecutor ?? executorChoices[0]?.id ?? "codex";

  const buildDefaultPoolName = (execId: string): string => {
    const agentName = executorChoices.find((e) => e.id === execId)?.name ?? execId;
    const base = t("accounts.poolDefaultName", { agent: agentName });
    const usedNames = new Set((existingPools ?? []).map((p) => p.name.trim().toLowerCase()));
    if (!usedNames.has(base.trim().toLowerCase())) return base;
    let suffix = 2;
    while (usedNames.has(`${base} ${suffix}`.trim().toLowerCase())) suffix += 1;
    return `${base} ${suffix}`;
  };

  const [step, setStep] = useState<0 | 1>(0);
  const [executor, setExecutor] = useState(defaultExecutor);
  const [name, setName] = useState(() => existing?.name ?? buildDefaultPoolName(defaultExecutor));
  const [nameTouched, setNameTouched] = useState(Boolean(existing));
  const [strategy, setStrategy] = useState<AccountPoolStrategy>(existing?.strategy ?? "priority");
  const [members, setMembers] = useState<DraftMember[]>(() => {
    if (existing) {
      return existing.members.map((m) => ({
        id: m.id,
        target: m.target,
        enabled: m.enabled,
        label:
          m.label ?? describeTarget(m.target, profiles, credentials, t, undefined, existing.executor, executors).title,
      }));
    }
    return profiles
      .filter((p) => p.executor === defaultExecutor)
      .slice(0, 4)
      .map((p) => ({
        target: { kind: "isolated_profile" as const, profileId: p.id },
        enabled: true,
        label: p.name,
      }));
  });
  const [autoRateLimit, setAutoRateLimit] = useState(existing?.autoSwitchOnRateLimit ?? true);
  const [autoAuth, setAutoAuth] = useState(existing?.autoSwitchOnAuthFailure ?? true);
  const [maxSwitches, setMaxSwitches] = useState(existing?.maxSwitchesPerTurn ?? 2);
  const [bindAsDefault, setBindAsDefault] = useState(!existing);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedKeys = useMemo(() => new Set(members.map((m) => memberTargetKey(m.target))), [members]);

  const availableCandidates = useMemo(() => {
    const list: Array<{ target: AccountPoolMemberTarget; title: string; subtitle: string; kindLabel: string }> = [];
    for (const p of profiles) {
      if (p.executor !== executor) continue;
      const target: AccountPoolMemberTarget = { kind: "isolated_profile", profileId: p.id };
      if (selectedKeys.has(memberTargetKey(target))) continue;
      const info = describeTarget(target, profiles, credentials, t);
      list.push({ target, title: info.title, subtitle: info.subtitle, kindLabel: info.kindLabel });
    }
    const nativeTarget: AccountPoolMemberTarget = { kind: "native_default" };
    if (!selectedKeys.has(memberTargetKey(nativeTarget))) {
      list.push({
        target: nativeTarget,
        title: t("accounts.poolMemberNativeDefault"),
        subtitle: nativeAccountSubtitle(executor, executors),
        kindLabel: t("accounts.poolMemberNativeDefault"),
      });
    }
    for (const cred of credentials) {
      if (!isExecutorCompatibleWithProvider(executor, cred.provider, cred.kind)) continue;
      const target: AccountPoolMemberTarget = { kind: "host_credential", credentialId: cred.id };
      if (selectedKeys.has(memberTargetKey(target))) continue;
      const info = describeTarget(target, profiles, credentials, t);
      list.push({ target, title: info.title, subtitle: info.subtitle, kindLabel: info.kindLabel });
    }
    return list;
  }, [credentials, executor, executors, profiles, selectedKeys, t]);

  const switchExecutor = (nextExec: string) => {
    if (isEdit || nextExec === executor) return;
    setExecutor(nextExec);
    if (!nameTouched) {
      setName(buildDefaultPoolName(nextExec));
    }
    const matching = profiles
      .filter((p) => p.executor === nextExec)
      .slice(0, 4)
      .map((p) => ({
        target: { kind: "isolated_profile" as const, profileId: p.id },
        enabled: true,
        label: p.name,
      }));
    setMembers(matching);
  };

  const moveMember = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= members.length) return;
    setMembers((prev) => {
      const copy = prev.slice();
      const [item] = copy.splice(index, 1);
      if (!item) return prev;
      copy.splice(nextIdx, 0, item);
      return copy;
    });
  };

  const removeMember = (index: number) => {
    setMembers((prev) => prev.filter((_, i) => i !== index));
  };

  const addCandidate = (cand: { target: AccountPoolMemberTarget; title: string }) => {
    setMembers((prev) => [...prev, { target: cand.target, enabled: true, label: cand.title }]);
  };

  const submit = async () => {
    if (busy || !client.pools) return;
    const trimmedName = name.trim() || buildDefaultPoolName(executor);
    if (!trimmedName || members.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const payloadMembers = members.map((m, idx) => ({
        ...(m.id ? { id: m.id } : {}),
        target: m.target,
        enabled: m.enabled,
        priority: idx,
        label: m.label,
      }));
      let saved: AccountPool;
      if (existing) {
        saved = await client.pools.update(existing.id, {
          name: trimmedName,
          strategy,
          members: payloadMembers,
          autoSwitchOnRateLimit: autoRateLimit,
          autoSwitchOnAuthFailure: autoAuth,
          maxSwitchesPerTurn: maxSwitches,
        });
        api.overlays.toast(t("accounts.poolSavedToast", { name: saved.name }), { kind: "ok" });
      } else {
        saved = await client.pools.create({
          executor,
          name: trimmedName,
          strategy,
          members: payloadMembers,
          autoSwitchOnRateLimit: autoRateLimit,
          autoSwitchOnAuthFailure: autoAuth,
          maxSwitchesPerTurn: maxSwitches,
        });
        if (bindAsDefault && client.bindings) {
          await client.bindings.upsert({
            executor,
            scope: { kind: "executor_default" },
            target: { kind: "account_pool", poolId: saved.id },
          });
        }
        api.overlays.toast(t("accounts.poolCreatedToast", { name: saved.name }), { kind: "ok" });
      }
      close();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const railSteps = [
    { id: "basics", label: t("accounts.poolWizardStepBasics") },
    { id: "members", label: t("accounts.poolWizardStepMembers") },
  ];

  const canProceedBasics = executor.length > 0;
  const canSave = canProceedBasics && members.length > 0;

  return (
    <div className="wiz-shell" data-testid="account-pool-wizard">
      <WizardRail steps={railSteps} current={step} />
      {step === 0 ? (
        <WizardStep stepKey="basics">
          <WizardHead title={t("accounts.poolWizardStepBasics")} sub={t("accounts.poolWizardBasicsSub")} />
          {!isEdit ? (
            <div className="field">
              <span className="field-l">{t("accounts.poolExecutorLabel")}</span>
              <WizardOptionGroup mode="radio" layout="grid" label={t("accounts.poolExecutorLabel")}>
                {executorChoices.slice(0, 6).map((ex) => (
                  <WizardOptionCard
                    key={ex.id}
                    compact
                    leading={
                      <span className="acct-preset-logo">
                        <ExecLogo executor={ex.id} />
                      </span>
                    }
                    title={ex.name}
                    selected={executor === ex.id}
                    onSelect={() => switchExecutor(ex.id)}
                  />
                ))}
              </WizardOptionGroup>
            </div>
          ) : null}
          <div className="field">
            <label htmlFor="pool-name-input">{t("accounts.poolNameLabel")}</label>
            <input
              id="pool-name-input"
              className="input"
              placeholder={buildDefaultPoolName(executor)}
              value={name}
              onChange={(e) => {
                const next = e.target.value;
                setName(next);
                setNameTouched(next.trim().length > 0);
              }}
            />
          </div>
          <div className="field">
            <span className="field-l">{t("accounts.poolStrategyLabel")}</span>
            <WizardOptionGroup mode="radio" layout="stack" label={t("accounts.poolStrategyLabel")}>
              <WizardOptionCard
                compact
                title={t("accounts.poolStrategyPriority")}
                description={t("accounts.poolStrategyPriorityDesc")}
                selected={strategy === "priority"}
                onSelect={() => setStrategy("priority")}
              />
              <WizardOptionCard
                compact
                title={t("accounts.poolStrategyHeadroom")}
                description={t("accounts.poolStrategyHeadroomDesc")}
                selected={strategy === "highest_headroom"}
                onSelect={() => setStrategy("highest_headroom")}
              />
              <WizardOptionCard
                compact
                title={t("accounts.poolStrategyRoundRobin")}
                description={t("accounts.poolStrategyRoundRobinDesc")}
                selected={strategy === "round_robin"}
                onSelect={() => setStrategy("round_robin")}
              />
            </WizardOptionGroup>
          </div>
          <WizardFooter
            onCancel={close}
            primaryType="button"
            primaryLabel={t("wizard.next")}
            primaryArrow
            primaryDisabled={!canProceedBasics}
            onPrimary={() => setStep(1)}
          />
        </WizardStep>
      ) : (
        <WizardStep stepKey="members">
          <WizardHead title={t("accounts.poolWizardStepMembers")} sub={t("accounts.poolWizardMembersSub")} />
          <div className="field">
            <span className="field-l">{t("accounts.poolMembersSelected", { count: members.length })}</span>
            {members.length === 0 ? (
              <div className="notice" role="status">
                <Icon name="info" cls="sm" />
                <span>{t("accounts.poolMembersNoneSelected")}</span>
              </div>
            ) : (
              <div className="acct-wiz-member-list">
                {members.map((m, idx) => {
                  const key = memberTargetKey(m.target);
                  const info = describeTarget(m.target, profiles, credentials, t, m.label, executor, executors);
                  return (
                    <div className="acct-wiz-member-row" key={key}>
                      <span className="acct-pool-rank">#{idx + 1}</span>
                      <div className="acct-wiz-member-copy">
                        <b>{info.title}</b>
                        <span className="set-sub">{info.subtitle}</span>
                      </div>
                      <div className="acct-wiz-member-acts">
                        <button
                          type="button"
                          className="ibtn xs"
                          disabled={idx === 0}
                          aria-label={t("accounts.poolMoveUp")}
                          onClick={() => moveMember(idx, -1)}
                        >
                          <Icon name="arrowUp" cls="xs" />
                        </button>
                        <button
                          type="button"
                          className="ibtn xs"
                          disabled={idx === members.length - 1}
                          aria-label={t("accounts.poolMoveDown")}
                          onClick={() => moveMember(idx, 1)}
                        >
                          <Icon name="arrowDown" cls="xs" />
                        </button>
                        <button
                          type="button"
                          className="ibtn xs"
                          aria-label={t("accounts.poolRemoveMember")}
                          onClick={() => removeMember(idx)}
                        >
                          <Icon name="x" cls="xs" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          {availableCandidates.length > 0 ? (
            <div className="field">
              <span className="field-l">{t("accounts.poolMembersAvailable")}</span>
              <div className="acct-wiz-member-list">
                {availableCandidates.map((cand) => {
                  const key = memberTargetKey(cand.target);
                  return (
                    <div className="acct-wiz-member-row is-candidate" key={key}>
                      <div className="acct-wiz-member-copy">
                        <b>{cand.title}</b>
                        <span className="set-sub">{cand.subtitle}</span>
                      </div>
                      <button
                        type="button"
                        className="btn xs"
                        onClick={() => addCandidate({ target: cand.target, title: cand.title })}
                      >
                        <Icon name="plus" cls="xs" />
                        {t("accounts.poolAddMember")}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
          <div className="field">
            <span className="field-l">{t("accounts.poolFailoverSettings")}</span>
            <WizardToggleList>
              <WizardToggleRow
                title={t("accounts.poolAutoRateLimit")}
                description={t("accounts.poolAutoRateLimitDesc")}
                checked={autoRateLimit}
                onChange={setAutoRateLimit}
              />
              <WizardToggleRow
                title={t("accounts.poolAutoAuth")}
                description={t("accounts.poolAutoAuthDesc")}
                checked={autoAuth}
                onChange={setAutoAuth}
              />
              {!isEdit ? (
                <WizardToggleRow
                  title={t("accounts.poolBindDefaultToggle")}
                  description={t("accounts.poolBindDefaultToggleDesc")}
                  checked={bindAsDefault}
                  onChange={setBindAsDefault}
                />
              ) : null}
            </WizardToggleList>
          </div>
          <div className="field acct-pool-switches-field">
            <span className="field-l">{t("accounts.poolMaxSwitchesLabel")}</span>
            <fieldset className="seg sm" aria-label={t("accounts.poolMaxSwitchesLabel")}>
              {[1, 2, 3].map((n) => (
                <button
                  key={n}
                  type="button"
                  aria-pressed={maxSwitches === n}
                  className={maxSwitches === n ? "on" : ""}
                  onClick={() => setMaxSwitches(n)}
                >
                  {n}
                </button>
              ))}
            </fieldset>
          </div>
          {error ? (
            <div className="notice err" role="alert">
              <Icon name="info" cls="sm" />
              <span>{error}</span>
            </div>
          ) : null}
          <WizardFooter
            onBack={() => setStep(0)}
            backDisabled={busy}
            onCancel={close}
            cancelDisabled={busy}
            primaryType="button"
            primaryLabel={t("common.save")}
            primaryDisabled={busy || !canSave}
            onPrimary={() => void submit()}
          />
        </WizardStep>
      )}
    </div>
  );
}

export function openAccountPoolWizard(
  api: ShellApi,
  opts: {
    client: HostClient;
    executors: readonly ExecutorInfo[];
    profiles: readonly AgentProfile[];
    credentials: readonly HostCredential[];
    existingPools?: readonly AccountPool[];
    existing?: AccountPool;
    initialExecutor?: string;
  },
) {
  api.overlays.dialog(
    (close) => (
      <AccountPoolWizard
        api={api}
        client={opts.client}
        executors={opts.executors}
        profiles={opts.profiles}
        credentials={opts.credentials}
        {...(opts.existingPools ? { existingPools: opts.existingPools } : {})}
        {...(opts.existing ? { existing: opts.existing } : {})}
        {...(opts.initialExecutor ? { initialExecutor: opts.initialExecutor } : {})}
        close={close}
      />
    ),
    {
      title: opts.existing ? api.t("accounts.poolWizardTitleEdit") : api.t("accounts.poolWizardTitleNew"),
      cls: "wiz",
      sticky: true,
    },
  );
}

export interface AccountPoolsSectionProps {
  api: ShellApi;
  targetClient: HostClient;
  canAuth: boolean;
  pools: readonly AccountPool[];
  profiles: readonly AgentProfile[];
  credentials: readonly HostCredential[];
  bindings: readonly ExecutorBinding[];
  executors: readonly ExecutorInfo[];
  quotas?: readonly UsageExecutorQuota[];
  projects: readonly Project[];
  workspaces: readonly Workspace[];
}

export function AccountPoolsSection({
  api,
  targetClient,
  canAuth,
  pools,
  profiles,
  credentials,
  bindings,
  executors,
  quotas,
  projects,
  workspaces,
}: AccountPoolsSectionProps) {
  const t = useT();
  const locale = useLocale();
  const [probingPoolId, setProbingPoolId] = useState<string | null>(null);
  const [clearingKey, setClearingKey] = useState<string | null>(null);

  const openNewPool = () => {
    openAccountPoolWizard(api, {
      client: targetClient,
      executors,
      profiles,
      credentials,
      existingPools: pools,
    });
  };

  const openEditPool = (pool: AccountPool) => {
    openAccountPoolWizard(api, {
      client: targetClient,
      executors,
      profiles,
      credentials,
      existingPools: pools,
      existing: pool,
    });
  };

  const toggleDefaultPool = async (pool: AccountPool, isDefault: boolean) => {
    if (!targetClient.bindings) return;
    const execName = execDisplayName(pool.executor, executors);
    try {
      if (isDefault) {
        const existing = bindings.find(
          (b) =>
            b.executor === pool.executor &&
            b.scope.kind === "executor_default" &&
            b.target.kind === "account_pool" &&
            b.target.poolId === pool.id,
        );
        if (existing) await targetClient.bindings.remove(existing.id);
        api.overlays.toast(t("accounts.poolUnboundDefaultToast", { executor: execName }), { kind: "ok" });
      } else {
        await targetClient.bindings.upsert({
          executor: pool.executor,
          scope: { kind: "executor_default" },
          target: { kind: "account_pool", poolId: pool.id },
        });
        api.overlays.toast(t("accounts.poolBoundDefaultToast", { name: pool.name, executor: execName }), {
          kind: "ok",
        });
      }
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    }
  };

  const addScopedPoolBinding = async (
    pool: AccountPool,
    scope:
      | { kind: "project"; projectId: string; label: string }
      | { kind: "workspace"; workspaceId: string; label: string },
  ) => {
    if (!targetClient.bindings) return;
    try {
      await targetClient.bindings.upsert({
        executor: pool.executor,
        scope:
          scope.kind === "project"
            ? { kind: "project", projectId: scope.projectId }
            : { kind: "workspace", workspaceId: scope.workspaceId },
        target: { kind: "account_pool", poolId: pool.id },
      });
      api.overlays.toast(t("accounts.scopeBindingSaved", { scope: scope.label, agent: pool.name }), {
        kind: "ok",
      });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    }
  };

  const removeScopedBinding = async (bindingId: string) => {
    if (!targetClient.bindings) return;
    try {
      await targetClient.bindings.remove(bindingId);
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    }
  };

  const probePool = async (pool: AccountPool) => {
    if (!targetClient.pools || probingPoolId) return;
    setProbingPoolId(pool.id);
    try {
      await targetClient.pools.probe(pool.id, { force: true });
      api.overlays.toast(t("accounts.poolProbedToast", { name: pool.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setProbingPoolId(null);
    }
  };

  const clearMemberCooldown = async (pool: AccountPool, memberId: string, memberTitle: string) => {
    if (!targetClient.pools) return;
    const key = `${pool.id}:${memberId}`;
    setClearingKey(key);
    try {
      await targetClient.pools.clearCooldown(pool.id, memberId);
      api.overlays.toast(t("accounts.poolCooldownClearedToast", { member: memberTitle }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setClearingKey(null);
    }
  };

  const deletePool = async (pool: AccountPool) => {
    if (!targetClient.pools) return;
    const ok = await api.overlays.confirm({
      title: t("accounts.poolDeleteConfirmTitle"),
      body: t("accounts.poolDeleteConfirmBody", { name: pool.name }),
      ok: t("common.delete"),
      danger: true,
    });
    if (!ok) return;
    try {
      await targetClient.pools.remove(pool.id);
      api.overlays.toast(t("accounts.poolDeletedToast", { name: pool.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    }
  };

  const now = Date.now();

  return (
    <SetSection
      title={t("accounts.poolsSection")}
      tip={t("accounts.poolsSubtitle")}
      actions={
        canAuth && targetClient.pools ? (
          <button type="button" className="btn xs" onClick={openNewPool} data-testid="accounts-pools-new-btn">
            <Icon name="plus" cls="xs" />
            {t("accounts.poolsCreate")}
          </button>
        ) : undefined
      }
    >
      <div data-testid="accounts-pools-section">
        {pools.length === 0 ? (
          <div className="set-row acct-profiles-empty">
            <span className="set-sub">{t("accounts.poolsEmpty")}</span>
          </div>
        ) : (
          pools.map((pool) => {
            const isDefault = bindings.some(
              (b) =>
                b.executor === pool.executor &&
                b.scope.kind === "executor_default" &&
                b.target.kind === "account_pool" &&
                b.target.poolId === pool.id,
            );
            const scopedBindings = bindings.filter(
              (b) =>
                b.executor === pool.executor &&
                b.scope.kind !== "executor_default" &&
                b.target.kind === "account_pool" &&
                b.target.poolId === pool.id,
            );
            const openPoolMenu = (anchor: HTMLElement) => {
              const items: MenuItem[] = [];
              if (targetClient.bindings) {
                items.push({
                  label: isDefault ? t("accounts.poolUnbind") : t("accounts.poolBindDefault"),
                  icon: "check",
                  checked: isDefault,
                  run: () => void toggleDefaultPool(pool, isDefault),
                });
                if (projects.length > 0 || workspaces.length > 0) {
                  items.push({
                    label: t("accounts.profileScopeAssign"),
                    icon: "plus",
                    run: () => {
                      const scopeItems: MenuItem[] = [
                        ...projects.map((p) => ({
                          label: p.name,
                          sub: t("accounts.scopeProject"),
                          icon: "folder" as const,
                          run: () =>
                            void addScopedPoolBinding(pool, { kind: "project", projectId: p.id, label: p.name }),
                        })),
                        ...(projects.length && workspaces.length ? [{ sep: true as const }] : []),
                        ...workspaces.slice(0, 12).map((w) => ({
                          label: w.name,
                          sub: t("accounts.scopeWorkspace"),
                          icon: "branch" as const,
                          run: () =>
                            void addScopedPoolBinding(pool, { kind: "workspace", workspaceId: w.id, label: w.name }),
                        })),
                      ];
                      api.overlays.menu(anchor, scopeItems, { align: "end" });
                    },
                  });
                }
              }
              items.push({
                label: t("accounts.poolEdit"),
                icon: "edit",
                run: () => openEditPool(pool),
              });
              items.push({ sep: true });
              items.push({
                label: t("common.delete"),
                icon: "trash",
                danger: true,
                run: () => void deletePool(pool),
              });
              api.overlays.menu(anchor, items, { align: "end" });
            };

            return (
              <div className="acct-pool-card" key={pool.id} data-pool-id={pool.id}>
                <div className="acct-pool-head">
                  <span className="set-logo" style={{ width: 26, height: 26 }}>
                    <ExecLogo executor={pool.executor} />
                  </span>
                  <div className="rt">
                    <div className="rt-title">
                      <b>{pool.name}</b>
                      <span className="ag-prov-badge is-native">{strategyLabel(t, pool.strategy)}</span>
                      <span className="ag-prov-badge">
                        {t("accounts.poolMemberCount", { count: pool.members.length })}
                      </span>
                      {isDefault ? <span className="set-status ok">{t("accounts.scopeDefault")}</span> : null}
                    </div>
                    {scopedBindings.length > 0 ? (
                      <div className="acct-scope-chips" style={{ marginTop: 6 }}>
                        {scopedBindings.map((b) => {
                          const scope = b.scope;
                          const scopeName =
                            scope.kind === "project"
                              ? (projects.find((p) => p.id === scope.projectId)?.name ?? scope.projectId)
                              : scope.kind === "workspace"
                                ? (workspaces.find((w) => w.id === scope.workspaceId)?.name ?? scope.workspaceId)
                                : "";
                          return (
                            <span className="acct-scope-pill" key={b.id}>
                              <span>{scopeName}</span>
                              {canAuth && targetClient.bindings ? (
                                <button
                                  type="button"
                                  aria-label={t("accounts.scopeBindingRemove")}
                                  onClick={() => void removeScopedBinding(b.id)}
                                >
                                  <Icon name="x" cls="xs" />
                                </button>
                              ) : null}
                            </span>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                  {canAuth && targetClient.pools ? (
                    <div className="acct-pool-head-acts">
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={probingPoolId === pool.id}
                        onClick={() => void probePool(pool)}
                      >
                        <Icon name="reload" cls="xs" />
                        {probingPoolId === pool.id ? t("accounts.poolProbing") : t("accounts.poolProbeAll")}
                      </button>
                      <button
                        type="button"
                        className="ibtn xs acct-more-btn"
                        aria-label={t("agents.store.moreActions")}
                        onClick={(ev) => openPoolMenu(ev.currentTarget)}
                      >
                        <Icon name="more" cls="xs" />
                      </button>
                    </div>
                  ) : null}
                </div>
                <div className="acct-pool-members">
                  {pool.members.map((member, idx) => {
                    const info = describeTarget(
                      member.target,
                      profiles,
                      credentials,
                      t,
                      member.label,
                      pool.executor,
                      executors,
                    );
                    const health = pool.health?.[member.id];
                    const status = effectiveHealthStatus(member, health, now);
                    const quota = memberQuotaSummary(member, pool.executor, info.profile, executors, quotas);
                    const cooldownKey = `${pool.id}:${member.id}`;
                    return (
                      <div className="acct-pool-member" key={member.id} data-pool-member-id={member.id}>
                        <span className="acct-pool-rank">#{idx + 1}</span>
                        <div className="acct-pool-member-info">
                          <span className="acct-pool-member-title">{info.title}</span>
                          <span className="acct-pool-member-sub">{info.subtitle}</span>
                        </div>
                        {quota ? (
                          <div
                            className="acct-pool-quota-mini"
                            title={`${quota.windowLabel}: ${quota.remainingPercent}%`}
                          >
                            <span className="acct-pool-quota-track" aria-hidden="true">
                              <span
                                className={`acct-pool-quota-fill${quota.remainingPercent <= 10 ? " is-crit" : quota.remainingPercent <= 30 ? " is-warn" : ""}`}
                                style={{ width: `${quota.remainingPercent}%` }}
                              />
                            </span>
                            <span className="acct-pool-quota-pct mono">{quota.remainingPercent}%</span>
                          </div>
                        ) : null}
                        <div className="acct-pool-member-status">
                          {status === "healthy" ? (
                            <span className="set-status ok">{t("accounts.poolStatusHealthy")}</span>
                          ) : status === "cooling_down" ? (
                            <span className="set-status att">
                              {t("accounts.poolStatusCoolingDown", {
                                time: formatCooldownClock(health?.cooldownUntil, locale),
                              })}
                            </span>
                          ) : status === "invalid" ? (
                            <span className="set-status err">{t("accounts.poolStatusInvalid")}</span>
                          ) : (
                            <span className="ag-prov-badge">{t("accounts.poolStatusDisabled")}</span>
                          )}
                          {canAuth && targetClient.pools && (status === "cooling_down" || status === "invalid") ? (
                            <button
                              type="button"
                              className="btn xs ghost"
                              disabled={clearingKey === cooldownKey}
                              onClick={() => void clearMemberCooldown(pool, member.id, info.title)}
                            >
                              <Icon name="reset" cls="xs" />
                              {t("accounts.poolClearCooldown")}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>
    </SetSection>
  );
}
