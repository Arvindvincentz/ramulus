import { describe, expect, it } from "vitest";
import { RAMULUS_URLS, ramulusSiteUrl } from "./official-urls.ts";

describe("official-urls", () => {
  it("keeps service origins independent of language and derives links from the matching origin", () => {
    const { website, webApp, cloudApi, cloudRelay, pushGateway } = RAMULUS_URLS;
    for (const origin of [website, webApp, cloudApi, cloudRelay, pushGateway]) {
      expect(new URL(origin).origin).toBe(origin);
      expect(new URL(origin).protocol).toBe(origin === cloudRelay ? "wss:" : "https:");
    }
    expect(ramulusSiteUrl("/docs/", "zh-CN")).toBe(`${website}/zh-CN/docs/`);
    expect(RAMULUS_URLS.webInvite).toBe(`${webApp}/invite`);
    expect(RAMULUS_URLS.waitlist).toBe(`${website}/pricing/#pricing-waitlist`);
  });

  it("exposes canonical ramulus.dev, ramulus.app, and GitHub URLs", () => {
    expect(RAMULUS_URLS.website).toBe("https://ramulus.dev");
    expect(RAMULUS_URLS.docs).toBe("https://ramulus.dev/docs/");
    expect(RAMULUS_URLS.webApp).toBe("https://ramulus.app");
    expect(RAMULUS_URLS.cloudApi).toBe("https://api.ramulus.app");
    expect(RAMULUS_URLS.cloudRelay).toBe("wss://relay.ramulus.app");
    expect(RAMULUS_URLS.githubInstallers).toBe(`${RAMULUS_URLS.githubReleases}/tag/v0.1.0-beta.1`);
    expect(RAMULUS_URLS.github).toBe("https://github.com/ramulus-ai/ramulus");
  });

  it("builds locale-aware ramulus.dev URLs for all supported locales", () => {
    expect(ramulusSiteUrl("/", "en")).toBe("https://ramulus.dev");
    expect(ramulusSiteUrl("/", "en-US")).toBe("https://ramulus.dev");
    expect(ramulusSiteUrl("/", undefined)).toBe("https://ramulus.dev");
    expect(ramulusSiteUrl("/docs/", "en")).toBe("https://ramulus.dev/docs/");
    expect(ramulusSiteUrl("/#waitlist", "en")).toBe("https://ramulus.dev/#waitlist");

    expect(ramulusSiteUrl("/", "zh-CN")).toBe("https://ramulus.dev/zh-CN/");
    expect(ramulusSiteUrl("/docs/", "zh-CN")).toBe("https://ramulus.dev/zh-CN/docs/");
    expect(ramulusSiteUrl("/privacy/", "zh-TW")).toBe("https://ramulus.dev/zh-TW/privacy/");
    expect(ramulusSiteUrl("/cloud/", "ja")).toBe("https://ramulus.dev/ja/cloud/");
    expect(ramulusSiteUrl("/security/", "ko")).toBe("https://ramulus.dev/ko/security/");
    expect(ramulusSiteUrl("/terms/", "es")).toBe("https://ramulus.dev/es/terms/");
    expect(ramulusSiteUrl("/docs/", "fr")).toBe("https://ramulus.dev/fr/docs/");
    expect(ramulusSiteUrl("/docs/", "de")).toBe("https://ramulus.dev/de/docs/");
    expect(ramulusSiteUrl("/docs/", "pt-BR")).toBe("https://ramulus.dev/pt-BR/docs/");
    expect(ramulusSiteUrl("/#waitlist", "ru")).toBe("https://ramulus.dev/ru/#waitlist");
    expect(ramulusSiteUrl("docs/getting-started/quickstart/", "zh-CN")).toBe(
      "https://ramulus.dev/zh-CN/docs/getting-started/quickstart/",
    );
  });
});
