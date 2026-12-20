import type {
  CompanionInstanceConfig,
  CompanionRef,
  ComposioStatus,
  HostCompanionDefaults,
  McpHealthReport,
} from "@ramulus/core";
import { type CSSProperties, useEffect, useMemo, useState } from "react";
import { ComposioLoginWizard } from "../destinations/library/ConnectorsPanel.tsx";
import { LibraryItemIcon, libraryEntryIconProps } from "../destinations/library/LibraryItemIcon.tsx";
import { formatUserError } from "../errors.ts";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { openExternalUrl } from "../platform-io.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { ServiceBrandIcon } from "../ui/ServiceBrandIcon.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import { resolveCompanionDisplayStatus } from "./display-status.ts";
import { openCompanionViewTab } from "./keys.ts";
import {
  rawCompanionId,
  resolveCompanionFromList,
  useCompanionSummary,
  useCompanionsDirectory,
  useSelectedCompanionConfig,
} from "./use-companion.ts";

export interface CompanionCapabilitiesViewProps {
  companionRef?: CompanionRef | null;
}

export function CompanionCapabilitiesView({ companionRef }: CompanionCapabilitiesViewProps) {
  const api = useShell();
  const phone = useFormTier() === "mobile";
  const t = useT();
  const conn = useConnectionOverview();
  const { allCompanions, primaryCompanion } = useCompanionsDirectory();
  const summaryState = useCompanionSummary(companionRef);
  const companion =
    summaryState.companion ??
    resolveCompanionFromList(allCompanions, companionRef, primaryCompanion?.companionId) ??
    null;
  const companionId = companion?.companionId ?? (companionRef ? rawCompanionId(companionRef.companionId) : null);
  const { config, error: configError, refresh } = useSelectedCompanionConfig(companionId);

  const directory = api.host.directory;
  const source = useHostTree((s) => s.hostSources?.find((item) => item.host?.id === companion?.hostId));
  const hostDefaults = useHostTree((s) =>
    source && directory?.hostState ? (directory.hostState(source.key)?.companionDefaults ?? null) : s.companionDefaults,
  );

  if (!companion) return null;

  const displayStatus = resolveCompanionDisplayStatus(companion, {
    phase: summaryState.phase,
    connection: source && !source.enabled ? "offline" : (source?.connection ?? conn.dotState),
  });

  const openLibrary = () => api.go("library");

  return (
    <div className="companion-doc-scroll">
      <div className="companion-doc companion-cfg-page companion-capabilities-page">
        {!conn.online ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}

        <header className="companion-page-head">
          <div>
            <h1 className={phone ? "sr-only" : undefined}>{t("companion.view.capabilities")}</h1>
            <p className="lead">{t("companion.settings.libraryBoundLead")}</p>
          </div>
        </header>

        {configError && !config ? (
          <div className="notice err" role="alert">
            <span>{configError}</span>
            <button type="button" className="btn xs ghost" onClick={() => void refresh()}>
              {t("common.retry")}
            </button>
          </div>
        ) : null}

        <section
          className="companion-card companion-cfg-hero companion-capabilities-hero"
          style={{ "--companion-tint": companion.appearance.customCoatColor ?? "var(--brand-accent)" } as CSSProperties}
        >
          <div className="companion-cfg-look-left">
            <span className="companion-cfg-hero-av">
              <CompanionAvatar appearance={companion.appearance} state={displayStatus.pose} size={52} />
            </span>
            <div className="companion-cfg-hero-copy">
              <div className="companion-cfg-look-title">
                <b>{companion.name}</b>
                <span className="companion-status-pill" data-status={companion.status}>
                  {t(displayStatus.labelKey, displayStatus.labelValues)}
                </span>
              </div>
              <p className="companion-cfg-hero-sub">{t("companion.wsPolicy.all_workspaces.desc")}</p>
            </div>
          </div>
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => openCompanionViewTab(api, "settings", { companionId: companion.companionId })}
          >
            <Icon name="sliders" cls="xs" />
            <span>{t("companion.view.settings")}</span>
          </button>
        </section>

        {config ? (
          <CompanionCapabilitiesSection
            companionName={companion.name}
            config={config}
            defaults={hostDefaults}
            disabled={!conn.online}
            onOpenMarket={openLibrary}
            showLead={false}
          />
        ) : null}
      </div>
    </div>
  );
}

