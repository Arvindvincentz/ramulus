import {
  dragRegion,
  fitSelection,
  type Gesture,
  normalized,
  ratioOf,
  translate,
} from "@ramulus/workbench-ui/studio-region";
import { ipcRenderer } from "electron";
import {
  confirmedBounds,
  hitWindow,
  type PickerState,
  type PickMessage,
  type PickRegion,
  type SourceKind,
  type StudioTargetCard,
} from "../shared/studio-picker.ts";

function required<T extends Element>(node: T | null): T {
  if (!node) throw new Error("studio_picker_markup");
  return node;
}
function command(payload: PickMessage) {
  ipcRenderer.send("studio:pick-action", payload);
}
export function pickerListeners(main: HTMLElement) {
  if (main.id === "mask") {
    selectListeners();
    return true;
  }
  if (main.id !== "tray" && main.id !== "summary") return false;
  const cn = document.documentElement.lang.startsWith("zh");
  const button = (key: string) => required(main.querySelector<HTMLButtonElement>(`[data-action="${key}"]`));
  let counting = false;
  main.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest("button")?.dataset.action;
    if (a) command({ action: a === "record" && counting ? "cancel" : a });
  });
  if (main.id === "summary") {
    const record = button("record"),
      target = required(document.getElementById("target"));
    ipcRenderer.on("studio:prepare", (_, s: PickerState) => {
      const selection = s.targets.find((t) => t.id === s.selected);
      counting = s.remaining !== null;
      const region = s.region;
      const box = selection ? confirmedBounds(selection, region) : null;
      const width = box?.width ?? 0,
        height = box?.height ?? 0;
      target.classList.toggle("error", !!s.error);
      const headline =
        s.error || selection?.label || (cn ? "选择要录制的窗口、屏幕或区域" : "Choose a window, display or area");

      record.hidden = !selection;
      target.title = headline;
      required(target.querySelector("b")).textContent = headline;
      const agent = s.agents.find((a) => a.id === s.agentId);
      required(target.querySelector("small")).textContent = [
        selection ? `${width} × ${height}` : "",
        `${s.fps} fps`,
        s.canCursor && s.separateCursor ? (cn ? "独立指针" : "Cursor") : "",
        s.workspace,
        agent ? "Codex" : "",
      ]
        .filter(Boolean)
        .join("  ·  ");

      record.disabled = !box || s.pending || s.remaining === 0;
      record.classList.toggle("cancel", counting);
      const hint =
        s.remaining === 0
          ? cn
            ? "正在准备录制"
            : "Preparing to record"
          : counting
            ? cn
              ? "取消倒计时"
              : "Cancel countdown"
            : cn
              ? "开始录制"
              : "Start recording";
      record.title = hint;
      record.setAttribute("aria-label", hint);
      required(record.querySelector("span")).textContent = counting
        ? s.remaining
          ? `${cn ? "取消" : "Cancel"} · ${s.remaining}`
          : "…"
        : cn
          ? "录制"
          : "Record";

      required(target.querySelector("small")).hidden = !!s.error;
    });
    return true;
  }
  ipcRenderer.on("studio:prompter-visible", (_, visible: boolean) =>
    button("notes").setAttribute("aria-pressed", String(visible)),
  );
  const meter = required(document.getElementById("mic-level"));
  main.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    command({ action: "list" });
  });
  ipcRenderer.on("studio:meter", (_, value: number) => {
    required(meter.querySelector("i")).style.transform = `scaleX(${Math.max(0, Math.min(1, value))})`;
  });
  ipcRenderer.on("studio:prepare", (_, s: PickerState) => {
    if (!s) return;
    const selection = s.targets.find((t) => t.id === s.selected);
    counting = s.remaining !== null;

    const region = s.region;
    for (const el of main.querySelectorAll("button")) el.disabled = s.pending || counting;
    for (const name of ["display", "area", "window"] as const)
      button(name).setAttribute("aria-pressed", String(name === (region ? "area" : selection?.kind)));
    if (s.loading) {
      for (const action of ["display", "area", "window", "list"]) button(action).disabled = true;
      main.setAttribute("aria-busy", "true");
    } else main.removeAttribute("aria-busy");
    if (!s.canRegion) button("area").disabled = true;
    for (const [key, allowed] of [
      ["mic", s.canMic],
      ["camera", s.canCamera],
      ["system", s.canSystem],
    ] as const) {
      const el = button(key);
      el.disabled ||= !allowed;
      el.dataset.off = String(!s[key]);
      el.setAttribute("aria-pressed", String(s[key]));
      if (key === "camera")
        el.title = allowed
          ? cn
            ? "摄像头"
            : "Camera"
          : cn
            ? "当前录制环境的摄像头不可用"
            : "Camera unavailable in this session";
      if (key === "system")
        el.title = allowed
          ? cn
            ? "系统声音"
            : "System audio"
          : cn
            ? selection?.kind === "display" && !region
              ? "屏幕保护开启时，系统声音无法单独录制。可以使用麦克风。"
              : "系统声音需要选择整个屏幕"
            : selection?.kind === "display" && !region
              ? "System audio unavailable with screen privacy protection. You can use the microphone."
              : "Select an entire display for system audio";
    }
    const cursor = button("cursor");
    cursor.disabled ||= !s.canCursor;
    cursor.setAttribute("aria-pressed", String(!!s.canCursor && s.separateCursor));
    cursor.title = s.canCursor
      ? cn
        ? "单独录制指针与点击"
        : "Editable cursor and clicks"
      : cn
        ? "单独录制指针需要受支持的窗口"
        : "Editable cursor requires a supported window";
    const sound = button("system");
    sound.disabled = s.pending || counting;
    const mode = s.applicationAudio
      ? cn
        ? "应用声"
        : "App"
      : s.canSystem
        ? cn
          ? "系统声"
          : "System"
        : cn
          ? "声音"
          : "Audio";
    required(sound.querySelector("span")).textContent = mode;
    sound.setAttribute("aria-label", mode);
    if (s.applicationAudio)
      sound.title = cn ? "录制所选应用所有窗口的声音" : "Audio from all windows of the selected app";
    sound.setAttribute("aria-haspopup", String(!s.canSystem || (!!s.applicationAudio && !s.system)));
    const camera = s.cameras.find((c) => c.id === s.cameraId)?.label;
    const label = (name: "camera" | "mic", value: string | undefined) => {
      const el = button(name);
      const short = value?.replace(name === "camera" ? /\s+(?:Camera|摄像头)$/i : /\s+(?:Microphone|麦克风)$/i, "");
      required(button(`${name}Menu`).querySelector("span")).textContent = short || el.getAttribute("aria-label");
      button(`${name}Menu`).disabled = el.disabled;
      if (value) button(`${name}Menu`).title = value;
      else button(`${name}Menu`).title = el.title;
    };
    label("camera", s.camera ? camera || (cn ? "系统默认" : "Default") : undefined);
    if (s.cameraActual) button("cameraMenu").title += ` · ${s.cameraActual}`;
    label("mic", s.mic ? s.micLabel : undefined);
    if (!s.canMic) button("mic").title = cn ? "麦克风不可用" : "Microphone unavailable";
    const close = button("close");
    close.disabled = s.remaining === 0;
    close.title = counting ? (cn ? "取消倒计时" : "Cancel countdown") : cn ? "关闭" : "Close";
    close.setAttribute("aria-label", close.title);
    meter.hidden = !s.mic;
  });
  return true;
}

