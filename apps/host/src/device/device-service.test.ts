import { describe, expect, it } from "vitest";
import {
  clampBrightness,
  clampDurationMs,
  escapeAndroidInputText,
  isValidPngBuffer,
  isValidSerial,
  normalizedToPixel,
  parseAdbDevices,
  parseWmSize,
} from "./adb.ts";

describe("device adb helpers", () => {
  describe("parseAdbDevices", () => {
    it("parses online, offline, and unauthorized devices with metadata", () => {
      const output = [
        "* daemon not running; starting now at tcp:5037",
        "* daemon started successfully",
        "List of devices attached",
        "emulator-5554          device product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:1",
        "R58M123456A            device usb:1-2 product:beyond1lte model:SM_G973F device:beyond1 transport_id:2",
        "192.168.1.50:5555      offline transport_id:3",
        "ZX1G223344             unauthorized transport_id:4",
        "",
      ].join("\n");

      const devices = parseAdbDevices(output);
      expect(devices).toEqual([
        {
          serial: "emulator-5554",
          state: "device",
          model: "sdk gphone64 x86 64",
          manufacturer: "",
          product: "sdk_gphone64_x86_64",
          transportId: "1",
        },
        {
          serial: "R58M123456A",
          state: "device",
          model: "SM G973F",
          manufacturer: "",
          product: "beyond1lte",
          transportId: "2",
        },
        {
          serial: "192.168.1.50:5555",
          state: "offline",
          model: "",
          manufacturer: "",
          product: "",
          transportId: "3",
        },
        {
          serial: "ZX1G223344",
          state: "unauthorized",
          model: "",
          manufacturer: "",
          product: "",
          transportId: "4",
        },
      ]);
    });

    it("ignores empty or header-only output", () => {
      expect(parseAdbDevices("List of devices attached\n\n")).toEqual([]);
      expect(parseAdbDevices("")).toEqual([]);
    });

    it("skips entries with unsafe serial characters", () => {
      const output = [
        "List of devices attached",
        "bad;serial device product:p model:m transport_id:1",
        "good-serial.1:5555 device product:p model:m transport_id:2",
      ].join("\n");

      expect(parseAdbDevices(output).map((d) => d.serial)).toEqual(["good-serial.1:5555"]);
    });
  });

  describe("parseWmSize", () => {
    it("parses Physical size", () => {
      expect(parseWmSize("Physical size: 1080x2400\n")).toEqual({ width: 1080, height: 2400 });
    });

    it("prefers Override size over Physical size", () => {
      const output = "Physical size: 1440x3200\nOverride size: 1080x2400\n";
      expect(parseWmSize(output)).toEqual({ width: 1080, height: 2400 });
    });

    it("returns null for unrecognized or invalid dimensions", () => {
      expect(parseWmSize("Physical size: 0x0")).toBeNull();
      expect(parseWmSize("no size info")).toBeNull();
    });
  });

  describe("escapeAndroidInputText", () => {
    it("encodes spaces as %s", () => {
      expect(escapeAndroidInputText("hello world")).toBe("hello%sworld");
    });

    it("escapes shell metacharacters for Android remote sh", () => {
      expect(escapeAndroidInputText("a&b;c|d$e`f'g\"h\\i")).toBe("a\\&b\\;c\\|d\\$e\\`f\\'g\\\"h\\\\i");
      expect(escapeAndroidInputText("(test)[1]{2}<3>!")).toBe("\\(test\\)\\[1\\]\\{2\\}\\<3\\>\\!");
    });

    it("strips CR, LF, and NUL control characters", () => {
      expect(escapeAndroidInputText("line1\r\nline2\0")).toBe("line1line2");
    });
  });

  describe("normalizedToPixel", () => {
    it("maps normalized 0..1 coordinates to pixel bounds", () => {
      expect(normalizedToPixel(0, 0, 1080, 2400)).toEqual({ px: 0, py: 0 });
      expect(normalizedToPixel(1, 1, 1080, 2400)).toEqual({ px: 1079, py: 2399 });
      expect(normalizedToPixel(0.5, 0.5, 1081, 2401)).toEqual({ px: 540, py: 1200 });
    });

    it("clamps out-of-range coordinates", () => {
      expect(normalizedToPixel(-0.5, 1.5, 1080, 2400)).toEqual({ px: 0, py: 2399 });
    });
  });

  describe("isValidSerial", () => {
    it("accepts valid USB and TCP ADB serials", () => {
      expect(isValidSerial("emulator-5554")).toBe(true);
      expect(isValidSerial("R58M123456A")).toBe(true);
      expect(isValidSerial("192.168.1.50:5555")).toBe(true);
      expect(isValidSerial("adb_device.1:5555")).toBe(true);
    });

    it("rejects empty, overly long, or injection-like serials", () => {
      expect(isValidSerial("")).toBe(false);
      expect(isValidSerial("a".repeat(129))).toBe(false);
      expect(isValidSerial("abc; rm -rf /")).toBe(false);
      expect(isValidSerial("abc$(whoami)")).toBe(false);
      expect(isValidSerial("abc/def")).toBe(false);
      expect(isValidSerial("abc def")).toBe(false);
    });
  });

  describe("misc helpers", () => {
    it("validates PNG magic header", () => {
      expect(isValidPngBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]))).toBe(true);
      expect(isValidPngBuffer(Buffer.from("not a png"))).toBe(false);
      expect(isValidPngBuffer(Buffer.alloc(4))).toBe(false);
    });

    it("clamps swipe duration and brightness", () => {
      expect(clampDurationMs(undefined)).toBe(250);
      expect(clampDurationMs(10)).toBe(50);
      expect(clampDurationMs(9999)).toBe(3000);
      expect(clampBrightness(-10)).toBe(0);
      expect(clampBrightness(128.4)).toBe(128);
      expect(clampBrightness(300)).toBe(255);
    });
  });
});
