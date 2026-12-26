import type { HostClient } from "@ramulus/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { copyClientText } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";

type Props = {
  devices: NonNullable<HostClient["nativeDevices"]>;
  id: string;
  visible: boolean;
};

// Logs and filters belong only to this open view. Never cache them with inventory or screen frames.
export function DeviceLogs({ devices, id, visible }: Props) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [text, setText] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    if (!visible || status !== "loading") return;
    const controller = new AbortController();
    const { signal } = controller;
    queueMicrotask(async () => {
      if (signal.aborted) return;
      try {
        const result = await devices.logs(id, signal);
        if (signal.aborted) return;
        setText(result.text.trimEnd());
        setStatus("ready");
      } catch {
        if (!signal.aborted) setStatus("error");
      }
    });
    return () => controller.abort();
  }, [devices, id, visible, status]);

  const needle = query.trim().toLowerCase();
  const lines = useMemo(() => (text ? text.split(/\r?\n/) : []), [text]);
  const matches = useMemo(
    () => (needle ? lines.filter((line) => line.toLowerCase().includes(needle)) : lines),
    [lines, needle],
  );
  const output = useMemo(() => matches.join("\n"), [matches]);
  const copyLabel = t(needle ? "mobileTools.copyMatches" : "mobileTools.copyLogs");
  const refreshLabel = t(status === "error" ? "common.retry" : "right.refresh");
  const clear = () => {
    setQuery("");
    input.current?.focus({ preventScroll: true });
  };
  async function copy() {
    if (!output) return;
    const ok = await copyClientText(output, api.platform);
    api.overlays.toast(t(ok ? "preview.copied" : "common.copyFailed"));
  }

  return (
    <section className="device-journal" aria-label={t("mobileTools.logs")}>
      <div className="device-log-tools">
        <div className="input-wrap device-log-filter">
          <Icon name="search" cls="sm" />
          <input
            ref={input}
            type="search"
            aria-label={t("mobileTools.filterLogs")}
            placeholder={t("mobileTools.filterLogs")}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing || !query) return;
              event.preventDefault();
              event.stopPropagation();
              clear();
            }}
          />
          {needle && (
            <output aria-live="polite">
              {t("term.searchCount", {
                current: matches.length.toLocaleString(locale),
                total: lines.length.toLocaleString(locale),
              })}
            </output>
          )}
          {query && (
            <button type="button" className="ibtn" aria-label={t("common.clear")} onClick={clear}>
              <Icon name="x" />
            </button>
          )}
        </div>
        <button
          type="button"
          className="ibtn"
          aria-label={copyLabel}
          data-tip={copyLabel}
          disabled={!output}
          onClick={() => void copy()}
        >
          <Icon name="copy" />
        </button>
        <button
          type="button"
          className="ibtn"
          aria-label={refreshLabel}
          data-tip={refreshLabel}
          disabled={status === "loading"}
          onClick={() => setStatus("loading")}
        >
          {status === "loading" ? <span className="spin" /> : <Icon name="reload" />}
        </button>
      </div>
      {status === "error" && (
        <div className="device-issue" role="alert">
          {t(text === null ? "mobileTools.failed" : "mobileTools.logsStale")}
        </div>
      )}
      {output ? (
        <pre className="device-logs" aria-busy={status === "loading"}>
          {output}
        </pre>
      ) : status !== "error" || text !== null ? (
        <div className="device-message" role="status">
          {t(text === null ? "right.refreshing" : lines.length ? "term.searchNoMatch" : "mobileTools.noLogs")}
        </div>
      ) : null}
    </section>
  );
}
