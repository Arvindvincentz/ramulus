import { contextBridge, ipcRenderer } from "electron";
import type { CapsuleMaterial } from "../shared/floating-theme.ts";
import { pickerListeners } from "./studio-picker.ts";
import { attachPrompter } from "./studio-prompter.ts";

export function attachStudioPopup() {
  ipcRenderer.on("studio:material", (_, value: CapsuleMaterial & { dark: boolean }) => {
    const root = document.documentElement;
    root.dataset.theme = value.theme;
    root.dataset.solid = String(value.glass === 0);
    root.dataset.appearance = value.dark ? "dark" : "light";
    root.style.setProperty("--glass", String(value.glass / 100));
    for (const name of [
      "surface",
      "raised",
      "inset",
      "text",
      "secondary",
      "border",
      "button",
      "buttonText",
      "accent",
    ] as const) {
      const color = value.custom?.[name];
      const token = `--p-${name === "buttonText" ? "button-text" : name}`;
      if (typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)) root.style.setProperty(token, color);
      else root.style.removeProperty(token);
    }
  });
  window.addEventListener("DOMContentLoaded", () => {
    const main = document.querySelector("main");
    if (!main || pickerListeners(main)) return;
    if (main.classList.contains("notes")) return attachPrompter(main);
    main.addEventListener("click", (e) => {
      const action = (e.target as HTMLElement)?.closest("button")?.dataset.action;
      if (!action) return;
      if (action === "mirror" || action === "shape") {
        const pressed = action === "mirror" ? main.classList.toggle("mirror") : main.classList.toggle("round");
        main.querySelector(`button[data-action=${action}]`)?.setAttribute("aria-pressed", String(pressed));
      } else ipcRenderer.send("studio:popup-action", action);
    });
    const canvas = main.querySelector("canvas");
    if (canvas) {
      main.addEventListener("pointerleave", () => {
        const active = document.activeElement;
        if (active instanceof HTMLButtonElement && !active.matches(":focus-visible")) active.blur();
      });
      const ctx = canvas.getContext("2d");
      const portrait = main.querySelector<HTMLButtonElement>("[data-action=portrait]");
      const warning = main.querySelector("output");
      if (!ctx || !portrait) return;
      const mask = document.createElement("canvas");
      mask.width = mask.height = 160;
      const plane = mask.getContext("2d");
      const pixels = plane?.createImageData(160, 160);
      let cutout = false;
      let valid = false;
      let decoding = false;
      portrait.hidden = true;
      ipcRenderer.on("studio:portrait", (_, enabled: boolean, editable: boolean) => {
        cutout = enabled;
        portrait.hidden = !editable;
        portrait.setAttribute("aria-pressed", String(enabled));
        if (!enabled) {
          valid = false;
          if (warning) warning.hidden = true;
        }
      });
      ipcRenderer.on("studio:mask", (_, alpha: Uint8Array | null) => {
        valid = false;
        if (warning) warning.hidden = !cutout || !!alpha;
        if (!cutout || !pixels || !plane || !alpha || alpha.length !== 160 * 160 || !alpha.some((a) => a > 127)) return;
        // Suppress the low-confidence fringe while keeping feathered edges.
        // ImageData clamps the stretched confidence range to [0, 255].
        for (let i = 0; i < alpha.length; i++) pixels.data[i * 4 + 3] = ((alpha[i] ?? 0) - 55) * (255 / (240 - 55));
        plane.putImageData(pixels, 0, 0);
        valid = true;
      });
      let channel: MessagePort | undefined;
      let generation = 0;
      let direct = false;
      const reset = () => {
        generation++;
        channel?.close();
        channel = undefined;
        direct = valid = false;
        main.classList.remove("cutout");
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      };
      const paint = (bitmap: ImageBitmap) => {
        ctx.globalCompositeOperation = "copy";
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        main.classList.toggle("cutout", cutout && valid);
        if (cutout && valid) {
          ctx.globalCompositeOperation = "destination-in";
          ctx.drawImage(mask, 0, 0, canvas.width, canvas.height);
        }
      };
      ipcRenderer.on("studio:preview-end", reset);
      ipcRenderer.on("studio:preview-port", ({ ports: [port] }) => {
        reset();
        if (!port) return;
        channel = port;
        port.onmessageerror = () => port.postMessage("fallback");
        port.onmessage = ({ data }) => {
          if (!(data instanceof ImageBitmap)) return port.postMessage("fallback");
          try {
            if (port !== channel) return;
            if (data.width !== 360 || data.height !== 360) return port.postMessage("fallback");
            paint(data);
            direct = true;
            port.postMessage("painted");
          } catch {
            port.postMessage("fallback");
          } finally {
            data.close();
          }
        };
      });
      ipcRenderer.on("studio:frame", async (_, frame: ArrayBuffer) => {
        if (decoding) return;
        const current = generation;
        direct = false;
        decoding = true;
        let bitmap: ImageBitmap | undefined;
        try {
          bitmap = await createImageBitmap(new Blob([frame], { type: "image/jpeg" }));
          if (generation === current && !direct) paint(bitmap);
        } catch {
          // Drop a corrupt thumbnail without interrupting the original track.
        } finally {
          bitmap?.close();
          decoding = false;
        }
      });
      return;
    }
    const clock = main.querySelector("span");
    for (const button of main.querySelectorAll("button")) button.disabled = true;
    const mark = main.querySelector("button[data-action=mark]");
    const count = mark?.querySelector("small");
    let ready = false;
    let base = 0,
      since = Date.now(),
      frozen = 0,
      paused = false;
    ipcRenderer.on("studio:state", (_, v) => {
      if (!v) return;
      ready = true;
      paused = v.paused;
      since = v.since;
      base = v.elapsed ?? 0;
      if (paused) frozen = base;
      for (const b of main.querySelectorAll("button")) {
        const a = b.dataset.action;
        b.hidden = (a === "pause" && paused) || (a === "resume" && !paused);
        b.disabled = a === "mark" && paused;
      }
      if (count) {
        count.hidden = !v.count;
        count.textContent = v.count > 99 ? "99+" : String(v.count);
      }
      main.dataset.paused = String(paused);
    });
    setInterval(() => {
      if (!ready) return;
      const s = Math.max(0, Math.floor((paused ? frozen : base + Date.now() - since) / 1000));
      if (clock) {
        const hours = Math.floor(s / 3600);
        const time = [Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, "0")).join(":");
        const text = hours ? `${hours}:${time}` : time;
        if (clock.textContent !== text) clock.textContent = text;
      }
    }, 250);
  });
}
export function attachStudioWorkbench() {
  contextBridge.exposeInMainWorld("ramulusStudio", {
    local: true,
    ...(process.platform === "darwin"
      ? {
          wallpapers: () => ipcRenderer.invoke("studio:wallpapers"),
          wallpaperPreviews: (ids: string[]) => ipcRenderer.invoke("studio:wallpaper-previews", ids),
          wallpaper: (id: string) => ipcRenderer.invoke("studio:wallpaper", id),
        }
      : {}),
    claimCapture: () => ipcRenderer.invoke("studio:claim-capture"),
    prepare: (state: unknown) => ipcRenderer.invoke("studio:prepare", state),
    notesId: (canExclude: boolean) => ipcRenderer.invoke("studio:notes-id", canExclude),
    cancelControls: () => ipcRenderer.invoke("studio:cancel-controls"),
    controlsId: () => ipcRenderer.invoke("studio:controls-id"),
    previewId: () => ipcRenderer.invoke("studio:preview-id"),
    conceal: (reveal?: boolean) => ipcRenderer.invoke("studio:conceal", reveal === true),
    leave: (reveal: boolean) => ipcRenderer.invoke("studio:leave", reveal === true),
    highlight: () => ipcRenderer.invoke("studio:highlight"),
    meter: (v: number) => ipcRenderer.send("studio:meter", v),
    portrait: (enabled: boolean, editable: boolean) => ipcRenderer.send("studio:portrait", enabled, editable),
    directPreview: true,
    previewFrame: (frame: ArrayBuffer, maskOnly = false) => {
      if (frame instanceof ArrayBuffer && frame.byteLength <= 131072)
        ipcRenderer.send("studio:preview", frame, maskOnly === true);
    },
  });
  window.addEventListener("ramulus:studio-notes", (e) => {
    void ipcRenderer.invoke("studio:notes", (e as CustomEvent).detail);
  });
  ipcRenderer.on("studio:preview-port", (event, session) => {
    window.postMessage({ studioPreview: session }, "*", event.ports);
  });
  window.addEventListener("ramulus:studio-camera", (e) => {
    const detail = (e as CustomEvent).detail;
    void ipcRenderer.invoke("studio:camera", detail?.active === true, detail?.session);
  });
  window.addEventListener("ramulus:studio-changed", (e) => {
    const d = (e as CustomEvent).detail;
    const p = d?.project;
    if (!p) return;
    void ipcRenderer.invoke("studio:state", {
      id: p.id,
      status: p.status,
      sessionId: p.sessionId,
      elapsed: p.takes?.reduce((n: number, t: { durationMs: number }) => n + t.durationMs, 0),
      since: p.captureStartedAt,
      displayId: d.capture?.targetId?.startsWith("display:") ? Number(d.capture.targetId.split(":")[1]) : undefined,
      count:
        (p.markers?.length ?? 0) +
        (p.takes?.reduce((n: number, t: { markers: number[] }) => n + t.markers.length, 0) ?? 0),
      camera: d.capture?.camera,
      controlsWindowId: d.capture?.controlsWindowId,
      cameraWindowId: d.capture?.cameraWindowId,
      notesWindowId: d.capture?.notesWindowId,
      window: d.capture?.targetId?.startsWith("window:"),
    });
  });
  for (const [channel, target] of [
    ["studio:pick", "ramulus:studio-pick"],
    ["studio:notes-closed", "ramulus:studio-notes-closed"],
    ["studio:control", "ramulus:studio-control"],
    ["studio:cutout", "ramulus:studio-cutout"],
    ["studio:hide-camera", "ramulus:studio-preview-hide"],
    ["studio:open", "ramulus:studio-open"],
  ] as const) {
    ipcRenderer.on(channel, (_, detail) => window.dispatchEvent(new CustomEvent(target, { detail })));
  }
}
