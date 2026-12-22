// Shared guided wizard & visual-choice primitives (DESIGN.md · Interaction surfaces and guided flows).
import type { KeyboardEvent, ReactNode } from "react";
import { useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";

export interface WizardStepDef {
  id: string;
  label: string;
}

/**
 * Clickable progress rail for multi-step guided flows.
 * Steps at or before `highest` (defaults to `current`) can be revisited directly.
 */
export function WizardRail({
  steps,
  current,
  highest = current,
  onSelect,
  disabled,
  label,
}: {
  steps: readonly WizardStepDef[];
  current: number;
  highest?: number | undefined;
  onSelect?: ((index: number) => void) | undefined;
  disabled?: boolean | undefined;
  label?: string | undefined;
}) {
  const t = useT();
  return (
    <ol className="wiz-rail" aria-label={label ?? t("wizard.steps")}>
      {steps.map((step, index) => {
        const reached = index <= Math.max(current, highest);
        const active = index === current;
        const canJump = !!onSelect && !disabled && reached && !active;
        return (
          <li key={step.id} data-reached={reached || undefined} data-active={active || undefined}>
            <button
              type="button"
              disabled={!canJump}
              aria-current={active ? "step" : undefined}
              onClick={() => canJump && onSelect?.(index)}
            >
              <span>{step.label}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** Clear focal question + concise one-line subtitle for the active wizard step. */
export function WizardHead({
  title,
  sub,
  badge,
}: {
  title: string;
  sub?: ReactNode | undefined;
  badge?: ReactNode | undefined;
}) {
  return (
    <div className="wiz-h">
      <div className="wiz-h-row">
        <h4>{title}</h4>
        {badge ? <span className="wiz-head-badge">{badge}</span> : null}
      </div>
      {sub ? <p>{sub}</p> : null}
    </div>
  );
}

/** Animated step body wrapper; key on `stepKey` so step changes glide gently. */
export function WizardStep({
  stepKey,
  children,
  cls,
}: {
  stepKey: string | number;
  children: ReactNode;
  cls?: string | undefined;
}) {
  return (
    <div key={stepKey} className={`wiz-body${cls ? ` ${cls}` : ""}`}>
      {children}
    </div>
  );
}

/** Accessible single- or multi-choice card container with arrow-key navigation for radio groups. */
export function WizardOptionGroup({
  mode = "radio",
  layout = "stack",
  label,
  cls,
  children,
}: {
  mode?: "radio" | "check";
  layout?: "stack" | "grid";
  label?: string | undefined;
  cls?: string | undefined;
  children: ReactNode;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (mode !== "radio") return;
    if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"].includes(event.key)) return;
    const cards = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')];
    if (cards.length < 2) return;
    const idx = cards.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    event.preventDefault();
    const delta = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
    const next = cards[(idx + delta + cards.length) % cards.length];
    next?.focus();
    next?.click();
  };
  const className = `wiz-opts${layout === "grid" ? " grid" : ""}${cls ? ` ${cls}` : ""}`;
  if (mode === "radio") {
    return (
      <div className={className} role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
        {children}
      </div>
    );
  }
  return (
    <fieldset className={className} aria-label={label}>
      {children}
    </fieldset>
  );
}

/** Tactile visual option card for choosing concrete objects, modes or scopes. */
export function WizardOptionCard({
  mode = "radio",
  selected,
  onSelect,
  icon,
  leading,
  title,
  description,
  badge,
  meta,
  disabled,
  compact,
}: {
  mode?: "radio" | "check";
  selected: boolean;
  onSelect: () => void;
  icon?: IconName | undefined;
  leading?: ReactNode | undefined;
  title: ReactNode;
  description?: ReactNode | undefined;
  badge?: ReactNode | undefined;
  meta?: ReactNode | undefined;
  disabled?: boolean | undefined;
  compact?: boolean | undefined;
}) {
  const inner = (
    <>
      {leading ? (
        <span className="wiz-opt-lead" aria-hidden="true">
          {leading}
        </span>
      ) : icon ? (
        <span className="wiz-opt-ic" aria-hidden="true">
          <Icon name={icon} cls="sm" />
        </span>
      ) : null}
      <span className="wiz-opt-t">
        <b>
          <span className="ell">{title}</span>
          {badge ? <span className="wiz-badge">{badge}</span> : null}
        </b>
        {description ? <span className="wiz-opt-desc">{description}</span> : null}
      </span>
      {meta ? <span className="wiz-opt-meta">{meta}</span> : null}
      {mode === "radio" ? (
        <span className="wiz-radio" aria-hidden="true" />
      ) : (
        <span className="wiz-check" aria-hidden="true">
          {selected ? <Icon name="check" cls="xs" /> : null}
        </span>
      )}
    </>
  );
  if (mode === "check") {
    return (
      // biome-ignore lint/a11y/useSemanticElements: visual multi-select choice card with icon badge and metadata
      <button
        type="button"
        role="checkbox"
        aria-checked={selected}
        disabled={disabled}
        className={`wiz-opt${compact ? " compact" : ""}`}
        onClick={onSelect}
      >
        {inner}
      </button>
    );
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: visual single-select choice card with roving arrow-key navigation
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      className={`wiz-opt${compact ? " compact" : ""}`}
      onClick={onSelect}
    >
      {inner}
    </button>
  );
}

/** Bordered group container for toggle switches (replaces raw stacked checkboxes). */
export function WizardToggleList({ children, cls }: { children: ReactNode; cls?: string | undefined }) {
  return <div className={`wiz-rows${cls ? ` ${cls}` : ""}`}>{children}</div>;
}

/** Single switch row inside `WizardToggleList`. */
export function WizardToggleRow({
  icon,
  leading,
  title,
  description,
  badge,
  checked,
  disabled,
  onChange,
}: {
  icon?: IconName | undefined;
  leading?: ReactNode | undefined;
  title: ReactNode;
  description?: ReactNode | undefined;
  badge?: ReactNode | undefined;
  checked: boolean;
  disabled?: boolean | undefined;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className={`wiz-row${disabled ? " is-disabled" : ""}`}>
      {leading || icon ? (
        <span className="wiz-row-ic" aria-hidden="true">
          {leading ?? <Icon name={icon as IconName} cls="sm" />}
        </span>
      ) : null}
      <div className="wiz-row-t">
        <b>
          <span>{title}</span>
          {badge ? <span className="wiz-badge">{badge}</span> : null}
        </b>
        {description ? <span>{description}</span> : null}
      </div>
      <button
        type="button"
        role="switch"
        className="switch"
        aria-checked={checked}
        aria-label={typeof title === "string" ? title : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
      />
    </div>
  );
}

/** Soft grouped card for secondary controls inside a wizard step (e.g. Execution settings). */
export function WizardSection({
  title,
  aside,
  children,
  cls,
}: {
  title?: ReactNode | undefined;
  aside?: ReactNode | undefined;
  children: ReactNode;
  cls?: string | undefined;
}) {
  return (
    <div className={`wiz-sec${cls ? ` ${cls}` : ""}`}>
      {title || aside ? (
        <div className="wiz-sec-h">
          {title ? <span className="wiz-sec-t">{title}</span> : <span />}
          {aside ? <span className="wiz-sec-a">{aside}</span> : null}
        </div>
      ) : null}
      {children}
    </div>
  );
}

export interface WizardFactItem {
  label: ReactNode;
  value: ReactNode;
  mono?: boolean | undefined;
}

/** Clean key-value review card used in pairing, invitation and confirmation steps. */
export function WizardFacts({ items, cls }: { items: readonly WizardFactItem[]; cls?: string | undefined }) {
  return (
    <dl className={`wiz-facts${cls ? ` ${cls}` : ""}`}>
      {items.map((item, i) => (
        <div key={typeof item.label === "string" ? item.label : i}>
          <dt>{item.label}</dt>
          <dd className={item.mono ? "mono" : undefined}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Calm, inviting completion state with a brand-tinted icon halo and direct next-step actions. */
export function WizardDone({
  icon = "check",
  title,
  sub,
  detail,
  actions,
  cls,
}: {
  icon?: IconName | null | undefined;
  title: string;
  sub?: ReactNode | undefined;
  detail?: ReactNode | undefined;
  actions?: ReactNode | undefined;
  cls?: string | undefined;
}) {
  return (
    <div className={`wiz-done${cls ? ` ${cls}` : ""}`}>
      {icon ? (
        <div className="wiz-done-halo" aria-hidden="true">
          <span className="wiz-done-badge">
            <Icon name={icon} />
          </span>
        </div>
      ) : null}
      <h4>{title}</h4>
      {sub ? <p className="wiz-done-sub">{sub}</p> : null}
      {detail ? <div className="wiz-done-detail">{detail}</div> : null}
      {actions ? <div className="wiz-done-acts">{actions}</div> : null}
    </div>
  );
}

/** Standardized wizard footer aligned cleanly to `.dlg.wiz` edges. */
export function WizardFooter({
  left,
  stepLabel,
  backLabel,
  onBack,
  backDisabled,
  cancelLabel,
  onCancel,
  cancelDisabled,
  primaryLabel,
  primaryType = "submit",
  primaryArrow,
  primaryBusy,
  primaryDisabled,
  onPrimary,
}: {
  left?: ReactNode | undefined;
  stepLabel?: ReactNode | undefined;
  backLabel?: string | undefined;
  onBack?: (() => void) | undefined;
  backDisabled?: boolean | undefined;
  cancelLabel?: string | undefined;
  onCancel?: (() => void) | undefined;
  cancelDisabled?: boolean | undefined;
  primaryLabel?: string | undefined;
  primaryType?: "submit" | "button" | undefined;
  primaryArrow?: boolean | undefined;
  primaryBusy?: boolean | undefined;
  primaryDisabled?: boolean | undefined;
  onPrimary?: (() => void) | undefined;
}) {
  const t = useT();
  return (
    <div className="dlg-f wiz-f">
      {onBack ? (
        <button type="button" className="btn ghost" disabled={backDisabled} onClick={onBack}>
          <Icon name="left" cls="sm" />
          {backLabel ?? t("wizard.back")}
        </button>
      ) : null}
      {left}
      <span className="sp" />
      {stepLabel ? <span className="wiz-count">{stepLabel}</span> : null}
      {onCancel ? (
        <button type="button" className="btn ghost" disabled={cancelDisabled} onClick={onCancel}>
          {cancelLabel ?? t("common.cancel")}
        </button>
      ) : null}
      {primaryLabel ? (
        <button
          type={primaryType}
          className="btn primary"
          disabled={primaryDisabled || primaryBusy}
          aria-busy={primaryBusy || undefined}
          onClick={primaryType === "button" ? onPrimary : undefined}
        >
          {primaryBusy ? <span className="spin" aria-hidden="true" /> : null}
          {primaryLabel}
          {primaryArrow && !primaryBusy ? <Icon name="arrowR" cls="xs" /> : null}
        </button>
      ) : null}
    </div>
  );
}
