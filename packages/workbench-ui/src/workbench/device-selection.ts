import type { NativeDevice } from "@ramulus/core";

// An AVD moves between a saved definition and a live transport. Only bridge
// these two forms by the verified console name. Never reattach a phone by
// model, serial alone or its position in a refreshed list.
export function selectedDevice(selected: NativeDevice | null, devices: readonly NativeDevice[]) {
  if (!selected) return null;
  const exact = devices.find((d) => d.id === selected.id);
  if (exact) {
    if (selected.avd && exact.avd && selected.avd !== exact.avd) return null;
    return exact;
  }
  if (selected.kind === "avd") return devices.find((d) => d.kind === "android" && d.avd === selected.name) ?? null;
  if (selected.avd) return devices.find((d) => d.kind === "avd" && d.name === selected.avd) ?? null;
  return null;
}

// Only the routing key survives a reload, never a serial, UDID or screen.
export function deviceHostKey(key: string) {
  return key.replace(/^devices:(?:tab\/[a-z0-9]+\/)?/, "");
}

export function tabletDevice(device: NativeDevice) {
  return /tablet|ipad/i.test(device.name);
}

export function devicePlatform(device: NativeDevice) {
  if (device.kind === "simulator")
    return tabletDevice(device) ? device.detail.replace(/^iOS\b/, "iPadOS") : device.detail;
  const api = device.androidApi ?? (device.kind === "avd" && device.detail.match(/^android-(\d+)$/)?.[1]);
  if (api) return `Android API\u00a0${api}`;
  // Discovery falls back to the serial as the name until a model is available.
  return device.kind === "android" && device.detail && device.detail !== device.name
    ? `Android · ${device.detail}`
    : "Android";
}
