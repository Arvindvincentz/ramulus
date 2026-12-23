// Self-contained ADB Device service: discovery, metadata caching, frame capture, and actions.

import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import {
  clampBrightness,
  clampDurationMs,
  escapeAndroidInputText,
  execAdbBuffer,
  execAdbText,
  isValidPngBuffer,
  isValidSerial,
  normalizedToPixel,
  type ParsedAdbDevice,
  parseAdbDevices,
  parseWmSize,
  resolveAdbPath,
  type ScreenSize,
} from "./adb.ts";

export interface DeviceInfo extends ParsedAdbDevice {
  width?: number;
  height?: number;
  brightness?: number;
  autoRotate?: boolean;
  userRotation?: number;
}

export interface DeviceListResponse {
  adbAvailable: boolean;
  adbPath: string | null;
  devices: DeviceInfo[];
}

export type DeviceAction =
  | { type: "tap"; x: number; y: number }
  | { type: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs?: number }
  | { type: "key"; keycode: number }
  | { type: "text"; text: string }
  | { type: "rotate" }
  | { type: "brightness"; value: number };

export type DeviceActionResult =
  | { ok: true; device?: DeviceInfo }
  | { ok: false; error: string };

export class DeviceError extends Error {
  readonly status: 400 | 404 | 500 | 502 | 503;
  readonly code: string;

