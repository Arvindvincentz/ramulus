// Dedicated top-level `Computer` Destination (`DestDef`):
// - Act 1: Device Deck (multi-Host remote + local gallery)
// - Act 2: Zero-chrome Immersive Cinema Stage with bounded 3-session warm standby pool (<150ms switching)
// - Full Desktop, Tablet, and Mobile Master-Detail integration + Command Palette commands.
import "./computer-dest.css";
import "../../styles/pages.css";
import type { HostSourceSummary } from "@ramulus/client";
import type { ComputerSession } from "@ramulus/core";
import { useEffect } from "react";
import { ComputerStageView } from "../../computer/ComputerStageView.tsx";

const EMPTY_SOURCES: readonly HostSourceSummary[] = [];
const EMPTY_SESSIONS: readonly ComputerSession[] = [];

import { getComputerClientForHost, getHostSourceForSession } from "../../computer/host-helpers.ts";
import { useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useFormTier, useShell } from "../../shell/context.ts";
import { useUi } from "../../state/ui-store.ts";
import { ComputerDeviceDeck } from "./ComputerDeviceDeck.tsx";
import { ComputerSidebarBody, ComputerSidebarTop } from "./ComputerSidebar.tsx";
import { useComputerDestStore } from "./store.ts";
import { useComputerFleet } from "./use-host-computers.ts";

export function ComputerCrumb() {
  const api = useShell();
  const t = useT();
  const route = useComputerDestStore((s) => s.route);
  const showDeck = useComputerDestStore((s) => s.showDeck);
  const session = useHostTree((s) =>
    route.view === "session" ? (s.computerSessions?.find((x) => x.id === route.sessionId) ?? null) : null,
  );

  if (route.view === "deck") {
    return <b>{t("computer.dest.title")}</b>;
  }

  return (
    <>
      <button
        type="button"
        className="crumb-link"
        onClick={() => {
          api.ui.getState().set((s) => ({
            computerPrefs: { ...s.computerPrefs, immersive: false },
            mobileView: "hub",
          }));
          showDeck();
        }}
      >
        {t("computer.dest.title")}
      </button>
      <span className="crumb-sep">/</span>
      <b className="ell">{session?.target.label ?? t("computer.title")}</b>
    </>
  );
}

export function ComputerTopActions() {
  const api = useShell();
  const t = useT();
  const isMobile = useFormTier() === "mobile";
  const route = useComputerDestStore((s) => s.route);
  const showDeck = useComputerDestStore((s) => s.showDeck);
  const evictSession = useComputerDestStore((s) => s.evictSession);
  const immersive = useUi((s) => s.computerPrefs.immersive);

  if (route.view === "deck") {
    return null;
  }

  const exitToDeck = () => {
    api.ui.getState().set((s) => ({
      computerPrefs: { ...s.computerPrefs, immersive: false },
      mobileView: "hub",
    }));
    showDeck();
  };

  return (
    <>
      {!isMobile ? (
        <button type="button" className="btn xs ghost" onClick={exitToDeck}>
          <Icon name="deck" cls="xs" />
          <span>{t("computer.dest.devices")}</span>
        </button>
      ) : null}
      <button
        type="button"
        className="ibtn sm"
        data-tip={t("sessions.endSession")}
        aria-label={t("sessions.endSession")}
        onClick={() => {
          const sid = route.sessionId;
          const sess = api.host.getState().computerSessions?.find((x) => x.id === sid);
          const owner = getHostSourceForSession(api.host, sess, sid);
          evictSession(sid);
          void getComputerClientForHost(api.host, owner?.key)
            .closeSession(sid)
            .catch(() => {});
          exitToDeck();
        }}
      >
        <Icon name="x" cls="xs" />
      </button>
      <button
        type="button"
        className={`ibtn sm${immersive ? " is-on" : ""}`}
        aria-pressed={immersive}
        data-tip={t(immersive ? "computer.hud.immersiveExit" : "computer.hud.immersiveEnter")}
        aria-label={t(immersive ? "computer.hud.immersiveExit" : "computer.hud.immersiveEnter")}
        onClick={() =>
          api.ui.getState().set((s) => ({
            computerPrefs: { ...s.computerPrefs, immersive: !s.computerPrefs.immersive },
          }))
        }
      >
        <Icon name={immersive ? "fullscreenExit" : "fullscreen"} cls="xs" />
      </button>
    </>
  );
}

