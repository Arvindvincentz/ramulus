import {
  agentCursorIdleMs,
  type BrowserCursorEvent,
  type BrowserSession,
  DEFAULT_COMPUTER_SETTINGS,
} from "@ramulus/core";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useHostStore, useVisibleHostTree } from "../../host.tsx";
import { AgentCursorBadge, CursorArrow } from "../../ui/AgentCursor.tsx";

export function BrowserAgentCursor({
  session,
  canvas,
  zoom = 1,
  pan,
}: {
  session: BrowserSession;
  canvas?: RefObject<HTMLCanvasElement | null>;
  zoom?: number;
  pan?: { x: number; y: number };
}) {
  const host = useHostStore();
  const settings = useVisibleHostTree((state) => state.computerSettings?.cursor ?? DEFAULT_COMPUTER_SETTINGS.cursor);
  const connected = useVisibleHostTree((state) => state.connection === "live");
  const [pose, setPose] = useState<(BrowserCursorEvent & { at: number; sequence: number }) | null>(null);
  const [idle, setIdle] = useState(false);
  const sequence = useRef(0);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const idleMs = agentCursorIdleMs(settings.idle);
  const leaseId = session.controller.kind === "agent" ? session.controller.leaseId : null;

  useEffect(() => {
    if (!connected) return;
    return host.subscribeBrowserCursor?.(session.id, (event, age) => {
      setIdle(false);
      setPose({ ...event, at: performance.now() - (age ?? 0), sequence: age === undefined ? ++sequence.current : 0 });
    });
  }, [connected, host, session.id]);

  useEffect(() => {
    if (!pose) return;
    if (!connected || session.loading || session.controller.kind === "human" || session.state === "handoff_waiting") {
      setPose(null);
      return;
    }
    const age = performance.now() - pose.at;
    const fade = setTimeout(() => setIdle(true), Math.max(0, (idleMs ? idleMs * 0.75 : 30_000) - age));
    const clear = idleMs ? setTimeout(() => setPose(null), Math.max(0, idleMs - age)) : undefined;
    return () => {
      clearTimeout(fade);
      clearTimeout(clear);
    };
  }, [pose, idleMs, connected, session.loading, session.controller.kind, session.state]);

  useLayoutEffect(() => {
    const frame = canvas?.current;
    if (!frame) return;
    const measure = () => {
      const scale = Math.min(frame.clientWidth / frame.width, frame.clientHeight / frame.height);
      if (scale > 0 && Number.isFinite(scale)) setSize({ width: frame.width * scale, height: frame.height * scale });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [canvas]);

  if (!pose || !connected || pose.leaseId !== leaseId || session.loading || (canvas && !size)) return null;
  const color = "var(--brand-accent)";
  const offsetX = (pose.nx - 0.5) * (size?.width ?? 0);
  const offsetY = (pose.ny - 0.5) * (size?.height ?? 0);
  return (
    <div
      className={`wbb-agent-cursor${idle ? " is-idle" : ""}${settings.halo ? " has-halo" : ""}`}
      aria-hidden="true"
      data-action={pose.action}
      data-motion={settings.motionStyle}
      style={{
        left: size ? `calc(50% + ${offsetX}px * var(--wbb-zoom, 1) + var(--wbb-pan-x, 0px))` : `${pose.nx * 100}%`,
        top: size ? `calc(50% + ${offsetY}px * var(--wbb-zoom, 1) + var(--wbb-pan-y, 0px))` : `${pose.ny * 100}%`,
      }}
    >
      <CursorArrow color={color} />
      {pose.action === "click" && pose.sequence > 0 && <span key={pose.sequence} className="wbb-agent-click" />}
      <AgentCursorBadge
        mode={settings.badge}
        label={pose.label}
        action={pose.action}
        nx={size ? Number(offsetX * zoom + (pan?.x ?? 0) > 0) : pose.nx}
        ny={size ? Number(offsetY * zoom + (pan?.y ?? 0) > 0) : pose.ny}
        color={color}
      />
    </div>
  );
}
