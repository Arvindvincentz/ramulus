// Single source of truth for official Ramulus domains, web surfaces, and repository links.
// Keeps `ramulus.dev` (official website & docs), `releases.ramulus.dev` (release channel manifest &
// short download links), `ramulus.app` / `beta.ramulus.app` (hosted Web/H5 Workbench & Cloud runtime),
// and the public GitHub repository aligned across Desktop, Mobile, Web/H5, Host, CLI, and SDK surfaces.

// Select the complete set at release time. Locale and request data never select service origins.
const origins = {
  website: "https://ramulus.dev",
  releases: "https://releases.ramulus.dev",
  webApp: "https://ramulus.app",
  webAppNightly: "https://nightly.ramulus.app",
  webAppBeta: "https://beta.ramulus.app",
  cloudApi: "https://api.ramulus.app",
  cloudRelay: "wss://relay.ramulus.app",
  pushGateway: "https://push.ramulus.app",
} as const;

export const RAMULUS_URLS = {
  ...origins,
  docs: `${origins.website}/docs/`,
  quickstart: `${origins.website}/docs/getting-started/quickstart/`,
  download: `${origins.website}/download/`,
  changelog: `${origins.website}/changelog/`,
  cloud: `${origins.website}/cloud/`,
  security: `${origins.website}/security/`,
  privacy: `${origins.website}/privacy/`,
  terms: `${origins.website}/terms/`,
  brand: `${origins.website}/brand/`,
  waitlist: `${origins.website}/pricing/#pricing-waitlist`,
  webInviteNightly: `${origins.webAppNightly}/invite`,
  downloadNightly: `${origins.releases}/nightly/`,
  webInvite: `${origins.webApp}/invite`,

  /** Canonical release channel metadata and stable download redirects. */
  releasePolicy: `${origins.releases}/policy-v1.json`,
  channelsManifest: `${origins.releases}/channels.json`,
  downloadStable: `${origins.releases}/download/stable`,
  downloadBeta: `${origins.releases}/download/beta`,

  /** Official open-source repository and issue tracker. */
  github: "https://github.com/ramulus-ai/ramulus",
  githubIssues: "https://github.com/ramulus-ai/ramulus/issues",
  githubReleases: "https://github.com/ramulus-ai/ramulus/releases",
  githubLatestRelease: "https://github.com/ramulus-ai/ramulus/releases/latest",
  /** Canonical latest GitHub release page (never pin a static version tag in source). */
  githubInstallers: "https://github.com/ramulus-ai/ramulus/releases/latest",
  githubSecurity: "https://github.com/ramulus-ai/ramulus/security/advisories/new",

  /** Official contact addresses. */
  supportEmail: "hello@ramulus.dev",
  securityEmail: "security@ramulus.dev",
} as const;

export type OfficialWebAppChannel = "stable" | "beta" | "nightly";

/**
 * Returns the hosted Ramulus Web App release channel for an official hostname
 * (`ramulus.app` / `www.ramulus.app` -> `"stable"`, `beta.ramulus.app` / `*.preview.ramulus.app` -> `"beta"`,
 * `nightly.ramulus.app` -> `"nightly"`),
 * or `null` for self-hosted, local loopback, or third-party hosts.
 */
export function officialWebAppChannel(hostname?: string | null): OfficialWebAppChannel | null {
  const host = hostname?.trim().toLowerCase();
  if (!host) return null;
  if (host === "ramulus.app" || host === "www.ramulus.app") return "stable";
  if (host === "nightly.ramulus.app") return "nightly";
  if (host === "beta.ramulus.app" || host.endsWith(".preview.ramulus.app")) return "beta";
  return null;
}

/** True when `hostname` belongs to an official hosted `ramulus.app` origin (stable or preview). */
export function isOfficialWebAppHost(hostname?: string | null): boolean {
  return officialWebAppChannel(hostname) !== null;
}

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