export function ComputerSingleStage() {
  const api = useShell();
  const route = useComputerDestStore((s) => s.route);
  const warmSessionIds = useComputerDestStore((s) => s.warmSessionIds);
  const knownSessionIds = useComputerDestStore((s) => s.knownSessionIds);
  const showDeck = useComputerDestStore((s) => s.showDeck);
  const evictSession = useComputerDestStore((s) => s.evictSession);
  const replaceSession = useComputerDestStore((s) => s.replaceSession);
  const markSessionsKnown = useComputerDestStore((s) => s.markSessionsKnown);
  const sessions = useHostTree((s) => s.computerSessions ?? EMPTY_SESSIONS);
  const { hosts, enterHostDesktop } = useComputerFleet({ probe: false });

  // Keep Mobile Master-Detail view & immersive flag aligned with Computer route.
  useEffect(() => {
    const desired = route.view === "session" ? "detail" : "hub";
    const cur = api.ui.getState();
    const clearImmersive = route.view === "deck" && cur.computerPrefs.immersive;
    const syncMobileView = cur.dest === "computer" && cur.mobileView !== desired;
    if (clearImmersive || syncMobileView) {
      api.ui.getState().set((s) => ({
        ...(syncMobileView ? { mobileView: desired } : {}),
        ...(clearImmersive ? { computerPrefs: { ...s.computerPrefs, immersive: false } } : {}),
      }));
    }
  }, [api.ui, route.view]);

  // Mobile back / hardware back returns from an active Computer session -> Device Deck
  useEffect(() => {
    const onBack = (e: Event) => {
      if (useComputerDestStore.getState().route.view === "session") {
        e.preventDefault();
        api.ui.getState().set((s) => ({
          computerPrefs: { ...s.computerPrefs, immersive: false },
          mobileView: "hub",
        }));
        showDeck();
      }
    };
    window.addEventListener("ramulus:computer-back", onBack);
    return () => window.removeEventListener("ramulus:computer-back", onBack);
  }, [api.ui, showDeck]);

  // Evict sessions that have been closed or removed on the Host (knownSessionIds persists in store across destination switches).
  const connection = useHostTree((s) => s.connection);
  const sources = useHostTree((s) => s.hostSources ?? EMPTY_SOURCES);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the Host source subscription triggers reconciliation
  useEffect(() => {
    const live = new Set(sessions.filter((session) => session.state !== "closed").map((session) => session.id));
    const closed = new Set(sessions.filter((session) => session.state === "closed").map((session) => session.id));
    const known = new Set(knownSessionIds);
    for (const id of warmSessionIds) {
      const owner = getHostSourceForSession(api.host, null, id);
      if (closed.has(id) || ((owner?.connection ?? connection) === "live" && known.has(id) && !live.has(id))) {
        evictSession(id);
      }
    }
    const newlyLive = warmSessionIds.filter((id) => live.has(id));
    markSessionsKnown(newlyLive);
  }, [api.host, connection, evictSession, knownSessionIds, markSessionsKnown, sessions, sources, warmSessionIds]);

  const handleSwitchHost = (hostKey: string) => {
    const entry = hosts.find((h) => h.source.key === hostKey);
    if (entry) void enterHostDesktop(entry);
  };

  const mountedIds =
    route.view === "session"
      ? warmSessionIds.includes(route.sessionId)
        ? warmSessionIds
        : [route.sessionId, ...warmSessionIds]
      : warmSessionIds;

  return (
    <div className="comp-dest-stage">
      <div
        className="comp-dest-warm-slot"
        data-active={route.view === "deck" ? "true" : "false"}
        aria-hidden={route.view !== "deck" ? true : undefined}
        inert={route.view !== "deck" ? true : undefined}
      >
        <ComputerDeviceDeck />
      </div>
      {mountedIds.map((sid) => {
        const isVisible = route.view === "session" && route.sessionId === sid;
        return (
          <div
            key={sid}
            className="comp-dest-warm-slot"
            data-active={isVisible ? "true" : "false"}
            aria-hidden={!isVisible ? true : undefined}
            inert={!isVisible ? true : undefined}
          >
            <ComputerStageView
              sessionId={sid}
              surface="destination"
              hidden={!isVisible}
              onSessionReplaced={(next) => replaceSession(sid, next.id)}
              onSwitchHost={handleSwitchHost}
              onBackToDeck={() => {
                api.ui.getState().set((s) => ({
                  computerPrefs: { ...s.computerPrefs, immersive: false },
                  mobileView: "hub",
                }));
                showDeck();
              }}
            />
          </div>
        );
      })}
    </div>
  );
}

export { ComputerSidebarBody, ComputerSidebarTop };
