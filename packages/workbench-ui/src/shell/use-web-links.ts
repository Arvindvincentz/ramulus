import { useEffect } from "react";
import { copyClientText } from "../platform-io.ts";
import { consumePressClick, LONG_PRESS_MS, watchPress } from "../ui/single-touch.ts";
import { type LinkOptions, type LinkTarget, openWebLink, webTarget, webUrl } from "../workbench/model/web-links.ts";
import type { ShellApi } from "./api.ts";

// Limit delegation to Workbench-authored links. Never intercept guest pages, sign-in or editor text.
function resolveLink(api: ShellApi, target: EventTarget | null) {
  if (!(target instanceof Element)) return null;
  const el = target.closest<HTMLElement>(
    ".md a[href],a[data-preview-link],a.qdock-url,button.sess-dev-main[data-dev-url]",
  );
  if (!el || el.closest("[inert],[contenteditable=true],.cm-editor,.xterm")) return null;
  const server = el.matches("button.sess-dev-main[data-dev-url]");
  const raw = server ? el.dataset.devUrl : (el.dataset.previewLink ?? el.getAttribute("href"));
  const parsed = raw && webUrl(raw);
  if (!parsed || !raw) return null;
  const pane = el.closest<HTMLElement>("[data-pane]")?.dataset.pane;
  const key = el.closest<HTMLElement>("[data-tab-panel]")?.dataset.tabPanel;
  const ws = key ? api.dests.workbench.tabs?.wsOf?.(key, api.host.getState(), api.ui.getState()) : null;
  const options: LinkOptions = {
    paneId: pane,
    workspaceId: server ? el.dataset.linkWs : ws,
    server,
    existingKey: server ? el.dataset.existingTab : undefined,
  };
  return { el, raw, parsed, options };
}

export function useWebLinks(api: ShellApi) {
  useEffect(() => {
    const scope = new AbortController();
    const options = { capture: true, signal: scope.signal };
    const desktop = api.platform.kind === "desktop";
    type Link = NonNullable<ReturnType<typeof resolveLink>>;
    const label = (to: LinkTarget) =>
      api.t(
        to === "internal" ? "links.openInside" : api.platform.kind === "web" ? "links.newTab" : "links.openExternal",
      );
    const open = (link: Link, to?: LinkTarget) => openWebLink(api, link.raw, { ...link.options, target: to });
    const menu = (link: Link) => {
      api.overlays.menu(link.el, [
        { icon: "splitR", label: label("internal"), kbd: "⌃↵", run: () => open(link, "internal") },
        { icon: "externalLink", label: label("external"), kbd: "⇧↵", run: () => open(link, "external") },
        {
          icon: "copy",
          label: api.t("sessions.copyUrl"),
          run: () =>
            void copyClientText(link.raw, api.platform).then((ok) =>
              api.overlays.toast(api.t(ok ? "sessions.urlCopied" : "common.copyFailed")),
            ),
        },
      ]);
    };
    document.addEventListener(
      "click",
      (e) => {
        if (e.defaultPrevented || e.button !== 0) return;
        const link = resolveLink(api, e.target);
        if (!link) return;
        // Keep native browser modifiers and the original URL on real anchors.
        if (
          !desktop &&
          (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) &&
          link.el instanceof HTMLAnchorElement &&
          webUrl(link.el.getAttribute("href") ?? "")
        ) {
          e.stopPropagation();
          return;
        }
        if (link.options.server && (!desktop || (!e.altKey && !e.shiftKey))) return;
        e.preventDefault();
        e.stopPropagation();
        open(link, desktop && e.altKey ? "internal" : desktop && e.shiftKey ? "external" : undefined);
      },
      options,
    );
    document.addEventListener(
      "keydown",
      (e) => {
        if (
          e.key !== "Enter" ||
          e.isComposing ||
          e.keyCode === 229 ||
          e.defaultPrevented ||
          e.metaKey ||
          e.altKey ||
          e.ctrlKey === e.shiftKey
        )
          return;
        const link = resolveLink(api, e.target);
        if (!link) return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) open(link, e.shiftKey ? "external" : "internal");
      },
      options,
    );
    document.addEventListener(
      "pointerover",
      (e) => {
        if (e.pointerType === "touch") return;
        const link = resolveLink(api, e.target);
        if (!link) return;
        const data = link.el.dataset;
        const prefs = api.ui.getState().prefs;
        const choice = webTarget(link.parsed, prefs.webLinks, link.options);
        data.tip = choice === "internal" && prefs.openMode === "tab" ? api.t("set.browser.section") : label(choice);
        if (desktop) {
          data.tipAlt = label("internal");
          data.tipShift = label("external");
        }
      },
      options,
    );
    let cancel = () => {};
    let held: HTMLElement | null = null;
    document.addEventListener(
      "contextmenu",
      (e) => {
        const link = resolveLink(api, e.target);
        if (!link || e.defaultPrevented) return;
        cancel();
        e.preventDefault();
        e.stopPropagation();
        if (held !== link.el) menu(link);
        held = null;
      },
      options,
    );
    document.addEventListener(
      "pointerdown",
      (e) => {
        cancel();
        held = null;
        if (!e.isPrimary || e.pointerType === "mouse" || e.button !== 0) return;
        const link = resolveLink(api, e.target);
        if (!link) return;
        const move = (ev: PointerEvent) => {
          if (ev.pointerId === e.pointerId && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) > 10) cancel();
        };
        const stop = watchPress(
          e.pointerId,
          () => cancel(),
          () => cancel(),
        );
        const timer = window.setTimeout(() => {
          cancel();
          if (!link.el.isConnected) return;
          consumePressClick(e.pointerId);
          held = link.el;
          menu(link);
        }, LONG_PRESS_MS);
        cancel = () => {
          clearTimeout(timer);
          stop();
          document.removeEventListener("pointermove", move, true);
          cancel = () => {};
        };
        document.addEventListener("pointermove", move, options);
      },
      options,
    );
    return () => {
      cancel();
      scope.abort();
    };
  }, [api]);
}
