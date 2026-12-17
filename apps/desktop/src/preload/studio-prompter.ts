import { ipcRenderer } from "electron";

export function attachPrompter(main: HTMLElement) {
  function find<T extends HTMLElement>(selector: string) {
    const el = main.querySelector<T>(selector);
    if (!el) throw new Error("studio_prompter_markup");
    return el;
  }
  const text = find<HTMLTextAreaElement>("textarea"),
    status = find('[role="status"]');
  const button = (name: string) => find<HTMLButtonElement>(`[data-action="${name}"]`);
  const play = button("play"),
    mirror = button("mirror");
  const format = new Intl.NumberFormat(document.documentElement.lang);
  let speed = 32,
    size = 24,
    playing = false,
    frame = 0,
    last = 0,
    offset = 0;
  let rolling: boolean | undefined;
  let following = true;

  function update() {
    const empty = !text.value.trim();
    main.dataset.playing = String(playing);
    play.disabled = empty;
    play.title = (playing ? play.dataset.pause : play.dataset.play) ?? "";
    play.setAttribute("aria-label", play.title);
    button("restart").disabled = empty;
    button("slower").disabled = speed <= 8;
    button("faster").disabled = speed >= 96;
    button("smaller").disabled = size <= 16;
    button("larger").disabled = size >= 40;
    find("#speed").textContent = format.format(speed);
    find("#size").textContent = format.format(size);
    main.style.setProperty("--script-size", `${size}px`);
    const state = playing ? "playing" : empty ? "ready" : text.value.length >= 4000 ? "limit" : "paused";
    status.textContent = status.dataset[state] ?? "";
  }
  function save() {
    ipcRenderer.send("studio:script-edit", { text: text.value, speed: playing ? speed : 0 });
  }
  function tick(now: number) {
    if (!playing) return;
    // Keep fractional movement between frames. Adopt manual scrolling immediately.
    if (Math.abs(text.scrollTop - offset) > 1) offset = text.scrollTop;
    if (last) offset += (Math.min(100, now - last) * speed) / 1000;
    last = now;
    text.scrollTop = offset;
    if (offset >= text.scrollHeight - text.clientHeight) {
      setPlaying(false);
      status.textContent = status.dataset.finished ?? "";
      save();
      return;
    }
    frame = requestAnimationFrame(tick);
  }
  function setPlaying(run: boolean) {
    if (frame) cancelAnimationFrame(frame);
    frame = last = 0;
    playing = run && !!text.value.trim();
    if (playing) {
      text.blur();
      if (text.scrollTop + text.clientHeight >= text.scrollHeight - 1) text.scrollTop = 0;
      offset = text.scrollTop;
      frame = requestAnimationFrame(tick);
    }
    update();
  }
  function toggle() {
    following = !playing;
    setPlaying(!playing);
    save();
  }
  play.onclick = toggle;
  button("restart").onclick = () => {
    text.scrollTop = offset = last = 0;
    update();
  };
  for (const [name, step] of [
    ["slower", -4],
    ["faster", 4],
  ] as const) {
    button(name).onclick = () => {
      speed = Math.min(96, Math.max(8, speed + step));
      update();
      save();
    };
  }
  for (const [name, step] of [
    ["smaller", -2],
    ["larger", 2],
  ] as const) {
    button(name).onclick = () => {
      const ratio = text.scrollTop / Math.max(1, text.scrollHeight - text.clientHeight);
      size = Math.min(40, Math.max(16, size + step));
      update();
      offset = text.scrollTop = ratio * (text.scrollHeight - text.clientHeight);
    };
  }
  mirror.onclick = () => {
    const flipped = main.dataset.mirror !== "true";
    main.dataset.mirror = String(flipped);
    mirror.setAttribute("aria-pressed", String(flipped));
  };
  button("dismiss").onclick = () => {
    setPlaying(false);
    save();
    ipcRenderer.send("studio:popup-action", "dismiss");
  };
  text.onfocus = () => {
    if (playing) toggle();
  };
  text.oninput = () => {
    setPlaying(false);
    save();
  };
  main.addEventListener("keydown", (e) => {
    if (e.isComposing || e.repeat) return;
    if (e.key === "Escape") {
      e.preventDefault();
      button("dismiss").click();
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (!play.disabled) toggle();
    }
  });
  ipcRenderer.on("studio:script", (_, v: { text: string; speed: number }) => {
    if (
      !v ||
      typeof v.text !== "string" ||
      v.text.length > 4000 ||
      !Number.isFinite(v.speed) ||
      v.speed < 0 ||
      v.speed > 96
    )
      return;
    if (text.value !== v.text) {
      text.value = v.text;
      text.scrollTop = 0;
      following = true;
    }
    if (v.speed > 0) speed = v.speed;
    setPlaying(v.speed > 0);
  });
  ipcRenderer.on("studio:rolling", (_, active: boolean) => {
    if (typeof active !== "boolean" || active === rolling) return;
    rolling = active;
    if (active && (!following || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)) return;
    if (!active && !playing) return;
    setPlaying(active);
    save();
  });
  update();
}
