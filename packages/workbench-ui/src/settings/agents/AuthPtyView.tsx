import "@xterm/xterm/css/xterm.css";
// Palette-matched allowlisted Auth PTY powered by lazy-loaded xterm.js, plus Tier 4 frosted Smart Assist
// floating bar and SSRF-safe Remote Host Loopback Callback Relay input.
import type { AgentAuthClient } from "@ramulus/client";
import type { AuthSessionView } from "@ramulus/core";
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { copyClientText, openExternalUrl, readClientText } from "../../platform-io.ts";
import { useCssZoom, useShell } from "../../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../../shell/environment.ts";
import { useKeyboardValue } from "../../shell/keyboard.ts";
import { resolveTerminalFontStack } from "../../state/typography.ts";
import { formDialog } from "../../ui/form-dialog.tsx";
import { attemptChunkRecovery } from "../../ui/lazy-chunk.tsx";
import { useDelayedPending } from "../../ui/use-delayed-pending.ts";
import { buildTerminalTheme, TERMINAL_FONT_FAMILY } from "../../workbench/model/terminal.ts";
import { TerminalAccessoryBar } from "../../workbench/TerminalAccessoryBar.tsx";

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function readAppearance(): "light" | "dark" {
  return document.documentElement.dataset.appearance === "dark" ? "dark" : "light";
}

