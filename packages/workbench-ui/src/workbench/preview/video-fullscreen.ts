// Also serialized into the GenUI sandbox. Keep each function independent of module scope.
type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitFullscreenEnabled?: boolean;
  webkitExitFullscreen?: () => void;
};

export function fullscreenElement(doc: FullscreenDocument) {
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

export async function exitFullscreen(doc: FullscreenDocument) {
  if (doc.fullscreenElement) await doc.exitFullscreen();
  else if (doc.webkitFullscreenElement && doc.webkitExitFullscreen) await doc.webkitExitFullscreen();
}

/** A WebView may expose the API but never settle its promise. Observe the actual
 * transition, bound each attempt and ignore stale failures after retry/disposal. */
export function createVideoFullscreenRequest(
  stage: HTMLElement & { webkitRequestFullscreen?: () => void },
  video: HTMLVideoElement & { webkitEnterFullscreen?: () => void; webkitDisplayingFullscreen?: boolean },
  lifetime: AbortSignal,
  fallback: () => void,
) {
  const doc: FullscreenDocument = stage.ownerDocument;
  let pending: AbortController | undefined;
  return () => {
    if (pending || lifetime.aborted || !video.isConnected || doc.hidden) return;
    const attempt = new AbortController();
    pending = attempt;
    const { signal } = attempt;
    const active = () =>
      doc.fullscreenElement === stage || doc.webkitFullscreenElement === stage || video.webkitDisplayingFullscreen;
    const finish = () => {
      attempt.abort();
      clearTimeout(timer);
      lifetime.removeEventListener("abort", finish);
      pending = undefined;
    };
    const fail = () => {
      if (signal.aborted) return;
      finish();
      if (!active() && video.isConnected && !doc.hidden) fallback();
    };
    const timer = setTimeout(fail, 2000);
    lifetime.addEventListener("abort", finish, { once: true });
    doc.addEventListener("visibilitychange", finish, { signal });
    for (const event of ["fullscreenchange", "webkitfullscreenchange"]) {
      doc.addEventListener(
        event,
        () => {
          if (active()) finish();
        },
        { signal },
      );
    }
    for (const event of ["fullscreenerror", "webkitfullscreenerror"]) stage.addEventListener(event, fail, { signal });
    video.addEventListener("webkitbeginfullscreen", finish, { signal });
    try {
      if (doc.fullscreenEnabled !== false && typeof stage.requestFullscreen === "function") {
        void stage.requestFullscreen()?.catch(fail);
      } else if (doc.webkitFullscreenEnabled && stage.webkitRequestFullscreen && doc.webkitExitFullscreen) {
        stage.webkitRequestFullscreen();
      } else if (video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen();
      } else {
        fail();
      }
    } catch {
      fail();
    }
  };
}
