import type { RouteKind } from "@ramulus/core";

export type LinkQualityGrade = "excellent" | "good" | "degraded" | "poor";
export type LowBandwidthMode = "auto" | "on" | "off";
export type WeakNetReason =
  "manual" | "high_rtt" | "high_jitter" | "packet_loss" | "save_data" | "slow_cellular" | "relay_metered";

export interface LinkQualitySummary {
  grade: LinkQualityGrade;
  srttMs: number | null;
  jitterMs: number | null;
  /** Rolling transport failure/timeout ratio in [0, 1] over recent requests and probes. */
  lossRate: number;
  /** True when weak-network data-saver protections are engaged. */
  constrained: boolean;
  /** Primary reason weak-network protection is engaged, when constrained. */
  reason?: WeakNetReason | undefined;
  /** Last timestamp (ms epoch) when live Host data or heartbeat was observed. */
  lastSyncedAt: number | null;
  /** Count of stalled Direct reads seamlessly rescued by standby Relay hedging. */
  hedgedFallbacks?: number | undefined;
}

interface NavigatorConnectionHint {
  saveData?: boolean;
  effectiveType?: string;
}

function readNavigatorConnection(): NavigatorConnectionHint | null {
  const nav = globalThis.navigator as (Navigator & { connection?: NavigatorConnectionHint }) | undefined;
  return nav?.connection ?? null;
}

export function computeAdaptiveTimeoutMs(
  baseMs: number,
  quality?: Pick<LinkQualitySummary, "srttMs" | "jitterMs" | "lossRate"> | null,
): number {
  if (!quality || baseMs <= 0) return baseMs;
  const srtt = quality.srttMs ?? 0;
  const jitter = quality.jitterMs ?? 0;
  const loss = quality.lossRate ?? 0;
  if (srtt < 250 && jitter < 75 && loss < 0.15) return baseMs;
  // RFC 6298-inspired RTO boost prevents premature timeout/retry storms on high-RTT/jittery mobile & rail links.
  const rtoFloor = Math.round(srtt * 4 + jitter * 6 + (loss >= 0.15 ? 2_500 : 0));
  return Math.min(60_000, Math.max(baseMs, Math.round(baseMs * 1.25), rtoFloor + 3_000));
}

export function computeDirectHedgeDelayMs(
  directRttMs: number | null | undefined,
  directJitterMs: number | null | undefined,
  relayRttMs: number | null | undefined,
): number {
  const srtt = typeof directRttMs === "number" && Number.isFinite(directRttMs) ? Math.max(10, directRttMs) : 60;
  const jitter =
    typeof directJitterMs === "number" && Number.isFinite(directJitterMs) ? Math.max(0, directJitterMs) : 20;
  const relayFloor = typeof relayRttMs === "number" && Number.isFinite(relayRttMs) ? relayRttMs * 1.5 : 0;
  const raw = Math.max(900, Math.round(srtt * 3 + jitter * 4), Math.round(relayFloor));
  return Math.max(900, Math.min(2_500, raw));
}

export function computeAdaptiveReadLimit(
  routeKind: RouteKind | null | undefined,
  quality?: Pick<LinkQualitySummary, "grade" | "constrained"> | null,
  lowBandwidthMode: LowBandwidthMode = "auto",
): number {
  if (lowBandwidthMode === "on" || quality?.grade === "poor") return 2;
  if (quality?.grade === "degraded") return routeKind === "relay" ? 4 : 3;
  return routeKind === "relay" ? 8 : 4;
}

export interface LinkQualitySnapshotContext {
  loopback?: boolean;
  relayMetered?: boolean;
  lowBandwidthMode?: LowBandwidthMode;
  externalRttMs?: number | null;
  externalJitterMs?: number | null;
}

const OUTCOME_WINDOW_SIZE = 12;

export interface LinkQualityTracker {
  recordRtt(sampleMs: number): void;
  recordOutcome(ok: boolean): void;
  noteSync(at?: number): void;
  noteHedgedFallback(): void;
  resetForRouteChange(): void;
  snapshot(ctx?: LinkQualitySnapshotContext): LinkQualitySummary;
}

