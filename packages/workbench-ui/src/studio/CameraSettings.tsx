import { useEffect, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Seg } from "../settings/controls.tsx";
import { type CameraTrack, cameraHeights } from "./camera.ts";

type CameraOption = { id: string; label: string };

// Only enumerate after a user-enabled preflight. Device IDs stay renderer-local
// apart from the Desktop picker and never enter the project or the Host.
export function useCameras(device: CameraTrack["device"]) {
  const t = useT();
  const locale = useLocale();
  const [list, setList] = useState<CameraOption[]>([]);
  const active = !!device;
  useEffect(() => {
    if (!active) {
      setList([]);
      return;
    }
    const devices = navigator.mediaDevices;
    let revision = 0;
    const refresh = async () => {
      const seq = ++revision;
      try {
        const all = await devices.enumerateDevices();
        if (seq !== revision) return;
        setList(
          all
            .filter((entry) => entry.kind === "videoinput" && entry.deviceId)
            .map(({ deviceId, label }, i) => ({
              id: deviceId,
              label: label || `${t("studio.camera")} ${(i + 1).toLocaleString(locale)}`,
            })),
        );
      } catch {
        if (seq === revision) setList([]);
      }
    };
    void refresh();
    devices.addEventListener("devicechange", refresh);
    return () => {
      revision++;
      devices.removeEventListener("devicechange", refresh);
    };
  }, [active, t, locale]);
  if (!device) return [];
  if (list.some((item) => item.id === device.id)) return list;
  return [{ id: device.id, label: device.label || t("studio.device.default") }, ...list];
}

export function CameraSettings({
  cameras,
  cameraId,
  resolution,
  cameraActual,
  configureCamera,
  previewHidden,
  cutout,
  toggleCutout,
  togglePreview,
}: {
  cameras: CameraOption[];
  cameraId: string;
  resolution: number;
  cameraActual: string;
  configureCamera: (id: string, resolution: number) => void;
  cutout?: boolean;
  toggleCutout?: (() => void) | undefined;
  previewHidden: boolean;
  togglePreview: () => void;
}) {
  const t = useT();
  return (
    <div className="vs-row">
      <label className="vs-inline">
        {t("studio.camera")}
        <select
          className="input"
          value={cameraId}
          disabled={cameras.length < 2}
          onChange={(e) => configureCamera(e.target.value, resolution)}
        >
          {cameras.map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <Seg
        label={t("studio.device.resolution")}
        options={cameraHeights.map((h) => [h, h === 2160 ? "4K" : `${h}p`] as const)}
        value={resolution}
        onChange={(h) => configureCamera(cameraId, h)}
      />
      {toggleCutout ? (
        <button type="button" className="btn sm" aria-pressed={!!cutout} onClick={toggleCutout}>
          <Icon name="user" cls="sm" />
          {t("studio.cutout")}
        </button>
      ) : null}
      <output aria-label={t("studio.device.actual")}>{cameraActual}</output>
      <button type="button" className="btn sm" onClick={togglePreview}>
        {t(previewHidden ? "studio.showPreview" : "studio.hidePreview")}
      </button>
    </div>
  );
}
