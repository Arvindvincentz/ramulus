import { useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { BrowserDiscoveredServer } from "../../platform.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { monogramOf } from "./model.ts";
import type { SuggestedSite } from "./types.ts";

export interface BrowserStartPageProps {
  workspaceName: string | null;
  servers: BrowserDiscoveredServer[];
  discoverEnabled: boolean;
  discovering: boolean;
  suggested: SuggestedSite[];
  onRefreshServers(): void;
  onOpenUrl(url: string): void;
  onDismissSuggested(url: string): void;
  showLoginGuide: boolean;
  onDismissLoginGuide(): void;
  onOpenImport(initialTab: "browser" | "cookies"): void;
}

function SiteIcon({
  favicon,
  title,
  url,
  size = 22,
}: {
  favicon?: string | null | undefined;
  title: string;
  url: string;
  size?: number;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (favicon && failedUrl !== favicon) {
    return (
      <img
        src={favicon}
        alt=""
        width={size}
        height={size}
        className="wbb-tile-favicon"
        onError={() => setFailedUrl(favicon)}
      />
    );
  }
  const letter = monogramOf(title, url);
  if (letter && letter !== "•") {
    return (
      <span className="wbb-tile-monogram" aria-hidden="true">
        {letter}
      </span>
    );
  }
  return <Icon name="globe" />;
}

function ServerList({ servers, onOpenUrl }: { servers: BrowserDiscoveredServer[]; onOpenUrl: (url: string) => void }) {
  return (
    <ul className="wbb-server-card">
      {servers.map((srv) => {
        const titleLower = srv.title.toLowerCase();
        const runtime = srv.framework || srv.process;
        const metaParts = [
          srv.projectName && !titleLower.includes(srv.projectName.toLowerCase()) ? srv.projectName : null,
          runtime && !titleLower.includes(runtime.toLowerCase()) ? runtime : null,
        ].filter((v): v is string => Boolean(v));
        return (
          <li key={srv.url} className="wbb-server-li">
            <button type="button" className="wbb-server-row" onClick={() => onOpenUrl(srv.url)}>
              <span className="wbb-server-badge" aria-hidden="true">
                {srv.kind === "api" && !srv.favicon ? (
                  <Icon name="code" cls="sm" />
                ) : (
                  <SiteIcon favicon={srv.favicon} title={srv.title} url={srv.url} size={20} />
                )}
              </span>
              <span className="wbb-server-info">
                <span className="wbb-server-title">{srv.title}</span>
                <span className="wbb-server-meta">
                  <span className="wbb-live-dot" aria-hidden="true" />
                  <span className="num">
                    {srv.host}:{srv.port}
                  </span>
                  {metaParts.map((part) => (
                    <span key={part} className="wbb-server-meta-part">
                      <span className="wbb-meta-sep" aria-hidden="true">
                        ·
                      </span>
                      <span>{part}</span>
                    </span>
                  ))}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function BrowserStartPage(p: BrowserStartPageProps) {
  const t = useT();
  const wsServers = p.servers.filter((s) => s.workspaceMatch).slice(0, 8);
  const otherServers = p.servers.filter((s) => !s.workspaceMatch).slice(0, 6);
  const isWorkspaceScoped = wsServers.length > 0 || !!p.workspaceName;

  return (
    <div className="wbb-start">
      <div className="wbb-start-col">
        {p.showLoginGuide ? (
          <section className="wbb-login-guide">
            <h2>
              <span className="wbb-login-icon" aria-hidden="true">
                <Icon name="key" />
              </span>
              {t("browser.loginGuideTitle")}
            </h2>
            <p>{t("browser.loginGuideBody")}</p>
            <div className="wbb-login-actions">
              <button type="button" className="btn primary" onClick={() => p.onOpenImport("cookies")}>
                {t("browser.loginGuideChoose")}
              </button>
              <button type="button" className="btn ghost" onClick={p.onDismissLoginGuide}>
                {t("browser.loginGuideDismiss")}
              </button>
            </div>
          </section>
        ) : null}
        {p.discoverEnabled ? (
          <section className="wbb-section" aria-labelledby="wbb-ws-heading">
            <div className="wbb-section-head">
              <h2 id="wbb-ws-heading">
                <span className="wbb-section-kicker">
                  {isWorkspaceScoped ? t("browser.thisWorkspace") : t("browser.localServers")}
                </span>
                {p.workspaceName ? <span className="wbb-section-ws">· {p.workspaceName}</span> : null}
              </h2>
              <button
                type="button"
                className={`ibtn sm wbb-refresh-btn${p.discovering ? " is-spinning" : ""}`}
                aria-label={t("browser.refreshServers")}
                data-tip={t("browser.refreshServers")}
                onClick={p.onRefreshServers}
              >
                <Icon name="reload" cls="xs" />
              </button>
            </div>

            {wsServers.length > 0 ? (
              <ServerList servers={wsServers} onOpenUrl={p.onOpenUrl} />
            ) : !isWorkspaceScoped && otherServers.length > 0 ? (
              <ServerList servers={otherServers} onOpenUrl={p.onOpenUrl} />
            ) : (
              <div className="wbb-server-empty">
                <Icon name="server" cls="sm" />
                <span>{t("browser.noWorkspaceServers")}</span>
              </div>
            )}

            {isWorkspaceScoped && otherServers.length > 0 ? (
              <Disclosure
                variant="section"
                className="wbb-other-servers"
                summary={t("browser.otherLocalServers")}
                trailing={<span className="wbb-other-count num">{otherServers.length}</span>}
                open={wsServers.length === 0}
              >
                <ServerList servers={otherServers} onOpenUrl={p.onOpenUrl} />
              </Disclosure>
            ) : null}
          </section>
        ) : null}

        <section className="wbb-section" aria-labelledby="wbb-sug-heading">
          <div className="wbb-section-head">
            <h2 id="wbb-sug-heading">
              <span className="wbb-section-kicker">{t("browser.suggested")}</span>
            </h2>
          </div>

          {p.suggested.length > 0 ? (
            <div className="wbb-suggested-grid">
              {p.suggested.map((site) => (
                <div key={site.url} className="wbb-tile-wrap">
                  <button
                    type="button"
                    className="wbb-tile"
                    title={`${site.title}\n${site.url}`}
                    onClick={() => p.onOpenUrl(site.url)}
                  >
                    <span className="wbb-tile-well" aria-hidden="true">
                      <SiteIcon favicon={site.favicon} title={site.title} url={site.url} size={24} />
                    </span>
                    <span className="wbb-tile-label">{site.title}</span>
                  </button>
                  <button
                    type="button"
                    className="wbb-tile-dismiss"
                    aria-label={t("browser.dismissSuggested", { title: site.title })}
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onDismissSuggested(site.url);
                    }}
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="wbb-suggested-empty">{t("browser.suggestedEmpty")}</p>
          )}
        </section>

        <div className="wbb-start-foot">
          <button type="button" className="btn wbb-import-cta" onClick={() => p.onOpenImport("browser")}>
            <Icon name="importData" cls="sm" />
            <span>{t("browser.importData")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
