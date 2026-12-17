import { describe, expect, it } from "vitest";
import { defaultHostName, hostLocale, hostText } from "./i18n.ts";

describe("Host i18n helpers", () => {
  it("localizes the default Host name while keeping the product identity clear", () => {
    expect(defaultHostName("stable", "darwin", {})).toBe("This Mac");
    expect(defaultHostName("nightly", "darwin", {})).toBe("Ramulus Nightly · This Mac");
    expect(defaultHostName("nightly", "linux", { RAMULUS_LOCALE: "zh-CN" })).toBe("Ramulus Nightly · 此电脑");
    expect(hostLocale({ LANG: "zh_CN.UTF-8" })).toBe("zh-CN");
    expect(hostText("This Computer", "此电脑", { RAMULUS_LOCALE: "zh-CN" })).toBe("此电脑");
  });
});