function selectListeners() {
  const ring = required(document.getElementById("selection")),
    tip = required(document.getElementById("tip"));
  const abort = required(document.getElementById("abort"));
  let info:
    | {
        pointer?: { x: number; y: number };
        region?: PickRegion;
        mode: SourceKind;
        display: StudioTargetCard;
        targets: StudioTargetCard[];
      }
    | undefined;
  const adjust = document.getElementById("adjust");
  const cn = document.documentElement.lang.startsWith("zh");
  const rect = (x: number, y: number, width: number, height: number, title: string) => {
    ring.hidden = false;
    Object.assign(ring.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
    required(tip.querySelector("strong")).textContent = title;
    required(tip.querySelector("small")).textContent = `${Math.round(width)} × ${Math.round(height)}`;
    tip.style.left = `${Math.min(innerWidth - tip.offsetWidth / 2 - 10, Math.max(tip.offsetWidth / 2 + 10, x + width / 2))}px`;
    tip.style.top = `${Math.min(innerHeight - 80, Math.max(60, y + height / 2))}px`;
  };
  const under = (e: PointerEvent | MouseEvent) =>
    info && hitWindow(info.targets, info.display.bounds.x + e.clientX, info.display.bounds.y + e.clientY);
  let highlighted: StudioTargetCard | undefined;
  function highlight(item: StudioTargetCard | undefined) {
    if (!info || item === highlighted) return;
    highlighted = item;
    if (!item) {
      ring.hidden = true;
      required(tip.querySelector("strong")).textContent = cn ? "点击选择窗口" : "Click a window";
      required(tip.querySelector("small")).textContent = "";
      tip.style.left = tip.style.top = "50%";
      return;
    }
    const { bounds: b } = item;
    const x = b.x - info.display.bounds.x,
      y = b.y - info.display.bounds.y;
    const left = Math.max(0, x),
      right = Math.min(innerWidth, x + b.width),
      top = Math.max(0, y),
      bottom = Math.min(innerHeight, y + b.height);
    const name =
      item.appName && item.label && !item.label.startsWith(item.appName)
        ? `${item.appName} · ${item.label}`
        : item.label || item.appName || item.id;
    rect(x, y, b.width, b.height, name);
    const half = tip.offsetWidth / 2;
    const center = Math.min(innerWidth - half - 10, Math.max(half + 10, (left + right) / 2));
    const bottomSpace = bottom + tip.offsetHeight + 24 <= innerHeight;
    const anchor = bottomSpace
      ? bottom + tip.offsetHeight / 2 + 12
      : top >= tip.offsetHeight + 32
        ? top - tip.offsetHeight / 2 - 12
        : bottom - Math.min(46, (bottom - top) / 2);
    tip.style.left = `${center}px`;
    tip.style.top = `${Math.max(32, Math.min(innerHeight - 30, anchor))}px`;
  }
  window.addEventListener("pointerleave", () => {
    if (info?.mode === "window") highlight(undefined);
  });
  ipcRenderer.on("studio:select", (_, s: NonNullable<typeof info>) => {
    info = s;
    if (s.mode === "window" && s.pointer) {
      const { x, y } = s.pointer,
        b = s.display.bounds;
      if (x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) highlight(hitWindow(s.targets, x, y));
    }
    if (s.mode === "display") rect(2, 2, innerWidth - 4, innerHeight - 4, s.display.label);
    if (s.mode === "area") {
      ring.classList.add("area");
      const r = s.region;
      if (r && confirmedBounds(s.display, r))
        paint({
          x: Math.round(r.x * innerWidth),
          y: Math.round(r.y * innerHeight),
          width: Math.round(r.width * innerWidth),
          height: Math.round(r.height * innerHeight),
        });
    }
  });
  abort.onclick = () => command({ action: "abort" });
  window.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    command({ action: "abort" });
  });
  const size = () => ({ width: innerWidth, height: innerHeight });
  let area: PickRegion | undefined;
  let drag: Gesture | undefined;
  let aspect = "";
  function paint(r: PickRegion) {
    if (!adjust) return;
    area = r;
    rect(r.x, r.y, r.width, r.height, cn ? "拖动调整选区" : "Drag to adjust");
    tip.hidden = !drag;
    adjust.hidden = !!drag;
    if (drag) return;
    for (const input of adjust.querySelectorAll("input")) {
      input.value = String(r[input.name as keyof PickRegion]);
      input.min = input.name === "width" || input.name === "height" ? "4" : "0";
      input.max = String(
        input.name === "width"
          ? innerWidth
          : input.name === "height"
            ? innerHeight
            : input.name === "x"
              ? innerWidth - r.width
              : innerHeight - r.height,
      );
    }
    for (const key of adjust.querySelectorAll("button[data-ratio]"))
      key.setAttribute("aria-pressed", String(key.getAttribute("data-ratio") === aspect));
    const w = adjust.offsetWidth,
      h = adjust.offsetHeight;
    const below = r.y + r.height + 14;
    const y = below + h < innerHeight - 6 ? below : r.y >= h + 20 ? r.y - h - 14 : r.y + (r.height - h) / 2;
    adjust.style.left = `${Math.round(Math.max(6, Math.min(innerWidth - w - 6, r.x + (r.width - w) / 2)))}px`;
    adjust.style.top = `${Math.round(Math.max(6, Math.min(innerHeight - h - 6, y)))}px`;
  }
  function confirm() {
    if (!area || !info || drag) return;
    const region = normalized(area, size());
    if (confirmedBounds(info.display, region)) command({ action: "select", id: info.display.id, region });
  }
  if (adjust) {
    required(document.getElementById("confirm")).onclick = confirm;
    adjust.addEventListener("click", (e) => {
      const key = (e.target as HTMLElement).dataset.ratio;
      if (key === undefined || !area) return;
      aspect = key;
      const next = fitSelection(size(), area.width, area.height, ratioOf(key));
      paint(
        translate(
          { ...next, x: area.x, y: area.y },
          Math.round((area.width - next.width) / 2),
          Math.round((area.height - next.height) / 2),
          size(),
        ),
      );
    });
    adjust.addEventListener("change", (e) => {
      if (!area || !(e.target instanceof HTMLInputElement)) return;
      const { name, valueAsNumber: n } = e.target;
      if (!Number.isFinite(n)) return paint(area);
      const ratio = ratioOf(aspect);
      const next = { ...area, [name]: Math.round(n) };
      const dimensions = fitSelection(
        size(),
        name === "height" && ratio ? next.height * ratio : next.width,
        next.height,
        ratio,
      );
      paint(translate({ ...next, ...dimensions }, 0, 0, size()));
    });
    window.addEventListener("keydown", (e) => {
      if (!area || drag) return;
      if (e.target instanceof HTMLInputElement) {
        if (e.key === "Enter") e.target.blur();
        return;
      }
      if (e.target instanceof HTMLButtonElement) return;
      if (e.key === "Enter") return confirm();
      const delta = e.shiftKey ? 10 : 1;
      if (e.key.startsWith("Arrow")) {
        e.preventDefault();
        paint(
          translate(
            area,
            e.key === "ArrowLeft" ? -delta : e.key === "ArrowRight" ? delta : 0,
            e.key === "ArrowUp" ? -delta : e.key === "ArrowDown" ? delta : 0,
            size(),
          ),
        );
      }
    });
  }
  function inside(e: PointerEvent) {
    return abort.contains(e.target as Node) || adjust?.contains(e.target as Node);
  }
  window.addEventListener("pointerdown", (e) => {
    if (e.button || !e.isPrimary || info?.mode !== "area" || inside(e)) return;
    const kind = ring.contains(e.target as Node)
      ? ((e.target as HTMLElement).dataset.edge as Gesture["kind"]) || "move"
      : "draw";
    drag = {
      from: { x: e.clientX, y: e.clientY },
      initial: area ?? { x: 0, y: 0, width: 0, height: 0 },
      kind,
      pointerId: e.pointerId,
    };
    document.body.setPointerCapture(e.pointerId);
  });
  function move(e: PointerEvent) {
    if (!drag || drag.pointerId !== e.pointerId) return;
    const r = dragRegion(drag, { x: e.clientX, y: e.clientY }, size(), ratioOf(aspect));
    if (r.width >= 4 && r.height >= 4) paint(r);
  }
  window.addEventListener("pointermove", (e) => {
    if (!info) return;
    if (info.mode === "window") highlight(under(e));
    if (info.mode === "area") move(e);
  });
  window.addEventListener("pointerup", (e) => {
    if (!info || e.button || inside(e)) return;
    if (info.mode === "area") {
      if (!drag || drag.pointerId !== e.pointerId) return;
      move(e);
      drag = undefined;
      if (area) paint(area);
      return;
    }
    const item = info.mode === "window" ? under(e) : info.display;
    if (info.mode === "window" && item !== highlighted) {
      highlight(item);
      return;
    }
    if (item) command({ action: "select", id: item.id });
  });
  window.addEventListener("pointercancel", (e) => {
    if (!drag || drag.pointerId !== e.pointerId) return;
    const previous = drag.initial;
    drag = undefined;
    if (previous.width) paint(previous);
    else {
      area = undefined;
      ring.hidden = true;
      required(tip.querySelector("strong")).textContent = cn ? "拖动选择区域" : "Drag to select an area";
      required(tip.querySelector("small")).textContent = "";
    }
  });
}
