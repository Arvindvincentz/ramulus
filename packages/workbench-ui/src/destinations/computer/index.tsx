// Dedicated top-level `Computer` Destination (`DestDef`) — lazy shell keeping Computer Stage/Canvas/HUD/CSS out of initial boot.
import type { ComputerSession } from "@ramulus/core";
import { useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { useShell } from "../../shell/context.ts";
import type { DestDef, PaletteItem } from "../../shell/types.ts";
import { lazyModule, SurfacePending } from "../../ui/lazy-chunk.tsx";
import { useComputerDestStore } from "./store.ts";

const EMPTY_SESSIONS: readonly ComputerSession[] = [];

const computerViews = lazyModule(() => import("./ComputerDestViews.tsx"));
const ComputerSidebarTop = computerViews.pick("ComputerSidebarTop", null);
const ComputerSidebarBody = computerViews.pick("ComputerSidebarBody", null);
const ComputerSingleStage = computerViews.pick("ComputerSingleStage", <SurfacePending />);
const ComputerCrumb = computerViews.pick("ComputerCrumb", null);
const ComputerTopActions = computerViews.pick("ComputerTopActions", null);

function useComputerCommands(): PaletteItem[] {
  const api = useShell();
  const t = useT();
  const sessions = useHostTree((s) => s.computerSessions ?? EMPTY_SESSIONS);
  const openSession = useComputerDestStore((s) => s.openSession);
  const showDeck = useComputerDestStore((s) => s.showDeck);
  const active = sessions.filter((s) => s.state !== "closed");
  return [
    {
      group: "rail.computer",
      label: t("computer.dest.devices"),
      icon: "deck",
      run: () => {
        api.ui.getState().set((s) => ({
          computerPrefs: { ...s.computerPrefs, immersive: false },
          mobileView: "hub",
        }));
        showDeck();
        api.go("computer");
      },
    },
    {
      group: "rail.computer",
      label: t("computer.dest.pairDevice"),
      icon: "server",
      run: () => void import("../../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api)),
    },
    ...active.slice(0, 6).map(
      (sess): PaletteItem => ({
        group: "rail.computer",
        label: `${t("rail.computer")} · ${sess.target.label}`,
        sub: t(`computer.state.${sess.state}`),
        icon: "monitor",
        run: () => {
          openSession(sess.id);
          api.go("computer");
          api.ui.getState().set(() => ({ mobileView: "detail" }));
        },
      }),
    ),
  ];
}

export const computerDestination: DestDef = {
  id: "computer",
  label: "rail.computer",
  railLabel: "rail.computer.short",
  icon: "monitor",
  SidebarTop: ComputerSidebarTop,
  SidebarBody: ComputerSidebarBody,
  Single: ComputerSingleStage,
  Crumb: ComputerCrumb,
  TopActions: ComputerTopActions,
  useCommands: useComputerCommands,
  preload: () => {
    void computerViews.preload();
  },
};
