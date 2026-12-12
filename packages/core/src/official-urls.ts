// Single source of truth for official Ramulus domains, web surfaces, and repository links.
// Keeps `ramulus.dev` (official website & docs), `ramulus.app` (Web/H5 Workbench & Cloud runtime),
// and the public GitHub repository aligned across Desktop, Mobile, Web/H5, Host, CLI, and SDK surfaces.

// Select the complete set at release time. Locale and request data never select service origins.
const origins = {
  website: "https://ramulus.dev",
  webApp: "https://ramulus.app",
  cloudApi: "https://api.ramulus.app",
  cloudRelay: "wss://relay.ramulus.app",
  pushGateway: "https://push.ramulus.app",
} as const;

export const RAMULUS_URLS = {
  ...origins,
  docs: `${origins.website}/docs/`,
  quickstart: `${origins.website}/docs/getting-started/quickstart/`,
  cloud: `${origins.website}/cloud/`,
  security: `${origins.website}/security/`,
  privacy: `${origins.website}/privacy/`,
  terms: `${origins.website}/terms/`,
  brand: `${origins.website}/brand/`,
  waitlist: `${origins.website}/pricing/#pricing-waitlist`,
  webInvite: `${origins.webApp}/invite`,

  /** Official open-source repository and issue tracker. */
  github: "https://github.com/ramulus-ai/ramulus",
  githubIssues: "https://github.com/ramulus-ai/ramulus/issues",
  githubReleases: "https://github.com/ramulus-ai/ramulus/releases",
  // Installer, npm and portable Host releases use independent tags.
  githubInstallers: "https://github.com/ramulus-ai/ramulus/releases/tag/v0.1.0-beta.1",
  githubSecurity: "https://github.com/ramulus-ai/ramulus/security/advisories/new",

  /** Official contact addresses. */
  supportEmail: "hello@ramulus.dev",
  securityEmail: "security@ramulus.dev",
} as const;

const PREFIXED_SITE_LOCALES: Readonly<Record<string, string>> = {
  "zh-cn": "zh-CN",
  "zh-hans": "zh-CN",
  zh: "zh-CN",
  "zh-tw": "zh-TW",
  "zh-hant": "zh-TW",
  "zh-hk": "zh-TW",
  ja: "ja",
  ko: "ko",
  es: "es",
  fr: "fr",
  de: "de",
  "pt-br": "pt-BR",
  pt: "pt-BR",
  ru: "ru",
};

function resolveSiteLocalePrefix(locale?: string | null): string {
  const clean = locale?.trim().toLowerCase();
  if (!clean || clean === "en" || clean.startsWith("en-")) return "";
  const exact = PREFIXED_SITE_LOCALES[clean];
  if (exact) return `/${exact}`;
  const base = clean.split("-")[0] ?? "";
  const matched = PREFIXED_SITE_LOCALES[base];
  return matched ? `/${matched}` : "";
}

/**
 * Builds a canonical, locale-aware URL on `https://ramulus.dev`.
 * English uses unprefixed routes (`/docs/`), while the 9 other supported locales
 * use their canonical prefix (`/zh-CN/docs/`, `/ja/privacy/`, etc.).
 */
export function ramulusSiteUrl(path = "/", locale?: string | null): string {
  const prefix = resolveSiteLocalePrefix(locale);
  const hashIdx = path.indexOf("#");
  const rawPath = hashIdx >= 0 ? path.slice(0, hashIdx) : path;
  const hash = hashIdx >= 0 ? path.slice(hashIdx) : "";
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  if (!prefix) {
    return `${RAMULUS_URLS.website}${normalizedPath === "/" && !hash ? "" : normalizedPath}${hash}`;
  }
  const suffix = normalizedPath === "/" ? "/" : normalizedPath;
  return `${RAMULUS_URLS.website}${prefix}${suffix}${hash}`;
}
