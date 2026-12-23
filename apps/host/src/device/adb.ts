// Pure ADB helpers, binary resolution, and safe child-process wrappers.
// Always uses execFile/spawn with argument arrays — never shell strings.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SERIAL_PATTERN = /^[a-zA-Z0-9._:-]+$/;
export const MAX_SERIAL_LENGTH = 128;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface ParsedAdbDevice {
  serial: string;
  state: string;
  model: string;
  manufacturer: string;
  product: string;
  transportId?: string;
}

export interface ScreenSize {
  width: number;
  height: number;
}

export function isValidSerial(serial: string): boolean {
  return serial.length > 0 && serial.length <= MAX_SERIAL_LENGTH && SERIAL_PATTERN.test(serial);
}

export function isValidPngBuffer(buf: Buffer): boolean {
  return buf.byteLength >= PNG_MAGIC.byteLength && buf.subarray(0, 8).equals(PNG_MAGIC);
}

export function parseAdbDevices(output: string): ParsedAdbDevice[] {
  const devices: ParsedAdbDevice[] = [];
  const lines = output.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) {
      continue;
    }

    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;

    const serial = parts[0] ?? "";
    const state = parts[1] ?? "";
    if (!serial || !state || !isValidSerial(serial)) continue;

    let model = "";
    let product = "";
    let transportId: string | undefined;

    for (let i = 2; i < parts.length; i++) {
      const token = parts[i] ?? "";
      const colonIdx = token.indexOf(":");
      if (colonIdx <= 0) continue;
      const key = token.slice(0, colonIdx);
      const value = token.slice(colonIdx + 1);
      if (key === "model") {
        model = value.replaceAll("_", " ");
      } else if (key === "product") {
        product = value;
      } else if (key === "transport_id") {
        transportId = value;
      }
    }

    devices.push({
      serial,
      state,
      model,
      manufacturer: "",
      product,
      ...(transportId ? { transportId } : {}),
    });
  }

  return devices;
}

export function parseWmSize(output: string): ScreenSize | null {
  const overrideMatch = /Override size:\s*(\d+)\s*x\s*(\d+)/i.exec(output);
  const physicalMatch = /Physical size:\s*(\d+)\s*x\s*(\d+)/i.exec(output);
  const match = overrideMatch ?? physicalMatch;
  if (!match) return null;

  const width = Number.parseInt(match[1] ?? "", 10);
  const height = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

/**
 * Escapes arbitrary text for Android's `input text <arg>` command.
 * Because `adb shell input text ...` passes arguments through the device's `/system/bin/sh`,
 * spaces must be encoded as `%s` and shell metacharacters must be backslash-escaped.
 */
export function escapeAndroidInputText(text: string): string {
  const sanitized = text.replace(/[\r\n\0]/g, "");
  let out = "";
  for (const ch of sanitized) {
    if (ch === " ") {
      out += "%s";
    } else if (/[\\'"`$&;|()<>!?*[\]{}~#]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function normalizedToPixel(x: number, y: number, width: number, height: number): { px: number; py: number } {
  const clampedX = Math.max(0, Math.min(1, x));
  const clampedY = Math.max(0, Math.min(1, y));
  const maxX = Math.max(0, width - 1);
  const maxY = Math.max(0, height - 1);
  return {
    px: Math.round(clampedX * maxX),
    py: Math.round(clampedY * maxY),
  };
}

export function clampDurationMs(durationMs: number | undefined): number {
  const raw = durationMs === undefined || !Number.isFinite(durationMs) ? 250 : durationMs;
  return Math.max(50, Math.min(3000, Math.round(raw)));
}

export function clampBrightness(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

export function candidateAdbPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir();
  const candidates: string[] = [];

  if (process.platform === "win32") {
    if (env.LOCALAPPDATA) {
      candidates.push(join(env.LOCALAPPDATA, "Android", "Sdk", "platform-tools", "adb.exe"));
    }
    if (env.ANDROID_HOME) {
      candidates.push(join(env.ANDROID_HOME, "platform-tools", "adb.exe"));
    }
    if (env.ANDROID_SDK_ROOT) {
      candidates.push(join(env.ANDROID_SDK_ROOT, "platform-tools", "adb.exe"));
    }
    candidates.push(join(home, "AppData", "Local", "Android", "Sdk", "platform-tools", "adb.exe"));
  } else {
    if (env.ANDROID_HOME) {
      candidates.push(join(env.ANDROID_HOME, "platform-tools", "adb"));
    }
    if (env.ANDROID_SDK_ROOT) {
      candidates.push(join(env.ANDROID_SDK_ROOT, "platform-tools", "adb"));
    }
    if (process.platform === "darwin") {
      candidates.push(join(home, "Library", "Android", "sdk", "platform-tools", "adb"));
      candidates.push("/opt/homebrew/bin/adb");
      candidates.push("/usr/local/bin/adb");
    } else {
      candidates.push(join(home, "Android", "Sdk", "platform-tools", "adb"));
      candidates.push("/opt/android-sdk/platform-tools/adb");
      candidates.push("/usr/lib/android-sdk/platform-tools/adb");
    }
  }

  return candidates;
}

export function execAdbText(
  adbPath: string,
  args: string[],
  timeoutMs = 5000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      adbPath,
      args,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.trim() || err.message;
          reject(new Error(detail));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export function execAdbBuffer(
  adbPath: string,
  args: string[],
  timeoutMs = 15000,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      adbPath,
      args,
      {
        encoding: "buffer",
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.toString("utf8").trim() || err.message;
          reject(new Error(detail));
          return;
        }
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      },
    );
  });
}

async function canRunAdb(binaryPath: string): Promise<boolean> {
  try {
    await execAdbText(binaryPath, ["version"], 3000);
    return true;
  } catch {
    return false;
  }
}

export async function resolveAdbPath(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const pathCandidate = process.platform === "win32" ? "adb.exe" : "adb";
  if (await canRunAdb(pathCandidate)) {
    return pathCandidate;
  }
  if (process.platform === "win32" && (await canRunAdb("adb"))) {
    return "adb";
  }
  for (const candidate of candidateAdbPaths(env)) {
    if (existsSync(candidate) && (await canRunAdb(candidate))) {
      return candidate;
    }
  }
  return null;
}
