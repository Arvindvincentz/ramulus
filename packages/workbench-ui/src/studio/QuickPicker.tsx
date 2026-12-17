import type { ComputerTarget } from "@ramulus/core";
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Seg } from "../settings/controls.tsx";
import { WizardOptionCard, WizardOptionGroup } from "../ui/Wizard.tsx";
import "./quick-picker.css";

interface QuickPickerProps {
  targets: ComputerTarget[];
  selected: ComputerTarget | null;
  disabled: boolean;
  onSelect: (target: ComputerTarget) => void;
}

export function QuickPicker({ targets, selected, disabled, onSelect }: QuickPickerProps) {
  const t = useT();
  const locale = useLocale();
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const summary = useRef<HTMLButtonElement>(null);
  const nextFocus = useRef<"search" | "summary" | null>(null);
  const [changing, setChanging] = useState(false);
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<ComputerTarget["kind"]>(selected?.kind ?? "window");

  // A refreshed list can contain a different process using a recycled window ID.
  const current =
    selected &&
    targets.find(
      (item) =>
        item.id === selected.id &&
        item.kind === selected.kind &&
        item.pid === selected.pid &&
        item.windowId === selected.windowId &&
        item.displayId === selected.displayId,
    );
  const expanded = !current || changing;
  const windows = targets.filter((target) => target.kind === "window");
  const displays = targets.filter((target) => target.kind === "display");
  const active = windows.length === 0 ? "display" : displays.length === 0 ? "window" : group;
  const rows = active === "window" ? windows : displays;
  const lower = (text: string) => text.toLocaleLowerCase(locale);
  const needle = lower(query.trim());
  const matches = needle
    ? rows.filter((target) =>
        lower([target.appName, target.label, target.detail, target.windowId ?? target.displayId].join(" ")).includes(
          needle,
        ),
      )
    : rows;
  const dimensions = (target: ComputerTarget) => {
    const { width, height } = target.bounds;
    const number = target.windowId ?? target.displayId;
    return [
      number === null ? null : `#${number}`,
      `${Math.round(width).toLocaleString(locale)} × ${Math.round(height).toLocaleString(locale)}`,
    ]
      .filter(Boolean)
      .join(" · ");
  };

  useLayoutEffect(() => {
    if (nextFocus.current === "search" && expanded) search.current?.focus({ preventScroll: true });
    if (nextFocus.current === "summary" && !expanded) summary.current?.focus({ preventScroll: true });
    nextFocus.current = null;
  }, [expanded]);

  function collapse() {
    nextFocus.current = "summary";
    setChanging(false);
    setQuery("");
  }

  // The Workbench also handles Escape in capture phase. Dismiss a local search
  // or cancel a target change first without closing an unrelated overlay.
  useEffect(() => {
    if (disabled || !expanded) return;
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.isComposing ||
        !(event.target instanceof Node) ||
        !root.current?.contains(event.target)
      )
        return;
      if (!query && !current) return;
      event.stopPropagation();
      event.preventDefault();
      if (query) {
        setQuery("");
        search.current?.focus();
      } else {
        nextFocus.current = "summary";
        setChanging(false);
      }
    };
    window.addEventListener("keydown", handleEscape, true);
    return () => window.removeEventListener("keydown", handleEscape, true);
  }, [current, disabled, expanded, query]);

  function choose(item: ComputerTarget) {
    if (disabled) return;
    collapse();
    onSelect(item);
  }
  function browse(event: KeyboardEvent<HTMLDivElement>) {
    if (disabled || event.nativeEvent.isComposing) return;
    const node = event.target;
    if (!(node instanceof HTMLElement)) return;
    const radios = root.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)');
    if (!radios?.length) return;
    const fromSearch = node === search.current;
    const index = node instanceof HTMLButtonElement ? Array.from(radios).indexOf(node) : -1;
    if (!fromSearch && index === -1) return;
    // Browsing must not change the recording scope or turn off a selected
    // camera. Only explicit activation commits the highlighted item.
    let next: number;
    if (event.key === "Enter" && fromSearch && matches.length === 1 && matches[0]) {
      event.preventDefault();
      choose(matches[0]);
      return;
    }
    if (event.key === "ArrowDown" || (!fromSearch && event.key === "ArrowRight")) next = (index + 1) % radios.length;
    else if (event.key === "ArrowUp" || (!fromSearch && event.key === "ArrowLeft"))
      next = fromSearch ? radios.length - 1 : (index + radios.length - 1) % radios.length;
    else if (!fromSearch && event.key === "Home") next = 0;
    else if (!fromSearch && event.key === "End") next = radios.length - 1;
    else return;
    event.stopPropagation();
    event.preventDefault();
    radios[next]?.focus();
  }
  return (
    <div className="vs-quick" ref={root}>
      {current ? (
        <button
          ref={summary}
          type="button"
          className="vs-quick-summary"
          disabled={disabled}
          aria-expanded={expanded}
          title={[current.appName, current.label, dimensions(current)].filter(Boolean).join(" · ")}
          onClick={() => {
            if (expanded) return collapse();
            setGroup(current.kind);
            nextFocus.current = "search";
            setChanging(true);
          }}
        >
          <Icon name={current.kind === "window" ? "frame" : "monitor"} />
          <span>
            <b className="ell">{current.label}</b>
            <small className="ell">{dimensions(current)}</small>
          </span>
          <span>{t(expanded ? "common.cancel" : "studio.quick.change")}</span>
          <Icon name={expanded ? "up" : "down"} cls="sm" />
        </button>
      ) : null}
      {expanded ? (
        <div className="vs-quick-content" onKeyDownCapture={browse}>
          <div className="vs-quick-tools">
            <Seg
              value={active}
              label={t("studio.choose")}
              disabled={disabled}
              options={[
                [
                  "window",
                  <span key="window">
                    <Icon name="frame" cls="sm" />
                    {t("computer.dest.windows")} <span>{windows.length.toLocaleString(locale)}</span>
                  </span>,
                  !windows.length,
                ],
                [
                  "display",
                  <span key="display">
                    <Icon name="monitor" cls="sm" />
                    {t("computer.dest.displays")} <span>{displays.length.toLocaleString(locale)}</span>
                  </span>,
                  !displays.length,
                ],
              ]}
              onChange={(kind) => {
                if (kind !== active) {
                  setGroup(kind);
                  setQuery("");
                }
              }}
            />
            <label className="vs-quick-search">
              <Icon name="search" cls="sm" />
              <input
                type="search"
                ref={search}
                disabled={disabled}
                aria-label={t("studio.quick.search")}
                placeholder={t("studio.quick.search")}
                value={query}
                onChange={(e) => setQuery(e.currentTarget.value)}
              />
            </label>
          </div>
          {matches.length ? (
            <WizardOptionGroup label={t("studio.choose")} cls="vs-quick-grid" layout="grid">
              {matches.map((item) => (
                <WizardOptionCard
                  key={item.id}
                  title={<span title={item.label}>{item.label}</span>}
                  icon={item.kind === "window" ? "frame" : "monitor"}
                  compact
                  selected={item.id === current?.id}
                  description={
                    <span className="ell">
                      {item.appName && item.label !== item.appName ? `${item.appName} · ` : ""}
                      {dimensions(item)}
                    </span>
                  }
                  disabled={disabled}
                  onSelect={() => choose(item)}
                />
              ))}
            </WizardOptionGroup>
          ) : (
            <div role="status" className="vs-quick-empty">
              {t("studio.quick.empty")}
              {query ? (
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={disabled}
                  onClick={() => {
                    setQuery("");
                    search.current?.focus();
                  }}
                >
                  {t("common.clear")}
                </button>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
