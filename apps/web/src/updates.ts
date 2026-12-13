import type { HostedWebRelease, WebUpdateStatus, WebUpdates } from "@ramulus/workbench-ui";

const DEFERRED_BUILD = "ramulus.web.deferredUpdate";
const CHECK_INTERVAL = 12 * 60 * 60 * 1000;

// Keep old, self-hosted and tagged builds working. Never accept a URL from an update.
function hostedRelease(value: unknown): HostedWebRelease | undefined {
  const entry = value as Partial<HostedWebRelease> | null;
  const sha = /^[a-f0-9]{40}$/;
  if (
    !entry ||
    typeof entry.version !== "string" ||
    !/^\d{4}\.\d{2}\.\d{2}\.[1-9]\d{0,5}$/.test(entry.version) ||
    typeof entry.revision !== "string" ||
    !sha.test(entry.revision) ||
    typeof entry.previous !== "string" ||
    !sha.test(entry.previous) ||
    !["quiet", "feature", "important"].includes(entry.level ?? "") ||
    !Array.isArray(entry.notes) ||
    entry.notes.length > 50 ||
    !entry.notes.every((note) =>
      [note?.en, note?.["zh-CN"]].every((s) => typeof s === "string" && s.trim() && s.length <= 160),
    )
  )
    return undefined;
  return entry as HostedWebRelease;
}

export function documentRelease(): HostedWebRelease | undefined {
  const content = document.querySelector<HTMLMetaElement>('meta[name="ramulus-web-release"]')?.content;
  if (!content) return undefined;
  try {
    return hostedRelease(JSON.parse(decodeURIComponent(content)));
  } catch {
    return undefined;
  }
}

// Ask the installed worker itself. The server may already be serving a newer release.
function readBuild(worker: ServiceWorker) {
  return new Promise<{ id: string; release: NonNullable<WebUpdateStatus["release"]> }>((resolve) => {
    const channel = new MessageChannel();
    const timeout = setTimeout(() => finish(null), 1500);
    function finish(data: { id?: unknown; release?: Partial<NonNullable<WebUpdateStatus["release"]>> } | null) {
      clearTimeout(timeout);
      channel.port1.close();
      const release = data?.release;
      const hosted = hostedRelease(release?.hosted);
      resolve({
        id: typeof data?.id === "string" ? data.id : "",
        release: {
          version: typeof release?.version === "string" ? release.version : "",
          summary: typeof release?.summary === "string" ? release.summary.trim().slice(0, 160) : "",
          important: release?.important === true,
          ...(hosted && hosted.version === release?.version && (hosted.level === "important") === release.important
            ? { hosted }
            : {}),
        },
      });
    }
    channel.port1.onmessage = (event) => finish(event.data);
    try {
      worker.postMessage({ type: "ramulus:update-info" }, [channel.port2]);
    } catch {
      finish(null);
    }
  });
}

