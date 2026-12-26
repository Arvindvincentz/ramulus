import type { HostClient } from "@ramulus/client";
import type { NativeDevice, NativeDeviceAction } from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { DeviceLogs } from "./DeviceLogs.tsx";
import { type DeviceTransition, DeviceViewport } from "./DeviceViewport.tsx";
import { returnToPane } from "./device-motion.ts";
import { frameDelay } from "./device-viewport.ts";
import { sendVisualContextToAgent } from "./visual-context.ts";

type Props = {
  devices: NonNullable<HostClient["nativeDevices"]>;
  device: NativeDevice;
  visible: boolean;
  paneId: string;
  workspace: string | null;
  capture: number;
  heading?: ReactNode;
  menu?: MenuItem[];
  warning?: ReactNode;
  busy: boolean;
  perform: (action: NativeDeviceAction) => Promise<void>;
};

function dataUrl(frame: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(frame);
  });
}

export function DeviceMenu({ items, busy }: { items: MenuItem[]; busy: boolean }) {
  const api = useShell();
  const t = useT();
  return (
    <button
      type="button"
      className="ibtn device-more"
      disabled={busy}
      aria-label={t("common.more")}
      data-tip={t("common.more")}
      aria-haspopup="menu"
      onClick={(e) => api.overlays.menu(e.currentTarget, items, { align: "end", toggle: true, focus: e.detail === 0 })}
    >
      <Icon name="more" />
    </button>
  );
}

