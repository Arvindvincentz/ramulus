import type { CompanionInstanceConfig, CompanionRef, HostCompanionDefaults, LibraryEntry } from "@ramulus/core";
import { useMemo, useState } from "react";
import { LibraryItemIcon, libraryEntryIconProps } from "../destinations/library/LibraryItemIcon.tsx";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { ServiceBrandIcon } from "../ui/ServiceBrandIcon.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import { resolveCompanionDisplayStatus } from "./display-status.ts";
import {
  rawCompanionId,
  resolveCompanionFromList,
  useCompanionSummary,
  useCompanionsDirectory,
  useSelectedCompanionConfig,
} from "./use-companion.ts";

type MarketFilter = "recommended" | "enabled" | "all";

function bindingState(
  entry: LibraryEntry,
  config: CompanionInstanceConfig,
  defaults: HostCompanionDefaults | null,
): { enabled: boolean; source: "companion" | "host" | "default" } {
  const own = config.libraryBindings.find((binding) => binding.entryId === entry.id);
  if (own?.mode === "disable") return { enabled: false, source: "companion" };
  const shared = defaults?.libraryBindings?.find((binding) => binding.entryId === entry.id);
  if (shared?.mode === "disable") return { enabled: false, source: "host" };
  return { enabled: true, source: own ? "companion" : shared ? "host" : "default" };
}

function openLibraryMarket(api: ReturnType<typeof useShell>, kind: "skills" | "mcp") {
  api.ui.getState().set((state) => ({
    filter: { ...state.filter, "library:sec": "market", "library:marketKind": kind },
  }));
  api.go("library");
}

function openConnectors(api: ReturnType<typeof useShell>) {
  api.ui.getState().set((state) => ({ filter: { ...state.filter, "library:sec": "connectors" } }));
  api.go("library");
}

export interface CompanionMarketViewProps {
  companionRef?: CompanionRef | null;
}

export function CompanionMarketView({ companionRef }: CompanionMarketViewProps) {
  const api = useShell();
  const t = useT();
  const { allCompanions, primaryCompanion } = useCompanionsDirectory();
  const summaryState = useCompanionSummary(companionRef);
  const companion =
    summaryState.companion ??
    resolveCompanionFromList(allCompanions, companionRef, primaryCompanion?.companionId) ??
    null;
  const companionId = companion?.companionId ?? (companionRef ? rawCompanionId(companionRef.companionId) : null);
  const { config, hostDefaults } = useSelectedCompanionConfig(companionId);
  const library = useHostTree((state) => state.library);
  const connection = useHostTree((state) => state.connection);
  const [filter, setFilter] = useState<MarketFilter>("recommended");

  const resources = useMemo(
    () =>
      library.filter(
        (entry) =>
          !entry.disabled && !entry.offHere && (entry.resource.kind === "skill" || entry.resource.kind === "mcp"),
      ),
    [library],
  );

  const visibleResources = useMemo(
    () =>
      resources.filter((entry) => {
        if (!config) return false;
        const state = bindingState(entry, config, hostDefaults);
        if (filter === "enabled") return state.enabled;
        if (filter === "recommended") return state.enabled || entry.origin?.kind === "market";
        return true;
      }),
    [config, filter, hostDefaults, resources],
  );

  const displayStatus = resolveCompanionDisplayStatus(companion, {
    phase: summaryState.phase,
    connection,
  });

  if (!companion) return null;

  return (
    <div className="companion-doc-scroll">
      <div className="companion-doc companion-market-page">
        {!connection || connection !== "live" ? (
          <CompanionOfflineBanner message={t("companion.hostOfflineBanner")} />
        ) : null}

        <header className="companion-page-head companion-market-head">
          <div className="companion-market-title">
            <span className="companion-market-avatar">
              <CompanionAvatar appearance={companion.appearance} state={displayStatus.pose} size={46} />
            </span>
            <div>
              <h1>{t("companion.market.title")}</h1>
              <p className="lead">{t("companion.market.lead", { companion: companion.name })}</p>
            </div>
          </div>
          <div className="companion-page-head-acts">
            <button type="button" className="btn sm" onClick={() => openLibraryMarket(api, "skills")}>
              <Icon name="globe" cls="xs" />
              <span>{t("companion.market.openLibrary")}</span>
            </button>
          </div>
        </header>

        <div className="companion-market-toolbar">
          <div className="seg" role="tablist" aria-label={t("companion.market.title")}>
            {(["recommended", "enabled", "all"] as const).map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                aria-selected={filter === item}
                className={filter === item ? "is-active" : undefined}
                onClick={() => setFilter(item)}
              >
                {t(`companion.market.filter.${item}`)}
              </button>
            ))}
          </div>
          <button type="button" className="btn sm ghost" onClick={() => openConnectors(api)}>
            <ServiceBrandIcon name="composio" size={18} />
            <span>{t("companion.market.connectApps")}</span>
          </button>
        </div>

        {!config ? (
          <div className="companion-card companion-market-empty">{t("conv.loading")}</div>
        ) : visibleResources.length === 0 ? (
          <section className="companion-card companion-market-empty">
            <Icon name="sparkles" cls="lg" />
            <h2>{t("companion.market.emptyTitle")}</h2>
            <p>{t("companion.market.emptyBody")}</p>
            <button type="button" className="btn sm primary" onClick={() => openLibraryMarket(api, "skills")}>
              <Icon name="globe" cls="xs" />
              <span>{t("companion.market.openLibrary")}</span>
            </button>
          </section>
        ) : (
          <section className="companion-market-grid" aria-label={t("companion.market.resources")}>
            {visibleResources.map((entry) => {
              const state = bindingState(entry, config, hostDefaults);
              const kind = entry.resource.kind === "skill" ? "skill" : "mcp";
              return (
                <article key={entry.id} className={`companion-market-card${state.enabled ? " is-enabled" : ""}`}>
                  <div className="companion-market-card-top">
                    <LibraryItemIcon
                      {...libraryEntryIconProps(entry)}
                      size={40}
                      className="companion-market-kind-icon"
                    />
                    <div className="companion-market-card-copy">
                      <span className="companion-market-kind">{t(`companion.market.kind.${kind}`)}</span>
                      <h3>{entry.resource.name}</h3>
                    </div>
                    {state.enabled ? <span className="pill ok">{t("companion.market.active")}</span> : null}
                  </div>
                  <p>{entry.note || t(`companion.market.defaultDescription.${kind}`)}</p>
                  <div className="companion-market-card-foot">
                    <span className="companion-market-source">
                      {state.enabled ? t("companion.market.active") : t("companion.market.available")}
                    </span>
                  </div>
                </article>
              );
            })}
          </section>
        )}

        <section className="companion-card companion-market-boundary">
          <Icon name="link" cls="sm" />
          <div>
            <b>{t("companion.market.boundaryTitle")}</b>
            <p>{t("companion.market.boundaryBody")}</p>
          </div>
          <button type="button" className="btn xs ghost" onClick={() => api.go("library")}>
            {t("companion.market.manageLibrary")}
          </button>
        </section>
      </div>
    </div>
  );
}
