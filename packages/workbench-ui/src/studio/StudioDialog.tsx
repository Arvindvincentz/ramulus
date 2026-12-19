import type { StudioAsset, StudioCapture, StudioProject, StudioRequest, StudioResult } from "@ramulus/core";
import { isBuiltinSkillEnabled } from "@ramulus/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import type { T } from "../i18n.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { WizardOptionCard, WizardOptionGroup, WizardStep } from "../ui/Wizard.tsx";
import { CameraSettings, useCameras } from "./CameraSettings.tsx";
import { CaptureSetup } from "./CaptureSetup.tsx";
import { type CameraFile, CameraTrack, cameraHeights } from "./camera.ts";
import { recorder, type StudioStep, studioOutlet } from "./float.ts";
import { ProjectShelf, SourceInput, StudioAssetShelf } from "./ProjectShelf.tsx";
import { StudioEditor } from "./StudioEditor.tsx";
import { StudioNotes } from "./StudioNotes.tsx";
import "./studio.css";

const messages = new Map<string, Parameters<T>[0]>([
  ["studio_invalid_wallpaper", "studio.shelf.wallpaper"],
  ["studio_marker_review", "studio.markerReview"],
  ["studio_marker_private", "studio.markerPrivate"],
  ["studio_audio_missing", "studio.studio_audio_missing"],
  ["studio_system_audio_protected", "studio.systemProtected"],
  ["studio_camera_pending", "studio.studio_camera_pending"],
  ["studio_transcription_unavailable", "studio.studio_transcription_unavailable"],
  ["clicks_unavailable", "studio.clicks_unavailable"],
  ["clicks_limited", "studio.clicks_limited"],
  ["camera_unavailable", "studio.camera_unavailable"],
  ["camera_cutout_fallback", "studio.camera_cutout_fallback"],
  ["cursor_embedded", "studio.cursor_embedded"],
  ["audio_duration_mismatch", "studio.audio_duration_mismatch"],
  ["black_intervals", "studio.black_intervals"],
  ["silent_audio", "studio.silent_audio"],
  ["check_loudness", "studio.check_loudness"],
  ["preview_oversized", "studio.preview_oversized"],
  ["captions_external", "studio.captions_external"],
  ["preview_failed", "studio.preview_failed"],
  ["gif_no_audio", "studio.gif_no_audio"],
  ["studio_interrupted", "studio.studio_interrupted"],
  ["studio_recording_interrupted", "studio.studio_recording_interrupted"],
  ["studio_processing_failed", "studio.studio_processing_failed"],
  ["studio_agent_unavailable", "studio.studio_agent_unavailable"],
  ["codex", "studio.codex"],
  ["analyze", "studio.analyze"],
  ["render", "studio.render"],
]);
const message = (code: string, t: T) => {
  const key = messages.get(code);
  return key ? t(key) : code;
};
const opened = new WeakSet<ShellApi>();
export function openStudioDialog(api: ShellApi, workspace: string, agentId: string | null, id?: string) {
  if (opened.has(api)) {
    void recorder()?.highlight?.();
    return;
  }
  if (api.host.directory && !api.host.directory.sourceForWorkspace(workspace)?.local) {
    api.overlays.toast(api.t("studio.localOnly"), { kind: "err" });
    return;
  }
  opened.add(api);
  const pop = (step?: StudioStep, projectId?: string, previous?: StudioCapture) =>
    api.overlays.dialog(
      () => (
        <StudioDialog
          workspace={workspace}
          initialAgent={agentId}
          initialId={projectId}
          first={step}
          previous={previous}
        />
      ),
      {
        title: api.t("studio.title"),
        cls: "wiz studio-dialog",
        closable: false,
        onClose: () => opened.delete(api),
      },
    );
  const bridge = recorder();
  if (!bridge?.prepare || id) {
    pop(undefined, id);
    return;
  }
  const outlet = studioOutlet(api);
  let closing = false;
  const finish = async (step?: StudioStep, projectId?: string, previous?: StudioCapture) => {
    if (closing) return;
    closing = true;
    outlet.set(null);
    try {
      await bridge.leave(!!step);
    } catch {
      /* The Workbench remains usable if native chrome is unavailable. */
    }
    if (step) pop(step, projectId, previous);
    else opened.delete(api);
  };
  outlet.set(
    <StudioDialog
      workspace={workspace}
      initialAgent={agentId}
      initialId={undefined}
      first="record"
      finishQuick={finish}
    />,
  );
}

