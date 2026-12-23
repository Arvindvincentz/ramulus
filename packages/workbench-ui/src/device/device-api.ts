// Typed HTTP client for local Host ADB device mirroring & control (`/v1/devices/*`).
// Uses the Host client's configured baseUrl and same-origin credentials so it works seamlessly
// with loopback Desktop Hosts, reverse-proxied Web Hosts, and injected fetch mocks in tests.

export interface AdbDeviceInfo {
  serial: string;
  state: string;
  model: string;
  manufacturer: string;
  product: string;
  transportId?: string;
  width?: number;
  height?: number;
  brightness?: number;
  autoRotate?: boolean;
  userRotation?: number;
}

export interface AdbDevicesResponse {
  adbAvailable: boolean;
  adbPath: string | null;
  devices: AdbDeviceInfo[];
}

export type AdbDeviceAction =
  | { type: "tap"; x: number; y: number }
  | { type: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs?: number }
  | { type: "key"; keycode: number }
  | { type: "text"; text: string }
  | { type: "rotate" }
  | { type: "brightness"; value: number };

export type AdbDeviceActionResult =
  | { ok: true; device?: AdbDeviceInfo }
  | { ok: false; error: string };

export const ANDROID_KEYCODE = {
  HOME: 3,
  BACK: 4,
  RECENTS: 187,
  POWER: 26,
  VOL_UP: 24,
  VOL_DOWN: 25,
  WAKE: 224,
  ENTER: 66,
  BACKSPACE: 67,
} as const;

export interface DeviceApiOptions {
  baseUrl?: string | null | undefined;
  fetchFn?: typeof fetch | undefined;
  fetchRaw?: ((path: string, init?: RequestInit) => Promise<Response>) | undefined;
  getHeaders?: (() => Record<string, string> | Promise<Record<string, string>>) | undefined;
}

function stripTrailingSlashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
  return end === raw.length ? raw : raw.slice(0, end);
}

/** Resolves the Host origin for `/v1/devices` calls. */
export function resolveDeviceBaseUrl(rawBase?: string | null): string {
  const trimmed = rawBase?.trim();
  if (trimmed) return stripTrailingSlashes(trimmed);
  if (typeof window !== "undefined" && window.location?.origin) {
    return stripTrailingSlashes(window.location.origin);
  }
  return "";
}

function buildUrl(baseUrl: string, path: string): string {
  return `${stripTrailingSlashes(baseUrl)}${path}`;
}

async function resolveHeaders(
  opts: DeviceApiOptions | undefined,
  extra?: Record<string, string>,
): Promise<Record<string, string>> {
  const dynamic = opts?.getHeaders ? await opts.getHeaders() : {};
  return { ...dynamic, ...extra };
}

function getFetch(opts?: DeviceApiOptions): typeof fetch {
  return opts?.fetchFn ?? globalThis.fetch.bind(globalThis);
}

async function deviceFetch(
  path: string,
  init: RequestInit,
  opts?: DeviceApiOptions,
): Promise<Response> {
  if (opts?.fetchRaw && !opts.fetchFn) {
    const headers = await resolveHeaders(opts, init.headers as Record<string, string> | undefined);
    return opts.fetchRaw(path, { ...init, headers });
  }
  const baseUrl = resolveDeviceBaseUrl(opts?.baseUrl);
  const headers = await resolveHeaders(opts, init.headers as Record<string, string> | undefined);
  return getFetch(opts)(buildUrl(baseUrl, path), {
    ...init,
    credentials: "same-origin",
    headers,
  });
}

export async function listAdbDevices(
  opts?: DeviceApiOptions,
  signal?: AbortSignal,
): Promise<AdbDevicesResponse> {
  const res = await deviceFetch(
    "/v1/devices",
    {
      method: "GET",
      headers: { accept: "application/json" },
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
    opts,
  );
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body?.error) msg = body.error;
    } catch {
      // ignore non-JSON error bodies
    }
    throw new Error(msg);
  }
  const data = (await res.json()) as Partial<AdbDevicesResponse>;
  return {
    adbAvailable: Boolean(data.adbAvailable),
    adbPath: typeof data.adbPath === "string" ? data.adbPath : null,
    devices: Array.isArray(data.devices) ? data.devices : [],
  };
}

export async function fetchDeviceFrameBlob(
  serial: string,
  opts?: DeviceApiOptions,
  signal?: AbortSignal,
): Promise<Blob> {
  const path = `/v1/devices/${encodeURIComponent(serial)}/frame?t=${Date.now()}`;
  const res = await deviceFetch(
    path,
    {
      method: "GET",
      headers: { accept: "image/png" },
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
    opts,
  );
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.blob();
}

export async function openDeviceH264Stream(
  serial: string,
  opts?: DeviceApiOptions,
  signal?: AbortSignal,
  maxLongSide = 1280,
): Promise<ReadableStream<Uint8Array>> {
  const path = `/v1/devices/${encodeURIComponent(serial)}/h264?max=${encodeURIComponent(String(maxLongSide))}&t=${Date.now()}`;
  const res = await deviceFetch(
    path,
    {
      method: "GET",
      headers: { accept: "video/h264" },
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
    opts,
  );
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.body;
}

export async function sendDeviceAction(
  serial: string,
  action: AdbDeviceAction,
  opts?: DeviceApiOptions,
  signal?: AbortSignal,
): Promise<AdbDeviceActionResult> {
  const path = `/v1/devices/${encodeURIComponent(serial)}/action`;
  const res = await deviceFetch(
    path,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(action),
      ...(signal ? { signal } : {}),
    },
    opts,
  );
  let body: AdbDeviceActionResult | null = null;
  try {
    body = (await res.json()) as AdbDeviceActionResult;
  } catch {
    body = null;
  }
  if (!res.ok) {
    return {
      ok: false,
      error: body && !body.ok && body.error ? body.error : `HTTP ${res.status}`,
    };
  }
  if (body && typeof body.ok === "boolean") return body;
  return { ok: true };
}

export function formatDeviceLabel(device: Pick<AdbDeviceInfo, "manufacturer" | "model" | "serial">): string {
  const mfg = device.manufacturer?.trim();
  const model = device.model?.trim();
  if (mfg && model) {
    return model.toLowerCase().startsWith(mfg.toLowerCase()) ? model : `${mfg} ${model}`;
  }
  return model || mfg || device.serial;
}

export function sanitizeFilenameSegment(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "device";
}
