// One policy for user-facing web links. Authorization and sign-in have dedicated flows.

import { isCompanionFsWorkspaceId, isHostFsWorkspaceId } from "@ramulus/core";
import { isRemoteOnlyPlatform } from "../../platform.ts";
import { openExternalUrl } from "../../platform-io.ts";
import type { ShellApi } from "../../shell/api.ts";
import { findPane, focusedPane } from "../../state/layout.ts";
import type { Prefs } from "../../state/ui-store.ts";

export type LinkTarget = "internal" | "external";
export type LinkOptions = {
  target?: LinkTarget | undefined;
  workspaceId?: string | null | undefined;
  paneId?: string | undefined;
  server?: boolean;
  name?: string | undefined;
  existingKey?: string | undefined;
};

export function webUrl(raw: string) {
  const parsed = URL.parse(raw.trim());
  return parsed && (parsed.protocol === "http:" || parsed.protocol === "https:") ? parsed : null;
}

export function isDevelopmentUrl(url: URL) {
  return /^(?:localhost|[\w.-]+\.localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\])$/i.test(url.hostname);
}

export function webTarget(url: URL, preference: Prefs["webLinks"], options: LinkOptions = {}): LinkTarget {
  return (
    options.target ??
    (preference === "internal" || preference === "external"
      ? preference
      : options.server || isDevelopmentUrl(url)
        ? "internal"
        : "external")
  );
}

/** Virtual file roots select a Host, but aren't workspaces a browser can join. */
export function browserLocation(api: ShellApi, options: LinkOptions) {
  const state = api.ui.getState();
  const g = api.group(state);
  const p = (options.paneId && findPane(g, options.paneId)) || focusedPane(g);
  const key = p.tabs[p.act];
  const host = api.host.getState();
  const ws = options.workspaceId || (key && api.dests.workbench.tabs?.wsOf?.(key, host, state));
  const directory = api.host.directory;
  if (ws && !isCompanionFsWorkspaceId(ws) && !isHostFsWorkspaceId(ws))
    return { ws, source: directory?.sourceForWorkspace(ws) };

  const ref = state.selectedCompanionRef;
  const owner =
    ref?.hostId ??
    (host.allCompanions ?? host.companions)?.find((c) => c.companionId === host.primaryCompanionId)?.hostId;
  const source = ws
    ? directory?.sourceForWorkspace(ws)
    : state.dest === "companion" && owner
      ? host.hostSources?.find((h) => h.host?.id === owner)
      : undefined;
  const current = state.ws ? directory?.sourceForWorkspace(state.ws) : undefined;
  if (source && source.key !== current?.key) return { ws: null, source };
  return { ws: state.ws, source: source ?? current };
}

function external(api: ShellApi, raw: string, url: URL, { ws, source }: ReturnType<typeof browserLocation>) {
  const local =
    source?.local ?? (ws ? api.host.isLocalWorkspace?.(ws) : undefined) ?? api.host.isLocalResource?.(ws ?? undefined);
  const remote = isRemoteOnlyPlatform(api.platform) || local === false;
  if (remote && isDevelopmentUrl(url)) {
    const host = api.host.getState();
    const name =
      source?.alias ||
      source?.name ||
      host.host?.name ||
      host.workspaces.find((w) => w.id === ws)?.name ||
      api.t("host.fact.host");
    void api.overlays
      .confirm({
        title: api.t("links.remoteTitle"),
        body: api.t("links.remoteHelp", { name, url: raw }),
        ok: api.t("links.openExternal"),
      })
      .then((ok) => {
        if (ok) openExternalUrl(raw, api.platform);
      });
    return;
  }
  openExternalUrl(raw, api.platform);
}

export function openWebLink(api: ShellApi, href: string, options: LinkOptions = {}) {
  const raw = href.trim();
  const url = webUrl(raw);
  if (!url) return;
  const state = api.ui.getState();
  const location = browserLocation(api, options);
  const { ws, source } = location;
  if (webTarget(url, state.prefs.webLinks, options) === "external") {
    external(api, raw, url, location);
    return;
  }
  const dest = state.dest === "companion" ? "companion" : "workbench";
  const beside = { ...(options.paneId ? { paneId: options.paneId } : {}), force: options.target === "internal" };
  const match = api.host
    .getState()
    .browserSessions?.find(
      (s) =>
        s.workspaceId === ws &&
        s.profileId === state.browserData.activeProfileId &&
        (ws || !source || api.host.scopeForResource?.(s.id)?.hostId === source.host?.id) &&
        webUrl(state.browsers[`browser:${s.id}`]?.url || s.url || "")?.href === url.href,
    );
  const existing = options.existingKey ?? (match ? `browser:${match.id}` : null);
  if (existing) api.openTab(existing, { dest, beside });
  else
    api.actions.newBrowser(ws, {
      ...(!ws && source ? { hostKey: source.key } : {}),
      url: raw,
      dest,
      beside,
      ...(options.name ? { name: options.name } : {}),
    });
}
