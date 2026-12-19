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
        const pressed = action === "mirror" ? !main.classList.toggle("normal") : main.classList.toggle("round");
        main.querySelector(`button[data-action=${action}]`)?.setAttribute("aria-pressed", String(pressed));
      } else ipcRenderer.send("studio:popup-action", action);
    });
    const img = main.querySelector("img");
    if (img) {
      main.addEventListener("pointerleave", () => {
        const active = document.activeElement;
        if (active instanceof HTMLButtonElement && !active.matches(":focus-visible")) active.blur();
      });
      ipcRenderer.on("studio:frame", (_, url: string) => {
        img.src = url;
      });
      return;
    }
    const clock = main.querySelector("span");
    const mark = main.querySelector("button[data-action=mark]");
    const count = mark?.querySelector("small");
    let base = 0,
      since = Date.now(),
      frozen = 0,
      paused = false;
    ipcRenderer.on("studio:state", (_, v) => {
      if (!v) return;
      paused = v.paused;
      since = v.since;
      base = v.elapsed ?? 0;
      if (paused) frozen = base;
      for (const b of main.querySelectorAll("button")) {
        const a = b.dataset.action;
        b.hidden = (a === "pause" && paused) || (a === "resume" && !paused);
        if (a === "mark") b.disabled = paused;
      }
      if (count) {
        count.hidden = !v.count;
        count.textContent = v.count > 99 ? "99+" : String(v.count);
      }
      main.dataset.paused = String(paused);
    });
    setInterval(() => {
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
    claimCapture: () => ipcRenderer.invoke("studio:claim-capture"),
    prepare: (state: unknown) => ipcRenderer.invoke("studio:prepare", state),
    notesId: (canExclude: boolean) => ipcRenderer.invoke("studio:notes-id", canExclude),
    previewId: () => ipcRenderer.invoke("studio:preview-id"),
    conceal: () => ipcRenderer.invoke("studio:conceal"),
    leave: (reveal: boolean) => ipcRenderer.invoke("studio:leave", reveal === true),
    highlight: () => ipcRenderer.invoke("studio:highlight"),
    meter: (v: number) => ipcRenderer.send("studio:meter", v),
    previewFrame: (url: string) => {
      if (typeof url === "string" && url.length < 260000) ipcRenderer.send("studio:preview", url);
    },
  });
  window.addEventListener("ramulus:studio-notes", (e) => {
    void ipcRenderer.invoke("studio:notes", (e as CustomEvent).detail);
  });
  window.addEventListener("ramulus:studio-camera", (e) => {
    void ipcRenderer.invoke("studio:camera", (e as CustomEvent).detail?.active === true);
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
      cameraWindowId: d.capture?.cameraWindowId,
      notesWindowId: d.capture?.notesWindowId,
      window: d.capture?.targetId?.startsWith("window:"),
    });
  });
  for (const [channel, target] of [
    ["studio:pick", "ramulus:studio-pick"],
    ["studio:notes-closed", "ramulus:studio-notes-closed"],
    ["studio:control", "ramulus:studio-control"],
    ["studio:hide-camera", "ramulus:studio-preview-hide"],
    ["studio:open", "ramulus:studio-open"],
  ] as const) {
    ipcRenderer.on(channel, (_, detail) => window.dispatchEvent(new CustomEvent(target, { detail })));
  }
}