export function createWebUpdates(workers: ServiceWorkerContainer, reload: () => void) {
  const listeners = new Set<() => void>();
  let registration: ServiceWorkerRegistration | undefined;
  let controller = workers.controller;
  let candidate: ServiceWorker | undefined;
  let buildId = "";
  let state: WebUpdateStatus = { state: "idle" };
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let lastCheck = Date.now();
  let canReload: (() => boolean) | undefined;
  let checkRequest = 0;

  function publish(next: WebUpdateStatus) {
    state = next;
    for (const listener of listeners) listener();
  }

  function present(worker: ServiceWorker) {
    if (candidate === worker) return;
    candidate = worker;
    buildId = "";
    clearTimeout(deadline);
    canReload = undefined;
    publish({ state: "checking" });
    void readBuild(worker).then(({ id, release }) => {
      if (candidate !== worker) return;
      buildId = id;
      let deferred = false;
      try {
        deferred = !!id && localStorage.getItem(DEFERRED_BUILD) === id;
      } catch {
        // In restricted storage contexts Later still works for this page.
      }
      publish({ state: "ready", release, deferred });
    });
  }

  function inspect() {
    if (workers.controller && registration?.waiting) present(registration.waiting);
    else if (candidate?.state === "redundant") {
      candidate = undefined;
      canReload = undefined;
      clearTimeout(deadline);
      publish({ state: "idle" });
    }
  }

  function watchInstallation() {
    const worker = registration?.installing;
    worker?.addEventListener("statechange", () => {
      inspect();
      if (candidate || state.state !== "checking") return;
      if (worker.state === "activated" || worker.state === "redundant") {
        clearTimeout(deadline);
        publish({ state: worker.state === "activated" ? "current" : "checkFailed" });
      }
    });
    inspect();
  }

  function check() {
    if (candidate || state.state === "checking") return;
    lastCheck = Date.now();
    const request = ++checkRequest;
    publish({ state: "checking" });
    deadline = setTimeout(() => {
      checkRequest++;
      if (!candidate) publish({ state: "checkFailed" });
    }, 30_000);
    const operation = registration ? registration.update() : register();
    void operation
      .then(() => {
        if (request !== checkRequest) return;
        inspect();
        if (!candidate && !registration?.installing && state.state === "checking") {
          clearTimeout(deadline);
          publish({ state: "current" });
        }
      })
      .catch(() => {
        if (!candidate && request === checkRequest) {
          clearTimeout(deadline);
          publish({ state: "checkFailed" });
        }
      });
  }

  function finishActivation() {
    clearTimeout(deadline);
    const allowed = canReload?.();
    canReload = undefined;
    if (allowed) reload();
    else publish({ ...state, state: "ready" });
  }

  const updates: WebUpdates = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: () => state,
    check,
    defer() {
      if (!state.release || state.state === "applying") return;
      publish({ ...state, deferred: true });
      try {
        if (buildId) localStorage.setItem(DEFERRED_BUILD, buildId);
      } catch {
        // The in-memory state is sufficient for this tab.
      }
    },
    apply(allowed) {
      if (!candidate || !state.release || state.state === "applying" || !allowed()) return;
      canReload = allowed;
      publish({ ...state, state: "applying" });
      if (workers.controller === candidate) {
        finishActivation();
        return;
      }
      const fail = () => {
        canReload = undefined;
        publish({ ...state, state: "applyFailed" });
      };
      try {
        candidate.postMessage({ type: "ramulus:activate-update" });
        deadline = setTimeout(fail, 10_000);
      } catch {
        fail();
      }
    },
  };

  let registrationTask: Promise<void> | undefined;
  function register() {
    registrationTask ??= workers
      .register("/sw.js", { scope: "/" })
      .then(attach)
      .catch((error) => {
        registrationTask = undefined;
        throw error;
      });
    return registrationTask;
  }

  function attach(reg: ServiceWorkerRegistration) {
    registration = reg;
    workers.addEventListener("controllerchange", () => {
      const previous = controller;
      controller = workers.controller;
      if (!previous || !controller || previous === controller) return;
      if (controller === candidate && canReload) finishActivation();
      else present(reg.waiting ?? controller);
    });
    reg.addEventListener("updatefound", watchInstallation);
    watchInstallation();
    window.addEventListener("storage", (event) => {
      if (event.key === DEFERRED_BUILD && buildId && event.newValue === buildId && state.state === "ready") {
        publish({ ...state, deferred: true });
      }
    });
    const checkIfDue = () => {
      if (document.hidden || !navigator.onLine || Date.now() - lastCheck < CHECK_INTERVAL) return;
      if (!candidate) check();
      else if (state.state !== "applying") {
        // A deferred build can be superseded by an important fix. Keep it usable while checking.
        lastCheck = Date.now();
        void reg.update().catch(() => {});
      }
    };
    document.addEventListener("visibilitychange", checkIfDue);
    setInterval(checkIfDue, CHECK_INTERVAL);
  }

  return { updates, register };
}