export function DeviceScreen({
  devices,
  device,
  paneId,
  visible,
  workspace,
  capture,
  busy,
  perform,
  heading,
  menu = [],
  warning,
}: Props) {
  const t = useT();
  const api = useShell();
  const [logs, setLogs] = useState(false);
  const [paused, setPaused] = useState(false);
  const [frame, setFrame] = useState<{ url: string; blob: Blob } | null>(null);
  const [error, setError] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [revision, reload] = useState(0);
  const image = useRef<HTMLImageElement>(null);
  const android = device.kind === "android";
  const interactive = android || device.simulatorInput === "axe";
  const [fresh, setFresh] = useState(false);
  const active = visible && !logs && !paused && !busy && !sharing && !error;
  const canInput = interactive && active && fresh && !!frame;
  const navigation = [
    ["back", "left", android ? "back" : "edgeBack"],
    ["home", "home", "home"],
    ["recent", "suites", android ? "recent" : "switcher"],
  ] as const;
  const id = device.id;
  const displayed = useRef<Blob | undefined>(undefined);
  // A late image load from a suspended read cannot authorize input on resume.
  const validated = useRef<Blob | undefined>(undefined);
  const lastCapture = useRef(capture);
  const lastRevision = useRef(revision);
  useEffect(() => {
    if (!active) {
      validated.current = undefined;
      setFresh(false);
    }
  }, [active]);
  useEffect(() => {
    if (!visible || logs || paused || busy || sharing) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let previous = displayed.current;
    let unchanged = 0;
    let remaining = capture !== lastCapture.current || revision !== lastRevision.current ? 2 : 0;
    lastRevision.current = revision;
    let retrying = false;
    async function read() {
      const start = performance.now();
      try {
        const blob = await devices.screen(id, signal, previous);
        if (signal.aborted) return;
        if (previous !== blob) {
          validated.current = blob;
          setFrame({ url: URL.createObjectURL(blob), blob });
          unchanged = 0;
        } else {
          unchanged++;
          // A 204 confirms the displayed pixels. Give an app one more sample
          // to begin animating after input before re-enabling the old frame.
          if (remaining < 2 && previous === displayed.current) {
            validated.current = blob;
            setFresh(true);
          }
        }
        previous = blob;
        lastCapture.current = capture;
        const delay = frameDelay(performance.now() - start, unchanged, remaining > 0);
        remaining = Math.max(0, remaining - 1);
        timer = setTimeout(() => void read(), delay);
        retrying = false;
        if (!signal.aborted) setError(false);
      } catch {
        if (signal.aborted) return;
        if (retrying) {
          setError(true);
          return;
        }
        // Retry only the read. Never interact with the stale frame or replay a gesture.
        validated.current = undefined;
        setFresh(false);
        retrying = true;
        previous = undefined;
        timer = setTimeout(() => void read(), 750);
      }
    }
    // A mount can be discarded before the first microtask (e.g. Strict Mode).
    queueMicrotask(() => {
      if (!signal.aborted) void read();
    });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id, devices, visible, logs, paused, busy, sharing, revision, capture]);
  useEffect(
    () => () => {
      if (frame) URL.revokeObjectURL(frame.url);
    },
    [frame],
  );
  async function share() {
    if (!frame || !workspace || !image.current) return;
    leave();
    setSharing(true);
    try {
      const target = android ? `adb -s ${device.detail}` : `xcrun simctl ${device.id.slice(4)}`;
      await sendVisualContextToAgent(
        api,
        {
          kind: "device",
          title: t("mobileTools.draft", { target }),
          imageWidth: image.current.naturalWidth,
          imageHeight: image.current.naturalHeight,
          imageDataUrl: await dataUrl(frame.blob),
        },
        { workspaceId: workspace, paneId },
      );
    } catch {
      api.overlays.toast(t("mobileTools.failed"));
    } finally {
      setSharing(false);
    }
  }
  const root = useRef<HTMLElement>(null);
  const enterButton = useRef<HTMLButtonElement>(null);
  const transition = useRef<DeviceTransition>(null);
  const [immersive, setImmersive] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const leave = useCallback(() => {
    if (immersive) transition.current?.prepare();
    setZoomOpen(false);
    setImmersive(false);
  }, [immersive]);
  useLayoutEffect(() => {
    const shell = root.current;
    if (!immersive) {
      if (shell?.hasAttribute("popover")) {
        queueMicrotask(() => enterButton.current?.focus({ preventScroll: true }));
        return returnToPane(shell, () => transition.current?.resize());
      }
      transition.current?.resize();
      return;
    }
    if (!visible || !shell) {
      leave();
      return;
    }
    // Promote the existing subtree above clipped panes without restarting the
    // capture loop or transferring focus to another app.
    try {
      if (!shell.hasAttribute("popover")) {
        shell.setAttribute("popover", "manual");
        shell.showPopover();
      }
    } catch {
      shell.removeAttribute("popover");
      leave();
      api.overlays.toast(t("fullscreen.failed"));
      return;
    }
    transition.current?.resize();
    shell.focus({ preventScroll: true });
    function key(event: KeyboardEvent) {
      if (!shell) return;
      if (event.key === "Escape" && !shell.querySelector(".device-zoom:not([inert])")) {
        event.preventDefault();
        event.stopPropagation();
        leave();
      } else if (event.key === "Tab") {
        const items = Array.from(shell.querySelectorAll<HTMLElement>("button:enabled, input:enabled")).filter(
          (el) => !el.closest("[inert]") && el.getClientRects().length,
        );
        const first = items[0],
          last = items.at(-1);
        if (
          document.activeElement === shell ||
          !shell.contains(document.activeElement) ||
          document.activeElement === (event.shiftKey ? first : last)
        ) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    }
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
    };
  }, [immersive, visible, api, t, leave]);
  const exit = (
    <button
      type="button"
      className="ibtn device-exit"
      aria-label={t("computer.hud.immersiveExit")}
      data-tip={t("computer.hud.immersiveExit")}
      onClick={leave}
    >
      <Icon name="fullscreenExit" />
    </button>
  );
  const pauseLabel = t(paused ? "mobileTools.resume" : "mobileTools.pause");
  function toggleLogs() {
    setZoomOpen(false);
    setError(false);
    setFresh(false);
    // The viewport stays mounted. Resume conditionally from the decoded frame.
    validated.current = undefined;
    setLogs(!logs);
  }
  return (
    <section
      className="device-live"
      ref={root}
      data-immersive={immersive}
      {...(immersive ? { role: "dialog", "aria-modal": true } : {})}
      aria-label={device.name}
      tabIndex={-1}
    >
      <div className="device-toolbar">
        {heading}
        {logs && (
          <button
            type="button"
            className="ibtn device-log-toggle"
            aria-label={t("mobileTools.screen")}
            data-tip={t("mobileTools.screen")}
            disabled={busy}
            onClick={toggleLogs}
          >
            <Icon name="phone" />
            <span>{t("mobileTools.screen")}</span>
          </button>
        )}
        <DeviceMenu
          items={logs ? menu : [{ label: t("mobileTools.logs"), icon: "term", run: toggleLogs }, ...menu]}
          busy={busy}
        />
        {!logs && (
          <button
            type="button"
            className="ibtn device-enter"
            ref={enterButton}
            aria-label={t("computer.hud.immersiveEnter")}
            data-tip={t("computer.hud.immersiveEnter")}
            onClick={() => {
              transition.current?.prepare();
              setZoomOpen(false);
              setImmersive(true);
            }}
          >
            <Icon name="fullscreen" />
          </button>
        )}
      </div>
      {warning}
      {error ? (
        <div className="device-message" role="alert">
          {t("mobileTools.failed")}
          <button
            type="button"
            className="btn"
            onClick={() => {
              setError(false);
              setPaused(false);
              reload((n) => n + 1);
            }}
          >
            {t("common.retry")}
          </button>
          {immersive && exit}
        </div>
      ) : logs ? (
        <DeviceLogs devices={devices} id={id} visible={visible && !busy && !sharing} />
      ) : null}
      {(!error || logs) && (
        <div className="device-surface" hidden={logs}>
          <DeviceViewport
            ref={transition}
            {...{ device, image, canInput, perform, zoomOpen }}
            panOnly={paused || !interactive}
            busy={busy || (!!frame && active && !fresh)}
            toggleZoom={setZoomOpen}
            url={frame?.url}
            onReady={() => {
              displayed.current = frame?.blob;
              setFresh(active && !!frame && validated.current === frame.blob);
            }}
            onError={() => {
              displayed.current = undefined;
              validated.current = undefined;
              setFrame(null);
              setFresh(false);
              if (!logs) setError(true);
            }}
            navigation={
              interactive ? (
                <div className="device-navigation">
                  {navigation.map(([key, icon, label]) => (
                    <button
                      type="button"
                      key={key}
                      className="ibtn"
                      data-tip={t(`mobileTools.${label}`)}
                      aria-label={t(`mobileTools.${label}`)}
                      disabled={!canInput}
                      onClick={() => void perform({ kind: "key", key, id })}
                    >
                      <Icon name={icon} />
                    </button>
                  ))}
                </div>
              ) : null
            }
            actions={
              <>
                <button
                  type="button"
                  className="ibtn device-playback"
                  aria-label={pauseLabel}
                  data-tip={pauseLabel}
                  data-paused={paused}
                  disabled={!frame || busy}
                  onClick={() => setPaused((p) => !p)}
                >
                  <Icon name={paused ? "play" : "pause"} />
                </button>
                {workspace && (
                  <button
                    type="button"
                    className="ibtn device-share"
                    aria-label={t("mobileTools.agent")}
                    data-tip={t("mobileTools.agent")}
                    disabled={!frame || sharing || busy}
                    onClick={() => void share()}
                  >
                    {sharing ? <span className="spin" /> : <Icon name="camera" />}
                  </button>
                )}
                {immersive && exit}
              </>
            }
          />
        </div>
      )}
      {!logs && !interactive && (
        <div className="device-input-note">
          {device.simulatorInput ? (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                leave();
                api.openSettings("nativeCli", "nativeCli.axe");
              }}
            >
              <Icon name="sliders" cls="sm" />
              {device.simulatorInput === "setup" ? t("mobileTools.enableInput") : t("mobileTools.checkInput")}
            </button>
          ) : (
            <span>{t("mobileTools.viewOnly")}</span>
          )}
        </div>
      )}
    </section>
  );
}
