import { type RamulusDistribution, ramulusProductName } from "@ramulus/host-service/paths";
import { getSystemLanguages, resolveLocalePreference } from "@ramulus/i18n/runtime";

export function hostLocale(env: Record<string, string | undefined> = process.env): "en" | "zh-CN" {
  const locale = resolveLocalePreference("system", getSystemLanguages(env), "en");
  return locale === "zh-CN" ? "zh-CN" : "en";
}

export function hostText(en: string, zh: string, env: Record<string, string | undefined> = process.env): string {
  return hostLocale(env) === "zh-CN" ? zh : en;
}

export function defaultHostName(
  distribution: RamulusDistribution,
  platform: NodeJS.Platform,
  env: Record<string, string | undefined> = process.env,
): string {
  const device = platform === "darwin" ? hostText("This Mac", "此 Mac", env) : hostText("This Computer", "此电脑", env);
  return distribution === "nightly" ? `${ramulusProductName(distribution)} · ${device}` : device;
}
