// Official ACP Registry slide-over sheet inside Settings › Agents.
// Fetches https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json via Host,
// links built-in Ramulus first-class integrations directly, and installs community/vendor ACP agents in one click.
import type { HostClient } from "@ramulus/client";
import type { AcpRegistryAgent, AcpRegistryCatalogResponse, AcpRegistryChannel, CustomAcpAgent } from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { useDelayedPending } from "../../ui/use-delayed-pending.ts";

const ACP_REGISTRY_CACHE = new WeakMap<HostClient, AcpRegistryCatalogResponse>();

type RegistryFilter = "all" | "available" | "installed" | "binary" | "npx" | "uvx";

function channelLabel(t: ReturnType<typeof useT>, channel: AcpRegistryChannel): string {
  if (channel === "binary") return t("agents.registry.channelBinary");
  if (channel === "npx") return t("agents.registry.channelNpx");
  return t("agents.registry.channelUvx");
}

export function AcpRegistrySheet({
  api,
  client,
  initialQuery = "",
  connected,
  canManage,
  onClose,
  onOpenExecutor,
  onInstalled,
}: {
  api: ShellApi;
  client: HostClient;
  initialQuery?: string;
  connected: boolean;
  canManage: boolean;
  onClose: () => void;
  onOpenExecutor: (rawExecutorId: string) => void;
  onInstalled: (agent: CustomAcpAgent) => void;
}) {
  const t = useT();
  const [catalog, setCatalog] = useState<AcpRegistryCatalogResponse | null>(
    () => ACP_REGISTRY_CACHE.get(client) ?? null,
  );
  const [query, setQuery] = useState(initialQuery);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<RegistryFilter>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [cardErrors, setCardErrors] = useState<Record<string, string>>({});
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || api.overlays.hasOverlay()) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    const onSettingsBack = (e: Event) => {
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("ramulus:settings-back", onSettingsBack);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("ramulus:settings-back", onSettingsBack);
    };
  }, [api.overlays, onClose]);

  const load = useCallback(
    async (refresh = false) => {
      if (!client.acpRegistry || !connected) return;
      const hasWarm = Boolean(ACP_REGISTRY_CACHE.get(client));
      if (refresh || !hasWarm) setLoading(true);
      setError(null);
      try {
        const res = await client.acpRegistry.catalog({ refresh });
        ACP_REGISTRY_CACHE.set(client, res);
        setCatalog(res);
      } catch (err) {
        setError(formatUserError(err, t));
      } finally {
        setLoading(false);
      }
    },
    [client, connected, t],
  );

  useEffect(() => {
    const warm = ACP_REGISTRY_CACHE.get(client) ?? null;
    if (warm) setCatalog(warm);
    void load(false);
  }, [client, load]);

  const showSkeleton = useDelayedPending(loading && !catalog, 150);

  const needle = query.trim().toLowerCase();
  const items = useMemo(() => {
    const list = catalog?.agents ?? [];
    return list.filter((item) => {
      if (
        needle &&
        !`${item.id} ${item.name} ${item.description} ${item.authors.join(" ")}`.toLowerCase().includes(needle)
      ) {
        return false;
      }
      const channels = item.supportedChannels ?? [];
      const isCovered = Boolean(item.builtinExecutorId || item.installedCustomId);
      if (filter === "available") return !isCovered && channels.length > 0;
      if (filter === "installed") return isCovered;
      if (filter === "binary") return channels.includes("binary");
      if (filter === "npx") return channels.includes("npx");
      if (filter === "uvx") return channels.includes("uvx");
      return true;
    });
  }, [catalog, needle, filter]);

  const installItem = async (item: AcpRegistryAgent, channel?: AcpRegistryChannel) => {
    if (!client.acpRegistry || !canManage || busyId) return;
    setBusyId(item.id);
    setCardErrors((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    try {
      const res = await client.acpRegistry.install({
        registryId: item.id,
        ...(channel ? { channel } : {}),
        ...(item.installedCustomId ? { overwrite: true } : {}),
      });
      onInstalled(res.agent);
      api.overlays.toast(
        res.updated
          ? t("agents.registry.updatedToast", { name: res.agent.name, version: item.version })
          : t("agents.registry.installedToast", { name: res.agent.name }),
        { kind: "ok" },
      );
      await load(false);
    } catch (err) {
      const msg = formatUserError(err, t);
      setCardErrors((prev) => ({ ...prev, [item.id]: msg }));
    } finally {
      setBusyId(null);
    }
  };

  const sourceLabel =
    catalog?.source === "live"
      ? t("agents.registry.sourceLive")
      : catalog?.source === "stale_cache"
        ? t("agents.registry.sourceStale")
        : t("agents.registry.sourceCache");

  return (
    <>
      <div className="set-sheet-backdrop" aria-hidden="true" onClick={onClose} />
      <div className="set-sheet wide" role="dialog" aria-label={t("agents.store.registryTitle")}>
        <div className="sheet-h ag-sheet-h">
          <div className="ag-sheet-id">
            <span className="ag-logo-tile is-lg is-accent" aria-hidden="true">
              <Icon name="globe" cls="md" />
            </span>
            <div className="grow2">
              <div className="sheet-h-title">
                <b>{t("agents.store.registryTitle")}</b>
                {catalog ? (
                  <span className={`ag-prov-badge${catalog.source === "stale_cache" ? " is-warn" : ""}`}>
                    {sourceLabel} · {t("agents.registry.count", { n: catalog.agents.length })}
                  </span>
                ) : null}
              </div>
              <span className="set-sub">{t("agents.registry.lead")}</span>
            </div>
          </div>
          <div className="ag-sheet-acts">
            {client.acpRegistry ? (
              <button
                type="button"
                className="ibtn"
                aria-label={t("agents.registry.refresh")}
                data-tip={t("agents.registry.refresh")}
                disabled={loading || !connected}
                onClick={() => void load(true)}
              >
                <Icon name="reload" cls={loading ? "sm ag-spin" : "sm"} />
              </button>
            ) : null}
            <button
              ref={closeRef}
              type="button"
              className="ibtn ag-sheet-close"
              data-sheet-close
              aria-label={t("common.close")}
              onClick={onClose}
            >
              <Icon name="x" />
            </button>
          </div>
        </div>

        <div className="sheet-b">
          {!client.acpRegistry ? (
            <div className="notice muted">
              <Icon name="info" cls="sm" />
              <span>{t("agents.registry.restricted")}</span>
            </div>
          ) : (
            <div className="ag-reg-sheet-body">
              <label className="set-search ag-reg-search">
                <Icon name="search" cls="sm" />
                <input value={query} placeholder={t("set.agents.search")} onChange={(e) => setQuery(e.target.value)} />
                {query ? (
                  <button
                    type="button"
                    className="set-search-clear"
                    aria-label={t("common.clear")}
                    onClick={() => setQuery("")}
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                ) : null}
              </label>

              {catalog?.warning ? (
                <div className="notice att" role="status">
                  <Icon name="info" cls="sm" />
                  <span>{catalog.warning}</span>
                </div>
              ) : null}

              <fieldset className="ag-cats ag-reg-filters" aria-label={t("agents.store.tabRegistry")}>
                {(
                  [
                    ["all", "agents.registry.filterAll"],
                    ["available", "agents.registry.filterAvailable"],
                    ["installed", "agents.registry.filterInstalled"],
                    ["binary", "agents.registry.filterBinary"],
                    ["npx", "agents.registry.filterNpx"],
                    ["uvx", "agents.registry.filterUvx"],
                  ] as const
                ).map(([id, key]) => (
                  <button
                    key={id}
                    type="button"
                    className="ag-cat"
                    aria-pressed={filter === id}
                    onClick={() => setFilter(id)}
                  >
                    {t(key)}
                  </button>
                ))}
              </fieldset>

              {loading && !catalog ? (
                showSkeleton ? (
                  <div className="set-group ag-reg-list" aria-busy="true">
                    {[0, 1, 2, 3, 4].map((i) => (
                      <div className="ag-reg-row ag-reg-skel-row" key={i}>
                        <div className="ag-shimmer" style={{ width: "42%", height: 16 }} />
                        <div className="ag-shimmer" style={{ width: "86%", height: 14, marginTop: 8 }} />
                      </div>
                    ))}
                  </div>
                ) : null
              ) : error && !catalog ? (
                <div className="set-group">
                  <div className="set-row">
                    <div className="rt">
                      <b>{t("agents.registry.errorTitle")}</b>
                      <span className="set-sub">{error}</span>
                    </div>
                    <button type="button" className="btn sm" onClick={() => void load(true)}>
                      {t("agents.registry.retry")}
                    </button>
                  </div>
                </div>
              ) : items.length === 0 ? (
                <div className="set-group">
                  <div className="set-row">
                    <div className="rt">
                      <b>{t("agents.registry.empty")}</b>
                    </div>
                    {filter !== "all" || query ? (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          setFilter("all");
                          setQuery("");
                        }}
                      >
                        {t("agents.registry.filterAll")}
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : (
                <div className="set-group ag-reg-list">
                  {items.map((item) => {
                    const channels = item.supportedChannels ?? [];
                    const isBusy = busyId === item.id;
                    const cardErr = cardErrors[item.id];
                    const preferred = item.preferredChannel ?? channels[0] ?? null;

                    return (
                      <article className="ag-reg-row" key={item.id} data-od-id={`agents.registry.${item.id}`}>
                        <div className="ag-reg-row-main">
                          <span className="ag-logo" aria-hidden="true">
                            <ExecLogo executor={item.builtinExecutorId ?? item.id} icon={item.icon ?? null} />
                          </span>
                          <div className="ag-reg-row-copy">
                            <div className="ag-row-title">
                              <b>{item.name}</b>
                              {item.builtinExecutorId ? (
                                <span className="ag-reg-tag is-builtin">{t("agents.registry.builtinBadge")}</span>
                              ) : null}
                              {item.installedCustomId ? (
                                <span className="ag-reg-tag is-added">
                                  {item.updateAvailable
                                    ? t("agents.registry.updateBadge")
                                    : t("agents.registry.installedBadge")}
                                </span>
                              ) : null}
                              <small className="ag-reg-ver">
                                v{item.version}
                                {item.authors[0] ? ` · ${item.authors[0]}` : ""}
                              </small>
                            </div>
                            <p className="ag-reg-desc">{item.description || item.id}</p>
                            <div className="ag-reg-meta-line">
                              <div className="ag-reg-badges">
                                {item.binaryDigestAvailable === false && !item.builtinExecutorId ? (
                                  <span className="ag-prov-badge is-warn">{t("agents.registry.missingDigest")}</span>
                                ) : null}
                                {channels.map((ch) => (
                                  <span className="ag-reg-tag" key={ch}>
                                    {ch}
                                  </span>
                                ))}
                              </div>
                              {item.license ? <span className="ag-reg-lic">{item.license}</span> : null}
                            </div>
                          </div>

                          {item.builtinExecutorId ? (
                            <button
                              type="button"
                              className="ag-pill"
                              data-state="open"
                              onClick={() => {
                                if (item.builtinExecutorId) onOpenExecutor(item.builtinExecutorId);
                              }}
                            >
                              {t("agents.registry.openBuiltin")}
                            </button>
                          ) : item.installedCustomId && !item.updateAvailable ? (
                            <button
                              type="button"
                              className="ag-pill"
                              data-state="open"
                              onClick={() => {
                                if (item.installedCustomId) onOpenExecutor(item.installedCustomId);
                              }}
                            >
                              {t("agents.registry.openBuiltin")}
                            </button>
                          ) : channels.length > 0 && canManage ? (
                            <div className="ag-reg-act-wrap">
                              <button
                                type="button"
                                className="ag-pill"
                                data-state={item.updateAvailable ? "update" : "get"}
                                disabled={Boolean(busyId)}
                                onClick={() => void installItem(item, preferred ?? undefined)}
                              >
                                {isBusy
                                  ? t("agents.registry.installing")
                                  : item.updateAvailable
                                    ? t("agents.registry.update")
                                    : t("agents.registry.install")}
                              </button>
                              {channels.length > 1 && !isBusy ? (
                                <button
                                  type="button"
                                  className="ibtn xs ag-reg-chan-btn"
                                  aria-label={t("agents.registry.install")}
                                  aria-haspopup="menu"
                                  disabled={Boolean(busyId)}
                                  onClick={(event) => {
                                    api.overlays.menu(
                                      event.currentTarget,
                                      channels.map((ch) => ({
                                        label: t("agents.registry.installVia", { channel: channelLabel(t, ch) }),
                                        checked: ch === preferred,
                                        run: () => void installItem(item, ch),
                                      })),
                                      { align: "end" },
                                    );
                                  }}
                                >
                                  <Icon name="down" cls="xs" />
                                </button>
                              ) : null}
                            </div>
                          ) : channels.length === 0 && item.binaryDigestAvailable === false ? null : (
                            <span className="ag-reg-unavail">
                              {channels.length === 0 ? t("agents.registry.unsupported") : t("agents.registry.install")}
                            </span>
                          )}
                        </div>

                        {cardErr ? (
                          <div className="ag-reg-row-err">
                            <div className="set-error" role="alert">
                              <Icon name="info" cls="sm" />
                              <span>{cardErr}</span>
                            </div>
                          </div>
                        ) : null}
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
