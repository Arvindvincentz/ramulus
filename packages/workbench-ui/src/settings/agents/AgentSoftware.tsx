import type { AgentSoftwareStatus } from "@ramulus/core";
import { Fragment, type ReactNode } from "react";
import { useT } from "../../i18n.tsx";
import { softwareBusy } from "./use-agent-software.ts";

export function softwareProvenanceLabel(
  t: ReturnType<typeof useT>,
  source: AgentSoftwareStatus["provenance"] | undefined,
  compact = false,
) {
  if (source?.kind !== "package_manager") return source?.label;
  const scope = source.scope === "local" ? t("agents.store.localPackage") : t("agents.store.globalPackage");
  return compact ? `${source.manager} ${scope}` : `${source.manager} ${scope} (${source.packageName})`;
}

function formatTransferBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

function formatTransferPair(downloadedBytes: number, totalBytes: number): string {
  const GiB = 1024 * 1024 * 1024;
  const MiB = 1024 * 1024;
  const KiB = 1024;
  if (totalBytes >= GiB) {
    return `${(downloadedBytes / GiB).toFixed(2)} / ${(totalBytes / GiB).toFixed(2)} GB`;
  }
  if (totalBytes >= MiB) {
    return `${(downloadedBytes / MiB).toFixed(1)} / ${(totalBytes / MiB).toFixed(1)} MB`;
  }
  if (totalBytes >= KiB) {
    return `${Math.round(downloadedBytes / KiB)} / ${Math.round(totalBytes / KiB)} KB`;
  }
  return `${Math.round(downloadedBytes)} / ${Math.round(totalBytes)} B`;
}

export function formatTransferStats(status: AgentSoftwareStatus): string | null {
  const parts: string[] = [];
  const dl = typeof status.downloadedBytes === "number" && status.downloadedBytes >= 0 ? status.downloadedBytes : null;
  const total = typeof status.totalBytes === "number" && status.totalBytes > 0 ? status.totalBytes : null;
  if (dl !== null && total !== null && dl <= total) {
    parts.push(formatTransferPair(dl, total));
  } else if (dl !== null && dl > 0) {
    parts.push(formatTransferBytes(dl));
  }
  if (typeof status.progress === "number") {
    parts.push(`${Math.max(0, Math.min(100, Math.round(status.progress)))}%`);
  }
  if (typeof status.bytesPerSecond === "number" && status.bytesPerSecond > 0) {
    parts.push(`${formatTransferBytes(status.bytesPerSecond)}/s`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Compact single-line live status readout shown inline under the Agent title while the App Store pill displays progress. */
export function AgentTransferInline({ status }: { status: AgentSoftwareStatus }) {
  const t = useT();
  if (status.phase === "idle") return null;
  const label = status.stepLabel ?? t(`agentSoftware.phase.${status.phase}`);
  const stats = formatTransferStats(status);
  return (
    <span className="ag-row-xfer">
      <span className="ag-row-xfer-label">{label}</span>
      {stats ? (
        <>
          {" · "}
          <span className="ag-row-xfer-stats num">{stats}</span>
        </>
      ) : null}
    </span>
  );
}

function formatVersionTag(version: string): string {
  return /^\d/.test(version) ? `v${version}` : version;
}

export function AgentSoftwareMeta({
  status,
  showSource = true,
  fallback,
}: {
  status: AgentSoftwareStatus;
  showSource?: boolean;
  fallback?: string;
}) {
  const t = useT();
  const parts: { key: string; node: ReactNode }[] = [];
  if (showSource) {
    parts.push({
      key: "source",
      node: softwareProvenanceLabel(t, status.provenance) ?? t(`agentSoftware.source.${status.source}`),
    });
  }
  if (status.installedVersion && status.latestVersion && status.comparison === "behind") {
    parts.push({
      key: "version-upgrade",
      node: (
        <span className="ag-ver-upgrade">
          <span>{formatVersionTag(status.installedVersion)}</span>
          <span className="ag-upd"> → {formatVersionTag(status.latestVersion)}</span>
        </span>
      ),
    });
  } else {
    if (status.installedVersion) {
      parts.push({
        key: "version",
        node: <span className="ag-ver">{formatVersionTag(status.installedVersion)}</span>,
      });
    }
    if (status.latestVersion) {
      parts.push({
        key: "release",
        node:
          status.comparison === "current" ? (
            <span className="ag-ver-current">{t("agentSoftware.release.current")}</span>
          ) : (
            <span className={status.comparison === "behind" ? "ag-upd ag-ver" : "ag-ver"}>
              {t(`agentSoftware.release.${status.comparison}`, { version: status.latestVersion })}
            </span>
          ),
      });
    }
  }
  if (
    status.phase !== "idle" &&
    !softwareBusy(status) &&
    status.phase !== "queued_until_idle" &&
    !(status.phase === "failed" && status.error) &&
    (status.operation !== "check" || status.phase !== "complete")
  ) {
    parts.push({ key: "phase", node: status.stepLabel ?? t(`agentSoftware.phase.${status.phase}`) });
  }
  if (!status.available && status.source !== "external") {
    parts.push({ key: "unavailable", node: t("agentSoftware.unavailable") });
  }
  if (parts.length === 0 && fallback) {
    parts.push({ key: "fallback", node: fallback });
  }
  return (
    <>
      {parts.map((part, idx) => (
        <Fragment key={part.key}>
          {idx > 0 ? " · " : null}
          {part.node}
        </Fragment>
      ))}
    </>
  );
}
