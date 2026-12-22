import { join } from "node:path";

export type DesktopDistribution = "stable" | "beta" | "nightly";

export interface DesktopRuntimeIdentity {
  distribution: DesktopDistribution;
  appId: string;
  appName: string;
  bonjourService: "_ramulus._tcp" | "_ramulus-nightly._tcp";
  protocolScheme: string;
  cliCommand: string;
  homeName: string;
}

const OFFICIAL_APP_ID = "dev.ramulus.desktop";
const NIGHTLY_APP_ID = "dev.ramulus.desktop.nightly";
const NIGHTLY_VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})-nightly\.([1-9]\d{0,8})$/;
const BETA_VERSION = /^\d+\.\d+\.\d+-beta\.(0|[1-9]\d*)(?:\+[0-9A-Za-z.-]+)?$/;

export function isNightlyReleaseVersion(version: string): boolean {
  return NIGHTLY_VERSION.test(version);
}

export function resolveDesktopDistribution(options: {
  isPackaged: boolean;
  version: string;
  environmentDistribution?: string | undefined;
}): DesktopDistribution {
  if (options.isPackaged) {
    if (isNightlyReleaseVersion(options.version)) return "nightly";
    if (BETA_VERSION.test(options.version)) return "beta";
    return "stable";
  }
  if (options.environmentDistribution === "nightly") return "nightly";
  if (options.environmentDistribution === "beta") return "beta";
  return "stable";
}

export function desktopRuntimeIdentity(distribution: DesktopDistribution): DesktopRuntimeIdentity {
  if (distribution === "nightly") {
    return {
      distribution,
      appId: NIGHTLY_APP_ID,
      appName: "Ramulus Nightly",
      bonjourService: "_ramulus-nightly._tcp",
      protocolScheme: "ramulus-nightly",
      cliCommand: "ramulus-nightly",
      homeName: ".ramulus-nightly",
    };
  }
  return {
    distribution,
    appId: OFFICIAL_APP_ID,
    appName: "Ramulus",
    bonjourService: "_ramulus._tcp",
    protocolScheme: "ramulus",
    cliCommand: "ramulus",
    homeName: ".ramulus",
  };
}

export function resolveDesktopRuntimeEnvironment(
  source: NodeJS.ProcessEnv,
  identity: DesktopRuntimeIdentity,
  userHome: string,
): NodeJS.ProcessEnv {
  return {
    ...source,
    RAMULUS_DISTRIBUTION: identity.distribution,
    ...(identity.distribution === "nightly" && !source.RAMULUS_HOME
      ? { RAMULUS_HOME: join(userHome, identity.homeName) }
      : {}),
  };
}

export function resolveDesktopUpdateTarget(platform: NodeJS.Platform, arch: string, glibc = true): string | null {
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) return `darwin-${arch}`;
  if (platform === "win32" && arch === "x64") return "win32-x64";
  if (platform === "linux" && arch === "x64" && glibc) return "linux-x64-gnu";
  return null;
}

export function compareNightlyVersions(left: string, right: string): number | null {
  const parse = (value: string) => {
    const match = NIGHTLY_VERSION.exec(value);
    if (!match) return null;
    return match.slice(1, 5).map(Number);
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  // A newer release target can never reset or reuse the native installation counter.
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) {
      const order = (a[index] as number) < (b[index] as number) ? -1 : 1;
      return order === Math.sign((a[3] as number) - (b[3] as number)) ? order : null;
    }
  }
  return 0;
}
