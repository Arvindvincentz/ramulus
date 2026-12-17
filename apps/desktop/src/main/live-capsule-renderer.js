// Embedded in the nonce-protected capsule document. This window only sees the Live preload.
function mountLiveCapsule(copy, initial, material) {
  const api = window.ramulusLiveCapsule;
  const root = document.documentElement;
  const get = (id) => document.getElementById(id);
  const field = get("field");
  const write = get("btn-write");
  const mic = get("btn-mic");
  const stop = get("btn-emergency-stop");
  const send = get("btn-send");
  const summary = get("summary");
  const controls = get("controls");
  let state = initial;
  let editing = false;
  let expanded = false;
  let pending = null;
  let result = null;
  let editVersion = 0;
  let unresolvedVersion = null;
  let receivedPush = false;
  let lastMaterial;
  let focusSelected = false;

  function applyMaterial(value) {
    const key = JSON.stringify(value);
    if (key === lastMaterial) return;
    lastMaterial = key;
    root.dataset.theme = value.theme;
    root.dataset.solid = String(value.glass === 0);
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
    ]) {
      const token = `--p-${name === "buttonText" ? "button-text" : name}`;
      const color = value.custom?.[name];
      if (typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)) root.style.setProperty(token, color);
      else root.style.removeProperty(token);
    }
  }

  const label = (button, name) => {
    button.title = name;
    button.setAttribute("aria-label", name);
  };
  const setText = (id, text) => {
    const el = get(id);
    if (el.textContent !== text) el.textContent = text;
  };
  const stopped = () => ["stopping", "stopped", "unconfirmed"].includes(state.status);
  const copyForState = () => copy[state.locale] || copy.en;
  function render() {
    const c = copyForState();
    const paused = state.status === "preempted";
    const locked = stopped() || paused;
    const act = state.subMode === "act";
    const target = state.label || c.stopCaption;
    const unavailable = !state.canSubmit || result === "unknown";
    const inactive = !state.canSubmit && state.canSelectAgent === false && !result;
    const prompt = pending
      ? c.sending
      : result === "unknown"
        ? c.unconfirmed
        : result === "rejected"
          ? c.notSent
          : paused
            ? c.statusPreempted
            : inactive
              ? state.providerLabel || c.stopCaption
              : unavailable
                ? c.chooseAgent
                : field.value || c.instruction;
    const mode = act ? c.modeAct : c.modeGuide;
    const status = state.providerLabel || (act ? c.statusAct : c.statusGuide);
    const transcript = state.transcript || state.progressLabel || "";
    root.lang = state.locale;
    if (document.title !== c.title) document.title = c.title;
    root.dataset.status = state.status;
    root.dataset.stopped = String(stopped());
    root.dataset.submode = state.subMode;
    root.dataset.expanded = String(expanded);
    root.dataset.editing = String(editing);
    root.style.setProperty("--level", String(state.micOpen ? state.voiceLevel : 0));
    get("shell").setAttribute("aria-label", c.regionAria);
    setText("target", target);
    setText("mode", mode);
    setText(
      "receipt-label",
      state.status === "stopped"
        ? c.statusStopped
        : state.status === "stopping"
          ? c.statusStopping
          : c.statusUnconfirmed,
    );
    setText("receipt-detail", target);
    setText("prompt", prompt);
    get("caption").dataset.visible = String(!locked && !!transcript);
    setText("caption-text", transcript);
    get("caption").title = transcript;
    write.disabled = locked || !!pending || inactive;
    label(write, paused ? c.statusPreempted : unavailable ? prompt : c.instruction);
    field.placeholder = c.instruction;
    field.setAttribute("aria-label", c.instruction);
    send.disabled = locked || !!pending || !state.canSubmit || !field.value.trim();
    send.setAttribute("aria-busy", String(!!pending));
    label(send, pending ? c.sending : c.send);
    mic.disabled = locked || !state.canTalk;
    mic.setAttribute("aria-pressed", String(!!state.micOpen));
    label(mic, c.microphone);
    stop.disabled = state.status === "stopping" || state.status === "stopped";
    label(stop, state.status === "unconfirmed" ? c.retryStop : c.emergencyStopTitle);
    stop.dataset.retry = c.retryAction;
    summary.setAttribute("aria-expanded", String(expanded));
    summary.disabled = locked;
    label(summary, [target, mode, status].join(" · "));
    controls.hidden = !expanded;
    controls.setAttribute("aria-label", c.modeGroupAria);
    for (const sub of ["guide", "act"]) {
      const button = get(`btn-mode-${sub}`);
      button.disabled = locked;
      button.setAttribute("aria-pressed", String(sub === state.subMode));
      button.title = sub === "guide" ? c.switchToGuideTitle : c.switchToActTitle;
      setText(`label-${sub}`, sub === "guide" ? c.modeGuide : c.modeAct);
    }
    setText("label-handoff", c.handoffBg);
    label(get("btn-handoff-bg"), c.handoffBgTitle);
    get("btn-handoff-bg").disabled = locked;
  }

  function setOpen(open, keyboard = false) {
    focusSelected = open && keyboard;
    if (!open && keyboard) (editing ? field : summary).focus({ preventScroll: true });
    void dispatch("controls", { open });
  }
  function apply(payload) {
    if (payload?.material) applyMaterial(payload.material);
    if (typeof payload?.dark === "boolean") root.dataset.appearance = payload.dark ? "dark" : "light";
    if (!payload?.state) return;
    const previous = state;
    state = payload.state;
    const changed = state.sessionId !== previous.sessionId || state.liveRunId !== previous.liveRunId;
    if (changed || stopped()) {
      field.value = "";
      result = null;
      pending = null;
      unresolvedVersion = null;
      editVersion++;
    }
    const receipt = payload.submission;
    if (
      result === "unknown" &&
      receipt &&
      receipt.liveRunId === state.liveRunId &&
      receipt.sessionId === state.sessionId &&
      receipt.status !== "unknown"
    ) {
      result = receipt.status === "rejected" ? "rejected" : null;
      if (!result && unresolvedVersion === editVersion) field.value = "";
      unresolvedVersion = null;
    }
    const wasEditing = editing;
    editing = !!payload.editing && !!state.canSubmit && !stopped();
    const wasExpanded = expanded;
    expanded = Boolean(payload.controlsOpen) && !stopped() && state.status !== "preempted";
    root.dataset.below = String(Boolean(payload.below));
    render();
    if (expanded && !wasExpanded && focusSelected) {
      get(`btn-mode-${state.subMode}`).focus({ preventScroll: true });
      focusSelected = false;
    }
    // A level, palette or caption update must never move the caret or interrupt an IME.
    if (editing && !wasEditing) field.focus({ preventScroll: true });
  }

  const dispatch = (kind, extra = {}) =>
    api?.dispatchAction({
      kind,
      sessionId: state.sessionId,
      liveRunId: state.liveRunId,
      ...extra,
    });
  async function submit() {
    const text = field.value.trim();
    if (!editing || pending || send.disabled || !text || !api) return;
    const request = { version: editVersion };
    pending = request;
    render();
    // A renderer forward alone isn't proof that the Host accepted this instruction.
    let delivery;
    try {
      delivery = await dispatch("submit", { text });
    } catch {
      delivery = "unknown";
    }
    if (pending !== request) return;
    pending = null;
    result = delivery === "accepted" ? null : delivery === false || delivery === "rejected" ? "rejected" : "unknown";
    unresolvedVersion = result === "unknown" ? request.version : null;
    const changed = editVersion !== request.version;
    if (!result && !changed) field.value = "";
    render();
    if (editing && (result || !changed)) await dispatch("dismiss");
  }
  field.addEventListener("input", () => {
    editVersion++;
    if (result === "rejected") result = null;
    render();
  });
  field.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void submit();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229 || e.key !== "Escape") return;
    e.preventDefault();
    if (expanded) setOpen(false, true);
    else if (editing) void dispatch("dismiss");
  });
  write.addEventListener("click", () => {
    if (result === "unknown" || !state.canSubmit) void dispatch("open-task");
    else {
      result = null;
      void dispatch("edit");
    }
  });
  send.addEventListener("click", () => void submit());
  mic.addEventListener("click", () => void dispatch("microphone"));
  stop.addEventListener("click", () => void dispatch("emergency-stop"));
  summary.addEventListener("click", (e) => setOpen(!expanded, e.detail === 0));
  summary.addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true, true);
    }
  });
  controls.addEventListener("keydown", (e) => {
    const items = Array.from(controls.querySelectorAll("button"));
    const index = items.indexOf(document.activeElement);
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      items[(index + (e.key === "ArrowUp" ? -1 : 1) + items.length) % items.length].focus();
    } else if (e.key === "Tab" && ((!e.shiftKey && index === items.length - 1) || (e.shiftKey && index === 0))) {
      e.preventDefault();
      setOpen(false, true);
    }
  });
  // Don't resize the native window between pointer down and activation.
  // The main process collapses the menu when it handles a button action.
  document.addEventListener("click", (e) => {
    if (expanded && !controls.contains(e.target) && !e.target.closest("button")) setOpen(false);
  });
  for (const sub of ["guide", "act"]) {
    get(`btn-mode-${sub}`).addEventListener("click", (e) => {
      if (state.subMode === sub) setOpen(false, e.detail === 0);
      else void dispatch("toggle-submode", { targetSubMode: sub });
    });
  }
  get("btn-handoff-bg").addEventListener("click", () => void dispatch("handoff-bg"));
  applyMaterial(material);
  render();
  api?.onState?.((payload) => {
    receivedPush = true;
    apply(payload);
  });
  void api?.getState?.().then((payload) => {
    if (!receivedPush) apply(payload);
  });
}

const boot = JSON.parse(document.getElementById("boot").textContent);
mountLiveCapsule(boot.copy, boot.initial, boot.material);
