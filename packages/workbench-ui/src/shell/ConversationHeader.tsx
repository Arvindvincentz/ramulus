import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { type PaneNode, selectTab } from "../state/layout.ts";
import { useUi } from "../state/ui-store.ts";
import { locateConversation } from "../state/workbench-view.ts";
import { useFormTier, useShell } from "./context.ts";
import type { TabsDef } from "./types.ts";
import { usePressMenu } from "./use-press-menu.ts";

export function LocateConversation({ location }: { location?: string | undefined }) {
  const api = useShell();
  const tier = useFormTier();
  const t = useT();
  const temporary = useUi((s) => s.workbenchPeek !== null);
  if (!temporary && !location) return null;
  const label = t(temporary ? "wb.view.backThreads" : "wb.view.findWorktree");
  return (
    <button
      className="conversation-locate"
      type="button"
      data-tip={label}
      aria-label={label}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => locateConversation(api.ui, tier === "medium-sheet")}
    >
      <Icon name={temporary ? "back" : "branch"} cls="sm" />
      <span className="ell">{temporary ? label : location}</span>
    </button>
  );
}

/** Only the tab strip changes. Pane bodies, draft editors and tab identity stay mounted. */
export function ConversationHeader({ tabs, pane, tabKey }: { tabs: TabsDef; pane: PaneNode; tabKey: string }) {
  const api = useShell();
  const t = useT();
  const info = tabs.useInfo(tabKey);
  const actions = () => [
    ...(info.menu?.(api, pane.id) ?? []),
    { sep: true as const },
    { icon: "x" as const, label: t("shell.closeTabCurrent"), run: () => api.closeTab(tabKey, pane.id) },
  ];
  const contextMenu = usePressMenu((anchor, point) => api.overlays.menu(anchor, actions(), { point }));
  const open = (anchor: HTMLElement) => {
    const agents = new Map(api.host.getState().agents.map((a) => [a.id, a]));
    api.overlays.menu(
      anchor,
      [
        ...pane.tabs.map((key) => ({
          label: agents.get(key.slice(6))?.title || (key === tabKey ? info.title : t("history.seg.agent")),
          checked: key === tabKey,
          run: () => api.updateGroup((group) => selectTab(group, pane.id, key)),
        })),
        { sep: true },
        ...actions(),
      ],
      { toggle: true },
    );
  };
  return (
    <>
      <button
        type="button"
        className="conversation-heading"
        aria-haspopup="menu"
        data-tip={info.tip || info.title}
        onClick={(e) => open(e.currentTarget)}
        {...contextMenu}
      >
        {info.mark}
        <span className="ell">{info.title}</span>
        <Icon name="chev" cls="xs" />
      </button>
      <LocateConversation location={info.location} />
    </>
  );
}
