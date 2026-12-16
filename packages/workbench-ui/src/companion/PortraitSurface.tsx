import type { CompanionPoseState } from "@ramulus/core";
import type { CSSProperties, RefObject } from "react";
import { useEffect, useRef, useState } from "react";
import type { HeadPose } from "./companion-attention.ts";
import { useOrganicBlink } from "./companion-motion.ts";
import type { PortraitEyes } from "./portrait-depth.ts";
import { portraitModel } from "./portrait-model.ts";

export function PortraitSurface({
  src,
  preset,
  style,
  size,
  cover,
  eyes,
  pose = "idle",
  frame,
}: {
  /** Without a URL, use the preceding, app-authored species head SVG. */
  src?: string;
  preset?: string;
  style?: CSSProperties | undefined;
  size: number;
  cover?: boolean;
  eyes?: PortraitEyes | undefined;
  pose?: CompanionPoseState;
  frame: RefObject<HeadPose>;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [inkSource, setInkSource] = useState<string | null>(null);
  const illustrated = Boolean(eyes && src && inkSource === src);
  const lids = useRef({ closed: 0, smile: false });
  const happy = pose === "wave" || pose === "celebrate";
  const sleeping = pose === "sleeping";
  const blinking = useOrganicBlink(illustrated && !sleeping && !happy);

  useEffect(() => {
    if (!illustrated) return;
    const rig = frame.current;
    const target = blinking || sleeping || happy ? 1 : 0;
    const from = lids.current.closed;
    if (target === from && happy === lids.current.smile) return;
    const start = performance.now();
    const duration = target === 1 ? 70 : 110;
    rig.advanceLids = (now: number) => {
      const t = Math.max(0, Math.min(1, (now - start) / duration));
      const closed = from + (target - from) * t * t * (3 - 2 * t);
      lids.current.closed = closed;
      if (happy || sleeping || closed === 0) lids.current.smile = happy;
      return t < 1;
    };
    rig.invalidate?.();
    return () => {
      delete rig.advanceLids;
    };
  }, [illustrated, blinking, sleeping, happy, frame]);

  useEffect(() => {
    const surface = canvas.current;
    if (!surface) return;
    const rig = frame.current;
    let disposed = false;
    const prepare = async () => {
      const n = Math.min(256, Math.max(96, Math.round(size * Math.max(1.5, window.devicePixelRatio))));
      const model = await portraitModel({
        src,
        preset,
        size: n,
        head: surface.previousElementSibling,
        cover: Boolean(cover),
        eyes,
      });
      if (!model || disposed) return;
      const ctx = surface.getContext("2d");
      if (!ctx) return;
      surface.width = surface.height = n;
      const { illustrated: ink, draw } = model;
      setInkSource(ink && src ? src : null);
      if (ink) surface.dataset.ink = "true";
      const output = ctx.createImageData(n, n);
      draw(output, rig, lids.current.closed, lids.current.smile);
      ctx.putImageData(output, 0, 0);
      rig.draw = (pose) => {
        const [x, y, w, h] = draw(output, pose, lids.current.closed, lids.current.smile);
        if (w && h) ctx.putImageData(output, 0, 0, x, y, w, h);
      };
      surface.dataset.ready = "true";
    };
    // A failed decode or unavailable canvas leaves the original in place.
    void prepare().catch(() => {});
    return () => {
      disposed = true;
      delete rig.draw;
      delete surface.dataset.ink;
      delete surface.dataset.ready;
    };
  }, [cover, eyes, frame, size, src, preset]);

  return (
    <>
      {src !== undefined ? (
        <img className="companion-custom-img" src={src} alt="" draggable={false} style={style} />
      ) : null}
      <canvas
        ref={canvas}
        className={src === undefined ? "companion-layer companion-depth" : "companion-custom-img companion-depth"}
        style={style}
      />
    </>
  );
}