export function createLinkQualityTracker(): LinkQualityTracker {
  let srtt: number | null = null;
  let rttVar: number | null = null;
  const outcomes: boolean[] = [];
  let lastSyncedAt: number | null = null;
  let hedgedFallbacks = 0;
  let lastGrade: LinkQualityGrade = "excellent";

  function pushOutcome(ok: boolean) {
    outcomes.push(ok);
    if (outcomes.length > OUTCOME_WINDOW_SIZE) outcomes.shift();
  }

  function currentLossRate(): number {
    if (outcomes.length === 0) return 0;
    let failed = 0;
    for (const ok of outcomes) {
      if (!ok) failed++;
    }
    return Math.round((failed / outcomes.length) * 100) / 100;
  }

  return {
    recordRtt(sampleMs: number) {
      if (!Number.isFinite(sampleMs) || sampleMs < 0) return;
      const clamped = Math.min(30_000, sampleMs);
      if (srtt === null) {
        srtt = clamped;
        // A single RTT cannot establish variation on this route.
        rttVar = null;
      } else {
        const diff = Math.abs(srtt - clamped);
        // Apply the same weight to the first fluctuation as to later ones.
        // A single queued read after a fast handshake can otherwise shrink
        // the admission limit for the entire first burst.
        rttVar = (rttVar ?? 0) * 0.75 + diff * 0.25;
        srtt = srtt * 0.875 + clamped * 0.125;
      }
      pushOutcome(true);
      lastSyncedAt = Date.now();
    },
    recordOutcome(ok: boolean) {
      pushOutcome(ok);
      if (ok) lastSyncedAt = Date.now();
    },
    noteSync(at = Date.now()) {
      lastSyncedAt = at;
    },
    noteHedgedFallback() {
      hedgedFallbacks++;
    },
    resetForRouteChange() {
      srtt = null;
      rttVar = null;
      outcomes.length = 0;
      lastGrade = "excellent";
    },
    snapshot(ctx?: LinkQualitySnapshotContext): LinkQualitySummary {
      const loopback = Boolean(ctx?.loopback);
      const mode: LowBandwidthMode = ctx?.lowBandwidthMode ?? "auto";
      const conn = loopback ? null : readNavigatorConnection();
      const eff = conn?.effectiveType;
      const effPoor = eff === "slow-2g" || eff === "2g";
      const effDegraded = eff === "3g";

      const effectiveSrtt =
        typeof ctx?.externalRttMs === "number" && Number.isFinite(ctx.externalRttMs)
          ? Math.round(ctx.externalRttMs)
          : srtt !== null
            ? Math.round(srtt)
            : null;
      const effectiveJitter =
        typeof ctx?.externalJitterMs === "number" && Number.isFinite(ctx.externalJitterMs)
          ? Math.round(ctx.externalJitterMs)
          : rttVar !== null
            ? Math.round(rttVar)
            : null;
      const lossRate = currentLossRate();
      const rttVal = effectiveSrtt ?? 0;
      const jitterVal = effectiveJitter ?? 0;
      // Real observed end-to-end RTT/jitter/loss outranks conservative Chromium `navigator.connection.effectiveType`
      // hints (e.g. headless Chromium reporting "3g" over a verified 4ms Tailscale/LAN link).
      const provenFastLink = effectiveSrtt !== null && effectiveSrtt < 120 && jitterVal < 50 && lossRate === 0;
      const hintPoor = effPoor && !provenFastLink;
      const hintDegraded = effDegraded && !provenFastLink;

      // Grade with hysteresis to prevent rapid UI jitter around threshold boundaries.
      let grade: LinkQualityGrade;
      const enterPoor = rttVal >= 500 || jitterVal >= 160 || lossRate >= 0.2 || hintPoor;
      const stayPoor = lastGrade === "poor" && (rttVal >= 380 || jitterVal >= 120 || lossRate >= 0.14 || hintPoor);
      const enterDegraded = rttVal >= 250 || jitterVal >= 75 || lossRate >= 0.08 || hintDegraded;
      const stayDegraded =
        (lastGrade === "degraded" || lastGrade === "poor") &&
        (rttVal >= 180 || jitterVal >= 55 || lossRate >= 0.05 || hintDegraded);

      if (enterPoor || stayPoor) {
        grade = "poor";
      } else if (enterDegraded || stayDegraded) {
        grade = "degraded";
      } else if (rttVal >= 90 || jitterVal >= 30 || lossRate > 0) {
        grade = "good";
      } else {
        grade = "excellent";
      }
      lastGrade = grade;

      let constrained = false;
      let reason: WeakNetReason | undefined;
      if (mode === "on") {
        constrained = true;
        reason = "manual";
      } else if (mode === "auto") {
        if (conn?.saveData) {
          constrained = true;
          reason = "save_data";
        } else if (hintPoor || hintDegraded) {
          constrained = true;
          reason = "slow_cellular";
        } else if (grade === "poor" || grade === "degraded") {
          constrained = true;
          reason = lossRate >= 0.15 ? "packet_loss" : jitterVal >= 100 ? "high_jitter" : "high_rtt";
        } else if (ctx?.relayMetered) {
          constrained = true;
          reason = "relay_metered";
        }
      }

      return {
        grade,
        srttMs: effectiveSrtt,
        jitterMs: effectiveJitter,
        lossRate,
        constrained,
        ...(reason ? { reason } : {}),
        lastSyncedAt,
        ...(hedgedFallbacks > 0 ? { hedgedFallbacks } : {}),
      };
    },
  };
}
