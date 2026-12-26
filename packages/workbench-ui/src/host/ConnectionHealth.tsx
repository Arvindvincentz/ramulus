import type { HostSourceSummary, HostStore } from "@ramulus/client";
import { formatNumber } from "@ramulus/i18n/runtime";
import { useEffect, useState } from "react";
import { formatUserError } from "../errors.ts";
import { type T, useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { directDisplayState, directProgress, rttQuality } from "./use-connection-state.ts";

// The transport owns retry scheduling. Tick only the visible label and
// recompute from the absolute deadline after a frozen WebView resumes.
function DirectRetryTime({ at }: { at: number }) {
  const t = useT();
  const locale = useLocale();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(timer);
      if (document.visibilityState === "hidden") return;
      const time = Date.now();
      setNow(time);
      if (time < at) timer = setTimeout(update, Math.min(1000, at - time));
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [at]);
  const remaining = Math.ceil((at - now) / 1000);
  if (remaining <= 0) return null;
  const time = `${formatNumber(Math.floor(remaining / 60), locale)}:${formatNumber(remaining % 60, locale, { minimumIntegerDigits: 2 })}`;
  return (
    <span className="conn-retry-time" role="timer">
      {t("conn.autoRetryIn", { time })}
    </span>
  );
}

export function ConnectionMetrics({ source }: { source: HostSourceSummary }) {
  const t = useT();
  const locale = useLocale();
  const { linkQuality: quality, rttMs } = source;
  const jitter = quality?.jitterMs;
  if (rttMs == null || !Number.isFinite(rttMs)) return null;
  return (
    <dl className="conn-metrics">
      <div>
        <dt>{t("host.detail.latency")}</dt>
        <dd className="host-chip-rtt" data-quality={rttQuality(rttMs)}>
          {formatNumber(Math.round(rttMs), locale)}ms
        </dd>
      </div>
      {quality ? (
        <div>
          <dt>{t("conn.netcheck.jitter")}</dt>
          <dd>{jitter != null ? `±${formatNumber(jitter, locale)}ms` : "—"}</dd>
        </div>
      ) : null}
      {quality ? (
        <div>
          <dt>{t("conn.requestFailures")}</dt>
          <dd>
            {jitter != null || quality.lossRate > 0
              ? formatNumber(quality.lossRate, locale, { style: "percent" })
              : "—"}
          </dd>
        </div>
      ) : null}
    </dl>
  );
}

const directIcons = { active: "check", idle: "pause", unavailable: "info", retrying: "clock" } as const;

function directResult(t: T, source: HostSourceSummary) {
  const { reason, stage } = source.directDiagnostics ?? {};
  if (reason === "timeout" && stage && stage !== "recovering") return t(`conn.directTimeout.${stage}`);
  if (reason) return t(`conn.directReason.${reason}`);
  return t(source.directState === "unavailable" ? "host.direct.unavailable" : "conn.directRetrying");
}

function ActiveDirect({ source }: { source: HostSourceSummary }) {
  const t = useT();
  const locale = useLocale();
  const { relayRttMs, directRttMs, transportMode } = source.directDiagnostics ?? {};
  if (relayRttMs == null || directRttMs == null)
    return t(transportMode === "dtls-bound" ? "conn.directActiveFast" : "conn.directActive");
  return (
    <span className="conn-direct-comparison">
      <span>
        {t("host.path.relay")} {formatNumber(Math.round(relayRttMs), locale)}ms
      </span>
      <Icon name="arrowR" cls="xs" />
      <span>
        {t("host.path.direct")} {formatNumber(Math.round(directRttMs), locale)}ms
      </span>
    </span>
  );
}

export function DirectStatus({
  source,
  disabled,
  directory,
}: {
  source: HostSourceSummary;
  disabled: boolean;
  directory: HostStore["directory"];
}) {
  const t = useT();
  const { directDiagnostics: diagnostics } = source;
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<{ attempt: number | undefined; message: string } | null>(null);
  const current = directDisplayState(source);
  if (!current) return null;
  const state = retrying && current !== "active" ? "checking" : current;
  const reason = diagnostics?.reason;
  const active = state === "active";
  const [title, step] = state === "checking" ? directProgress(t, source) : [];
  const canRetry =
    directory?.retryDirect &&
    !active &&
    state !== "checking" &&
    (state !== "unavailable" || reason) &&
    reason !== "host_unsupported" &&
    reason !== "webrtc_unavailable";
  const rescues = diagnostics?.hedgedFallbackCount ?? source.linkQuality?.hedgedFallbacks;
  // Keep an optimistic retry local to this Host until its transport publishes.
  const retry = async () => {
    if (!canRetry || disabled) return;
    setError(null);
    setRetrying(true);
    try {
      await directory.retryDirect?.(source.key);
    } catch (err) {
      setError({ attempt: diagnostics?.attemptCount, message: formatUserError(err, t) });
    } finally {
      setRetrying(false);
    }
  };
  return (
    <div className="conn-pop-direct" data-direct={state}>
      <span className="conn-direct-icon" aria-hidden="true">
        {state === "checking" ? <span className="spin" /> : <Icon name={directIcons[state]} cls="sm" />}
      </span>
      <div className="conn-direct-info">
        <span role="status" className="conn-direct-message">
          {active ? (
            <ActiveDirect source={source} />
          ) : state === "idle" && !reason ? (
            t("conn.directIdle")
          ) : (
            (title ?? directResult(t, source))
          )}
          {step ? <span className="conn-direct-step">{step}</span> : null}
        </span>
        {state === "idle" && reason ? <span>{t("conn.directIdle")}</span> : null}
        {state === "retrying" && diagnostics?.retryAt ? <DirectRetryTime at={diagnostics.retryAt} /> : null}
        {active && rescues ? <span>{t("conn.netcheck.hedged", { count: rescues })}</span> : null}
      </div>
      {canRetry ? (
        <button type="button" className="btn xs conn-pop-direct-retry" disabled={disabled} onClick={() => void retry()}>
          <Icon name="reload" cls="xs" />
          {t("conn.directRetryNow")}
        </button>
      ) : null}
      {canRetry && error && error.attempt === diagnostics?.attemptCount ? (
        <span className="conn-pop-err" role="alert">
          {error.message}
        </span>
      ) : null}
    </div>
  );
}
