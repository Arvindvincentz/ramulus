// Runs inside the nonce-protected Quick Entry document. All catalog strings are plain text.
// biome-ignore lint/correctness/noUnusedVariables: called by the enclosing Quick Entry document
function mountQuickEntryPicker(api, copy, prompt, changed) {
  const get = (id) => document.getElementById(id);
  const buttons = {
    project: get("pick-project"),
    workspace: get("pick-workspace"),
    agent: get("pick-agent"),
    model: get("pick-model"),
    companion: get("pick-companion"),
  };
  const panel = get("choices");
  const filter = get("filter");
  const list = get("choice-list");
  const empty = get("empty");
  const notice = get("notice");
  const range = get("range");
  let effort;
  let fast;
  let browsing = false;
  let target = "new";
  let catalog = null;
  let scope;
  let explicitScope = false;
  let selectedAgent;
  let selectedModel;
  let selectedPet;
  let menu;
  let revision = 0;
  let loading = false;
  let active;

  function symbol(el, item, fallback) {
    const url = item?.portrait || item?.logo?.src;
    if (!url) {
      el.replaceChildren(get(`tpl-${fallback}`).content.cloneNode(true));
      return;
    }
    const image = document.createElement("img");
    image.src = url;
    image.alt = "";
    image.classList.toggle("mono", !!item.logo?.mono);
    image.classList.toggle("portrait", !!item.portrait);
    el.replaceChildren(image);
  }

  function project() {
    const id = scope?.workspaceId ?? catalog?.workspaceId;
    // Keep the project switchable if its selected checkout was removed while typing.
    return (
      catalog?.projects.find((p) => p.workspaces.some((w) => w.scope.workspaceId === id)) ??
      catalog?.projects.find(
        (p) => p.id === scope?.projectId || p.workspaces.some((w) => w.scope.projectId === scope?.projectId),
      )
    );
  }

  function workspace() {
    return project()?.workspaces.find((w) => w.scope.workspaceId === (scope?.workspaceId ?? catalog.workspaceId));
  }

  function pet() {
    return catalog?.companions.find(({ ref }) =>
      selectedPet
        ? ref.companionId === selectedPet.companionId &&
          ref.hostId === selectedPet.hostId &&
          ref.dataEpoch === selectedPet.dataEpoch
        : ref.companionId === catalog.companionId,
    );
  }

  function agent() {
    return catalog?.executors.find((e) => e.id === (selectedAgent ?? catalog.executor));
  }

  function model() {
    return selectedModel === undefined ? catalog?.model : selectedModel;
  }

  function currentModel() {
    const id = model();
    return catalog?.models.find((m) => (id ? m.id === id : m.isDefault));
  }

  function missingSelection() {
    if (!catalog) return false;
    if (target === "companion") return !!selectedPet && !pet();
    if (!scope || scope.workspaceId !== catalog.workspaceId || !workspace()) return true;
    if (selectedAgent && selectedAgent !== catalog.executor) return true;
    const m = currentModel();
    return (
      (!!selectedModel && !m) ||
      (!!effort && !m?.efforts?.some((e) => e.id === effort)) ||
      (fast !== undefined && !m?.supportsFast)
    );
  }

  function selectedLevel(m) {
    return m?.efforts?.find((e) => e.id === (effort ?? m.effort)) ?? m?.efforts?.[0];
  }

  function hasLevels(m) {
    return m?.efforts?.length > 1 || !!m?.supportsFast;
  }

  function describe(button, label) {
    button.title = label;
    button.setAttribute("aria-label", label);
  }

  function badge(el, level) {
    el.hidden = !level;
    el.dataset.tier = level?.tier ?? "";
    el.textContent = level?.compact ?? level?.label ?? "";
  }

  function localize() {
    const c = copy();
    const exec = agent();
    const m = currentModel();
    const level = selectedLevel(m);
    const ws = workspace();
    const location = get("location");
    location.inert = target === "companion";
    const labels = {
      project: project()?.label || catalog?.picker?.project || c.loading,
      workspace: ws?.label || catalog?.picker?.workspace || c.loading,
      agent: exec?.label || c.agent,
      model: exec ? m?.label || model() || catalog.defaultModel || c.autoModel : c.model,
      companion: pet()?.label || c.companion,
    };
    for (const [key, btn] of Object.entries(buttons)) {
      if (!location.contains(btn)) btn.hidden = (key === "companion") !== (target === "companion");
      btn.setAttribute("aria-expanded", String(menu === key));
      btn.querySelector(".label").textContent = labels[key];
      const parts = [c[key] ?? catalog?.picker?.[key], labels[key]];
      if (key === "workspace" && ws) parts.push(ws.branch, ws.detail);
      if (key === "model" && level) parts.push(level.label);
      describe(btn, [...new Set(parts.filter(Boolean))].join(" · "));
    }
    symbol(buttons.workspace.querySelector(".symbol"), ws, ws?.git ? "workspace" : "folder");
    const branch = buttons.workspace.querySelector(".branch");
    branch.textContent = [ws?.branch !== ws?.label && ws?.branch, ws?.host].filter(Boolean).join(" · ");
    branch.hidden = !branch.textContent;
    buttons.workspace.disabled = !project();
    buttons.agent.disabled = !catalog?.workspaceId;
    symbol(buttons.agent.querySelector(".symbol"), exec, "agent");
    symbol(buttons.companion.querySelector(".symbol"), pet(), "companion");
    badge(get("tier-badge"), level);
    buttons.model.disabled = !exec;
    const isFast = !!(m?.supportsFast && (fast ?? m.fast));
    buttons.model.dataset.fast = String(isFast);
    buttons.model.querySelector(".fast-mark").hidden = !isFast;
    get("notice-label").textContent =
      target === "new" && catalog && !catalog.workspaceId
        ? ((scope ? catalog.picker?.unavailableWorkspace : catalog.picker?.noWorkspaces) ?? c.unavailable)
        : c.unavailable;
    get("retry").textContent = c.retry;
    if (menu) render();
  }

  function highlight(row, scroll = false) {
    if (active === row) return;
    active?.classList.remove("active");
    active = row;
    if (!row) {
      filter.removeAttribute("aria-activedescendant");
      return;
    }
    row.classList.add("active");
    filter.setAttribute("aria-activedescendant", row.id);
    if (scroll) {
      const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
      if (top < 0) list.scrollTop += top;
      else if (top + row.offsetHeight > list.clientHeight) list.scrollTop += top + row.offsetHeight - list.clientHeight;
    }
  }

  function span(parent, className, text = "") {
    const child = document.createElement("span");
    child.className = className;
    child.textContent = text;
    parent.append(child);
    return child;
  }

  function options() {
    if (!catalog) return [];
    if (menu === "project") {
      const current = project();
      return catalog.projects.map((p) => ({ ...p, checked: p === current }));
    }
    if (menu === "workspace") {
      const current = workspace();
      return (project()?.workspaces ?? []).map((w) => ({ ...w, id: w.scope.workspaceId, checked: w === current }));
    }
    if (menu === "agent") {
      return catalog.executors.map((e) => ({
        ...e,
        detail: e.detail || e.disabledReason,
        checked: e === agent(),
      }));
    }
    if (menu === "companion") {
      return catalog.companions.map((p) => ({
        ...p,
        id: p.ref.companionId,
        detail: p.host,
        checked: p === pet(),
      }));
    }
    const current = currentModel();
    return catalog.models.map((m) => ({ ...m, checked: m === current }));
  }

  function appendOption(item) {
    const row = document.createElement("div");
    // Hydration can reorder the catalog while a user is navigating it.
    row.id = `choice-${menu}-${encodeURIComponent(JSON.stringify(item.ref ?? item.id))}`;
    row.className = "choice";
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(item.checked));
    row.setAttribute("aria-disabled", String(!!item.disabledReason));
    if (menu !== "model") symbol(span(row, "symbol"), item, menu === "workspace" && !item.git ? "folder" : menu);
    const body = span(row, "body");
    const name = span(body, "name");
    span(name, "label", item.label);
    if (item.branch && item.branch !== item.label) span(name, "branch", item.branch);
    if (item.badge) span(name, "tag", item.badge);
    if (item.detail || item.efforts?.length > 1) {
      const meta = span(body, "meta");
      if (item.detail) span(meta, "detail", item.detail);
      if (item.efforts?.length > 1) {
        const dots = span(meta, "pips");
        dots.setAttribute("aria-hidden", "true");
        for (const level of item.efforts) span(dots, "dot").dataset.tier = level.tier;
      }
    }
    row.title = [item.label, item.branch, item.detail].filter(Boolean).join(" · ");
    if (item.checked) row.append(get("tpl-check").content.cloneNode(true));
    else if (item.group === "ready") span(row, item.partial ? "dot partial" : "dot");
    if (!item.disabledReason) {
      row.onpointermove = () => highlight(row);
      row.onclick = () => choose(item);
    }
    list.append(row);
  }

  function scrollEdges() {
    list.dataset.top = String(list.scrollTop > 1);
    list.dataset.bottom = String(list.scrollHeight - list.scrollTop > list.clientHeight + 1);
  }

  function renderList() {
    const needle = filter.value.trim().toLocaleLowerCase();
    const c = copy();
    const labels = catalog?.picker;
    const title = labels?.[menu] ?? c[menu] ?? c.loading;
    get("picker-title").textContent = title;
    filter.placeholder = labels?.[`${menu}Search`] ?? c.search;
    filter.setAttribute("aria-label", filter.placeholder);
    list.setAttribute("aria-label", title);
    const summary = get("summary");
    summary.replaceChildren();
    if (menu === "agent" && catalog?.executors.some((e) => !e.disabledReason)) span(summary, "dot");
    if (menu === "model") {
      symbol(span(summary, "symbol"), agent(), "agent");
      span(summary, "label", agent()?.label);
    }
    const count = {
      project: labels?.projectCount,
      workspace: project()?.badge,
      agent: labels?.ready,
      model: labels?.count,
    };
    if (count[menu]) span(summary, "count", count[menu]);
    summary.hidden = !summary.hasChildNodes();
    get("clear-filter").hidden = !filter.value;
    describe(get("clear-filter"), labels?.clear ?? c.search);
    get("back").hidden = menu !== "model" || !hasLevels(currentModel());
    describe(get("back"), labels?.effort ?? c.model);
    get("native").hidden = menu !== "model" || (!model() && !effort && fast === undefined);
    describe(get("native"), labels?.native ?? c.autoModel);
    const matches = (item) =>
      [item.label, item.detail, item.branch, item.id].some((s) => s?.toLocaleLowerCase().includes(needle));
    const rows = options().filter((item) => !needle || matches(item) || item.workspaces?.some(matches));
    const previous = active?.id;
    list.replaceChildren();
    if (menu === "agent" && rows.some((row) => row.group && row.group !== "ready")) {
      for (const key of ["ready", "setup", "more"]) {
        const group = rows.filter((r) => r.group === key);
        if (!group.length) continue;
        const heading = span(list, "group");
        heading.setAttribute("role", "presentation");
        span(heading, "label", labels?.groups[key]);
        span(heading, "num", group.length.toLocaleString(document.documentElement.lang));
        for (const item of group) appendOption(item);
      }
    } else {
      for (const item of rows) appendOption(item);
    }
    list.setAttribute("aria-busy", String(loading));
    empty.hidden = rows.length > 0;
    empty.textContent = loading
      ? c.loading
      : menu === "companion" && !needle
        ? c.noPets
        : menu === "workspace" && !needle
          ? (labels?.noWorkspaces ?? c.noMatches)
          : c.noMatches;
    const current = previous && get(previous);
    const selected = list.querySelector('[aria-selected="true"][aria-disabled="false"]');
    if (!previous && !needle && menu !== "agent" && selected) {
      list.scrollTop = selected.offsetTop - list.offsetTop - (list.clientHeight - selected.offsetHeight) / 2;
    }
    highlight(
      (current?.getAttribute("aria-disabled") === "false" && current) ||
        selected ||
        list.querySelector('[aria-disabled="false"]'),
      true,
    );
    scrollEdges();
  }

  function updateLevel(m) {
    const level = selectedLevel(m);
    if (!level) return;
    const index = m.efforts.indexOf(level);
    range.value = String(index);
    range.setAttribute("aria-valuetext", level.label);
    get("effort").style.setProperty("--p", String(index / Math.max(1, m.efforts.length - 1)));
    get("effort").dataset.tier = level.tier;
    const meter = get("meter");
    meter.dataset.level = String(level.level);
    const bars = level.level === 0 ? 0 : Math.max(1, level.level - 1);
    Array.from(meter.children).forEach((bar, i) => {
      bar.dataset.on = String(i < bars);
    });
    for (const [i, stop] of Array.from(get("stops").children).entries()) {
      stop.dataset.active = String(i === index);
      stop.setAttribute("aria-pressed", stop.dataset.active);
      const dot = get("dots").children[i];
      dot.dataset.on = String(i <= index);
      dot.dataset.current = String(i === index);
    }
    get("reset-effort").hidden = !m.defaultEffort || m.defaultEffort === level.id;
    get("default-at").hidden = m.defaultEffort !== level.id;
    const value = get("level");
    const last = Number(value.dataset.index);
    value.dataset.index = String(index);
    value.dataset.tier = level.tier;
    value.replaceChildren();
    const label = span(value, "effort-badge-val", level.label);
    if (last !== index) label.dataset.dir = last < index ? "up" : "down";
    badge(get("tier-badge"), level);
  }

  function changeLevel(index) {
    const m = currentModel();
    if (!m?.efforts?.[index]) return;
    selectedAgent = catalog.executor;
    selectedModel = model();
    effort = m.efforts[index].id;
    updateLevel(m);
    describe(buttons.model, [copy().model, m.label, selectedLevel(m).label].join(" · "));
  }

  function renderLevels(m) {
    const labels = catalog.picker;
    const browse = get("browse-models");
    symbol(browse.querySelector(".symbol"), agent(), "agent");
    browse.querySelector(".label").textContent = m.label;
    browse.querySelector(".meta").textContent = [agent()?.label, labels?.switch].filter(Boolean).join(" · ");
    describe(browse, [labels?.switch ?? labels?.model, m.label].join(" · "));
    const speed = get("fast");
    speed.hidden = !m.supportsFast;
    speed.setAttribute("aria-pressed", String(fast ?? m.fast));
    describe(speed, (fast ?? m.fast) ? labels?.fastOn : labels?.fastOff);
    get("effort").hidden = !(m.efforts?.length > 1);
    if (get("effort").hidden) return;
    get("effort-title").textContent = labels?.effort;
    get("reset-effort").textContent = labels?.reset;
    get("default-at").querySelector("span").textContent = labels?.defaultAt;
    const control = get("effort-control");
    control.style.setProperty("--effort-count", String(m.efforts.length));
    control.dataset.dense = String(m.efforts.length >= 6);
    const dots = get("dots");
    dots.replaceChildren();
    range.max = String(m.efforts.length - 1);
    const stops = get("stops");
    stops.replaceChildren();
    for (const [i, level] of m.efforts.entries()) {
      const stop = document.createElement("button");
      stop.type = "button";
      stop.tabIndex = -1;
      const dot = document.createElement("i");
      dot.style.left = `${(100 * i) / (m.efforts.length - 1)}%`;
      dot.dataset.default = String(level.id === m.defaultEffort);
      dots.append(dot);
      stop.className = "effort-stop";
      span(stop, "effort-stop-lbl", level.stop ?? level.label);
      if (level.id === m.defaultEffort) span(stop, "effort-stop-def");
      stop.title = level.label;
      stop.onclick = () => changeLevel(i);
      stops.append(stop);
    }
    updateLevel(m);
  }

  function render() {
    const m = currentModel();
    const levels = menu === "model" && !browsing && hasLevels(m);
    get("browse").hidden = levels;
    get("levels").hidden = !levels;
    if (levels) renderLevels(m);
    else renderList();
  }
  function focusView() {
    if (!get("levels").hidden) {
      (get("effort").hidden ? get("browse-models") : range).focus({ preventScroll: true });
    } else filter.focus({ preventScroll: true });
  }

  function resetFilter() {
    filter.value = "";
    highlight(null);
    list.scrollTop = 0;
    list.parentElement.style.removeProperty("min-height");
  }

  function navigate(browse) {
    resetFilter();
    browsing = browse;
    render();
    focusView();
  }

  async function refresh() {
    const request = ++revision;
    loading = true;
    notice.hidden = true;
    changed();
    list.setAttribute("aria-busy", "true");
    try {
      const next = await api.catalog({
        ...scope,
        executor: selectedAgent,
        model: selectedModel,
        hydrate: menu === "model",
        portraits: target === "companion",
      });
      if (request !== revision) return;
      if (!next) throw new Error();
      catalog = next;
      // Pin the shown destination while typing, even if the active Workbench tab changes.
      if (target === "new" && !scope) scope = workspace()?.scope;
      notice.hidden = !missingSelection();
    } catch {
      if (request === revision) notice.hidden = false;
    } finally {
      if (request === revision) {
        loading = false;
        const wasBrowsing = get("levels").hidden;
        localize();
        if (menu && wasBrowsing !== get("levels").hidden) focusView();
        changed();
      }
    }
  }

  function close(focus = true) {
    if (!menu) return;
    buttons[menu].setAttribute("aria-expanded", "false");
    menu = undefined;
    panel.inert = true;
    if (focus) prompt.focus({ preventScroll: true });
  }

  function clearTier() {
    effort = undefined;
    fast = undefined;
  }

  function choose(item) {
    if (!menu) return;
    if (menu === "project" || menu === "workspace") {
      const next =
        menu === "project" ? item.workspaces.find((w) => w.scope.workspaceId === item.defaultWorkspaceId) : item;
      if (!next || next.disabledReason) return;
      // Match the composer: a manual choice stays in the same Host, defaults follow the checkout.
      if (next.scope.hostId !== scope?.hostId || next.scope.dataEpoch !== scope?.dataEpoch) {
        selectedAgent = undefined;
        selectedModel = undefined;
        clearTier();
      }
      scope = next.scope;
      explicitScope = true;
      close();
      localize();
      void refresh();
      return;
    }
    if (menu === "model") {
      selectedAgent = catalog.executor;
      if (item.id !== model() || item.id === null) clearTier();
      selectedModel = item.id;
      if (item.id === null) {
        close();
        void refresh();
        return;
      }
      if (hasLevels(item) || item.dynamic) {
        navigate(false);
        localize();
        void refresh();
        return;
      }
    } else if (menu === "agent") {
      if (item.id !== (selectedAgent ?? catalog.executor)) {
        selectedModel = undefined;
        clearTier();
      }
      selectedAgent = item.id;
      close();
      void refresh();
      return;
    } else selectedPet = item.ref;
    close();
    notice.hidden = !missingSelection();
    localize();
    changed();
  }

  for (const [key, button] of Object.entries(buttons)) {
    button.onclick = () => {
      if (menu === key) return close();
      const wasOpen = !!menu;
      menu = key;
      panel.dataset.menu = menu;
      panel.style.setProperty("--anchor", `${button.offsetLeft + button.offsetWidth / 2}px`);
      resetFilter();
      browsing = false;
      panel.inert = false;
      localize();
      focusView();
      if (wasOpen) appear(get("levels").hidden ? get("browse") : get("levels"));
      void refresh();
    };
  }
  function search() {
    if (filter.value && !list.parentElement.style.minHeight) {
      list.parentElement.style.minHeight = `${list.parentElement.offsetHeight}px`;
    }
    if (!filter.value) resetFilter();
    highlight(null);
    list.scrollTop = 0;
    browsing = true;
    render();
    filter.focus({ preventScroll: true });
  }
  filter.oninput = search;
  get("clear-filter").onclick = () => {
    filter.value = "";
    search();
  };
  list.onscroll = scrollEdges;
  get("retry").onclick = () => void refresh();
  get("native").onclick = () => choose({ id: null });
  get("back").onclick = () => navigate(false);
  get("browse-models").onclick = () => navigate(true);
  range.oninput = () => changeLevel(Number(range.value));
  range.onpointerdown = () => {
    get("effort").dataset.dragging = "true";
  };
  range.onpointerup =
    range.onpointercancel =
    range.onblur =
      () => {
        delete get("effort").dataset.dragging;
      };
  get("reset-effort").onclick = () => {
    const m = currentModel();
    changeLevel(m.efforts.findIndex((e) => e.id === m.defaultEffort));
    range.focus();
  };
  get("fast").onclick = () => {
    selectedAgent = catalog.executor;
    selectedModel = model();
    fast = !(fast ?? currentModel().fast);
    localize();
  };

  document.addEventListener("pointerdown", (event) => {
    if (menu && !panel.contains(event.target) && !event.target.closest(".pick, #retry")) close(false);
  });

  function keydown(event) {
    if (!menu) return false;
    if (event.key === "Escape" && filter.value) {
      filter.value = "";
      search();
    } else if (event.key === "Escape") close();
    else if (event.key === "Tab") {
      const stops = Array.from(panel.querySelectorAll("button:not([tabindex='-1']),input")).filter(
        (el) => !el.closest("[hidden]"),
      );
      const next = stops[stops.indexOf(document.activeElement) + (event.shiftKey ? -1 : 1)];
      if (next) next.focus({ preventScroll: true });
      else close();
    } else if (!get("levels").hidden) {
      if (event.key === "Enter" && event.target === range) close();
      else if (event.key.length === 1 && event.key !== " " && !event.metaKey && !event.altKey && !event.ctrlKey) {
        navigate(true);
        filter.value = event.key;
        search();
      } else return false;
    } else if (event.key === "Enter" && event.target === filter) active?.click();
    else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const rows = Array.from(list.querySelectorAll('[aria-disabled="false"]'));
      const index = rows.indexOf(active);
      if (rows.length) highlight(rows[(index + (event.key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length], true);
    } else return false;
    event.preventDefault();
    return true;
  }

  // Replays on every reveal, including a reused native window. The height transition itself
  // is CSS-driven, so a second click can reverse a closing panel at its current height.
  function appear(el) {
    if (!el.animate || !el.getAnimations || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (const animation of el.getAnimations()) animation.cancel();
    const style = window.getComputedStyle(el);
    const duration = Number.parseFloat(style.getPropertyValue("--motion-overlay"));
    if (!Number.isFinite(duration) || duration <= 0) return;
    el.animate(
      [
        { opacity: 0.25, transform: "translateY(-5px) scale(.985)" },
        { opacity: 1, transform: "none" },
      ],
      {
        duration,
        easing: style.getPropertyValue("--ease-expo"),
      },
    );
  }

  return {
    localize,
    close,
    show(hasDraft) {
      close(false);
      if (!hasDraft && !explicitScope && !selectedAgent) scope = undefined;
      appear(get("card"));
      void refresh();
    },
    keydown,
    target(next) {
      close();
      target = next;
      localize();
      void refresh();
    },
    canOpen() {
      return !loading && notice.hidden && !!catalog && (target === "new" ? !!scope : !!pet());
    },
    reset() {
      scope = undefined;
      explicitScope = false;
      selectedAgent = undefined;
      selectedModel = undefined;
      selectedPet = undefined;
      clearTier();
    },
    failed() {
      notice.hidden = false;
    },
    selection() {
      if (target === "companion") return { companionRef: pet()?.ref };
      return {
        ...scope,
        ...(catalog.executor ? { executor: catalog.executor, model: model() } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(fast !== undefined ? { fast } : {}),
      };
    },
  };
}