export function CompanionCapabilitiesSection({
  companionName,
  config,
  defaults,
  disabled,
  onOpenMarket,
  showLead = true,
}: {
  companionName: string;
  config: CompanionInstanceConfig | null;
  defaults: HostCompanionDefaults | null;
  disabled: boolean;
  onOpenMarket: (cat: "connector" | "all") => void;
  showLead?: boolean;
}) {
  const api = useShell();
  const t = useT();
  const hostStore = useHostStore();
  const library = useHostTree((s) => s.library);
  const mcpOAuthSeq = useHostTree((s) => s.mcpOAuthSeq ?? 0);

  const [composio, setComposio] = useState<ComposioStatus | null>(null);
  const [healthById, setHealthById] = useState<Map<string, McpHealthReport>>(() => new Map());
  const [signingInId, setSigningInId] = useState<string | null>(null);

  useEffect(() => {
    void mcpOAuthSeq;
    let alive = true;
    if (hostStore.client.libraryComposioStatus) {
      void hostStore.client
        .libraryComposioStatus({ refresh: false })
        .then((st) => {
          if (alive) setComposio(st);
        })
        .catch(() => undefined);
    }
    if (hostStore.client.libraryMcpHealth) {
      void hostStore.client
        .libraryMcpHealth()
        .then((list) => {
          if (alive) setHealthById(new Map(list.map((r) => [r.entryId, r])));
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [hostStore.client, mcpOAuthSeq]);

  const sharedBindings = defaults?.libraryBindings ?? [];
  const companionBindings = config?.libraryBindings ?? [];
  const linkedApps = useMemo(
    () => (composio?.toolkits ?? []).filter((tk) => tk.status === "connected"),
    [composio?.toolkits],
  );

  const openQuickComposioConnect = () => {
    api.overlays.dialog(
      (close) => (
        <ComposioLoginWizard
          scope={{
            kind: "companion",
            companionId: config?.companionId ?? "",
            companionName,
            companionTarget: "companion_scoped",
          }}
          autoStartOAuth
          onConnected={(nextStatus) => {
            setComposio(nextStatus);
          }}
          close={close}
        />
      ),
      {
        title: t("library.connectors.composioTitle"),
        cls: "wiz conn-login-dialog",
      },
    );
  };

  const availableLibraryItems = useMemo(() => {
    const sharedMap = new Map(sharedBindings.map((b) => [b.entryId, b.mode]));
    const companionMap = new Map(companionBindings.map((b) => [b.entryId, b.mode]));
    return library
      .filter(
        (entry) =>
          !entry.disabled && !entry.offHere && (entry.resource.kind === "mcp" || entry.resource.kind === "skill"),
      )
      .flatMap((entry) => {
        const sharedMode = sharedMap.get(entry.id) ?? null;
        const ownMode = companionMap.get(entry.id) ?? null;
        const enabled = ownMode !== "disable" && sharedMode !== "disable";
        const oauthMode =
          entry.resource.kind === "mcp" &&
          entry.resource.server.transport !== "stdio" &&
          Boolean(entry.resource.server.oauth);
        if (!enabled) return [];
        return [
          {
            entryId: entry.id,
            name: entry.resource.name,
            kind: entry.resource.kind as "mcp" | "skill",
            iconProps: libraryEntryIconProps(entry),
            oauthMode,
            health: entry.resource.kind === "mcp" ? healthById.get(entry.id) : undefined,
          },
        ];
      });
  }, [companionBindings, healthById, library, sharedBindings]);

  const handleOAuthSignIn = async (entryId: string) => {
    if (!hostStore.client.libraryMcpOAuthStart) return;
    setSigningInId(entryId);
    try {
      const flow = await hostStore.client.libraryMcpOAuthStart(entryId);
      openExternalUrl(flow.authUrl, api.platform);
      api.overlays.toast(t("library.connectors.waitingTitle"), { kind: "info" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setSigningInId(null);
    }
  };

  return (
    <section className="companion-card companion-cfg-section">
      <div className="companion-section-head">
        <div className="companion-cfg-sec-title">
          <span className="companion-cfg-sec-ic" aria-hidden="true">
            <Icon name="link" cls="xs" />
          </span>
          <h2>{t("companion.cfg.capabilities")}</h2>
        </div>
        <div className="companion-cfg-head-btns">
          <button type="button" className="btn xs" onClick={() => onOpenMarket("all")}>
            <Icon name="context" cls="xs" />
            <span>{t("companion.settings.openLibrary")}</span>
          </button>
        </div>
      </div>

      {showLead ? <p className="companion-plans-boundary-note">{t("companion.settings.libraryBoundLead")}</p> : null}

      <div className="companion-cfg-rows">
        <div className="companion-cap-card-list">
          {/* Composio Connectors Overview Row */}
          <div className="companion-cap-row">
            <div className="companion-cap-row-main">
              <ServiceBrandIcon name="composio" size={34} />
              <div className="companion-cap-row-copy">
                <strong>
                  <span>{t("library.connectors.composioTitle")}</span>
                  {composio?.connected ? (
                    <span className="conn-status-pill is-ok">{t("library.connectors.connected")}</span>
                  ) : null}
                </strong>
                <span>
                  {composio?.connected
                    ? linkedApps.length > 0
                      ? t("companion.cfg.composioConnectedApps", { count: linkedApps.length })
                      : composio.accountEmail || composio.accountLabel || t("library.connectors.connectedSub")
                    : t("companion.cfg.composioDisconnected", { companion: companionName })}
                </span>
                {composio?.connected && linkedApps.length > 0 ? (
                  <div className="companion-cap-app-chips">
                    {linkedApps.slice(0, 6).map((tk) => (
                      <span key={tk.slug} className="companion-cap-app-chip">
                        <ServiceBrandIcon name={tk.iconRef || tk.slug} size={18} className="conn-mini-tile" />
                        <span>{tk.name}</span>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
            <div className="companion-cap-row-acts">
              {composio?.connected ? (
                <button type="button" className="btn xs primary" onClick={() => onOpenMarket("connector")}>
                  <span>{t("companion.cfg.manageConnectors")}</span>
                </button>
              ) : (
                <button type="button" className="btn xs primary" disabled={disabled} onClick={openQuickComposioConnect}>
                  <Icon name="link" cls="xs" />
                  <span>{t("library.connectors.connectCta")}</span>
                </button>
              )}
            </div>
          </div>

          {/* Active Library MCP and Skills stay mounted continuously. */}
          {availableLibraryItems.length === 0 ? (
            <div className="companion-cfg-row">
              <div className="companion-cfg-copy">
                <span>{t("companion.cfg.noCompanionCaps", { companion: companionName })}</span>
              </div>
              <button type="button" className="btn xs primary" onClick={() => onOpenMarket("all")}>
                <Icon name="context" cls="xs" />
                <span>{t("companion.settings.openLibrary")}</span>
              </button>
            </div>
          ) : (
            <div className="companion-cap-card-list">
              {availableLibraryItems.map((row) => {
                const needsAuth = row.oauthMode && row.health?.status === "needs_auth";
                const subParts = [
                  row.kind === "mcp" ? "MCP" : "Skill",
                  t("companion.market.active"),
                  row.kind === "mcp" && row.health?.status === "ok" && row.health.tools.length > 0
                    ? t("library.connectors.toolsReady", { count: row.health.tools.length })
                    : needsAuth
                      ? t("companion.scope.needsSignIn")
                      : null,
                ].filter(Boolean);
                return (
                  <div key={row.entryId} className="companion-cap-row">
                    <div className="companion-cap-row-main">
                      <LibraryItemIcon {...row.iconProps} size={32} />
                      <div className="companion-cap-row-copy">
                        <strong>{row.name}</strong>
                        <span>{subParts.join(" · ")}</span>
                      </div>
                    </div>
                    {needsAuth && hostStore.client.libraryMcpOAuthStart ? (
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={signingInId === row.entryId}
                        onClick={() => void handleOAuthSignIn(row.entryId)}
                      >
                        {signingInId === row.entryId ? (
                          <span className="spin" />
                        ) : (
                          <Icon name="externalLink" cls="xs" />
                        )}
                        <span>{t("library.market.signInOAuth")}</span>
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
