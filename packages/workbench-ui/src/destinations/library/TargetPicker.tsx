import type { ExecutorId } from "@ramulus/core";
import { formatList, formatNumber } from "@ramulus/i18n/runtime";
import { type CSSProperties, type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type T, useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { useOverlays } from "../../ui/overlays.tsx";
import { WizardToggleList } from "../../ui/Wizard.tsx";
import "./target-picker.css";

export interface TargetPickerOption {
  executor: ExecutorId;
  label: string;
  /** A named account can share the parent Agent's icon. */
  logo?: ExecutorId | undefined;
  enabled: boolean;
  /** Prevents assigning an unavailable target. Existing assignments can still be removed. */
  reason?: string | undefined;
  /** Prevents both assignment and removal, e.g. a shared read-only source. */
  fixed?: boolean | undefined;
  hint?: string | undefined;
  problem?: string | undefined;
  pending?: boolean | undefined;
  /** Indirect exposure is independent of the assignment that this switch controls. */
  via?: "shared" | "parent" | undefined;
  path?: string | undefined;
  state?: "inherited" | "override-off" | "override-on" | "shared" | undefined;
}

interface TargetPickerProps {
  label: string;
  options: readonly TargetPickerOption[];
  disabled?: boolean | undefined;
  disabledReason?: string | undefined;
  compact?: boolean | undefined;
  inline?: boolean | undefined;
  resourceRow?: boolean;
  onToggle: (executor: ExecutorId, enabled: boolean) => void;
  onBatch?: ((enabled: boolean) => void) | undefined;
  onInherit?: ((executor: ExecutorId) => void) | undefined;
  onCopyPath?: ((path: string) => void) | undefined;
  onReview?: (() => void) | undefined;
}

function locked(option: TargetPickerOption) {
  return option.fixed || (Boolean(option.reason) && !option.enabled);
}

function viaLabel(option: TargetPickerOption, t: T) {
  if (option.via === "shared" || option.state === "shared") return t("library.delivery.shared");
  if (option.via === "parent") return t("library.delivery.parent");
  return null;
}

function describe(option: TargetPickerOption, t: T) {
  const scope =
    option.state === "inherited"
      ? t("library.scope.inheritedOn")
      : option.state === "override-off"
        ? t("library.scope.overrideOff")
        : option.state === "override-on"
          ? t("library.scope.overrideOn")
          : null;
  return [scope, option.hint, option.reason, option.pending && t("file.saving")].filter(Boolean).join(" · ");
}

function groupOptions(options: readonly TargetPickerOption[]) {
  const groups = new Map<string, TargetPickerOption[]>();
  for (const option of options) {
    const key = option.logo ?? option.executor;
    const group = groups.get(key);
    if (group) group.push(option);
    else groups.set(key, [option]);
  }
  return Array.from(groups);
}

function BatchButton({ options, disabled, onBatch }: TargetPickerProps) {
  const t = useT();
  if (!onBatch) return null;
  const available = options.filter((option) => !option.fixed && !option.reason);
  const remove = available.every((option) => option.enabled);
  const count = remove ? options.filter((option) => option.enabled && !option.fixed).length : available.length;
  const title = remove && count ? t("library.picker.remove", { count }) : t("library.picker.assign", { count });
  return (
    <button
      type="button"
      className="lib-pick-all"
      aria-pressed={remove && count > 0}
      aria-label={title}
      title={title}
      disabled={disabled || count === 0}
      onClick={() => onBatch(!remove)}
    >
      {t(remove && count ? "library.scope.removeAll" : "library.scope.assignAll")}
    </button>
  );
}

function PickerSheet({
  picker,
  family,
  close,
}: {
  picker: TargetPickerProps;
  family?: string | undefined;
  close?: () => void;
}) {
  const { options, disabled, onToggle, onReview, onInherit } = picker;
  const t = useT();
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!picker.inline && document.documentElement.dataset.kbdMode !== "virtual")
      search.current?.focus({ preventScroll: true });
  }, [picker.inline]);
  const needle = query.trim().toLowerCase();
  const candidates = family ? options.filter((option) => (option.logo ?? option.executor) === family) : options;
  const selectedCount = candidates.filter((o) => o.enabled).length;
  const availableCount = candidates.filter((o) => o.enabled || !o.reason).length;
  const shown = candidates.filter((option) => {
    return !needle || option.label.toLowerCase().includes(needle) || option.executor.toLowerCase().includes(needle);
  });
  return (
    <>
      <div className="lib-pick-controls">
        <div className="lib-pick-search">
          <Icon name="search" cls="sm" />
          <input
            ref={search}
            className="input"
            type="search"
            data-escape-clear=""
            aria-label={t("library.picker.search")}
            placeholder={t("library.picker.search")}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
                return;
              }
              // A picker can be opened from another form's installation step.
              if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
            }}
          />
          {query ? (
            <button
              type="button"
              className="ibtn sm lib-pick-clear"
              aria-label={t("right.clearFilter")}
              onClick={() => {
                setQuery("");
                search.current?.focus();
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
        <span className="lib-pick-total" role="status">
          {t("library.picker.count", { enabled: selectedCount, total: availableCount })}
        </span>
        {!family && !needle ? <BatchButton {...picker} /> : null}
      </div>
      <div className="lib-pick-results" style={{ "--lib-options": Math.max(1, candidates.length) } as CSSProperties}>
        {shown.some((o) => viaLabel(o, t)) ? (
          <p className="lib-pick-source-note">{t("library.delivery.otherSource")}</p>
        ) : null}
        {shown.length ? (
          <WizardToggleList cls="lib-pick-list">
            {shown.map((option) => {
              const { executor, label, enabled, problem, pending, state } = option;
              const via = viaLabel(option, t);
              const path = option.path;
              const hint = [describe(option, t), picker.disabledReason].filter(Boolean).join(" · ");
              const reset = t("library.picker.inherit", { agent: label });
              return (
                <div className="wiz-row" key={executor}>
                  <button
                    type="button"
                    className="lib-pick-choice"
                    role="switch"
                    aria-checked={enabled}
                    aria-busy={pending || undefined}
                    disabled={disabled || locked(option)}
                    onClick={() => onToggle(executor, !enabled)}
                  >
                    <span className="lib-pick-mark">
                      <ExecLogo executor={option.logo ?? executor} />
                    </span>
                    <span className="wiz-row-t">
                      <b>{label}</b>
                      {via ? (
                        <span className="lib-pick-via">
                          <Icon name="link" cls="xs" />
                          {via}
                        </span>
                      ) : null}
                      {hint ? <span>{hint}</span> : null}
                      {problem ? <span className="lib-pick-problem">{problem}</span> : null}
                    </span>
                    <span className="switch lib-pick-switch" aria-hidden="true" />
                  </button>
                  {path && picker.onCopyPath ? (
                    <button
                      type="button"
                      className="ibtn"
                      data-tip-file={path}
                      data-tip={t("file.copyPath")}
                      aria-label={`${t("file.copyPath")} · ${label}`}
                      onClick={() => picker.onCopyPath?.(path)}
                    >
                      <Icon name="copyFullPath" cls="sm" />
                    </button>
                  ) : null}
                  {onInherit && !option.fixed && (state === "override-on" || state === "override-off") ? (
                    <button
                      type="button"
                      className="ibtn"
                      title={reset}
                      aria-label={reset}
                      disabled={disabled}
                      onClick={() => onInherit(executor)}
                    >
                      <Icon name="undo" cls="sm" />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </WizardToggleList>
        ) : (
          <p className="dim" role="status">
            {t("library.noMatches")}
          </p>
        )}
      </div>
      {onReview && shown.some((option) => option.problem) ? (
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            close?.();
            onReview();
          }}
        >
          {t("library.delivery.reviewIssues")}
        </button>
      ) : null}
    </>
  );
}

// One tab stop for the entire fan. All targets, including unavailable ones,
// remain discoverable by keyboard with a localized explanation.
function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
  const buttons = [...event.currentTarget.querySelectorAll("button")];
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0) return;
  event.preventDefault();
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? buttons.length - 1
        : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next]?.focus({ preventScroll: true });
}

export function TargetPicker(picker: TargetPickerProps) {
  const { label, options, disabled, compact, onToggle } = picker;
  const overlays = useOverlays();
  const locale = useLocale();
  const t = useT();
  const [mount, setMount] = useState<HTMLDivElement | null>(null);
  const closeSheet = useRef<(() => void) | null>(null);
  const [family, setFamily] = useState<string>();
  useLayoutEffect(() => () => closeSheet.current?.(), []);

  if (picker.inline)
    return (
      <fieldset className="lib-pick-inline" aria-label={label}>
        <PickerSheet picker={picker} />
      </fieldset>
    );

  function open(group?: string) {
    if (closeSheet.current) return;
    setFamily(group);
    // Portal into the shared dialog so the controlled values and handlers
    // continue to reflect optimistic changes, failures and host events.
    closeSheet.current = overlays.dialog(() => <div className="lib-pick-body" ref={setMount} />, {
      title: label,
      cls: "lib-pick-dialog",
      onClose: () => {
        closeSheet.current = null;
      },
    });
  }
  const enabled = options.filter((option) => option.enabled).length;
  const issue = options.find((option) => option.problem);
  // Keep unsupported destinations in the searchable sheet without crowding out usable icons.
  const groups = groupOptions(options).filter(([, group]) => group.some((o) => !o.reason || o.enabled || o.problem));
  const total = options.filter((o) => o.enabled || !o.reason).length;
  const count = t("library.picker.count", { enabled, total });
  const linked = options.find((o) => o.via);
  const summary = [label, count, linked && t("library.delivery.otherSource"), picker.disabledReason, issue?.problem]
    .filter(Boolean)
    .join(" · ");
  return (
    <fieldset className={`lib-picker${compact ? " is-compact" : ""}`} aria-label={label}>
      <div
        className="lib-pick-fan"
        style={{ "--lib-size": groups.length } as CSSProperties}
        role="toolbar"
        aria-label={label}
        onKeyDown={moveFocus}
      >
        {groups.map(([logo, group], index) => {
          const option = group[0];
          if (!option) return null;
          const multiple = group.length > 1;
          const active = group.filter((item) => item.enabled).length;
          const problem = group.find((item) => item.problem)?.problem;
          const via = group.find((o) => o.via);
          const pending = group.some((item) => item.pending);
          const title = multiple
            ? [
                formatList(
                  group.map((item) => item.label),
                  locale,
                ),
                t("library.picker.count", { enabled: active, total: group.length }),
                via && viaLabel(via, t),
                problem,
              ]
                .filter(Boolean)
                .join(" · ")
            : [
                option.label,
                !option.via && t(option.enabled ? "library.target.enabled" : "library.target.disabled"),
                viaLabel(option, t),
                describe(option, t),
                picker.disabledReason,
                problem,
              ]
                .filter(Boolean)
                .join(" · ");
          const blocked = !multiple && (disabled || locked(option));
          return (
            <button
              type="button"
              key={logo}
              className={`lib-pick-chip${problem ? " has-problem" : ""}`}
              style={{ "--lib-index": index } as CSSProperties}
              data-state={multiple ? undefined : option.state}
              data-tip={title}
              data-via={via?.via}
              aria-label={title}
              aria-pressed={active && active < group.length ? "mixed" : !!active}
              aria-haspopup={multiple || problem ? "dialog" : undefined}
              aria-disabled={blocked || undefined}
              aria-busy={pending || undefined}
              tabIndex={index ? -1 : 0}
              onMouseDown={(event) => {
                // A pointer click must not leave the keyboard fan over adjacent controls.
                if (!multiple && !problem) event.preventDefault();
              }}
              onClick={() => {
                if (multiple || problem) open(logo);
                else if (blocked) overlays.toast(picker.disabledReason || option.reason || title, { kind: "info" });
                else onToggle(option.executor, !option.enabled);
              }}
            >
              <ExecLogo executor={logo} />
            </button>
          );
        })}
      </div>
      <button
        type="button"
        className={`lib-pick-summary${issue ? " has-problem" : ""}`}
        aria-label={summary}
        data-tip={summary}
        aria-haspopup="dialog"
        aria-expanded={!!mount}
        onClick={() => open()}
      >
        <span className="lib-pick-icon" aria-hidden="true">
          <Icon name="agent" cls="xs" />
        </span>
        {linked ? <Icon name="link" cls="xs lib-pick-linked" /> : null}
        <span className="num">
          {!enabled && picker.resourceRow && !linked
            ? total
              ? t("library.scope.assigned", { count: 0 })
              : t("library.delivery.unsupported")
            : `${formatNumber(enabled, locale)}/${formatNumber(total, locale)}`}
        </span>
        <Icon name="down" cls="xs" />
      </button>
      <BatchButton {...picker} />
      {mount
        ? createPortal(<PickerSheet picker={picker} family={family} close={() => closeSheet.current?.()} />, mount)
        : null}
    </fieldset>
  );
}
