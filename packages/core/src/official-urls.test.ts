import { describe, expect, it } from "vitest";
import { isOfficialWebAppHost, officialWebAppChannel, RAMULUS_URLS, ramulusSiteUrl } from "./official-urls.ts";

describe("official-urls", () => {
  it("keeps service origins independent of language and derives links from the matching origin", () => {
    const { website, releases, webApp, webAppBeta, webAppNightly, cloudApi, cloudRelay, pushGateway } = RAMULUS_URLS;
    for (const origin of [website, releases, webApp, webAppBeta, webAppNightly, cloudApi, cloudRelay, pushGateway]) {
      expect(new URL(origin).origin).toBe(origin);
      expect(new URL(origin).protocol).toBe(origin === cloudRelay ? "wss:" : "https:");
    }
    expect(ramulusSiteUrl("/docs/", "zh-CN")).toBe(`${website}/zh-CN/docs/`);
    expect(RAMULUS_URLS.webInviteNightly).toBe("https://nightly.ramulus.app/invite");
    expect(RAMULUS_URLS.webInvite).toBe(`${webApp}/invite`);
    expect(RAMULUS_URLS.waitlist).toBe(`${website}/pricing/#pricing-waitlist`);
    expect(RAMULUS_URLS.channelsManifest).toBe(`${releases}/channels.json`);
    expect(RAMULUS_URLS.downloadStable).toBe(`${releases}/download/stable`);
    expect(RAMULUS_URLS.downloadBeta).toBe(`${releases}/download/beta`);
  });

  it("exposes canonical ramulus.dev, releases.ramulus.dev, ramulus.app, and GitHub URLs without static version tags", () => {
    expect(RAMULUS_URLS.website).toBe("https://ramulus.dev");
    expect(RAMULUS_URLS.download).toBe("https://ramulus.dev/download/");
    expect(RAMULUS_URLS.changelog).toBe("https://ramulus.dev/changelog/");
    expect(RAMULUS_URLS.docs).toBe("https://ramulus.dev/docs/");
    expect(RAMULUS_URLS.releases).toBe("https://releases.ramulus.dev");
    expect(RAMULUS_URLS.webApp).toBe("https://ramulus.app");
    expect(RAMULUS_URLS.webAppBeta).toBe("https://beta.ramulus.app");
    expect(RAMULUS_URLS.cloudApi).toBe("https://api.ramulus.app");
    expect(RAMULUS_URLS.cloudRelay).toBe("wss://relay.ramulus.app");
    expect(RAMULUS_URLS.githubLatestRelease).toBe(`${RAMULUS_URLS.githubReleases}/latest`);
    expect(RAMULUS_URLS.githubInstallers).toBe(`${RAMULUS_URLS.githubReleases}/latest`);
    expect(RAMULUS_URLS.github).toBe("https://github.com/ramulus-ai/ramulus");

    for (const [key, value] of Object.entries(RAMULUS_URLS)) {
      expect(value, `RAMULUS_URLS.${key} must not pin a concrete version tag`).not.toMatch(/\/tag\/v\d|beta\.\d/i);
    }
  });

  it("classifies official hosted web app origins across stable and preview domains", () => {
    expect(officialWebAppChannel("ramulus.app")).toBe("stable");
    expect(officialWebAppChannel("WWW.RAMULUS.APP")).toBe("stable");
    expect(officialWebAppChannel("Nightly.ramulus.app")).toBe("nightly");
    expect(officialWebAppChannel("nightly.ramulus.app.invalid")).toBeNull();
    expect(officialWebAppChannel("beta.ramulus.app")).toBe("beta");
    expect(officialWebAppChannel("pr-42.preview.ramulus.app")).toBe("beta");
    expect(officialWebAppChannel("127.0.0.1")).toBeNull();
    expect(officialWebAppChannel("ramulus.app.evil.example")).toBeNull();
    expect(officialWebAppChannel("")).toBeNull();

    expect(isOfficialWebAppHost("ramulus.app")).toBe(true);
    expect(isOfficialWebAppHost("beta.ramulus.app")).toBe(true);
    expect(isOfficialWebAppHost("pr-42.preview.ramulus.app")).toBe(true);
    expect(isOfficialWebAppHost("localhost")).toBe(false);
    expect(isOfficialWebAppHost(undefined)).toBe(false);
  });

  it("builds locale-aware ramulus.dev URLs for all supported locales", () => {
    expect(ramulusSiteUrl("/", "en")).toBe("https://ramulus.dev");
    expect(ramulusSiteUrl("/", "en-US")).toBe("https://ramulus.dev");
    expect(ramulusSiteUrl("/", undefined)).toBe("https://ramulus.dev");
    expect(ramulusSiteUrl("/docs/", "en")).toBe("https://ramulus.dev/docs/");
    expect(ramulusSiteUrl("/download/", "zh-CN")).toBe("https://ramulus.dev/zh-CN/download/");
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
