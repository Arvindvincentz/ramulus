import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const DESKTOP_PREFS_FILE = "shell-prefs.json";
export const DEFAULT_RAMULUS_HOME_DIR_NAME = ".ramulus";
export const NIGHTLY_RAMULUS_HOME_DIR_NAME = ".ramulus-nightly";
export const DEFAULT_RAMULUS_SPACES_DIR_NAME = "Ramulus";
export const PERSONAL_SPACE_DIR_NAME = "Personal";
export const COMPANIONS_DIR_NAME = "companions";
export const WORKTREES_DIR_NAME = "Worktrees";
export const DEFAULT_HOST_PORT = 4317;
export const NIGHTLY_HOST_PORT = 24784;

export type RamulusDistribution = "stable" | "beta" | "nightly";

function distributionFromVersion(version: string | undefined): RamulusDistribution | null {
  if (version && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-nightly\.(0|[1-9]\d*)$/.test(version)) return "nightly";
  if (version && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-beta\.(0|[1-9]\d*)$/.test(version)) return "beta";
  if (version && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) return "stable";
  return null;
}

/** Resolves the packaged distribution from its immutable version stamp before honoring launch environment. */
export function resolveRamulusDistribution(env: NodeJS.ProcessEnv = process.env): RamulusDistribution {
  const requested = env.RAMULUS_DISTRIBUTION?.trim();
  if (requested && requested !== "stable" && requested !== "beta" && requested !== "nightly") {
    throw new Error("RAMULUS_DISTRIBUTION must be stable, beta, or nightly");
  }
  const stamped = distributionFromVersion(env.RAMULUS_RELEASE_VERSION?.trim());
  if (stamped && requested && stamped !== requested) {
    throw new Error(`RAMULUS_DISTRIBUTION does not match the stamped ${stamped} build`);
  }
  return stamped ?? (requested as RamulusDistribution | undefined) ?? "stable";
}

export function ramulusProductName(distribution: RamulusDistribution): string {
  return distribution === "nightly" ? "Ramulus Nightly" : "Ramulus";
}

export function ramulusCliName(distribution: RamulusDistribution): "ramulus" | "ramulus-nightly" {
  return distribution === "nightly" ? "ramulus-nightly" : "ramulus";
}

/** Global command only. Both distributions bundle the native binary as ramulus-computer. */
export function ramulusComputerCliName(
  distribution: RamulusDistribution,
): "ramulus-computer" | "ramulus-computer-nightly" {
  return distribution === "nightly" ? "ramulus-computer-nightly" : "ramulus-computer";
}

export function ramulusHostPort(distribution: RamulusDistribution): number {
  return distribution === "nightly" ? NIGHTLY_HOST_PORT : DEFAULT_HOST_PORT;
}

