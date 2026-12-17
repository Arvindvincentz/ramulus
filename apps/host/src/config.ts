// Host configuration: product home, user spaces, listen address and served Web/H5 assets.
import { existsSync } from "node:fs";
import { platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMPANIONS_DIR_NAME,
  type RamulusDistribution,
  ramulusHostPort,
  resolveRamulusPaths,
  WORKTREES_DIR_NAME,
} from "@ramulus/host-service/paths";
import { defaultHostName } from "./i18n.ts";

export interface HostConfig {
  /** Hidden product home (`RAMULUS_HOME`, or `~/.ramulus` for Stable/Beta and `~/.ramulus-nightly` for Nightly). */
  home: string;
  /** Host private state: database, token, vault, attachments, knowledge. */
  dataDir: string;
  /** Visible user spaces root (`~/Ramulus` for default Stable/Beta, `<home>/spaces` for Nightly or custom homes, or `RAMULUS_SPACES_DIR`). */
  spacesDir?: string;
  /** Directory for the default Personal Space workspace (`<spacesDir>/Personal`, or `RAMULUS_PERSONAL_DIR`). */
  personalDir: string;
  /** Default managed Companion workspaces root (`<home>/companions`). */
  companionsDir?: string;
  /** Root directory for Host-managed Git worktrees (`<spacesDir>/Worktrees`). */
  worktreesDir?: string;
  /** Root directory for Host-managed toolchains (`<home>/runtimes`). */
  runtimesDir?: string;
  /** Root directory for local offline models (`<home>/models`). */
  modelsDir?: string;
  host: string;
  port: number;
  /** Built Web/H5 assets to serve, or null when not built. */
  webDist: string | null;
  hostName: string;
  distribution?: RamulusDistribution;
  buildSha?: string;
}

export interface ResolvedHostConfig extends HostConfig {
  spacesDir: string;
  companionsDir: string;
  worktreesDir: string;
  runtimesDir: string;
  modelsDir: string;
}

export function resolveHostConfig(config: HostConfig): ResolvedHostConfig {
  const home = resolve(config.home);
  const spacesDir = resolve(config.spacesDir ?? join(home, "spaces"));
  return {
    ...config,
    home,
    dataDir: resolve(config.dataDir),
    spacesDir,
    personalDir: resolve(config.personalDir),
    companionsDir: resolve(config.companionsDir ?? join(home, COMPANIONS_DIR_NAME)),
    worktreesDir: resolve(config.worktreesDir ?? join(spacesDir, WORKTREES_DIR_NAME)),
    runtimesDir: resolve(config.runtimesDir ?? join(home, "runtimes")),
    modelsDir: resolve(config.modelsDir ?? join(home, "models")),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, args: string[] = []): ResolvedHostConfig {
  const flag = (name: string) => {
    const i = args.indexOf(`--${name}`);
    if (i === -1) return undefined;
    const value = args[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${name}`);
    return value;
  };
  const host = (flag("listen") ?? env.RAMULUS_HOST_LISTEN ?? "127.0.0.1").trim();
  if (!host) throw new Error("Host listen address must not be empty");
  const paths = resolveRamulusPaths(env);
  const portValue = flag("port") ?? env.RAMULUS_HOST_PORT ?? String(ramulusHostPort(paths.distribution));
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue.trim()) || port > 65535) throw new Error("Host port must be an integer from 0 to 65535");
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [env.RAMULUS_WEB_DIST, join(here, "web"), resolve(here, "../../web/dist")].filter(
    (p): p is string => !!p,
  );
  const webDist = candidates.map((p) => resolve(p)).find((p) => existsSync(join(p, "index.html"))) ?? null;
  return {
    home: paths.home,
    dataDir: paths.dataDir,
    spacesDir: paths.spacesDir,
    personalDir: paths.personalDir,
    companionsDir: paths.companionsDir,
    worktreesDir: paths.worktreesDir,
    runtimesDir: paths.runtimesDir,
    modelsDir: paths.modelsDir,
    host,
    port,
    webDist,
    distribution: paths.distribution,
    ...(env.RAMULUS_BUILD_SHA && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(env.RAMULUS_BUILD_SHA)
      ? { buildSha: env.RAMULUS_BUILD_SHA }
      : {}),
    hostName: env.RAMULUS_HOST_NAME?.trim().slice(0, 120) || defaultHostName(paths.distribution, platform(), env),
  };
}
