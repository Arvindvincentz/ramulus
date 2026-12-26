import { useLayoutEffect, useRef } from "react";
import type { WorkbenchDeviceAdapter } from "../../platform.ts";
import type { DeviceEnvironment } from "../../shell/environment.ts";
import { triggerPwaFilePicker } from "./pwa-file-picker.ts";

type Source = "camera" | "photos";

export function mediaPickerError(source: Source, error: unknown) {
  if ((error instanceof DOMException || error instanceof Error) && error.name === "NotAllowedError") {
    return source === "camera" ? "media.cameraDenied" : "media.photosDenied";
  }
  return "media.pickFailed";
}

// A system prompt can outlive the draft that launched it. Ignore late files
// and errors when the composer switches conversations or unmounts.
export function useMediaPicker({
  target,
  nativePick,
  env,
  onFiles,
  onError,
}: {
  target: string;
  nativePick: WorkbenchDeviceAdapter["pickMedia"];
  env: Pick<DeviceEnvironment, "os" | "runtime">;
  onFiles: (files: File[]) => void;
  onError: (key: ReturnType<typeof mediaPickerError>) => void;
}) {
  const activeTarget = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeTarget.current = target;
    return () => {
      activeTarget.current = null;
    };
  }, [target]);

  return async (mode: Source, input: HTMLInputElement | null, anchor?: HTMLElement | null) => {
    const deliver = (files: File[]) => {
      if (files.length && activeTarget.current === target) onFiles(files);
    };
    if (!nativePick) {
      triggerPwaFilePicker(input, { anchor, os: env.os, runtime: env.runtime, mode, onFiles: deliver });
      return;
    }
    let files: File[];
    try {
      files = await nativePick(mode);
    } catch (error) {
      if (activeTarget.current === target) onError(mediaPickerError(mode, error));
      return;
    }
    deliver(files);
  };
}
