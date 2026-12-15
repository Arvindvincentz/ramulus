import type { Spec } from "@ramulus/core";
import { useMemo } from "react";
import { useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import type { DestDef, PaletteItem } from "../shell/types.ts";
import { lazyModule, SurfacePending } from "../ui/lazy-chunk.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { useSpecUi } from "./spec/store.ts";

const EMPTY_SPECS: readonly Spec[] = [];

function SpecCrumb() {
  const t = useT();
  const specs = useHostTree((s) => s.specs ?? EMPTY_SPECS);
  const specId = useSpecUi((s) => s.specId);
  const active = specs.find((s) => s.id === specId);
  return (
    <>
      <Icon name="spec" cls="xs" />
      <span>{t("rail.spec")}</span>
      {active ? (
        <>
          <span className="sep">/</span>
          <span className="cur ell">{active.title}</span>
        </>
      ) : null}
    </>
  );
}

function useSpecCommands(): PaletteItem[] {
  const api = useShell();
  const hostStore = useHostStore();
  const overlays = useOverlays();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  return useMemo(
    () => [
      {
        group: "rail.spec",
        label: t("spec.newSpec"),
        icon: "spec",
        run: () => {
          api.go("spec");
          void import("./spec/SpecWizards.tsx").then((m) =>
            m.openNewSpecWizard({
              workspaces,
              hostStore,
              overlays,
              t,
              onCreated: (id, primaryFile) => useSpecUi.getState().selectSpec(id, primaryFile ?? null),
            }),
          );
        },
      },
    ],
    [api, hostStore, overlays, t, workspaces],
  );
}

const specViews = lazyModule(() => import("./SpecViews.tsx"));
const SpecTop = specViews.pick("SpecTop", null);
const SpecBody = specViews.pick("SpecBody", null);
const SpecStage = specViews.pick("SpecStage", <SurfacePending />);
const SpecRight = specViews.pick("SpecRight", null);

export const specDestination: DestDef = {
  id: "spec",
  label: "rail.spec",
  icon: "spec",
  SidebarTop: SpecTop,
  SidebarBody: () => <SpecBody />,
  Single: SpecStage,
  right: {
    tabs: [
      { id: "checks", icon: "checks", title: "spec.tab.checks" },
      { id: "agents", icon: "agent", title: "spec.tab.agents" },
    ],
    Render: ({ tab, visible }) => <SpecRight tab={tab} visible={visible ?? true} />,
  },
  Crumb: SpecCrumb,
  preload: () => {
    void specViews.preload();
  },
  useCommands: useSpecCommands,
};
