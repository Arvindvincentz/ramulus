// In-chat Composio Connect Link authorization card for both Companion Talk and Workbench Agent threads.
// Detects `https://connect.composio.dev/link/...` URLs inside assistant text and renders a tactile
// Ramulus authorization card with 1-click browser open, phone link copy, and "Done · Continue".
import "../styles/connectors.css";
import { useContext, useEffect, useMemo, useState } from "react";
import { useOptionalHostStore } from "../host.tsx";
import { useOptionalT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { copyClientText, openExternalUrl } from "../platform-io.ts";
import { ShellContext } from "../shell/context.ts";
import { ServiceBrandIcon } from "./ServiceBrandIcon.tsx";

export interface ExtractedComposioLink {
  url: string;
  appLabel: string | null;
  brandSlug: string | null;
}

const APP_PATTERNS: ReadonlyArray<{ re: RegExp; label: string; slug: string }> = [
  { re: /\bgmail\b/i, label: "Gmail", slug: "gmail" },
  {
    re: /\bgoogle\s*calendar\b|\bgooglecalendar\b|\bgcal\b|\u65e5\u5386/i,
    label: "Google Calendar",
    slug: "google-calendar",
  },
  {
    re: /\bgoogle\s*drive\b|\bgoogledrive\b|\bgdrive\b|\u4e91\u7aef\u786c\u76d8/i,
    label: "Google Drive",
    slug: "google-drive",
  },
  { re: /\bgoogle\s*docs\b|\bgoogledocs\b/i, label: "Google Docs", slug: "google-docs" },
  { re: /\bgoogle\s*sheets\b|\bgooglesheets\b/i, label: "Google Sheets", slug: "google-sheets" },
  { re: /\bslack\b/i, label: "Slack", slug: "slack" },
  { re: /\bgithub\b/i, label: "GitHub", slug: "github" },
  { re: /\bnotion\b/i, label: "Notion", slug: "notion" },
  { re: /\blinear\b/i, label: "Linear", slug: "linear" },
  { re: /\bjira\b/i, label: "Jira", slug: "jira" },
  { re: /\bfigma\b/i, label: "Figma", slug: "figma" },
  { re: /\boutlook\b|\bmicrosoft\s*365\b/i, label: "Outlook", slug: "outlook" },
  { re: /\bdiscord\b/i, label: "Discord", slug: "discord" },
  { re: /\basana\b/i, label: "Asana", slug: "asana" },
  { re: /\bhubspot\b/i, label: "HubSpot", slug: "hubspot" },
  { re: /\btwitter\b|\bx\.com\b/i, label: "X (Twitter)", slug: "twitter" },
];

const COMPOSIO_LINK_RE =
  /https:\/\/(?:connect\.composio\.dev\/(?:link|oauth|auth)\/[^\s<>)"'`]+|backend\.composio\.dev\/api\/[^\s<>)"'`]*connect[^\s<>)"'`]*)/gi;

export function extractComposioConnectLinks(text: string): ExtractedComposioLink[] {
  if (!text || !text.includes("composio.dev")) return [];
  const results: ExtractedComposioLink[] = [];
  const seen = new Set<string>();
  const re = new RegExp(COMPOSIO_LINK_RE.source, "gi");
  for (const match of text.matchAll(re)) {
    const raw = match[0];
    if (!raw) continue;
    const url = raw.replace(/[.,;!?)\]]+$/, "");
    if (seen.has(url)) continue;
    seen.add(url);

    const idx = match.index ?? 0;
    const lineStart = text.lastIndexOf("\n", idx) + 1;
    const nextNl = text.indexOf("\n", idx + raw.length);
    const lineEnd = nextNl === -1 ? text.length : nextNl;
    const sameLine = text.slice(lineStart, lineEnd);
    const fallbackWindow = text.slice(Math.max(0, idx - 100), Math.min(text.length, idx + raw.length + 60));

    const matchNearest = (scope: string, anchorOffset: number) => {
      let best: { dist: number; label: string; slug: string } | null = null;
      for (const pat of APP_PATTERNS) {
        const flags = pat.re.flags.includes("g") ? pat.re.flags : `${pat.re.flags}g`;
        for (const m of scope.matchAll(new RegExp(pat.re.source, flags))) {
          const mIdx = m.index ?? 0;
          const dist = Math.abs(mIdx - anchorOffset);
          if (!best || dist < best.dist) {
            best = { dist, label: pat.label, slug: pat.slug };
          }
        }
      }
      return best;
    };

    const chosen =
      matchNearest(sameLine, idx - lineStart) ?? matchNearest(fallbackWindow, idx - Math.max(0, idx - 100));
    results.push({
      url,
      appLabel: chosen?.label ?? null,
      brandSlug: chosen?.slug ?? null,
    });
  }
  return results;
}

export function ComposioConnectCards({
  text,
  onContinue,
}: {
  text: string;
  onContinue?: ((prompt: string) => void) | undefined;
}) {
  const t = useOptionalT();
  const api = useContext(ShellContext);
  const host = useOptionalHostStore();
  const links = useMemo(() => extractComposioConnectLinks(text), [text]);
  const [openedUrls, setOpenedUrls] = useState<Set<string>>(() => new Set());
  const [verifiedUrls, setVerifiedUrls] = useState<Set<string>>(() => new Set());
  const [doneUrls, setDoneUrls] = useState<Set<string>>(() => new Set());
  const [checkingUrl, setCheckingUrl] = useState<string | null>(null);

  // Auto-detect completed authorization when the user returns to the app window
  useEffect(() => {
    if (openedUrls.size === 0 || !host?.client.libraryComposioAppRefresh) return;
    const pendingItems = links.filter(
      (item) => openedUrls.has(item.url) && !verifiedUrls.has(item.url) && !doneUrls.has(item.url),
    );
    if (pendingItems.length === 0) return;

    let active = true;
    let inFlight = false;
    const checkPending = () => {
      if (inFlight) return;
      inFlight = true;
      const slugs = pendingItems
        .map((item) => item.brandSlug?.replaceAll("-", ""))
        .filter((s): s is string => Boolean(s));
      void host.client
        .libraryComposioAppRefresh?.(slugs.length > 0 ? { toolkits: slugs } : {})
        .then((next) => {
          if (!active) return;
          const newlyVerified: ExtractedComposioLink[] = [];
          for (const item of pendingItems) {
            const slug = item.brandSlug?.replaceAll("-", "");
            if (!slug) continue;
            const match = next.toolkits.find((tk) => tk.slug === slug);
            if (match?.status === "connected") newlyVerified.push(item);
          }
          if (newlyVerified.length > 0) {
            setVerifiedUrls((prev) => {
              const updated = new Set(prev);
              for (const item of newlyVerified) updated.add(item.url);
              return updated;
            });
            const label = newlyVerified
              .map((x) => x.appLabel)
              .filter(Boolean)
              .join(", ");
            if (label && t) {
              api?.overlays.toast(t("library.connectors.appConnectedToast", { app: label }), { kind: "ok" });
            }
          }
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    };

    window.addEventListener("focus", checkPending);
    return () => {
      active = false;
      window.removeEventListener("focus", checkPending);
    };
  }, [api?.overlays, doneUrls, host?.client, links, openedUrls, t, verifiedUrls]);

  if (links.length === 0 || !t || !api) return null;

  const markOpened = (url: string) => {
    setOpenedUrls((prev) => {
      const next = new Set(prev);
      next.add(url);
      return next;
    });
  };

  const handleDoneContinue = async (item: ExtractedComposioLink) => {
    const alreadyVerified = verifiedUrls.has(item.url);
    if (!alreadyVerified && host?.client.libraryComposioAppRefresh) {
      setCheckingUrl(item.url);
      try {
        await host.client.libraryComposioAppRefresh(
          item.brandSlug ? { toolkits: [item.brandSlug.replaceAll("-", "")] } : {},
        );
      } catch {
        // non-fatal — still let user continue
      } finally {
        setCheckingUrl(null);
      }
    }
    setDoneUrls((prev) => {
      const next = new Set(prev);
      next.add(item.url);
      return next;
    });
    if (onContinue) {
      onContinue(
        item.appLabel
          ? t("library.connectors.chatContinuePromptApp", { app: item.appLabel })
          : t("library.connectors.chatContinuePrompt"),
      );
    } else {
      api.overlays.toast(t("library.connectors.chatAuthorizedToast"), { kind: "ok" });
    }
  };

  return (
    <div className="chat-conn-cards" data-composio-connect-cards="true">
      {links.map((item) => {
        const opened = openedUrls.has(item.url);
        const verified = verifiedUrls.has(item.url);
        const done = doneUrls.has(item.url);
        const checking = checkingUrl === item.url;
        return (
          <div key={item.url} className={`chat-conn-card${done || verified ? " is-done" : ""}`}>
            <div className="chat-conn-card-main">
              <ServiceBrandIcon name={item.brandSlug ?? "composio"} size={36} />
              <div className="chat-conn-card-copy">
                <strong>
                  {item.appLabel
                    ? t("library.connectors.chatAuthTitleApp", { app: item.appLabel })
                    : t("library.connectors.chatAuthTitle")}
                </strong>
                <span>
                  {done
                    ? t("library.connectors.chatAuthDone")
                    : verified
                      ? t("library.connectors.chatAuthVerified")
                      : opened
                        ? t("library.connectors.chatAuthOpened")
                        : t("library.connectors.chatAuthSub")}
                </span>
              </div>
            </div>
            <div className="chat-conn-card-acts">
              {!verified ? (
                <>
                  <button
                    type="button"
                    className={`btn xs${done ? "" : " primary"}`}
                    onClick={() => {
                      markOpened(item.url);
                      openExternalUrl(item.url, api.platform);
                    }}
                  >
                    <Icon name="externalLink" cls="xs" />
                    <span>{t("library.connectors.chatOpenAuth")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn xs ghost"
                    onClick={async () => {
                      await copyClientText(item.url, api.platform);
                      api.overlays.toast(t("library.connectors.linkCopied"), { kind: "ok" });
                    }}
                  >
                    <Icon name="copy" cls="xs" />
                    <span>{t("library.connectors.copyLink")}</span>
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className={`btn xs${(opened || verified) && !done ? " primary" : ""}`}
                disabled={checking}
                onClick={() => void handleDoneContinue(item)}
              >
                {checking ? <span className="spin" /> : <Icon name="check" cls="xs" />}
                <span>
                  {verified ? t("library.connectors.chatContinueNow") : t("library.connectors.chatDoneContinue")}
                </span>
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
