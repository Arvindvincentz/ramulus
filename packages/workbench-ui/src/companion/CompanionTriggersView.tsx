import "./companion-dest-styles.ts";
import type { CompanionNotificationRule, CompanionRef, CompanionTriggerRule, CompanionTriggerRun } from "@ramulus/core";
import { useMemo, useState } from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { copyClientText } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import { openCompanionTriggerWizard } from "./CompanionTriggerWizard.tsx";
import {
  rawCompanionId,
  resolveCompanionFromList,
  useCompanionNotifications,
  useCompanionSummary,
  useCompanionsDirectory,
  useCompanionTriggers,
} from "./use-companion.ts";

function formatShortDate(ts: number, locale?: string): string {
  try {
    return new Date(ts).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return String(ts);
  }
}

function formatTriggerSourceDetail(source: CompanionTriggerRule["source"]): string {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  switch (source.type) {
    case "schedule": {
      const c = source.cadence;
      const clock = "hour" in c ? `${pad2(c.hour)}:${pad2(c.minute)}` : `:${pad2(c.minute)}`;
      const base = c.kind === "weekly" ? `weekly(d${c.weekday}) ${clock}` : `${c.kind} ${clock}`;
      return `${base} · ${source.timeZone}`;
    }
    case "filesystem":
      return `${source.basePath} (${source.globs.join(", ")})`;
    case "ramulus_event":
      return source.eventTypes.join(", ");
    case "mcp":
      return `${source.serverName} · ${source.eventKind}`;
    case "webhook":
      return `${source.authKind} · ${source.offlinePolicy}`;
  }
}

function triggerGroupFor(rule: CompanionTriggerRule): "watch" | "schedule" | "webhook" {
  switch (rule.source.type) {
    case "ramulus_event":
    case "filesystem":
      return "watch";
    case "schedule":
      return "schedule";
    case "webhook":
    case "mcp":
      return "webhook";
  }
}

export interface CompanionTriggersViewProps {
  companionRef?: CompanionRef | null;
}

