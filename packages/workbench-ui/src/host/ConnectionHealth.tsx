import type { HostSourceSummary } from "@ramulus/client";
import { formatNumber } from "@ramulus/i18n/runtime";
import { useEffect, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { rttQuality } from "./use-connection-state.ts";

// The transport owns retry scheduling. Tick only the visible label and
// recompute from the absolute deadline after a frozen WebView resumes.
export function DirectRetryTime({ at }: { at: number }) {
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

export function DirectStatus({
  source,
  disabled,
  retry,
  retrying,
}: {
  source: HostSourceSummary;
  disabled: boolean;
  retrying: boolean;
  retry?: (() => void) | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const { directDiagnostics: diagnostics } = source;
  const state = retrying && source.directState !== "active" ? "checking" : source.directState;
  if (!state || source.mode !== "auto" || source.path !== "relay" || source.allowNatTraversal === false) return null;
  const reason = diagnostics?.reason;
  const active = state === "active";
  const checking = state === "checking";
  const canRetry = retry && !active && !checking && reason !== "host_unsupported" && reason !== "webrtc_unavailable";
  const rescues = diagnostics?.hedgedFallbackCount ?? source.linkQuality?.hedgedFallbacks;
  return (
    <div className="conn-pop-direct" data-direct={state}>
      <div className="conn-direct-info">
        <span className="conn-direct-message" role="status">
          {checking ? <span aria-hidden="true" className="spin" /> : active ? <Icon name="check" cls="xs" /> : null}
          {active && diagnostics?.relayRttMs != null && diagnostics.directRttMs != null ? (
            <>
              {t("host.path.relay")} {formatNumber(Math.round(diagnostics.relayRttMs), locale)}ms
              <Icon name="arrowR" cls="xs" />
              {t("host.path.direct")} {formatNumber(Math.round(diagnostics.directRttMs), locale)}ms
            </>
          ) : active ? (
            t(diagnostics?.transportMode === "dtls-bound" ? "conn.directActiveFast" : "conn.directActive")
          ) : checking ? (
            t("conn.directChecking")
          ) : reason ? (
            t(`conn.directReason.${reason}`)
          ) : (
            t("conn.directRetrying")
          )}
        </span>
        {state === "retrying" && diagnostics?.retryAt ? <DirectRetryTime at={diagnostics.retryAt} /> : null}
        {active && rescues ? <span>{t("conn.netcheck.hedged", { count: rescues })}</span> : null}
      </div>
      {canRetry ? (
        <button type="button" className="btn xs conn-pop-direct-retry" disabled={disabled} onClick={retry}>
          <Icon name="reload" cls="xs" />
          {t("conn.directRetryNow")}
        </button>
      ) : null}
    </div>
  );
}