  constructor(status: 400 | 404 | 500 | 502 | 503, code: string, message: string) {
    super(message);
    this.name = "DeviceError";
    this.status = status;
    this.code = code;
  }
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const SIZE_CACHE_TTL_MS = 15_000;
const PROP_CACHE_TTL_MS = 60_000;
const ADB_PATH_RETRY_MS = 10_000;

function evenDim(n: number): number {
  const rounded = Math.max(2, Math.round(n));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

export function computeStreamSize(width: number, height: number, maxLongSide = 1280): ScreenSize {
  const longSide = Math.max(width, height);
  if (longSide <= maxLongSide) {
    return { width: evenDim(width), height: evenDim(height) };
  }
  const scale = maxLongSide / longSide;
  return {
    width: evenDim(width * scale),
    height: evenDim(height * scale),
  };
}

export class DeviceService {
  private adbPathCache: { path: string | null; expiresAt: number } | null = null;
  private sizeCache = new Map<string, CacheEntry<ScreenSize>>();
  private propCache = new Map<string, CacheEntry<{ manufacturer: string; model: string }>>();
  private lastKnownDevices = new Map<string, DeviceInfo>();
  private shellSessions = new Map<string, ChildProcessByStdio<Writable, null, null>>();

  private getOrSpawnShell(adbPath: string, serial: string): ChildProcessByStdio<Writable, null, null> | null {
    const existing = this.shellSessions.get(serial);
    if (existing && !existing.killed && existing.exitCode === null && existing.stdin.writable) {
      return existing;
    }
    try {
      const proc = spawn(adbPath, ["-s", serial, "shell"], { stdio: ["pipe", "ignore", "ignore"] });
      this.shellSessions.set(serial, proc);
      const cleanup = () => {
        if (this.shellSessions.get(serial) === proc) {
          this.shellSessions.delete(serial);
        }
      };
      proc.once("exit", cleanup);
      proc.once("error", cleanup);
      proc.stdin.on("error", cleanup);
      return proc;
    } catch {
      return null;
    }
  }

  private async runFastShell(adbPath: string, serial: string, command: string, fallbackArgs: string[], timeoutMs = 5000): Promise<void> {
    const shell = this.getOrSpawnShell(adbPath, serial);
    if (shell && shell.stdin.writable) {
      const ok = await new Promise<boolean>((resolve) => {
        shell.stdin.write(`${command}\n`, (err) => resolve(!err));
      });
      if (ok) return;
    }
    await execAdbText(adbPath, ["-s", serial, "shell", ...fallbackArgs], timeoutMs);
  }

  async openH264Stream(
    serial: string,
    opts?: { maxLongSide?: number; bitRate?: number },
  ): Promise<{ proc: ChildProcessByStdio<null, Readable, null>; size: ScreenSize }> {
    this.assertValidSerial(serial);
    const adbPath = await this.requireAdbPath();
    const rawSize = (await this.fetchScreenSize(adbPath, serial)) ?? { width: 1080, height: 2400 };
    const maxLongSide = Math.max(480, Math.min(1920, Math.round(opts?.maxLongSide ?? 1280)));
    const bitRate = Math.max(1_000_000, Math.min(12_000_000, Math.round(opts?.bitRate ?? 6_000_000)));
    const size = computeStreamSize(rawSize.width, rawSize.height, maxLongSide);
    const proc = spawn(
      adbPath,
      [
        "-s",
        serial,
        "exec-out",
        "screenrecord",
        "--output-format=h264",
        "--size",
        `${size.width}x${size.height}`,
        "--bit-rate",
        String(bitRate),
        "--time-limit",
        "180",
        "-",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    return { proc, size };
  }

  private async getAdbPath(): Promise<string | null> {
    const now = Date.now();
    if (this.adbPathCache && this.adbPathCache.expiresAt > now) {
      return this.adbPathCache.path;
    }
    const resolved = await resolveAdbPath();
    this.adbPathCache = {
      path: resolved,
      expiresAt: now + (resolved ? PROP_CACHE_TTL_MS : ADB_PATH_RETRY_MS),
    };
    return resolved;
  }

  private async requireAdbPath(): Promise<string> {
    const adbPath = await this.getAdbPath();
    if (!adbPath) {
      throw new DeviceError(503, "adb_unavailable", "ADB executable was not found on PATH or standard SDK locations");
    }
    return adbPath;
  }

  private assertValidSerial(serial: string): void {
    if (!isValidSerial(serial)) {
      throw new DeviceError(400, "invalid_serial", "Invalid device serial format");
    }
  }

  private async fetchScreenSize(adbPath: string, serial: string, forceRefresh = false): Promise<ScreenSize | null> {
    const now = Date.now();
    if (!forceRefresh) {
      const cached = this.sizeCache.get(serial);
      if (cached && cached.expiresAt > now) {
        return cached.value;
      }
    }
    try {
      const out = await execAdbText(adbPath, ["-s", serial, "shell", "wm", "size"], 4000);
      const parsed = parseWmSize(out);
      if (parsed) {
        this.sizeCache.set(serial, { value: parsed, expiresAt: now + SIZE_CACHE_TTL_MS });
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private async fetchProps(adbPath: string, serial: string, fallbackModel: string): Promise<{ manufacturer: string; model: string }> {
    const now = Date.now();
    const cached = this.propCache.get(serial);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    const [manufacturer, model] = await Promise.all([
      execAdbText(adbPath, ["-s", serial, "shell", "getprop", "ro.product.manufacturer"], 3000)
        .then((s) => s.trim())
        .catch(() => ""),
      execAdbText(adbPath, ["-s", serial, "shell", "getprop", "ro.product.model"], 3000)
        .then((s) => s.trim())
        .catch(() => ""),
    ]);
    const value = {
      manufacturer,
      model: model || fallbackModel,
    };
    this.propCache.set(serial, { value, expiresAt: now + PROP_CACHE_TTL_MS });
    return value;
  }

  private async readIntSetting(adbPath: string, serial: string, key: string): Promise<number | undefined> {
    try {
      const out = (await execAdbText(adbPath, ["-s", serial, "shell", "settings", "get", "system", key], 3000)).trim();
      if (!out || out === "null") return undefined;
      const n = Number.parseInt(out, 10);
      return Number.isFinite(n) ? n : undefined;
    } catch {
      return undefined;
    }
  }

  async listDevices(): Promise<DeviceListResponse> {
    const adbPath = await this.getAdbPath();
    if (!adbPath) {
      return { adbAvailable: false, adbPath: null, devices: [] };
    }

    let rawOutput: string;
    try {
      rawOutput = await execAdbText(adbPath, ["devices", "-l"], 5000);
    } catch (err) {
      throw new DeviceError(502, "adb_error", err instanceof Error ? err.message : "Failed to list ADB devices");
    }

    const parsed = parseAdbDevices(rawOutput);
    const enriched = await Promise.all(
      parsed.map(async (dev): Promise<DeviceInfo> => {
        if (dev.state !== "device") {
          return dev;
        }
        const [props, size, brightness, autoRotateRaw, userRotation] = await Promise.all([
          this.fetchProps(adbPath, dev.serial, dev.model),
          this.fetchScreenSize(adbPath, dev.serial),
          this.readIntSetting(adbPath, dev.serial, "screen_brightness"),
          this.readIntSetting(adbPath, dev.serial, "accelerometer_rotation"),
          this.readIntSetting(adbPath, dev.serial, "user_rotation"),
        ]);
        const info: DeviceInfo = {
          ...dev,
          manufacturer: props.manufacturer,
          model: props.model,
          ...(size ? { width: size.width, height: size.height } : {}),
          ...(brightness !== undefined ? { brightness } : {}),
          ...(autoRotateRaw !== undefined ? { autoRotate: autoRotateRaw === 1 } : {}),
          ...(userRotation !== undefined ? { userRotation } : {}),
        };
        return info;
      }),
    );

    this.lastKnownDevices.clear();
    for (const dev of enriched) {
      this.lastKnownDevices.set(dev.serial, dev);
    }

    return {
      adbAvailable: true,
      adbPath,
      devices: enriched,
    };
  }

  async captureFrame(serial: string): Promise<Buffer> {
    this.assertValidSerial(serial);
    const adbPath = await this.requireAdbPath();

    let buf: Buffer;
    try {
      buf = await execAdbBuffer(adbPath, ["-s", serial, "exec-out", "screencap", "-p"], 15_000);
    } catch (err) {
      throw new DeviceError(502, "screencap_failed", err instanceof Error ? err.message : "Failed to capture frame");
    }

    if (!isValidPngBuffer(buf)) {
      throw new DeviceError(502, "invalid_png", "Device returned an invalid PNG frame");
    }

    return buf;
  }

  private async ensureKnownDevice(serial: string): Promise<DeviceInfo> {
    const existing = this.lastKnownDevices.get(serial);
    if (existing) return existing;
    return {
      serial,
      state: "device",
      model: "",
      manufacturer: "",
      product: "",
    };
  }

  async performAction(serial: string, action: DeviceAction): Promise<DeviceActionResult> {
    this.assertValidSerial(serial);
    const adbPath = await this.requireAdbPath();

    try {
      switch (action.type) {
        case "tap": {
          const size = await this.fetchScreenSize(adbPath, serial);
          if (!size) {
            return { ok: false, error: "Could not determine device screen size" };
          }
          const { px, py } = normalizedToPixel(action.x, action.y, size.width, size.height);
          await this.runFastShell(adbPath, serial, `input tap ${px} ${py}`, ["input", "tap", String(px), String(py)]);
          return { ok: true };
        }
        case "swipe": {
          const size = await this.fetchScreenSize(adbPath, serial);
          if (!size) {
            return { ok: false, error: "Could not determine device screen size" };
          }
          const p1 = normalizedToPixel(action.x1, action.y1, size.width, size.height);
          const p2 = normalizedToPixel(action.x2, action.y2, size.width, size.height);
          const duration = clampDurationMs(action.durationMs);
          await this.runFastShell(
            adbPath,
            serial,
            `input swipe ${p1.px} ${p1.py} ${p2.px} ${p2.py} ${duration}`,
            ["input", "swipe", String(p1.px), String(p1.py), String(p2.px), String(p2.py), String(duration)],
            Math.max(5000, duration + 3000),
          );
          return { ok: true };
        }
        case "key": {
          if (!Number.isInteger(action.keycode) || action.keycode < 0 || action.keycode > 1000) {
            return { ok: false, error: "Keycode must be a valid integer between 0 and 1000" };
          }
          await this.runFastShell(
            adbPath,
            serial,
            `input keyevent ${action.keycode}`,
            ["input", "keyevent", String(action.keycode)],
          );
          return { ok: true };
        }
        case "text": {
          const escaped = escapeAndroidInputText(action.text);
          if (!escaped) {
            return { ok: true };
          }
          await this.runFastShell(adbPath, serial, `input text ${escaped}`, ["input", "text", escaped]);
          return { ok: true };
        }
        case "rotate": {
          const current = (await this.readIntSetting(adbPath, serial, "user_rotation")) ?? 0;
          const next = (current + 1) % 4;
          await execAdbText(adbPath, ["-s", serial, "shell", "settings", "put", "system", "accelerometer_rotation", "0"], 5000);
          await execAdbText(adbPath, ["-s", serial, "shell", "settings", "put", "system", "user_rotation", String(next)], 5000);
          this.sizeCache.delete(serial);
          const base = await this.ensureKnownDevice(serial);
          const updated: DeviceInfo = { ...base, autoRotate: false, userRotation: next };
          this.lastKnownDevices.set(serial, updated);
          return { ok: true, device: updated };
        }
        case "brightness": {
          const value = clampBrightness(action.value);
          await execAdbText(
            adbPath,
            ["-s", serial, "shell", "settings", "put", "system", "screen_brightness", String(value)],
            5000,
          );
          const base = await this.ensureKnownDevice(serial);
          const updated: DeviceInfo = { ...base, brightness: value };
          this.lastKnownDevices.set(serial, updated);
          return { ok: true, device: updated };
        }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "ADB action failed" };
    }
  }
}