function comparisonPath(path: string, platform: NodeJS.Platform): string {
  let cursor = resolve(path);
  const suffix: string[] = [];
  for (;;) {
    try {
      const canonical = realpathSync(cursor);
      const result = resolve(canonical, ...suffix);
      return platform === "win32" || platform === "darwin" ? result.toLowerCase() : result;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      try {
        if (lstatSync(cursor).isSymbolicLink()) {
          throw new Error(`Cannot verify Ramulus path symlink: ${path}`);
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
      }
      const parent = dirname(cursor);
      if (parent === cursor) throw new Error(`Cannot verify Ramulus path: ${path}`);
      suffix.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

function containsPath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function pathsOverlap(a: string, b: string): boolean {
  return containsPath(a, b) || containsPath(b, a);
}

export interface RamulusPaths {
  /** Hidden product home (`~/.ramulus` for Stable/Beta, `~/.ramulus-nightly` for Nightly, or `RAMULUS_HOME`). */
  home: string;
  distribution: RamulusDistribution;
  /** True when `home` resolves to this distribution's default product home. */
  isDefaultHome: boolean;
  /** Host private state directory (`<home>/host`). */
  dataDir: string;
  /** Local managed Host supervisor directory (`<home>/host-service`). */
  serviceDir: string;
  /** Electron Desktop userData/sessionData directory (`<home>/desktop`). */
  desktopDir: string;
  /** CLI private state directory (`<home>/cli`). */
  cliDir: string;
  /** Host-managed runtimes directory (`<home>/runtimes`). */
  runtimesDir: string;
  /** Local offline models root (`<home>/models`). */
  modelsDir: string;
  /** Rebuildable cache directory (`<home>/cache`). */
  cacheDir: string;
  /** Visible user spaces root, isolated under the Nightly home by default. */
  spacesDir: string;
  /** Personal Space workspace directory. */
  personalDir: string;
  /** Default managed Companion workspaces root (`<home>/companions`). */
  companionsDir: string;
  /** Host-managed Git worktrees root (`<spacesDir>/Worktrees`). */
  worktreesDir: string;
}

export function resolveRamulusHome(env: NodeJS.ProcessEnv = process.env, userHome = homedir()): string {
  const configured = env.RAMULUS_HOME?.trim();
  const distribution = resolveRamulusDistribution(env);
  const defaultName = distribution === "nightly" ? NIGHTLY_RAMULUS_HOME_DIR_NAME : DEFAULT_RAMULUS_HOME_DIR_NAME;
  return resolve(configured || join(userHome, defaultName));
}

/** Rejects configured paths that alias the other installation, including through existing symlinks. */
export function assertRamulusPathsIsolated(
  paths: Pick<RamulusPaths, "home" | "spacesDir" | "personalDir" | "distribution">,
  userHome = homedir(),
  platform: NodeJS.Platform = process.platform,
): void {
  const home = comparisonPath(paths.home, platform);
  const spaces = comparisonPath(paths.spacesDir, platform);
  const personal = comparisonPath(paths.personalDir, platform);
  if (home === spaces || containsPath(spaces, home)) {
    throw new Error("RAMULUS_HOME and RAMULUS_SPACES_DIR overlap. Choose separate product and spaces directories.");
  }
  if (pathsOverlap(spaces, personal) && !containsPath(spaces, personal)) {
    throw new Error("RAMULUS_PERSONAL_DIR must not contain the spaces root.");
  }
  if (pathsOverlap(home, personal) && !containsPath(spaces, personal)) {
    throw new Error("RAMULUS_PERSONAL_DIR overlaps private Host data. Choose an independent workspace directory.");
  }

  const canonicalUserHome = comparisonPath(userHome, platform);
  const stableHome = comparisonPath(join(canonicalUserHome, DEFAULT_RAMULUS_HOME_DIR_NAME), platform);
  const stableSpaces = comparisonPath(join(canonicalUserHome, DEFAULT_RAMULUS_SPACES_DIR_NAME), platform);
  const nightlyHome = comparisonPath(join(canonicalUserHome, NIGHTLY_RAMULUS_HOME_DIR_NAME), platform);
  const nightlySpaces = comparisonPath(join(nightlyHome, "spaces"), platform);
  const protectedRoots = paths.distribution === "nightly" ? [stableHome, stableSpaces] : [nightlyHome, nightlySpaces];
  // A separate parent directory is insufficient if a private child aliases the other app.
  const privateRoots = [
    "host",
    "host-service",
    "desktop",
    "cli",
    "models",
    "cache",
    "runtimes",
    COMPANIONS_DIR_NAME,
  ].map((name) => comparisonPath(join(paths.home, name), platform));
  const worktrees = comparisonPath(join(paths.spacesDir, WORKTREES_DIR_NAME), platform);
  // A portable installation can set HOME and RAMULUS_HOME to the same sandbox.
  // Only its concrete subdirectories must be disjoint from the sibling installation.
  const activeRoots = [spaces, personal, worktrees, ...privateRoots];
  if (home !== canonicalUserHome) activeRoots.push(home);
  for (const active of activeRoots) {
    for (const protectedRoot of protectedRoots) {
      if (pathsOverlap(active, protectedRoot)) {
        const other = paths.distribution === "nightly" ? "Stable / Beta" : "Nightly";
        throw new Error(
          `${ramulusProductName(paths.distribution)} paths overlap the ${other} installation after resolving symlinks. Set RAMULUS_HOME, RAMULUS_SPACES_DIR, and RAMULUS_PERSONAL_DIR to independent directories.`,
        );
      }
    }
  }
  if (
    privateRoots.some(
      (root) => pathsOverlap(root, spaces) || pathsOverlap(root, personal) || pathsOverlap(root, worktrees),
    )
  ) {
    throw new Error("Ramulus workspace paths overlap private Host data. Choose an independent workspace directory.");
  }
}

// Custom product homes can be set to the same path in two shells, even when
// neither application is running. Stable and Beta deliberately share one owner.
const profileOwner = (distribution: RamulusDistribution) => (distribution === "nightly" ? "nightly" : "official");
const ownerPath = (home: string) => join(home, ".ramulus-distribution");
function checkProfileOwner(home: string, distribution: RamulusDistribution): boolean {
  const file = ownerPath(home);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.size > 32 || readFileSync(file, "utf8").trim() !== profileOwner(distribution)) {
    throw new Error("Another Ramulus installation owns this profile. Choose an independent RAMULUS_HOME.");
  }
  return true;
}

/** Called only on application startup, never from CLI reads or database preflight. */
export function claimRamulusProfile(home: string, distribution: RamulusDistribution): void {
  if (checkProfileOwner(home, distribution)) return;
  const file = ownerPath(home);
  // Treat pre-Nightly user data in custom directories as an official profile.
  if (
    distribution === "nightly" &&
    (existsSync(join(home, "host", "host.db")) || existsSync(join(home, "desktop", "Local State")))
  ) {
    throw new Error("This profile already contains Ramulus data. Choose an empty RAMULUS_HOME for Nightly.");
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, profileOwner(distribution), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!checkProfileOwner(home, distribution)) throw error;
  }
}

export function resolveRamulusPaths(env: NodeJS.ProcessEnv = process.env, userHome = homedir()): RamulusPaths {
  const distribution = resolveRamulusDistribution(env);
  const defaultHomeName = distribution === "nightly" ? NIGHTLY_RAMULUS_HOME_DIR_NAME : DEFAULT_RAMULUS_HOME_DIR_NAME;
  const defaultHome = resolve(join(userHome, defaultHomeName));
  const home = resolveRamulusHome(env, userHome);
  const isDefaultHome = home === defaultHome;

  const configuredSpaces = env.RAMULUS_SPACES_DIR?.trim();
  const spacesDir = configuredSpaces
    ? resolve(configuredSpaces)
    : distribution === "nightly"
      ? join(home, "spaces")
      : isDefaultHome
        ? resolve(join(userHome, DEFAULT_RAMULUS_SPACES_DIR_NAME))
        : join(home, "spaces");

  const configuredPersonal = env.RAMULUS_PERSONAL_DIR?.trim();
  const personalDir = configuredPersonal ? resolve(configuredPersonal) : join(spacesDir, PERSONAL_SPACE_DIR_NAME);

  const paths: RamulusPaths = {
    home,
    distribution,
    isDefaultHome,
    dataDir: join(home, "host"),
    runtimesDir: join(home, "runtimes"),
    modelsDir: join(home, "models"),
    cacheDir: join(home, "cache"),
    serviceDir: join(home, "host-service"),
    desktopDir: join(home, "desktop"),
    cliDir: join(home, "cli"),
    spacesDir,
    personalDir,
    companionsDir: join(home, COMPANIONS_DIR_NAME),
    worktreesDir: join(spacesDir, WORKTREES_DIR_NAME),
  };
  assertRamulusPathsIsolated(paths, userHome);
  checkProfileOwner(home, distribution);
  return paths;
}