export function CompanionTriggersView({ companionRef }: CompanionTriggersViewProps) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const conn = useConnectionOverview();

  const { allCompanions, primaryCompanion } = useCompanionsDirectory();
  const summaryState = useCompanionSummary(companionRef);
  const companion =
    summaryState.companion ??
    resolveCompanionFromList(allCompanions, companionRef, primaryCompanion?.companionId) ??
    null;
  const companionId = companion?.companionId ?? (companionRef ? rawCompanionId(companionRef.companionId) : null);

  const {
    triggers,
    runs,
    refresh,
    refreshRuns,
    enableTrigger,
    removeTrigger,
    testTrigger,
    previewTrigger,
    rotatePublicHook,
  } = useCompanionTriggers(companionId);

  const { rules: notifyRules, deliveries, updateRule, testWebhook } = useCompanionNotifications(companionId);

  const [sampleJsonMap, setSampleJsonMap] = useState<Record<string, string>>({});
  const [previewResultMap, setPreviewResultMap] = useState<Record<string, string>>({});
  const [openTesterId, setOpenTesterId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const grouped = useMemo(() => {
    const watch: CompanionTriggerRule[] = [];
    const schedule: CompanionTriggerRule[] = [];
    const webhook: CompanionTriggerRule[] = [];
    for (const rule of triggers) {
      const g = triggerGroupFor(rule);
      if (g === "watch") watch.push(rule);
      else if (g === "schedule") schedule.push(rule);
      else webhook.push(rule);
    }
    return [
      { key: "watch", label: t("companion.triggers.group.watch"), items: watch },
      { key: "schedule", label: t("companion.trigger.channel.schedule"), items: schedule },
      { key: "webhook", label: t("companion.triggers.group.webhook"), items: webhook },
    ];
  }, [t, triggers]);

  const titleByTriggerId = useMemo(() => {
    const map = new Map<string, string>();
    for (const tr of triggers) map.set(tr.triggerId, tr.title);
    return map;
  }, [triggers]);

  if (!companion) return null;

  const handlePreview = async (ruleId: string) => {
    setErrorMsg(null);
    let payload: Record<string, unknown> = {};
    const raw = sampleJsonMap[ruleId] ?? "{}";
    if (raw.trim()) {
      try {
        payload = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        setErrorMsg(t("companion.trigger.invalidJson"));
        return;
      }
    }
    setBusyId(ruleId);
    try {
      const res = await previewTrigger(ruleId, payload);
      setPreviewResultMap((prev) => ({
        ...prev,
        [ruleId]: JSON.stringify(res, null, 2),
      }));
    } finally {
      setBusyId(null);
    }
  };

  const handleTestRun = async (ruleId: string) => {
    setErrorMsg(null);
    let payload: Record<string, unknown> = {};
    const raw = sampleJsonMap[ruleId] ?? "{}";
    if (raw.trim()) {
      try {
        payload = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        setErrorMsg(t("companion.trigger.invalidJson"));
        return;
      }
    }
    setBusyId(ruleId);
    try {
      const res = await testTrigger(ruleId, payload);
      if (res.error) setErrorMsg(res.error);
      else await refreshRuns();
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (rule: CompanionTriggerRule) => {
    const ok = await api.overlays.confirm({
      title: t("companion.trigger.remove"),
      body: rule.title,
      ok: t("common.delete"),
      danger: true,
    });
    if (!ok) return;
    const res = await removeTrigger(rule.triggerId);
    if (res.error) setErrorMsg(res.error);
  };

  return (
    <div className="companion-doc-scroll">
      <div className="companion-doc">
        {!conn.online ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}

        <header className="companion-page-head">
          <div>
            <div className="eyebrow">
              <Icon name="bolt" cls="xs" />
              <span>{t("companion.view.triggers")}</span>
            </div>
            <h1>{t("companion.triggers")}</h1>
            <p className="lead">{t("companion.triggers.plansBoundary")}</p>
          </div>
          <div className="companion-page-head-acts">
            <button type="button" className="btn sm" onClick={() => void refresh()}>
              <Icon name="reload" cls="xs" />
              <span>{t("companion.action.refresh")}</span>
            </button>
            <button
              type="button"
              className="btn primary sm"
              onClick={() =>
                openCompanionTriggerWizard(api, { companionId: companion.companionId, onSaved: () => void refresh() })
              }
            >
              <Icon name="plus" cls="xs" />
              <span>{t("companion.trigger.new")}</span>
            </button>
          </div>
        </header>

        {errorMsg ? (
          <div className="notice err">
            <span>{errorMsg}</span>
            <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
              {t("common.close")}
            </button>
          </div>
        ) : null}

        {triggers.length === 0 ? (
          <EmptyState
            surface="stage"
            scene="companion"
            title={t("companion.trigger.empty")}
            body={t("companion.triggers.emptyLead")}
            actions={
              <button
                type="button"
                className="btn sm primary"
                onClick={() =>
                  openCompanionTriggerWizard(api, { companionId: companion.companionId, onSaved: () => void refresh() })
                }
              >
                <Icon name="plus" cls="xs" />
                <span>{t("companion.trigger.new")}</span>
              </button>
            }
          />
        ) : (
          <div className="companion-trigger-groups">
            {grouped
              .filter((group) => group.items.length > 0)
              .map((group) => (
                <section key={group.key} className="companion-studio-section">
                  <div className="companion-section-head">
                    <h2>{group.label}</h2>
                    <span className="tag num">{group.items.length}</span>
                  </div>

                  {group.items.length === 0 ? (
                    <div className="companion-card is-subtle">
                      <span className="muted" style={{ fontSize: "var(--text-meta)" }}>
                        {t("companion.trigger.empty")}
                      </span>
                    </div>
                  ) : (
                    group.items.map((rule) => {
                      const testerOpen = openTesterId === rule.triggerId;
                      const sourceDetail = formatTriggerSourceDetail(rule.source);

                      return (
                        <article key={rule.triggerId} className="companion-trigger-card">
                          <div className="companion-trigger-head">
                            <div className="companion-trigger-title">
                              <b>{rule.title}</b>
                              <span className="tag">{t(`companion.trigger.channel.${rule.source.type}`)}</span>
                              <span className="tag">{t(`companion.trigger.grantCap.${rule.grantCap}`)}</span>
                              <span className="tag">{t(`companion.trigger.health.${rule.health}`)}</span>
                            </div>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <button
                                type="button"
                                role="switch"
                                className="switch"
                                aria-checked={rule.enabled}
                                aria-label={rule.title}
                                onClick={() => void enableTrigger(rule.triggerId, !rule.enabled)}
                              />
                              <button
                                type="button"
                                className="btn xs ghost"
                                onClick={() => setOpenTesterId(testerOpen ? null : rule.triggerId)}
                              >
                                <Icon name="play" cls="xs" />
                                <span>{t("companion.trigger.test")}</span>
                              </button>
                              <button
                                type="button"
                                className="btn xs ghost"
                                onClick={() =>
                                  openCompanionTriggerWizard(api, {
                                    companionId: companion.companionId,
                                    trigger: rule,
                                    onSaved: () => void refresh(),
                                  })
                                }
                              >
                                <Icon name="edit" cls="xs" />
                                <span>{t("common.edit")}</span>
                              </button>
                              <button
                                type="button"
                                className="btn xs danger ghost"
                                onClick={() => void handleRemove(rule)}
                              >
                                <Icon name="trash" cls="xs" />
                              </button>
                            </div>
                          </div>

                          <div className="companion-trigger-meta">
                            <span>{sourceDetail}</span>
                            <span>·</span>
                            <span>{t(`companion.trigger.quietPolicy.${rule.quietHoursPolicy}`)}</span>
                            {rule.nextRunAt ? (
                              <>
                                <span>·</span>
                                <span className="num">{formatShortDate(rule.nextRunAt, locale)}</span>
                              </>
                            ) : null}
                          </div>

                          {rule.instructionBrief ? (
                            <p style={{ fontSize: "var(--text-meta)", color: "var(--secondary)" }}>
                              {rule.instructionBrief}
                            </p>
                          ) : null}

                          <Disclosure summary={t("companion.triggers.advancedSettings")} variant="pill">
                            <div className="companion-trigger-meta" style={{ paddingTop: 6 }}>
                              <span>{t(`companion.trigger.grantCap.${rule.grantCap}`)}</span>
                              <span>·</span>
                              <span>
                                {t("companion.trigger.debounce")}: {rule.debounceMs}ms
                              </span>
                              <span>·</span>
                              <span>
                                {t("companion.trigger.cooldown")}: {rule.cooldownSec}s
                              </span>
                              <span>·</span>
                              <span>{t(`companion.trigger.overlap.${rule.overlap}`)}</span>
                            </div>
                          </Disclosure>

                          {rule.source.type === "webhook" ? (
                            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                              <div className="companion-trigger-url-box">
                                <span className="muted" style={{ flex: "none" }}>
                                  {t("companion.trigger.webhook.localUrl")}:
                                </span>
                                <code>{`/api/hooks/companion/${rule.triggerId}`}</code>
                                <button
                                  type="button"
                                  className="btn xs ghost"
                                  onClick={() => {
                                    void copyClientText(`/api/hooks/companion/${rule.triggerId}`, api.platform);
                                    api.overlays.toast(t("common.copy"), { kind: "ok" });
                                  }}
                                >
                                  <Icon name="copy" cls="xs" />
                                </button>
                              </div>
                              <div className="companion-trigger-url-box">
                                <span className="muted" style={{ flex: "none" }}>
                                  {t("companion.trigger.webhook.relayUrl")}:
                                </span>
                                <code>
                                  {rule.source.relayPublicHookId
                                    ? `/hooks/${rule.source.relayPublicHookId}`
                                    : t("companion.trigger.health.needs_setup")}
                                </code>
                                {rule.source.relayPublicHookId ? (
                                  <button
                                    type="button"
                                    className="btn xs ghost"
                                    onClick={() => {
                                      if (rule.source?.type !== "webhook" || !rule.source.relayPublicHookId) {
                                        return;
                                      }
                                      void copyClientText(`/hooks/${rule.source.relayPublicHookId}`, api.platform);
                                      api.overlays.toast(t("common.copy"), { kind: "ok" });
                                    }}
                                  >
                                    <Icon name="copy" cls="xs" />
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="btn xs"
                                  onClick={() => void rotatePublicHook(rule.triggerId, true)}
                                >
                                  <Icon name="rotate" cls="xs" />
                                  <span>{t("companion.trigger.webhook.rotate")}</span>
                                </button>
                              </div>
                            </div>
                          ) : null}

                          {testerOpen ? (
                            <div className="companion-card is-subtle" style={{ padding: 12, gap: 8 }}>
                              <textarea
                                className="input mono"
                                rows={4}
                                value={sampleJsonMap[rule.triggerId] ?? '{\n  "event": "sample"\n}'}
                                onChange={(e) =>
                                  setSampleJsonMap((prev) => ({ ...prev, [rule.triggerId]: e.target.value }))
                                }
                              />
                              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                                <button
                                  type="button"
                                  className="btn sm"
                                  disabled={busyId === rule.triggerId}
                                  onClick={() => void handlePreview(rule.triggerId)}
                                >
                                  {t("companion.trigger.preview")}
                                </button>
                                <button
                                  type="button"
                                  className="btn sm primary"
                                  disabled={busyId === rule.triggerId}
                                  onClick={() => void handleTestRun(rule.triggerId)}
                                >
                                  {t("companion.trigger.test")}
                                </button>
                              </div>
                              {previewResultMap[rule.triggerId] ? (
                                <pre className="companion-compaction-pane">{previewResultMap[rule.triggerId]}</pre>
                              ) : null}
                            </div>
                          ) : null}
                        </article>
                      );
                    })
                  )}
                </section>
              ))}
          </div>
        )}

        <section className="companion-card">
          <div className="companion-section-head">
            <h2>{t("companion.trigger.runs")}</h2>
            <button type="button" className="btn xs ghost" onClick={() => void refreshRuns()}>
              <Icon name="reload" cls="xs" />
              <span>{t("companion.action.refresh")}</span>
            </button>
          </div>
          {runs.length === 0 ? (
            <div className="empty-note">{t("companion.trigger.empty")}</div>
          ) : (
            <div className="companion-audit-list">
              {runs.slice(0, 20).map((run: CompanionTriggerRun) => (
                <div key={run.runId} className="companion-audit-row">
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <b>{titleByTriggerId.get(run.triggerId) ?? run.triggerId}</b>
                    <span
                      className={`tag${run.outcome === "auth_failed" ? " err" : run.outcome === "accepted" ? " ok" : ""}`}
                    >
                      {t(`companion.trigger.outcome.${run.outcome}`)}
                    </span>
                  </div>
                  <span className="muted num">{formatShortDate(run.createdAt, locale)}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="companion-card">
          <div className="companion-section-head">
            <h2>{t("companion.notify.title")}</h2>
            <button type="button" className="btn xs ghost" onClick={() => api.openSettings("notifications")}>
              <Icon name="bell" cls="xs" />
              <span>{t("companion.notify.openGlobalSettings")}</span>
            </button>
          </div>
          {(() => {
            const primaryRule: CompanionNotificationRule | undefined = notifyRules[0];
            const alertsEnabled = primaryRule ? primaryRule.mode !== "silent_inbox" : true;
            const webhookUrl = primaryRule?.outboundWebhookUrl ?? null;
            const webhookDeliveries = deliveries.filter((d) => d.channel === "outbound_webhook");
            return (
              <div className="companion-audit-list">
                <div className="companion-audit-row">
                  <div>
                    <b>
                      {alertsEnabled ? t("companion.notify.mode.inherit") : t("companion.notify.mode.silent_inbox")}
                    </b>
                    <div className="muted" style={{ fontSize: "var(--text-caption)", marginTop: 2 }}>
                      {t("companion.notify.globalHint")}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    className="switch"
                    aria-checked={alertsEnabled}
                    aria-label={t("companion.notify.title")}
                    onClick={() =>
                      void updateRule({
                        companionId: companion.companionId,
                        mode: alertsEnabled ? "silent_inbox" : "inherit",
                      })
                    }
                  />
                </div>
                {webhookUrl && primaryRule ? (
                  <div className="companion-audit-row">
                    <div>
                      <b>{t("companion.notify.webhookTitle")}</b>
                      <div className="muted mono" style={{ fontSize: "var(--text-caption)", marginTop: 2 }}>
                        {webhookUrl}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() =>
                        void testWebhook({ companionId: companion.companionId, ruleId: primaryRule.ruleId })
                      }
                    >
                      {t("companion.notify.testWebhook")}
                    </button>
                  </div>
                ) : null}
                {webhookDeliveries.length > 0 ? (
                  <>
                    <div className="muted" style={{ fontSize: "var(--text-caption)" }}>
                      {t("companion.notify.deliveries")}
                    </div>
                    {webhookDeliveries.slice(0, 10).map((del) => (
                      <div key={del.deliveryId} className="companion-audit-row">
                        <span>
                          {t(`companion.notify.channel.${del.channel}`)} ·{" "}
                          <span className="tag">{t(`companion.notify.status.${del.status}`)}</span>
                        </span>
                        <span className="muted num">{formatShortDate(del.createdAt, locale)}</span>
                      </div>
                    ))}
                  </>
                ) : null}
              </div>
            );
          })()}
        </section>
      </div>
    </div>
  );
}
