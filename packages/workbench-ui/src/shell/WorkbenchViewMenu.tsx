import { useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { Prefs, WorkbenchView } from "../state/ui-store.ts";
import { chooseWorkbenchView } from "../state/workbench-view.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { useFormTier, useShell } from "./context.ts";

/** The heading names the current list. Only the frequently used status filter needs a full row. */
export function WorkbenchViewMenu({
  view,
  groupMode,
}: {
  view: WorkbenchView;
  groupMode?: Prefs["sbGroupMode"] | undefined;
}) {
  const api = useShell();
  const tier = useFormTier();
  const t = useT();
  const [open, setOpen] = useState(false);
  const label = t(`wb.view.${view}`);
  return (
    <button
      type="button"
      className="wb-view-menu"
      data-view={view}
      aria-label={`${t("wb.view")} · ${label}`}
      aria-expanded={open}
      aria-haspopup="menu"
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        setOpen(true);
        const items: MenuItem[] = (["threads", "worktrees"] as const).map((choice) => ({
          label: [t(`wb.view.${choice}`), t(choice === "threads" ? "wb.view.simple" : "wb.view.advanced")].join(" · "),
          sub: t(choice === "threads" ? "wb.view.threadHint" : "wb.view.treeHint"),
          icon: choice === "threads" ? "annotate" : "branch",
          checked: choice === view,
          run: () => chooseWorkbenchView(api.ui, choice, tier === "mobile"),
        }));
        if (groupMode) {
          items.push({ sep: true });
          for (const mode of ["project", "host"] as const) {
            items.push({
              label: t(`sb.groupMode.${mode}`),
              icon: mode === "project" ? "tree" : "server",
              checked: groupMode === mode,
              run: () => api.ui.getState().set((s) => ({ prefs: { ...s.prefs, sbGroupMode: mode } })),
            });
          }
        }
        api.overlays.menu(event.currentTarget, items, { toggle: true, align: "start", onClose: () => setOpen(false) });
      }}
    >
      <Icon name={view === "threads" ? "annotate" : "branch"} cls="sm" />
      <span className="ell">{label}</span>
      <Icon name="down" cls="xs" />
    </button>
  );
}
