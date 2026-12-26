import type { NativeDevice } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { deviceHostKey, devicePlatform, selectedDevice } from "./device-selection.ts";

const avd: NativeDevice = { id: "avd:A", name: "A", detail: "android-36", state: "stopped", kind: "avd" };
const phone: NativeDevice = { id: "android:4:ABC", name: "A", detail: "ABC", state: "ready", kind: "android" };
const live: NativeDevice = { ...phone, id: "android:2:emulator-5554", detail: "emulator-5554", avd: "A" };

describe("selected device", () => {
  it("keeps the host key across ephemeral tabs and preserves serials separately from the platform", () => {
    expect(deviceHostKey("devices:tab/d1152/remote:peer")).toBe("remote:peer");
    expect(deviceHostKey("devices:local")).toBe("local");
    expect(devicePlatform(avd)).toBe("Android API\u00a036");
    expect(devicePlatform({ ...live, androidApi: 36 })).toBe(devicePlatform(avd));
    expect(devicePlatform(phone)).toBe("Android · ABC");
    expect(devicePlatform({ ...phone, name: phone.detail, state: "offline" })).toBe("Android");
    expect(devicePlatform({ ...phone, kind: "simulator", name: "iPad Air", detail: "iOS 26.5" })).toBe("iPadOS 26.5");
  });
  it("follows the saved AVD across start and shutdown", () => {
    expect(selectedDevice(avd, [phone, live])).toBe(live);
    expect(selectedDevice(live, [phone, avd])).toBe(avd);
    expect(selectedDevice(avd, [phone])).toBeNull();
  });
  it("does not redirect to a different transport or a reused console", () => {
    expect(selectedDevice(phone, [{ ...phone, id: "android:22:ABC" }, avd])).toBeNull();
    expect(selectedDevice(live, [{ ...live, avd: "B" }])).toBeNull();
    expect(selectedDevice(live, [])).toBeNull();
    expect(selectedDevice(null, [phone])).toBeNull();
  });
});