export function AuthPtyView({
  authClient,
  session,
  remoteHost,
  commandLabel,
  onSessionUpdate,
}: {
  authClient: AgentAuthClient;
  session: AuthSessionView;
  remoteHost: boolean;
  commandLabel?: string | null | undefined;
  onSessionUpdate: (next: AuthSessionView) => void;
}) {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const kbOpen = useKeyboardValue(env.keyboardAware, useCssZoom(), (kb) => kb.open);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [starting, setStarting] = useState(true);
  const showLoading = useDelayedPending(starting);
  const [ptyError, setPtyError] = useState<string | null>(null);
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const onSessionUpdateRef = useRef(onSessionUpdate);
  onSessionUpdateRef.current = onSessionUpdate;
  const tRef = useRef(t);
  tRef.current = t;

  const pushResizeNow = useCallback(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;
    try {
      fit.fit();
      void authClient.resize(session.id, { cols: term.cols, rows: term.rows }).catch(() => {});
      term.scrollToBottom();
    } catch {
      // ignore resize errors during unmount
    }
  }, [authClient, session.id]);

  useEffect(() => {
    void reconnectSeq;
    const container = hostRef.current;
    if (!container) return;
    const ctrl = new AbortController();
    let disposed = false;
    let cleanupTerm: (() => void) | null = null;
    setPtyError(null);
    setStarting(true);

    void (async () => {
      let XTerm: typeof import("@xterm/xterm").Terminal;
      let XFitAddon: typeof import("@xterm/addon-fit").FitAddon;
      try {
        const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
        XTerm = Terminal;
        XFitAddon = FitAddon;
      } catch (err) {
        if (disposed || ctrl.signal.aborted) return;
        setStarting(false);
        void attemptChunkRecovery(err, "blocking");
        setPtyError(formatUserError(err, tRef.current));
        return;
      }
      if (disposed || ctrl.signal.aborted) return;

      const initPrefs = api.ui.getState().prefs;
      const term = new XTerm({
        cursorBlink: true,
        convertEol: true,
        fontSize: Math.max(12, Math.min(16, initPrefs.terminal.fontSize)),
        lineHeight: initPrefs.terminal.lineHeight,
        fontFamily: resolveTerminalFontStack(initPrefs.typography) || TERMINAL_FONT_FAMILY,
        theme: buildTerminalTheme(readAppearance(), cssVar),
      });
      const fit = new XFitAddon();
      term.loadAddon(fit);
      term.open(container);
      setStarting(false);
      termRef.current = term;
      fitRef.current = fit;
      fit.fit();

      const pushResize = () => {
        try {
          fit.fit();
          void authClient.resize(session.id, { cols: term.cols, rows: term.rows }).catch(() => {});
        } catch {
          // ignore resize errors during unmount
        }
      };
      pushResize();

      const ro = new ResizeObserver(pushResize);
      ro.observe(container);

      const mo = new MutationObserver(() => {
        try {
          term.options.theme = buildTerminalTheme(readAppearance(), cssVar);
        } catch {
          // ignore if disposed
        }
      });
      mo.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-appearance", "data-theme"],
      });

      const onData = term.onData((data) => {
        void authClient.input(session.id, data).catch(() => {});
      });

      cleanupTerm = () => {
        ro.disconnect();
        mo.disconnect();
        onData.dispose();
        if (termRef.current === term) termRef.current = null;
        if (fitRef.current === fit) fitRef.current = null;
        term.dispose();
      };

      try {
        for await (const ev of authClient.events(session.id, ctrl.signal)) {
          if (ctrl.signal.aborted || disposed) break;
          if (ev.type === "auth.pty.data") {
            term.write(ev.data);
          } else if (ev.type === "auth.state") {
            onSessionUpdateRef.current(ev.session);
            if (["succeeded", "failed", "cancelled", "expired"].includes(ev.session.state)) return;
          }
        }
        if (!ctrl.signal.aborted && !disposed) setPtyError(tRef.current("term.disconnected"));
      } catch (err) {
        if (!ctrl.signal.aborted && !disposed) {
          setPtyError(formatUserError(err, tRef.current));
        }
      }
    })();

    return () => {
      disposed = true;
      ctrl.abort();
      cleanupTerm?.();
    };
  }, [api.ui, authClient, reconnectSeq, session.id]);

  // Refit PTY dimensions and scroll active cursor into view whenever the soft keyboard or expanded viewport changes.
  useEffect(() => {
    if (!kbOpen) return;
    const raf = requestAnimationFrame(() => pushResizeNow());
    return () => cancelAnimationFrame(raf);
  }, [kbOpen, pushResizeNow]);

  useEffect(() => {
    const raf = requestAnimationFrame(() => pushResizeNow());
    const timer = setTimeout(() => pushResizeNow(), expanded ? 260 : 220);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [expanded, pushResizeNow]);

  const assist = session.detectedAssist;
  const showRelay = Boolean(assist?.expectsLoopbackCallback || remoteHost);
  const showAccessoryBar = env.input.keyboardMode === "virtual" || env.input.primaryPointer === "coarse" || kbOpen;

  const pasteIntoPty = async () => {
    const text = await readClientText(api.platform);
    if (text) {
      void authClient.input(session.id, text).catch(() => {});
      return;
    }
    formDialog(api.overlays, {
      title: t("term.pastePromptTitle"),
      sub: t("term.pastePromptSub"),
      ok: t("term.pasteSend"),
      fields: [
        {
          id: "text",
          label: t("term.bar.paste"),
          placeholder: t("term.pastePromptPlaceholder"),
          mono: true,
        },
      ],
      submit: async (vals) => {
        const value = vals.text ?? "";
        if (!value) return { field: "text", message: t("term.pastePromptPlaceholder") };
        await authClient.input(session.id, value);
        return null;
      },
    });
  };

  const openUrl = (url: string) => {
    openExternalUrl(url, api.platform);
  };

  const copyCode = async (code: string) => {
    const ok = await copyClientText(code, api.platform);
    if (ok) api.overlays.toast(t("auth.deviceCodeCopied"), { kind: "ok" });
    else api.overlays.toast(code, { kind: "info" });
  };

  return (
    <div
      className="auth-pty-wrap"
      data-expanded={expanded ? "true" : undefined}
      style={{ paddingBottom: "var(--kb-inset, 0px)" }}
    >
      {assist && (assist.url || assist.code) ? (
        <section className="auth-assist-float" aria-label={t("auth.smartAssistUrl")}>
          <span>
            <Icon name="sparkles" cls="xs" /> {t("auth.smartAssistUrl")}
          </span>
          {assist.code ? (
            <button
              type="button"
              className="btn xs"
              onClick={() => {
                if (assist.code) void copyCode(assist.code);
              }}
            >
              <Icon name="copy" cls="xs" />
              {t("auth.smartAssistCopyCode", { code: assist.code })}
            </button>
          ) : null}
          {assist.url ? (
            <button
              type="button"
              className="btn xs primary"
              onClick={() => {
                if (assist.url) openUrl(assist.url);
              }}
            >
              <Icon name="externalLink" cls="xs" />
              {t("auth.smartAssistOpen")}
            </button>
          ) : null}
        </section>
      ) : null}

      <div className="auth-pty-frame">
        <div className="auth-pty-bar">
          <span className="auth-pty-cmd">
            <span className="auth-pty-dot" aria-hidden="true" />
            <Icon name="term" cls="xs" />
            <span className={commandLabel ? "mono" : undefined}>{commandLabel || t("auth.ptyLive")}</span>
          </span>
          <div className="auth-pty-tools">
            <button type="button" className="btn xs ghost" onClick={() => void pasteIntoPty()}>
              <Icon name="copy" cls="xs" />
              <span>{t("auth.ptyPaste")}</span>
            </button>
            <button
              type="button"
              className="btn xs ghost auth-pty-expand-btn"
              aria-pressed={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              <Icon name={expanded ? "focusOff" : "focusOn"} cls="xs" />
              <span>{expanded ? t("auth.ptyRestore") : t("auth.ptyExpand")}</span>
            </button>
          </div>
        </div>
        <div className="auth-pty-body">
          <div ref={hostRef} className="auth-pty-shell" role="application" aria-label={t("auth.ptyHint")} />
          {showLoading ? (
            <div className="auth-pty-status" role="status">
              <span className="spin" aria-hidden="true" />
              {t("auth.starting")}
            </div>
          ) : null}
          {ptyError ? (
            <div className="auth-pty-status" role="alert">
              <p>{ptyError}</p>
              <button type="button" className="btn xs" onClick={() => setReconnectSeq((n) => n + 1)}>
                <Icon name="reload" cls="xs" />
                <span>{t("common.retry")}</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {showAccessoryBar ? (
        <TerminalAccessoryBar
          mode="auth"
          onSend={(data) => void authClient.input(session.id, data).catch(() => {})}
          onPaste={() => void pasteIntoPty()}
          onDismissKeyboard={() => {
            termRef.current?.blur();
            (document.activeElement as HTMLElement | null)?.blur?.();
          }}
          onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
        />
      ) : null}

      {showRelay ? <AuthCallbackRelay key={session.id} authClient={authClient} sessionId={session.id} /> : null}
    </div>
  );
}

export function AuthCallbackRelay({ authClient, sessionId }: { authClient: AgentAuthClient; sessionId: string }) {
  const t = useT();
  const [relayUrl, setRelayUrl] = useState("");
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayNote, setRelayNote] = useState<string | null>(null);
  const [relayErr, setRelayErr] = useState<string | null>(null);
  const submitRelay = async () => {
    const trimmed = relayUrl.trim();
    if (!trimmed || relayBusy) return;
    setRelayBusy(true);
    setRelayErr(null);
    setRelayNote(null);
    try {
      const res = await authClient.callbackRelay(sessionId, trimmed);
      if (res.ok) {
        setRelayNote(t("auth.relaySuccess"));
        setRelayUrl("");
      } else {
        setRelayErr(`${t("auth.incompleteRetry")} (HTTP ${res.status})`);
      }
    } catch (err) {
      setRelayErr(formatUserError(err, t));
    } finally {
      setRelayBusy(false);
    }
  };

  return (
    <form
      className="auth-relay-box"
      onSubmit={(event) => {
        event.preventDefault();
        void submitRelay();
      }}
    >
      <b>{t("auth.relayTitle")}</b>
      <p>{t("auth.relayDesc")}</p>
      <div className="auth-relay-row">
        <input
          className="input mono"
          aria-label={t("auth.relayTitle")}
          autoComplete="off"
          disabled={relayBusy}
          value={relayUrl}
          placeholder={t("auth.relayPlaceholder")}
          onChange={(e) => {
            setRelayUrl(e.target.value);
            setRelayErr(null);
            setRelayNote(null);
          }}
        />
        <button type="submit" className="btn sm primary" disabled={!relayUrl.trim() || relayBusy}>
          {relayBusy ? <span className="spin" aria-hidden="true" /> : null}
          {t("auth.relaySubmit")}
        </button>
      </div>
      {relayNote ? (
        <small className="auth-relay-note" role="status">
          {relayNote}
        </small>
      ) : null}
      {relayErr ? (
        <div className="notice err" role="alert">
          <Icon name="info" cls="sm" />
          <span>{relayErr}</span>
        </div>
      ) : null}
    </form>
  );
}
