import { describe, expect, it } from "vitest";
import { cliList, cliLocale, cliName, cliProductName, cliText, isCliZh } from "./i18n.ts";

describe("cli i18n helpers", () => {
  it("defaults to English when locale env vars are unset or POSIX/C", () => {
    expect(cliLocale({})).toBe("en");
    expect(cliLocale({ LANG: "C" })).toBe("en");
    expect(cliLocale({ LANG: "POSIX" })).toBe("en");
    expect(cliLocale({ LANG: "en_US.UTF-8" })).toBe("en");
    expect(isCliZh({})).toBe(false);
    expect(cliText("Local Host", "本机 Host", {})).toBe("Local Host");
    expect(cliList(["read", "write"], {})).toBe("read, write");
    expect(cliName({})).toBe("ramulus");
    expect(cliProductName({})).toBe("Ramulus");
  });

  it("switches to zh-CN when RAMULUS_LOCALE, LC_ALL, LC_MESSAGES, or LANG selects Chinese", () => {
    expect(cliLocale({ RAMULUS_LOCALE: "zh-CN" })).toBe("zh-CN");
    expect(cliLocale({ LC_ALL: "zh_CN.UTF-8" })).toBe("zh-CN");
    expect(cliLocale({ LC_MESSAGES: "zh_Hans_CN.UTF-8" })).toBe("zh-CN");
    expect(cliLocale({ LANG: "zh_CN.UTF-8" })).toBe("zh-CN");
    expect(cliLocale({ RAMULUS_LOCALE: "en", LANG: "zh_CN.UTF-8" })).toBe("en");
    expect(isCliZh({ RAMULUS_LOCALE: "zh-CN" })).toBe(true);
    expect(cliText("Local Host", "本机 Host", { RAMULUS_LOCALE: "zh-CN" })).toBe("本机 Host");
    expect(cliList(["read", "write"], { RAMULUS_LOCALE: "zh-CN" })).toBe("read、write");
    expect(cliName({ RAMULUS_DISTRIBUTION: "nightly", RAMULUS_RELEASE_VERSION: "1.2.3-nightly.4" })).toBe(
      "ramulus-nightly",
    );
    expect(cliProductName({ RAMULUS_DISTRIBUTION: "nightly", RAMULUS_RELEASE_VERSION: "1.2.3-nightly.4" })).toBe(
      "Ramulus Nightly",
    );
  });
});
