// Shared pieces for destinations: refined filter, sections, static nav rows, collapsible workspace trees
// and warm sidebar empty states.
import type { MessageKey } from "@ramulus/i18n";
import type { ReactNode } from "react";
import { useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { SidebarFilter, TreeRow } from "../shell/TreeRow.tsx";
import type { TabsDef } from "../shell/types.ts";
import { useUi } from "../state/ui-store.ts";
import type { EmptyScene, EmptyTone } from "../ui/EmptyArt.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";

export function DestFilter({ dest, label }: { dest: string; label: MessageKey }) {
  const api = useShell();
  const t = useT();
  const q = useUi((s) => s.filter[dest] ?? "");
  return (
    <SidebarFilter
      label={t(label)}
      cls="lead"
      value={q}
      onChange={(v) => api.ui.getState().set((s) => ({ filter: { ...s.filter, [dest]: v } }))}
    />
  );
}

export function Section({
  title,
  n,
  action,
  children,
}: {
  title: string;
  n?: number;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="sb-section">
      <div className="sh">
        <span className="t">{title}</span>
        {n !== undefined ? <span className="sh-count num">{n}</span> : null}
        {action}
      </div>
      {children}
    </div>
  );
}

export function StaticRow({
  icon,
  title,
  meta,
  metaMuted = false,
  badge,
  current,
  onOpen,
  disabled,
  tip,
  cls = "",
}: {
  icon: IconName;
  title: string;
  meta?: string;
  metaMuted?: boolean;
  badge?: string;
  current?: boolean;
  onOpen?: () => void;
  disabled?: string;
  tip?: string;
  cls?: string;
}) {
  const rowCls = [cls, disabled ? "dim-row" : ""].filter(Boolean).join(" ");
  const effectiveTip = disabled ?? tip;
  return (
    <TreeRow
      d={0}
      folder
      leaf
      title={title}
      id={
        <span className="sb-ic-badge" aria-hidden="true">
          <Icon name={icon} />
        </span>
      }
      {...(badge ? { signals: <span className="sb-pill-badge">{badge}</span> } : {})}
      {...(meta !== undefined ? { meta, metaCls: metaMuted ? "ws-count is-zero" : "ws-count" } : {})}
      {...(current ? { current } : {})}
      {...(effectiveTip ? { tip: effectiveTip } : {})}
      {...(rowCls ? { cls: rowCls } : {})}
      {...(onOpen ? { onOpen } : {})}
    />
  );
}

export function RightEmpty({
  scene = "files",
  tone,
  title,
  text,
  badge,
}: {
  scene?: EmptyScene;
  tone?: EmptyTone;
  title?: string;
  text?: string;
  badge?: ReactNode;
}) {
  return (
    <EmptyState
      surface="rail"
      scene={scene}
      {...(tone ? { tone } : {})}
      {...(badge ? { badge } : {})}
      {...(title ? { title } : {})}
      {...(text ? { body: text } : {})}
    />
  );
}

export function destinationCrumb(label: MessageKey) {
  // biome-ignore lint/correctness/noComponentHookFactories: module-level destination crumb component factory
  return function DestinationCrumb() {
    const t = useT();
    return <span className="cur">{t(label)}</span>;
  };
}

export function staticDestinationTab(
  key: string,
  title: MessageKey,
  icon: IconName,
  Render: TabsDef["Render"],
): TabsDef {
  return {
    seed: () => [key],
    fill: () => key,
    useInfo() {
      const t = useT();
      return { title: t(title), icon };
    },
    Render,
  };
}

export interface MobileDestPill {
  id: string;
  label: string;
  icon?: IconName;
  count?: number | string | null;
  active?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

/**
 * Mobile destination toolbar rendered on `mobile` tier when the left destination sidebar is hidden.
 * Provides horizontally scrollable section/filter pills (`.mob-dest-pills`) and optional right-side action/filter slot.
 */
export function MobileDestToolbar({
  ariaLabel,
  pills,
  trailing,
  secondary,
}: {
  ariaLabel: string;
  pills: readonly MobileDestPill[];
  trailing?: ReactNode;
  secondary?: ReactNode;
}) {
  const api = useShell();
  return (
    <section className="mob-dest-bar" aria-label={ariaLabel}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        <div className="mob-dest-pills" style={{ flex: 1, minWidth: 0 }}>
          {pills.map((pill) => (
            <button
              key={pill.id}
              type="button"
              className="mob-dest-pill"
              aria-pressed={Boolean(pill.active)}
              disabled={pill.disabled}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                pill.onSelect();
              }}
            >
              {pill.icon ? <Icon name={pill.icon} cls="xs" /> : null}
              <span>{pill.label}</span>
              {pill.count !== undefined && pill.count !== null ? <span className="num dim">{pill.count}</span> : null}
            </button>
          ))}
        </div>
        {trailing ? (
          <div style={{ flex: "none", display: "flex", alignItems: "center", gap: 6 }}>{trailing}</div>
        ) : null}
      </div>
      {secondary}
    </section>
  );
}
