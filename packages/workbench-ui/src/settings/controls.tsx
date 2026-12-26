import type { HostSourceSummary } from "@ramulus/client";
import { type MouseEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { usePanelVisible } from "../ui/KeepAlivePanels.tsx";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { writeClipboardText } from "../workbench/actions.tsx";

export function useSavedFlash(durationMs = 1500): [string | null, (key: string) => void] {
  const [saved, setSaved] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const mark = useCallback(
    (key: string) => {
      setSaved(key);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setSaved(null), durationMs);
    },
    [durationMs],
  );
  return [saved, mark];
}

export function Seg<V extends string | number>({
  value,
  options,
  onChange,
  label,
  disabled,
  className,
}: {
  value: V;
  options: readonly (readonly [V, ReactNode] | readonly [V, ReactNode, boolean])[];
  onChange: (v: V, event: MouseEvent<HTMLButtonElement>) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}) {
  const panelVisible = usePanelVisible();
  const { trackRef, thumbRef, setItemRef } = useSlidingThumb<HTMLFieldSetElement>(String(value), {
    active: panelVisible,
    measureDeps: options.length,
  });
  return (
    <fieldset ref={trackRef} className={className ? `seg ${className}` : "seg"} aria-label={label} disabled={disabled}>
      <span ref={thumbRef} className="rm-seg-thumb" aria-hidden="true" />
      {options.map((opt) => {
        const [v, l, optDisabled] = opt;
        const key = String(v);
        return (
          <button
            key={key}
            ref={setItemRef(key)}
            type="button"
            disabled={disabled || optDisabled}
            aria-pressed={v === value}
            onClick={(e) => onChange(v, e)}
          >
            {l}
          </button>
        );
      })}
    </fieldset>
  );
}

export function hostSourceLabel(
  source: Pick<HostSourceSummary, "alias" | "name"> | null | undefined,
  fallback: string,
): string {
  return source?.alias || source?.name || fallback;
}

export function HostPicker({
  sources,
  value,
  onChange,
  hideWhenSingle = true,
}: {
  sources: readonly HostSourceSummary[] | undefined;
  value: string;
  onChange: (key: string) => void;
  hideWhenSingle?: boolean;
}) {
  const api = useShell();
  const t = useT();
  if (!sources || sources.length === 0) return null;
  if (hideWhenSingle && sources.length <= 1) return null;
  const active = sources.find((s) => s.key === value) ?? sources[0];
  if (!active) return null;
  const isLocal = Boolean(active.local);
  const isOnline = active.enabled && active.connection === "live";
  const label = hostSourceLabel(active, t("host.localService"));

  return (
    <button
      type="button"
      className="hostpick"
      aria-label={t("host.select")}
      aria-haspopup="menu"
      data-state={isLocal ? "local" : isOnline ? "online" : "down"}
      onClick={(event) =>
        api.overlays.menu(
          event.currentTarget,
          sources.map((src) => ({
            label: hostSourceLabel(src, t("host.localService")),
            sub: src.enabled ? t(`conn.${src.connection}`) : t("host.disconnected"),
            icon: src.local ? "monitor" : "server",
            checked: src.key === active.key,
            run: () => onChange(src.key),
          })),
          { align: "end" },
        )
      }
    >
      <Icon name={isLocal ? "monitor" : "server"} cls="sm" />
      <span className="hp-t">
        <small>Host</small>
        <b>{label}</b>
      </span>
      <i className="hp-dot" aria-hidden="true" />
      <Icon name="down" cls="xs hp-c" />
    </button>
  );
}

export function PageHead({ title, lead, actions }: { title: ReactNode; lead?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="set-page-head">
      <div className="set-page-title">
        <h1 tabIndex={-1}>{title}</h1>
        {lead ? <p className="lead">{lead}</p> : null}
      </div>
      {actions ? <div className="set-page-actions">{actions}</div> : null}
    </div>
  );
}

export function Row({
  title,
  sub,
  extra,
  leading,
  children,
  setting,
  cls,
}: {
  title?: ReactNode;
  sub?: ReactNode;
  extra?: ReactNode;
  leading?: ReactNode;
  children?: ReactNode;
  setting?: string;
  cls?: string;
}) {
  const copy = (
    <div className="rt">
      {title ? <b>{title}</b> : null}
      {sub ? <span className="set-sub">{sub}</span> : null}
      {extra}
    </div>
  );
  return (
    <div className={cls ? `set-row ${cls}` : "set-row"} data-setting={setting} tabIndex={setting ? -1 : undefined}>
      {leading ? (
        <div className="rt-head">
          {leading}
          {copy}
        </div>
      ) : (
        copy
      )}
      {children ? <div className="ctl">{children}</div> : null}
    </div>
  );
}

export function SetSection({
  title,
  tip,
  actions,
  setting,
  children,
}: {
  title: string;
  tip?: string;
  actions?: ReactNode;
  setting?: string;
  children: ReactNode;
}) {
  return (
    <div className="set-section" data-setting={setting} tabIndex={setting ? -1 : undefined}>
      <div className="sec-h">
        <span className="sec-h-title">{title}</span>
        {tip ? (
          <button type="button" className="sec-tip" data-tip={tip} aria-label={tip}>
            <Icon name="info" />
          </button>
        ) : null}
        {actions ? <span className="sec-act">{actions}</span> : null}
      </div>
      {tip ? <p className="sec-tipline">{tip}</p> : null}
      <div className="set-group">{children}</div>
    </div>
  );
}

export function CommandLine({
  command,
  ariaLabel,
  toastText,
}: {
  command: string;
  ariaLabel?: string;
  toastText?: string;
}) {
  const api = useShell();
  const t = useT();
  const code = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const label = ariaLabel ?? t("set.copyCommand");
  const copy = () => {
    void writeClipboardText(command).then((ok) => {
      if (!ok) {
        setCopied(false);
        api.overlays.toast(t("common.copyFailed"), { kind: "err" });
        if (code.current?.textContent === command)
          code.current.ownerDocument.getSelection()?.selectAllChildren(code.current);
        return;
      }
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
      api.overlays.toast(toastText ?? t("set.copied"), { kind: "ok" });
    });
  };
  return (
    <div className="cmd-line">
      <code ref={code}>{command}</code>
      <button
        type="button"
        className={`ibtn sm${copied ? " copied" : ""}`}
        aria-label={label}
        data-tip={copied ? t("set.copied") : label}
        onClick={copy}
      >
        <Icon name={copied ? "check" : "copy"} cls="sm" />
      </button>
    </div>
  );
}
