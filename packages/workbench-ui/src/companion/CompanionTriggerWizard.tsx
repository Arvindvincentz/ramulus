// Guided Companion Trigger Creation / Edit Wizard (.dlg.wiz):
// supports schedule, ramulus_event, filesystem, webhook, and MCP server event sources,
// debounce/coalesce/cooldown/overlap, quietHoursPolicy, grantCap, filter/fields, and instructionBrief.
import type {
  CompanionTriggerRule,
  CompanionTriggerRuleInput,
  CompanionTriggerSource,
  LibraryEntry,
  ScheduleCadence,
  Workspace,
} from "@ramulus/core";
import { useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import {
  WizardFacts,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardSection,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../ui/Wizard.tsx";
import { useCompanionTriggers } from "./use-companion.ts";

type SourceType = CompanionTriggerSource["type"];

const SOURCE_TYPES: Array<{
  type: SourceType;
  icon: IconName;
  labelKey:
    | "companion.trigger.channel.ramulus_event"
    | "companion.trigger.channel.filesystem"
    | "companion.trigger.channel.schedule"
    | "companion.trigger.channel.webhook"
    | "companion.trigger.channel.mcp";
}> = [
  { type: "ramulus_event", icon: "bolt", labelKey: "companion.trigger.channel.ramulus_event" },
  { type: "filesystem", icon: "folder", labelKey: "companion.trigger.channel.filesystem" },
  { type: "schedule", icon: "calendarClock", labelKey: "companion.trigger.channel.schedule" },
  { type: "webhook", icon: "globe", labelKey: "companion.trigger.channel.webhook" },
  { type: "mcp", icon: "server", labelKey: "companion.trigger.channel.mcp" },
];

const TRIGGER_STARTERS: ReadonlyArray<{
  id: "digest" | "agentAlert" | "fileWatch" | "webhook";
  icon: IconName;
  sourceType: SourceType;
  titleKey:
    | "companion.triggers.starter.digest.title"
    | "companion.triggers.starter.agentAlert.title"
    | "companion.triggers.starter.fileWatch.title"
    | "companion.triggers.starter.webhook.title";
  descKey:
    | "companion.triggers.starter.digest.desc"
    | "companion.triggers.starter.agentAlert.desc"
    | "companion.triggers.starter.fileWatch.desc"
    | "companion.triggers.starter.webhook.desc";
}> = [
  {
    id: "digest",
    icon: "calendarClock",
    sourceType: "schedule",
    titleKey: "companion.triggers.starter.digest.title",
    descKey: "companion.triggers.starter.digest.desc",
  },
  {
    id: "agentAlert",
    icon: "bolt",
    sourceType: "ramulus_event",
    titleKey: "companion.triggers.starter.agentAlert.title",
    descKey: "companion.triggers.starter.agentAlert.desc",
  },
  {
    id: "fileWatch",
    icon: "folder",
    sourceType: "filesystem",
    titleKey: "companion.triggers.starter.fileWatch.title",
    descKey: "companion.triggers.starter.fileWatch.desc",
  },
  {
    id: "webhook",
    icon: "globe",
    sourceType: "webhook",
    titleKey: "companion.triggers.starter.webhook.title",
    descKey: "companion.triggers.starter.webhook.desc",
  },
];

const RAMULUS_EVENT_PRESETS = [
  "agent.failed",
  "agent.completed",
  "agent.needs_approval",
  "approval.requested",
  "schedule.missed",
  "worktree.conflict",
];

function defaultCadence(trigger?: CompanionTriggerRule | null): ScheduleCadence {
  if (trigger?.source.type === "schedule") return trigger.source.cadence;
  return { kind: "daily", hour: 9, minute: 0 };
}

interface CompanionTriggerWizardProps {
  companionId: string;
  initialTrigger?: CompanionTriggerRule | null | undefined;
  onCancel: () => void;
  onSaved: () => void;
}

function CompanionTriggerWizard({ companionId, initialTrigger, onCancel, onSaved }: CompanionTriggerWizardProps) {
  const api = useShell();
  const t = useT();
  const { upsertTrigger } = useCompanionTriggers(companionId);

  const workspaces = Object.values(api.host.getState().workspaces ?? {}) as Workspace[];
  const mcpEntries = (api.host.getState().library ?? []).filter(
    (entry): entry is LibraryEntry & { resource: Extract<LibraryEntry["resource"], { kind: "mcp" }> } =>
      entry.resource.kind === "mcp",
  );

  const [step, setStep] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [title, setTitle] = useState(initialTrigger?.title ?? "");
  const [enabled, setEnabled] = useState(initialTrigger?.enabled ?? true);
  const [sourceType, setSourceType] = useState<SourceType>(initialTrigger?.source.type ?? "ramulus_event");

  // Schedule state
  const initCadence = defaultCadence(initialTrigger);
  const [cadenceKind, setCadenceKind] = useState<ScheduleCadence["kind"]>(initCadence.kind);
  const [cadenceHour, setCadenceHour] = useState("hour" in initCadence ? initCadence.hour : 9);
  const [cadenceMinute, setCadenceMinute] = useState(initCadence.minute);
  const [cadenceWeekday, setCadenceWeekday] = useState(initCadence.kind === "weekly" ? initCadence.weekday : 1);
  const [timeZone, setTimeZone] = useState(
    initialTrigger?.source.type === "schedule"
      ? initialTrigger.source.timeZone
      : Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  );
  const [missedPolicy, setMissedPolicy] = useState<"skip" | "catchup">(
    initialTrigger?.source.type === "schedule" ? initialTrigger.source.missedPolicy : "skip",
  );

  // Ramulus event state
  const [ramulusEvents, setRamulusEvents] = useState<string[]>(
    initialTrigger?.source.type === "ramulus_event" ? initialTrigger.source.eventTypes : ["agent.failed"],
  );

  // Filesystem state
  const [fsWorkspaceId, setFsWorkspaceId] = useState<string>(
    initialTrigger?.source.type === "filesystem"
      ? (initialTrigger.source.workspaceId ?? "")
      : (workspaces[0]?.id ?? ""),
  );
  const [fsBasePath, setFsBasePath] = useState(
    initialTrigger?.source.type === "filesystem" ? initialTrigger.source.basePath : (workspaces[0]?.path ?? "."),
  );
  const [fsGlobsText, setFsGlobsText] = useState(
    initialTrigger?.source.type === "filesystem" ? initialTrigger.source.globs.join(", ") : "**/*.ts, **/*.md",
  );

  // Webhook state
  const [webhookAuthKind, setWebhookAuthKind] = useState<"hmac_sha256" | "bearer">(
    initialTrigger?.source.type === "webhook" ? initialTrigger.source.authKind : "hmac_sha256",
  );
  const [webhookSecretId, setWebhookSecretId] = useState(
    initialTrigger?.source.type === "webhook" ? initialTrigger.source.secretCredentialId : "webhook-default",
  );
  const [offlinePolicy, setOfflinePolicy] = useState<"reject_503" | "relay_buffer">(
    initialTrigger?.source.type === "webhook" ? initialTrigger.source.offlinePolicy : "relay_buffer",
  );

  // MCP server event state
  const [mcpServerName, setMcpServerName] = useState(
    initialTrigger?.source.type === "mcp" ? initialTrigger.source.serverName : "",
  );
  const [mcpLibraryEntryId, setMcpLibraryEntryId] = useState<string | null>(
    initialTrigger?.source.type === "mcp" ? initialTrigger.source.libraryEntryId : null,
  );
  const [mcpEventKind, setMcpEventKind] = useState(
    initialTrigger?.source.type === "mcp" ? initialTrigger.source.eventKind : "*",
  );

  // Filter & fields
  const [filterJsonText, setFilterJsonText] = useState(
    initialTrigger?.filter ? JSON.stringify(initialTrigger.filter, null, 2) : "",
  );
  const [fieldsText, setFieldsText] = useState((initialTrigger?.fields ?? []).join(", "));

  // Anti-storm & Policy
  const [debounceMs, setDebounceMs] = useState(initialTrigger?.debounceMs ?? 1000);
  const [coalesceWindowSec, setCoalesceWindowSec] = useState(initialTrigger?.coalesceWindowSec ?? 5);
  const [cooldownSec, setCooldownSec] = useState(initialTrigger?.cooldownSec ?? 15);
  const [overlap, setOverlap] = useState<CompanionTriggerRule["overlap"]>(initialTrigger?.overlap ?? "merge");
  const [quietHoursPolicy, setQuietHoursPolicy] = useState<CompanionTriggerRule["quietHoursPolicy"]>(
    initialTrigger?.quietHoursPolicy ?? "defer_digest",
  );
  const [grantCap, setGrantCap] = useState<CompanionTriggerRule["grantCap"]>(
    initialTrigger?.grantCap ?? "readonly_triage",
  );
  const [instructionBrief, setInstructionBrief] = useState(initialTrigger?.instructionBrief ?? "");

  const steps = [
    { id: "kind", label: t("companion.trigger.step.kind") },
    { id: "source", label: t("companion.trigger.step.source") },
    { id: "policy", label: t("companion.trigger.step.policy") },
    { id: "review", label: t("companion.create.stepReview") },
  ];

  const buildCadence = (): ScheduleCadence => {
    const h = Math.max(0, Math.min(23, Number(cadenceHour) || 0));
    const m = Math.max(0, Math.min(59, Number(cadenceMinute) || 0));
    switch (cadenceKind) {
      case "hourly":
        return { kind: "hourly", minute: m };
      case "weekdays":
        return { kind: "weekdays", hour: h, minute: m };
      case "weekly":
        return { kind: "weekly", weekday: Math.max(0, Math.min(6, Number(cadenceWeekday) || 0)), hour: h, minute: m };
      case "daily":
        return { kind: "daily", hour: h, minute: m };
    }
  };

  const buildSource = (): CompanionTriggerSource => {
    switch (sourceType) {
      case "schedule":
        return {
          type: "schedule",
          scheduleId: initialTrigger?.source.type === "schedule" ? initialTrigger.source.scheduleId : null,
          cadence: buildCadence(),
          timeZone: timeZone.trim() || "UTC",
          missedPolicy,
        };
      case "ramulus_event":
        return {
          type: "ramulus_event",
          eventTypes: ramulusEvents.length > 0 ? ramulusEvents : ["agent.failed"],
        };
      case "filesystem":
        return {
          type: "filesystem",
          workspaceId: fsWorkspaceId || null,
          basePath: fsBasePath.trim() || ".",
          globs: fsGlobsText
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        };
      case "webhook":
        return {
          type: "webhook",
          authKind: webhookAuthKind,
          secretCredentialId: webhookSecretId.trim() || "webhook-default",
          relayPublicHookId: initialTrigger?.source.type === "webhook" ? initialTrigger.source.relayPublicHookId : null,
          offlinePolicy,
        };
      case "mcp": {
        const name = mcpServerName.trim();
        const matched = mcpEntries.find((e) => e.resource.name.toLowerCase() === name.toLowerCase());
        return {
          type: "mcp",
          serverName: name,
          eventKind: mcpEventKind.trim() || "*",
          libraryEntryId: matched?.id ?? mcpLibraryEntryId,
        };
      }
    }
  };

  const goStep = (next: number) => {
    setError(null);
    if (next > 0 && !title.trim()) {
      setError(t("common.nameRequired"));
      return;
    }
    if (next > 1) {
      if (sourceType === "filesystem" && !fsGlobsText.trim()) {
        setError(t("companion.trigger.errGlobsRequired"));
        return;
      }
      if (sourceType === "mcp" && !mcpServerName.trim()) {
        setError(t("companion.trigger.errMcpRequired"));
        return;
      }
    }
    setStep(next);
  };

  const handleSave = async () => {
    setError(null);
    let parsedFilter: Record<string, unknown> | undefined;
    if (filterJsonText.trim()) {
      try {
        const obj = JSON.parse(filterJsonText);
        if (typeof obj === "object" && obj !== null && !Array.isArray(obj)) {
          parsedFilter = obj as Record<string, unknown>;
        } else {
          setError(t("companion.trigger.errFilterObj"));
          return;
        }
      } catch {
        setError(t("companion.trigger.errFilterJson"));
        return;
      }
    }

    const fields = fieldsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const payload: CompanionTriggerRuleInput = {
      ...(initialTrigger?.triggerId ? { triggerId: initialTrigger.triggerId } : {}),
      title: title.trim(),
      enabled,
      source: buildSource(),
      ...(parsedFilter ? { filter: parsedFilter } : {}),
      fields,
      debounceMs: Math.max(0, Number(debounceMs) || 0),
      coalesceWindowSec: Math.max(0, Number(coalesceWindowSec) || 0),
      cooldownSec: Math.max(0, Number(cooldownSec) || 0),
      overlap,
      quietHoursPolicy,
      untrustedSource: sourceType === "webhook" || sourceType === "mcp",
      grantCap,
      notificationMode: initialTrigger?.notificationMode ?? "inherit",
      instructionBrief: instructionBrief.trim(),
    };

    setSaving(true);
    try {
      const outcome = await upsertTrigger(payload);
      if (outcome.error) {
        setError(outcome.error);
        return;
      }
      onSaved();
    } finally {
      setSaving(false);
    }
  };

  const toggleRamulusEvent = (ev: string) => {
    setRamulusEvents((prev) =>
      prev.includes(ev) ? (prev.length > 1 ? prev.filter((x) => x !== ev) : prev) : [...prev, ev],
    );
  };

  return (
    <div className="companion-wiz-shell">
      <WizardRail steps={steps} current={step} />

      <WizardStep stepKey={step}>
        {step === 0 && (
          <>
            <WizardHead
              title={initialTrigger ? t("companion.trigger.edit") : t("companion.trigger.new")}
              sub={t("companion.triggers.plansBoundary")}
            />
            {!initialTrigger ? (
              <WizardSection title={t("companion.triggers.starterTitle")}>
                <WizardOptionGroup mode="radio" label={t("companion.triggers.starterTitle")}>
                  {TRIGGER_STARTERS.map((st) => (
                    <WizardOptionCard
                      key={st.id}
                      compact
                      selected={sourceType === st.sourceType && title === t(st.titleKey)}
                      onSelect={() => {
                        setSourceType(st.sourceType);
                        setTitle(t(st.titleKey));
                        if (st.id === "digest") {
                          setCadenceKind("daily");
                          setCadenceHour(9);
                          setCadenceMinute(0);
                          setQuietHoursPolicy("defer_digest");
                          setInstructionBrief(t("companion.triggers.starter.digest.desc"));
                        } else if (st.id === "agentAlert") {
                          setRamulusEvents(["agent.failed", "agent.needs_approval", "worktree.conflict"]);
                          setQuietHoursPolicy("urgent_breakthrough");
                          setInstructionBrief(t("companion.triggers.starter.agentAlert.desc"));
                        } else if (st.id === "fileWatch") {
                          setFsGlobsText("docs/**/*.md, README*.md");
                          setQuietHoursPolicy("defer_digest");
                          setInstructionBrief(t("companion.triggers.starter.fileWatch.desc"));
                        } else {
                          setQuietHoursPolicy("defer_digest");
                          setGrantCap("readonly_triage");
                          setInstructionBrief(t("companion.triggers.starter.webhook.desc"));
                        }
                      }}
                      icon={st.icon}
                      title={t(st.titleKey)}
                      description={t(st.descKey)}
                    />
                  ))}
                </WizardOptionGroup>
              </WizardSection>
            ) : null}
            <WizardSection title={t("common.name")}>
              <input
                className="input"
                value={title}
                placeholder={t("companion.trigger.new")}
                onChange={(e) => setTitle(e.target.value)}
              />
            </WizardSection>
            <WizardSection title={t("companion.cfg.sources")}>
              <WizardOptionGroup label={t("companion.cfg.sources")}>
                {SOURCE_TYPES.map((opt) => (
                  <WizardOptionCard
                    key={opt.type}
                    compact
                    selected={sourceType === opt.type}
                    onSelect={() => setSourceType(opt.type)}
                    icon={opt.icon}
                    title={t(opt.labelKey)}
                  />
                ))}
              </WizardOptionGroup>
            </WizardSection>
          </>
        )}

        {step === 1 && (
          <>
            <WizardHead title={t(`companion.trigger.channel.${sourceType}`)} sub={title} />

            {sourceType === "schedule" && (
              <>
                <WizardSection title={t("companion.trigger.cadence")}>
                  <div className="seg">
                    {(["hourly", "daily", "weekdays", "weekly"] as const).map((c) => (
                      <button key={c} type="button" aria-pressed={cadenceKind === c} onClick={() => setCadenceKind(c)}>
                        {t(`companion.trigger.cadence.${c}`)}
                      </button>
                    ))}
                  </div>
                </WizardSection>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: 10 }}>
                  {cadenceKind !== "hourly" ? (
                    <WizardSection title={t("companion.trigger.hour")}>
                      <input
                        className="input num"
                        type="number"
                        min={0}
                        max={23}
                        value={cadenceHour}
                        onChange={(e) => setCadenceHour(Number(e.target.value))}
                      />
                    </WizardSection>
                  ) : null}
                  <WizardSection title={t("companion.trigger.minute")}>
                    <input
                      className="input num"
                      type="number"
                      min={0}
                      max={59}
                      value={cadenceMinute}
                      onChange={(e) => setCadenceMinute(Number(e.target.value))}
                    />
                  </WizardSection>
                  {cadenceKind === "weekly" ? (
                    <WizardSection title={t("companion.trigger.weekday")}>
                      <input
                        className="input num"
                        type="number"
                        min={0}
                        max={6}
                        value={cadenceWeekday}
                        onChange={(e) => setCadenceWeekday(Number(e.target.value))}
                      />
                    </WizardSection>
                  ) : null}
                </div>
                <WizardSection title={t("companion.trigger.timeZone")}>
                  <input className="input mono" value={timeZone} onChange={(e) => setTimeZone(e.target.value)} />
                </WizardSection>
                <WizardSection title={t("companion.trigger.missedPolicy")}>
                  <div className="seg">
                    <button
                      type="button"
                      aria-pressed={missedPolicy === "skip"}
                      onClick={() => setMissedPolicy("skip")}
                    >
                      {t("companion.trigger.missed.skip")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={missedPolicy === "catchup"}
                      onClick={() => setMissedPolicy("catchup")}
                    >
                      {t("companion.trigger.missed.catchup")}
                    </button>
                  </div>
                </WizardSection>
              </>
            )}

            {sourceType === "ramulus_event" && (
              <WizardSection title={t("companion.trigger.channel.ramulus_event")}>
                <WizardToggleList>
                  {RAMULUS_EVENT_PRESETS.map((ev) => (
                    <WizardToggleRow
                      key={ev}
                      title={<span className="mono">{ev}</span>}
                      checked={ramulusEvents.includes(ev)}
                      onChange={() => toggleRamulusEvent(ev)}
                    />
                  ))}
                </WizardToggleList>
              </WizardSection>
            )}

            {sourceType === "filesystem" && (
              <>
                {workspaces.length > 0 ? (
                  <WizardSection title={t("companion.trigger.workspace")}>
                    <select
                      className="input"
                      value={fsWorkspaceId}
                      onChange={(e) => {
                        const wsId = e.target.value;
                        setFsWorkspaceId(wsId);
                        const hit = workspaces.find((w) => w.id === wsId);
                        if (hit) setFsBasePath(hit.path);
                      }}
                    >
                      <option value="">{t("companion.trigger.customPath")}</option>
                      {workspaces.map((ws) => (
                        <option key={ws.id} value={ws.id}>
                          {ws.name} ({ws.path})
                        </option>
                      ))}
                    </select>
                  </WizardSection>
                ) : null}
                <WizardSection title={t("companion.dir.path")}>
                  <input className="input mono" value={fsBasePath} onChange={(e) => setFsBasePath(e.target.value)} />
                </WizardSection>
                <WizardSection title={t("companion.trigger.globs")}>
                  <input
                    className="input mono"
                    value={fsGlobsText}
                    placeholder="**/*.ts, **/*.md"
                    onChange={(e) => setFsGlobsText(e.target.value)}
                  />
                </WizardSection>
              </>
            )}

            {sourceType === "webhook" && (
              <>
                <WizardSection title={t("companion.trigger.webhook.authKind")}>
                  <div className="seg">
                    <button
                      type="button"
                      aria-pressed={webhookAuthKind === "hmac_sha256"}
                      onClick={() => setWebhookAuthKind("hmac_sha256")}
                    >
                      {t("companion.trigger.webhook.hmac")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={webhookAuthKind === "bearer"}
                      onClick={() => setWebhookAuthKind("bearer")}
                    >
                      {t("companion.trigger.webhook.bearer")}
                    </button>
                  </div>
                </WizardSection>
                <WizardSection title={t("companion.trigger.vaultCredId")}>
                  <input
                    className="input mono"
                    value={webhookSecretId}
                    onChange={(e) => setWebhookSecretId(e.target.value)}
                  />
                </WizardSection>
                <WizardSection title={t("companion.trigger.webhook.offlinePolicy")}>
                  <div className="seg">
                    <button
                      type="button"
                      aria-pressed={offlinePolicy === "reject_503"}
                      onClick={() => setOfflinePolicy("reject_503")}
                    >
                      {t("companion.trigger.webhook.reject503")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={offlinePolicy === "relay_buffer"}
                      onClick={() => setOfflinePolicy("relay_buffer")}
                    >
                      {t("companion.trigger.webhook.relayBuffer")}
                    </button>
                  </div>
                </WizardSection>
              </>
            )}

            {sourceType === "mcp" && (
              <>
                <WizardSection title={t("companion.trigger.mcp.server")}>
                  {mcpEntries.length > 0 ? (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
                      {mcpEntries.map((entry) => {
                        const active = mcpServerName.trim().toLowerCase() === entry.resource.name.toLowerCase();
                        return (
                          <button
                            key={entry.id}
                            type="button"
                            className={`btn xs${active ? " primary" : ""}`}
                            onClick={() => {
                              setMcpServerName(entry.resource.name);
                              setMcpLibraryEntryId(entry.id);
                            }}
                          >
                            {entry.resource.name}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  <input
                    className="input mono"
                    value={mcpServerName}
                    placeholder={t("companion.trigger.mcp.serverPlaceholder")}
                    onChange={(e) => {
                      const next = e.target.value;
                      setMcpServerName(next);
                      const hit = mcpEntries.find((m) => m.resource.name.toLowerCase() === next.trim().toLowerCase());
                      setMcpLibraryEntryId(hit?.id ?? null);
                    }}
                  />
                </WizardSection>
                <WizardSection title={t("companion.trigger.mcp.eventKind")}>
                  <input
                    className="input mono"
                    value={mcpEventKind}
                    placeholder={t("companion.trigger.mcp.eventKindPlaceholder")}
                    onChange={(e) => setMcpEventKind(e.target.value)}
                  />
                </WizardSection>
              </>
            )}

            <Disclosure summary={t("companion.triggers.advancedSettings")}>
              <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 8 }}>
                <WizardSection title={t("companion.trigger.fields")}>
                  <input
                    className="input mono"
                    value={fieldsText}
                    placeholder="repository.full_name, pull_request.title, sender.login"
                    onChange={(e) => setFieldsText(e.target.value)}
                  />
                </WizardSection>
                <WizardSection title={t("companion.trigger.filterJson")}>
                  <textarea
                    className="input mono"
                    rows={3}
                    value={filterJsonText}
                    placeholder='{"action": "opened"}'
                    onChange={(e) => setFilterJsonText(e.target.value)}
                  />
                </WizardSection>
              </div>
            </Disclosure>
          </>
        )}

        {step === 2 && (
          <>
            <WizardHead title={t("companion.cfg.quietHours")} sub={t(`companion.trigger.channel.${sourceType}`)} />
            <WizardSection title={t("companion.cfg.quietHours")}>
              <div className="seg">
                {(["defer_digest", "silence", "urgent_breakthrough"] as const).map((qp) => (
                  <button
                    key={qp}
                    type="button"
                    aria-pressed={quietHoursPolicy === qp}
                    onClick={() => setQuietHoursPolicy(qp)}
                  >
                    {t(`companion.trigger.quietPolicy.${qp}`)}
                  </button>
                ))}
              </div>
            </WizardSection>
            <WizardSection title={t("companion.trigger.instructionBrief")}>
              <textarea
                className="input"
                rows={3}
                value={instructionBrief}
                onChange={(e) => setInstructionBrief(e.target.value)}
              />
            </WizardSection>
            <Disclosure summary={t("companion.triggers.advancedSettings")}>
              <div style={{ display: "flex", flexDirection: "column", gap: 12, paddingTop: 8 }}>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
                  <WizardSection title={t("companion.trigger.debounce")}>
                    <input
                      className="input num"
                      type="number"
                      min={0}
                      value={debounceMs}
                      onChange={(e) => setDebounceMs(Number(e.target.value))}
                    />
                  </WizardSection>
                  <WizardSection title={t("companion.trigger.coalesce")}>
                    <input
                      className="input num"
                      type="number"
                      min={0}
                      value={coalesceWindowSec}
                      onChange={(e) => setCoalesceWindowSec(Number(e.target.value))}
                    />
                  </WizardSection>
                  <WizardSection title={t("companion.trigger.cooldown")}>
                    <input
                      className="input num"
                      type="number"
                      min={0}
                      value={cooldownSec}
                      onChange={(e) => setCooldownSec(Number(e.target.value))}
                    />
                  </WizardSection>
                </div>
                <WizardSection title={t("companion.trigger.overlap")}>
                  <div className="seg">
                    {(["merge", "queue", "skip"] as const).map((op) => (
                      <button key={op} type="button" aria-pressed={overlap === op} onClick={() => setOverlap(op)}>
                        {t(`companion.trigger.overlap.${op}`)}
                      </button>
                    ))}
                  </div>
                </WizardSection>
                <WizardSection title={t("companion.cfg.grants")}>
                  <WizardOptionGroup label={t("companion.cfg.grants")}>
                    <WizardOptionCard
                      compact
                      selected={grantCap === "readonly_triage"}
                      onSelect={() => setGrantCap("readonly_triage")}
                      title={t("companion.trigger.grantCap.readonly_triage")}
                    />
                    <WizardOptionCard
                      compact
                      selected={grantCap === "standard"}
                      onSelect={() => setGrantCap("standard")}
                      title={t("companion.trigger.grantCap.standard")}
                    />
                  </WizardOptionGroup>
                </WizardSection>
              </div>
            </Disclosure>
          </>
        )}

        {step === 3 && (
          <>
            <WizardHead title={t("companion.create.stepReview")} sub={title} />
            <WizardSection title={t("companion.trigger.instructionBrief")}>
              <textarea
                className="input"
                rows={4}
                value={instructionBrief}
                onChange={(e) => setInstructionBrief(e.target.value)}
              />
            </WizardSection>
            <WizardToggleList>
              <WizardToggleRow title={t("companion.trigger.enable")} checked={enabled} onChange={setEnabled} />
            </WizardToggleList>
            <WizardFacts
              items={[
                { label: t("common.name"), value: title.trim() || "-" },
                { label: t("companion.cfg.sources"), value: t(`companion.trigger.channel.${sourceType}`) },
                { label: t("companion.cfg.grants"), value: t(`companion.trigger.grantCap.${grantCap}`) },
                { label: t("companion.trigger.overlap"), value: t(`companion.trigger.overlap.${overlap}`) },
              ]}
            />
          </>
        )}

        {error ? (
          <p className="inline-err" role="alert">
            <Icon name="info" cls="xs" />
            <span>{error}</span>
          </p>
        ) : null}
      </WizardStep>

      <WizardFooter
        stepLabel={`${step + 1} / ${steps.length}`}
        backLabel={step > 0 ? t("companion.wizard.prev") : undefined}
        onBack={step > 0 ? () => goStep(step - 1) : undefined}
        backDisabled={saving}
        cancelLabel={step === 0 ? t("common.cancel") : undefined}
        onCancel={step === 0 ? onCancel : undefined}
        primaryType="button"
        primaryLabel={step < steps.length - 1 ? t("companion.wizard.next") : t("common.save")}
        primaryArrow={step < steps.length - 1}
        primaryDisabled={saving}
        onPrimary={step < steps.length - 1 ? () => goStep(step + 1) : () => void handleSave()}
      />
    </div>
  );
}

export function openCompanionTriggerWizard(
  api: ShellApi,
  opts: {
    companionId: string;
    trigger?: CompanionTriggerRule | null;
    initialTrigger?: CompanionTriggerRule | null;
    onSaved?: () => void;
  },
) {
  const existing = opts.trigger ?? opts.initialTrigger ?? null;
  return api.overlays.dialog(
    (close) => (
      <CompanionTriggerWizard
        companionId={opts.companionId}
        initialTrigger={existing}
        onCancel={close}
        onSaved={() => {
          opts.onSaved?.();
          close();
        }}
      />
    ),
    {
      title: existing ? api.t("companion.trigger.edit") : api.t("companion.trigger.new"),
      cls: "wiz",
    },
  );
}