type Control = "restart" | "pause" | "resume" | "stop" | "mark" | "save" | "togglePreview" | "disableCamera";
type Upload = { project: StudioProject; take: string; file: CameraFile };
function changed(project: StudioProject, capture?: StudioCapture) {
  window.dispatchEvent(new CustomEvent("ramulus:studio-changed", { detail: { project, capture } }));
}

function StudioDialog({
  workspace,
  initialAgent,
  initialId,
  first,
  previous,
  finishQuick,
}: {
  first?: StudioStep | undefined;
  previous?: StudioCapture | undefined;
  finishQuick?: (step?: StudioStep, projectId?: string, previous?: StudioCapture) => Promise<void>;
  workspace: string;
  initialAgent: string | null;
  initialId: string | undefined;
}) {
  const api = useShell();
  const client = api.host.client;
  const t = useT();
  const locale = useLocale();
  const agents = useHostTree((s) => s.agents).filter(
    (a) =>
      a.workspaceId === workspace &&
      a.executor === "codex" &&
      !a.archived &&
      !a.nativeSubagent &&
      a.permissionMode !== "read-only" &&
      !a.scopeFence &&
      isBuiltinSkillEnabled("ramulus-video-studio", a.builtinSkills),
  );
  // Explicit opt-in before any material is shared with Codex.
  const [agent, setAgent] = useState("");
  const selected = agents.find((a) => a.id === agent);
  const localWallpapers = useRef(new Map<string, File[]>());
  const [projects, setProjects] = useState<StudioProject[]>([]);
  const [caps, setCaps] = useState<StudioResult["capabilities"]>();
  const [current, setCurrent] = useState<StudioProject>();
  const [step, setStep] = useState<StudioStep>(first ?? "recent");
  const [paths, setPaths] = useState({ screen: "", camera: "", mic: "", system: "", subtitles: "" });
  const [assets, setAssets] = useState<StudioAsset[]>([]);
  const [assetTarget, setAssetTarget] = useState<"screen" | "camera" | "mic" | "system" | "subtitles">("screen");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Upload>();
  const owned = useRef<string | null>(null);
  const detachedCamera = useRef<Promise<CameraFile> | undefined>(undefined);
  const closing = useRef(false);
  const [windowSelected, setWindowSelected] = useState(false);
  const [capture, setCapture] = useState<StudioCapture | undefined>(previous);
  const [hidden, setHidden] = useState(false);
  const [hasCamera, setHasCamera] = useState(false);
  const [cameraId, setCameraId] = useState("");
  const [resolution, setResolution] = useState(1080);
  const retryCamera = useRef<{ id: string; height: number } | null>(null);
  const onCameraLost = useRef(() => {});
  const [camera] = useState(() => new CameraTrack(() => onCameraLost.current()));
  const device = hasCamera ? camera.device : undefined;
  const cameras = useCameras(device);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const live = useRef<StudioProject | undefined>(undefined);
  const workspaceName = useHostTree((s) => s.workspaces.find((w) => w.id === workspace)?.name ?? "");
  const agentOpts = selected ? { agentId: selected.id } : {};
  const active = current?.status === "recording" || current?.status === "paused";
  const claimCapture = useCallback(async () => {
    if ((await recorder()?.claimCapture?.()) === false) throw new Error(t("window.captureOwner"));
    if (!mounted.current) {
      await recorder()?.leave(false);
      return false;
    }
    return true;
  }, [t]);

  const apply = useCallback(
    (data: StudioResult, recording?: StudioCapture) => {
      const p = data.projects[0];
      if (!p) throw new Error(t("err.notFound"));
      const capturing = p.status === "recording" || p.status === "paused";
      const wasLive = live.current?.id === p.id;
      live.current = capturing ? p : undefined;
      if (capturing || wasLive) changed(p, recording);
      if (wasLive && !capturing && owned.current === p.id && !busyRef.current) {
        camera.release();
        setHasCamera(false);
      }
      setCaps(data.capabilities);
      setProjects((list) => [p, ...list.filter((item) => item.id !== p.id)]);
      setCurrent(p);
      return p;
    },
    [camera, t],
  );
  const upload = useCallback(
    async (u: Upload) => {
      if (!u.file.blob.size) throw new Error(t("studio.cameraLost"));
      const result = await client.studioCamera(workspace, u.project.id, u.take, u.file.blob, u.file.offsetMs);
      setPending(undefined);
      return apply(result);
    },
    [client, workspace, t, apply],
  );
  const finish = useCallback(
    async (p: StudioProject, pause: boolean, autoEdit: boolean, agentId?: string) => {
      const recording = detachedCamera.current ?? camera.finish();
      detachedCamera.current = recording;
      setHasCamera(false);
      const options = agentId ? { agentId } : {};
      const data = await client
        .studio(
          workspace,
          pause
            ? { action: "pause", id: p.id }
            : { action: "stop", id: p.id, autoEdit: autoEdit && !recording, ...options },
        )
        .catch(async (err) => {
          // A failed response does not imply that the driver is still recording.
          // Reconcile before asking for retry, retaining the precise camera blob.
          const recovery = await client.studio(workspace, { action: "get", id: p.id });
          const outcome = recovery.projects[0];
          if (!outcome || outcome.status === p.status || outcome.status === "failed") throw err;
          return recovery;
        });
      const saved = apply(data);
      if (!recording) return;
      const take = saved.takes.at(-1);
      if (!take || p.takes.some((item) => item.id === take.id)) throw new Error(t("studio.cameraLost"));
      const u = { file: await recording, project: saved, take: take.id };
      setPending(u);
      detachedCamera.current = undefined;
      await upload(u);
      if (autoEdit && !pause) apply(await client.studio(workspace, { action: "analyze", id: p.id, ...options }));
    },
    [camera, client, workspace, apply, upload, t],
  );
  const onExit = useRef(() => {});
  onExit.current = () => {
    const p = live.current;
    if (p && owned.current === p.id && !busyRef.current && !closing.current) {
      closing.current = true;
      void finish(p, false, false).catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
    } else camera.release();
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      onExit.current();
      if (!finishQuick && !live.current && !busyRef.current)
        void recorder()
          ?.leave(false)
          .catch(() => {});
    };
  }, [finishQuick]);
  const run = useCallback(
    async (fn: () => Promise<unknown>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      retryCamera.current = null;
      setBusy(true);
      setError("");
      try {
        await fn();
      } catch (err) {
        setError(formatUserError(err, t));
        if (!mounted.current) api.overlays.toast(formatUserError(err, t), { kind: "err" });
      } finally {
        busyRef.current = false;
        setBusy(false);
        if (!mounted.current) onExit.current();
      }
    },
    [api, t],
  );
  const request = (input: StudioRequest) =>
    run(async () => {
      const data = await client.studio(workspace, input);
      const project = data.projects[0];
      if (project && (project.status === "recording" || project.status === "paused") && !(await claimCapture())) return;
      return apply(data);
    });
  const [reload, setReload] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry explicitly invalidates the project list.
  useEffect(() => {
    const ac = new AbortController();
    setError("");
    void client
      .studio(workspace, { action: "list" }, ac.signal)
      .then(async (data) => {
        if (ac.signal.aborted) return;
        const found =
          data.projects.find((p) => p.status === "recording" || p.status === "paused") ??
          data.projects.find((p) => p.id === initialId);
        if (found && (found.status === "recording" || found.status === "paused")) {
          if (!(await claimCapture()) || ac.signal.aborted) return;
        }
        setProjects(data.projects);
        setCaps(data.capabilities);
        void client
          .studioAssets(workspace, ac.signal)
          .then((items) => {
            if (!ac.signal.aborted) setAssets(items);
          })
          .catch(() => {});
        if (finishQuick && (found || !data.capabilities.recording)) {
          void finishQuick(found || data.projects.length ? "recent" : "import", found?.id);
          return;
        }
        if (found) apply({ ...data, projects: [found] });
        else if (!first && !data.projects.length) setStep(data.capabilities.recording ? "record" : "import");
      })
      .catch((err) => {
        if (!ac.signal.aborted) setError(formatUserError(err, t));
      });
    return () => ac.abort();
  }, [client, workspace, initialId, apply, t, reload, first, finishQuick, claimCapture]);
  // Desktop controls can act even while another application is frontmost.
  const [refresh, setRefresh] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry restarts polling after network failure.
  useEffect(() => {
    if (!current || (current.status !== "processing" && current.progress !== "codex" && !active) || busy) return;
    const ac = new AbortController();
    const id = window.setTimeout(() => {
      void client
        .studio(workspace, { action: "get", id: current.id }, ac.signal)
        .then((data) => {
          if (!ac.signal.aborted && !busyRef.current) {
            const next = data.projects[0];
            if (next && next.status === current.status && next.updatedAt === current.updatedAt) {
              setRefresh((v) => v + 1);
            } else apply(data);
          }
        })
        .catch((err) => {
          if (!ac.signal.aborted) setError(formatUserError(err, t));
        });
    }, 1600);
    return () => {
      window.clearTimeout(id);
      ac.abort();
    };
  }, [current, client, workspace, apply, t, busy, refresh, active]);
  useEffect(() => {
    const hide = () => {
      if (camera.ready) {
        camera.preview(false);
        setHidden(true);
      }
    };
    window.addEventListener("ramulus:studio-preview-hide", hide);
    return () => window.removeEventListener("ramulus:studio-preview-hide", hide);
  }, [camera]);
  const togglePreview = () => {
    if (!camera.ready) return;
    camera.preview(!camera.previewVisible);
    setHidden(!camera.previewVisible);
  };
  async function openCamera(id: string, height: number) {
    if (!(await claimCapture())) return false;
    try {
      if (!(await camera.open(id, height, !hidden))) return false;
      if (!mounted.current || !camera.ready) return false;
      setCameraId(camera.device?.id ?? id);
      setResolution(height);
      setHasCamera(true);
      return true;
    } catch {
      retryCamera.current = { id, height };
      throw new Error(t(camera.ready ? "studio.device.switchFailed" : "studio.cameraLost"));
    }
  }
  const launch = (next: StudioCapture) =>
    run(async () => {
      if (!next.camera) release();
      if (next.camera && !camera.ready) {
        // Only a paused take can legitimately start without an open camera.
        if (current?.status !== "paused") throw new Error(t("studio.cameraLost"));
        if (!(await openCamera(cameraId, resolution))) return;
      }
      // ScreenCaptureKit needs the current preview's native window ID on every take.
      // Never reuse a previous take's ID after a pause or device switch.
      const { cameraWindowId: _previousWindow, notesWindowId: _oldNotes, ...fresh } = next;
      next = fresh;
      if (!next.targetId.startsWith("window:")) {
        const notesWindowId = await recorder()?.notesId?.(!!caps?.region);
        if (notesWindowId) next = { ...next, notesWindowId };
      }
      if (next.camera && !next.targetId.startsWith("window:") && camera.previewVisible) {
        const id = caps?.region
          ? await recorder()
              ?.previewId?.()
              .catch(() => null)
          : null;
        if (id) next = { ...next, cameraWindowId: id };
        else {
          camera.preview(false);
          setHidden(true);
        }
      }
      const input: StudioRequest =
        current?.status === "paused"
          ? { action: "resume", id: current.id, capture: next }
          : {
              action: "start",
              capture: next,
              title:
                name.trim() ||
                [workspaceName, new Date().toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })]
                  .filter(Boolean)
                  .join(" · ")
                  .slice(-160),
              ...agentOpts,
            };
      if (finishQuick) await recorder()?.conceal();
      if (!mounted.current) return;
      if (next.camera && !camera.ready) throw new Error(t("studio.cameraLost"));
      if (!(await claimCapture())) return;
      const result = await client.studio(workspace, input);
      setCapture(next);
      const p = apply(result, next);
      owned.current = p.id;
      if (next.camera && mounted.current) {
        try {
          camera.start(Math.max(0, Date.now() - (p.captureStartedAt ?? p.updatedAt)));
        } catch {
          await finish(p, false, false);
          throw new Error(t("studio.cameraLost"));
        }
      }
    });
  function disableCamera() {
    // Preserve footage up to the end of the camera track, even when the
    // device was unplugged or a screen recording continues without it.
    detachedCamera.current ??= camera.finish();
    retryCamera.current = null;
    setHasCamera(false);
    setCameraId("");
    setHidden(false);
    if (capture?.camera && current && active) {
      const { cameraWindowId: _previousWindow, ...rest } = capture;
      const next = { ...rest, camera: false };
      changed(current, next);
      setCapture(next);
    }
  }
  onCameraLost.current = () => {
    disableCamera();
    setError(t("studio.cameraLost"));
  };
  const control = (action: Control) => {
    if (!active || !current || busyRef.current || pending) return;
    if (action === "mark" && current.status === "recording")
      void run(async () => apply(await client.studio(workspace, { action: "mark", id: current.id }), capture));
    if (action === "resume" && current.status === "paused" && capture) void launch(capture);
    if (action === "restart" && capture)
      void run(async () => {
        await finish(current, false, false);
        if (!mounted.current) return;
        setCurrent(undefined);
        setAgent("");
        owned.current = null;
        setStep("record");
        setHidden(false);
      });
    if (action === "togglePreview" && hasCamera) togglePreview();
    if (action === "disableCamera" && capture?.camera) disableCamera();
    if (action === "stop" || action === "save" || (action === "pause" && current.status === "recording"))
      void run(() => finish(current, action === "pause", action === "stop", selected?.id));
  };
  const controlRef = useRef(control);
  controlRef.current = control;
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ id: string; action: Control }>).detail;
      if (detail?.id && detail.id === live.current?.id) controlRef.current(detail.action);
    };
    window.addEventListener("ramulus:studio-control", handler);
    return () => window.removeEventListener("ramulus:studio-control", handler);
  }, []);
  function release() {
    retryCamera.current = null;
    camera.release();
    setHasCamera(false);
    setCameraId("");
    setHidden(false);
  }
  function chooseCamera(enabled: boolean) {
    if (!enabled) return release();
    void run(() => openCamera(cameraId, resolution));
  }
  function configureCamera(id: string, height: number) {
    if (busyRef.current || !cameraHeights.some((h) => h === height)) return;
    if (id && !cameras.some((c) => c.id === id)) return;
    if (cameraId === id && resolution === height) return;
    if (!hasCamera) {
      setResolution(height);
      return;
    }
    void run(() => openCamera(id, height));
  }
  const cameraSettings = {
    cameras,
    cameraId,
    resolution,
    cameraActual: device?.actual ?? "",
    configureCamera,
    previewHidden: hidden,
    togglePreview,
  };
  const importTake = () => {
    const input: StudioRequest = {
      action: "import",
      screen: paths.screen.trim(),
      ...agentOpts,
      title: name.trim() || paths.screen.trim().split(/[\\/]/).at(-1)?.slice(0, 160),
    };
    for (const k of ["mic", "camera", "system", "subtitles"] as const) if (paths[k].trim()) input[k] = paths[k].trim();
    void request(input);
  };
  const importAssets = (files: FileList) =>
    void run(async () => {
      const imported: StudioAsset[] = [];
      for (const file of Array.from(files)) {
        imported.push(await client.studioImportAsset(workspace, file, file.name));
      }
      setAssets((currentAssets) => [
        ...imported,
        ...currentAssets.filter((asset) => !imported.some((item) => item.id === asset.id)),
      ]);
    });
  const selectAsset = (asset: StudioAsset) => {
    setPaths((currentPaths) => ({ ...currentPaths, [assetTarget]: asset.path }));
  };
  const deleteAsset = (asset: StudioAsset) =>
    void run(async () => {
      await client.studioDeleteAsset(workspace, asset.id);
      setAssets((currentAssets) => currentAssets.filter((item) => item.id !== asset.id));
    });
  const setup =
    !!caps && (!current || current.status === "paused") && (step === "record" || current?.status === "paused");
  useEffect(() => {
    if (!finishQuick || busy || !mounted.current) return;
    if (pending) {
      void recorder()?.leave(true);
      return;
    }
    if (current && !active) {
      void finishQuick("recent", current.id);
      return;
    }
    if (error && !caps) void finishQuick("record", current?.id);
    if (error && active) api.overlays.toast(error, { kind: "err" });
  }, [active, api, busy, caps, current, error, finishQuick, pending]);
  const picker = (
    <label className="vs-inline">
      {t("studio.editor")}
      <select className="input" value={selected?.id ?? ""} disabled={busy} onChange={(e) => setAgent(e.target.value)}>
        <option value="">{t("studio.local")}</option>
        {agents.map((a) => (
          <option key={a.id} value={a.id}>
            {a.title}
            {a.id === initialAgent ? t("studio.current") : ""}
          </option>
        ))}
      </select>
      {selected ? <small>{t("studio.permissions")}</small> : null}
    </label>
  );
  return (
    <div
      hidden={!!finishQuick && !pending}
      className={`vs-studio${pending && finishQuick ? " vs-retry-popover" : ""}${current && !active && current.status !== "processing" ? " vs-is-editing" : ""}`}
      aria-busy={busy}
    >
      {error ? (
        <div className="vs-row vs-alert" role="alert">
          {error}
          <button
            className="btn sm"
            type="button"
            onClick={() => {
              setError("");
              const retry = retryCamera.current;
              if (retry && setup && windowSelected) void run(() => openCamera(retry.id, retry.height));
              else if (current?.status === "processing" || current?.progress === "codex") setRefresh((v) => v + 1);
              else if (current) void request({ action: "get", id: current.id });
              else setReload((v) => v + 1);
            }}
          >
            {t("common.retry")}
          </button>
        </div>
      ) : null}
      {!caps && !error ? <p role="status">{t("common.loading")}</p> : null}
      {pending ? (
        <div className="vs-row">
          <span>{t("studio.savingCamera")}</span>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const result = await client.studio(workspace, { action: "get", id: pending.project.id });
                const already = result.projects[0]?.takes.some((take) => take.id === pending.take && take.camera);
                if (already) {
                  apply(result);
                  setPending(undefined);
                } else await upload(pending);
              })
            }
          >
            {t("common.retry")}
          </button>
        </div>
      ) : null}
      {caps && !current && !finishQuick ? (
        <WizardStep stepKey={step}>
          <WizardOptionGroup label={t("studio.title")} cls="vs-modes">
            {(["record", "import", "recent"] as const).map((key, index) => (
              <WizardOptionCard
                key={key}
                icon={index === 0 ? "monitor" : index === 1 ? "importData" : "history"}
                title={t(`studio.${key}`)}
                disabled={busy}
                selected={step === key}
                compact
                onSelect={() => {
                  if (step !== key) {
                    release();
                    setAgent("");
                    setStep(key);
                  }
                }}
              />
            ))}
          </WizardOptionGroup>
          {step === "recent" ? (
            <ProjectShelf
              workspace={workspace}
              projects={projects}
              busy={busy}
              open={(id) => void request({ action: "get", id })}
            />
          ) : (
            <>
              <div className="vs-row">
                <label className="vs-inline">
                  {t("common.name")}
                  <input className="input" value={name} maxLength={160} onChange={(e) => setName(e.target.value)} />
                </label>
                {picker}
              </div>
              {step === "import" ? (
                <div className="vs-stack">
                  <StudioAssetShelf
                    workspace={workspace}
                    assets={assets}
                    busy={busy}
                    target={assetTarget}
                    onTargetChange={setAssetTarget}
                    onImport={importAssets}
                    onSelect={selectAsset}
                    onDelete={deleteAsset}
                  />
                  <small>{t("studio.assets.workspaceHint")}</small>
                  {(["screen", "mic", "camera", "system", "subtitles"] as const).map((k) => (
                    <SourceInput
                      key={k}
                      workspace={workspace}
                      kind={k}
                      value={paths[k]}
                      change={(value) => setPaths({ ...paths, [k]: value })}
                    />
                  ))}
                  <button
                    type="button"
                    className="btn primary"
                    disabled={busy || !paths.screen.trim()}
                    onClick={importTake}
                  >
                    {t("studio.import")}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </WizardStep>
      ) : null}
      {current && active && !finishQuick ? (
        <div className="vs-stack">
          <div className="vs-row">
            <strong>{t(`studio.${current.status}`)}</strong>
            <Elapsed project={current} />
            <span className="ell">{current.title}</span>
            {hasCamera && !setup && capture ? (
              <button type="button" disabled={busy} className="btn" onClick={disableCamera}>
                <Icon name="camera" />
                {t("studio.device.off")}
              </button>
            ) : null}
            {hasCamera && !setup ? (
              <button type="button" className="btn" onClick={togglePreview}>
                {t(hidden ? "studio.showPreview" : "studio.hidePreview")}
              </button>
            ) : null}
          </div>
          <div className="vs-row">
            {current.status === "recording" ? (
              <>
                <button className="btn" type="button" disabled={busy} onClick={() => control("pause")}>
                  <Icon name="pause" />
                  {t("studio.pause")}
                </button>
                <button className="btn" type="button" disabled={busy} onClick={() => control("mark")}>
                  <Icon name="mark" />
                  {t("studio.mark")} {current.markers.length}
                </button>
              </>
            ) : null}
            <button className="btn" type="button" disabled={busy || !!pending} onClick={() => control("save")}>
              {t("studio.onlySave")}
            </button>
            <button className="btn primary" type="button" disabled={busy || !!pending} onClick={() => control("stop")}>
              <Icon name="stop" />
              {t("studio.stop")}
            </button>
          </div>
          {owned.current === current.id ? <small>{t("studio.closeBehavior")}</small> : null}
        </div>
      ) : null}
      {setup || active ? (
        <StudioNotes
          active={current?.status === "recording"}
          disabled={setup ? !windowSelected : !capture?.targetId.startsWith("window:")}
        />
      ) : null}
      {caps && setup && (!finishQuick || !active) ? (
        <CaptureSetup
          caps={caps}
          previous={capture}
          cameraSettings={!finishQuick && hasCamera ? <CameraSettings {...cameraSettings} /> : null}
          quick={
            finishQuick
              ? {
                  workspace: workspaceName,
                  agentId: agent,
                  agents: agents.map((a) => ({ id: a.id, title: a.title })),
                  setAgent,
                  error,
                  finish: finishQuick,
                  ...cameraSettings,
                }
              : undefined
          }
          busy={busy || !!pending}
          hasCamera={hasCamera}
          onCamera={chooseCamera}
          onWindow={setWindowSelected}
          onStart={launch}
        />
      ) : null}
      {current && !active && !finishQuick ? (
        <>
          <div className="vs-row vs-project-head">
            <button
              type="button"
              className="btn ghost"
              disabled={busy}
              onClick={() => {
                setCurrent(undefined);
                setAgent("");
                setStep("recent");
                setCapture(undefined);
                setError("");
              }}
            >
              <Icon name="left" />
              {t("studio.recent")}
            </button>
            <strong className="ell">{current.title}</strong>
            <span role="status">{t(`studio.${current.status}`)}</span>
          </div>
          {current.error ? (
            <div className="vs-alert" role="alert">
              {message(current.error, t)}
            </div>
          ) : null}
          {current.warnings.length ? (
            <div className="vs-warnings" role="status">
              {current.warnings.map((w) => (
                <small key={w}>{message(w, t)}</small>
              ))}
            </div>
          ) : null}
          {current.status === "review" && current.progress === "codex" ? <small>{t("studio.codex")}</small> : null}
          {current.status === "processing" ? (
            <div className="vs-processing" role="status">
              <Icon name="film" />
              <strong>
                {current.progress === "render" ? t("studio.shelf.rendering") : t("studio.shelf.processing")}
              </strong>
              <progress />
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void request({ action: "cancel", id: current.id })}
              >
                {t("common.cancel")}
              </button>
            </div>
          ) : (
            <StudioEditor
              key={`${current.id}:${current.version}`}
              project={current}
              localWallpapers={localWallpapers.current}
              workspace={workspace}
              busy={busy || !!pending}
              picker={picker}
              onRequest={request}
              agentId={selected?.id}
            />
          )}
        </>
      ) : null}
      {busy ? <small role="status">{t("common.loading")}</small> : null}
    </div>
  );
}

function Elapsed({ project }: { project: StudioProject }) {
  const [now, setNow] = useState(Date.now);
  const start = useRef(project.updatedAt);
  useEffect(() => {
    if (project.status !== "recording") return;
    start.current = Date.now();
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [project.status]);
  const seconds = Math.floor(
    (project.takes.reduce((v, a) => v + a.durationMs, 0) +
      (project.status === "recording" ? Math.max(0, now - start.current) : 0)) /
      1000,
  );
  return (
    <output>
      {String(Math.floor(seconds / 60)).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}
    </output>
  );
}
