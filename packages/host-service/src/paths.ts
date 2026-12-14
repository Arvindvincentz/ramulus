// Canonical filesystem layout for Ramulus across Host, Desktop, CLI and host-service.
//
// Two-root model by default:
//   - Hidden product home:     ~/.ramulus/   (override: RAMULUS_HOME)
//       host/                  Host private DB, token, vault, attachments, knowledge, library
//       companions/                  Default managed Companion directories (<home>/companions/<slug>/)
//       runtimes/              Managed toolchains (bin/, bun/, uv/, rg/, git/, ffmpeg/)
//       models/                Local offline models (stt/, tts/, _runtime/)
//       cache/                 Rebuildable caches (shell-env.json)
//       host-service/          Local Host supervisor control, journal, closures, logs
//       desktop/               Electron userData/sessionData, window bounds, computer socket
//       cli/                   CLI private Host bindings (hosts.sqlite)
//   - Visible user spaces:     ~/Ramulus/    (override: RAMULUS_SPACES_DIR)
//       Personal/              Personal Space (role: "home"; override: RAMULUS_PERSONAL_DIR)
//       Worktrees/             Host-managed Git worktrees (<repoKey>/<slug>)
//
// When RAMULUS_HOME points to a non-default directory (isolated trials/tests) and
// RAMULUS_SPACES_DIR is not explicitly set, user spaces default to <RAMULUS_HOME>/spaces
// so isolated runs never touch ~/Ramulus.
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const DEFAULT_RAMULUS_HOME_DIR_NAME = ".ramulus";
export const DEFAULT_RAMULUS_SPACES_DIR_NAME = "Ramulus";
export const PERSONAL_SPACE_DIR_NAME = "Personal";
export const COMPANIONS_DIR_NAME = "companions";
export const WORKTREES_DIR_NAME = "Worktrees";

export interface RamulusPaths {
  /** Hidden product home (`~/.ramulus` by default, or `RAMULUS_HOME`). */
  home: string;
  /** True when `home` resolves to the user's default `~/.ramulus`. */
  isDefaultHome: boolean;
  /** Host private state directory (`<home>/host`). */
  dataDir: string;
  /** Host-managed runtimes directory (`<home>/runtimes`). */
  runtimesDir: string;
  /** Local offline models root (`<home>/models`). */
  modelsDir: string;
  /** Rebuildable cache directory (`<home>/cache`). */
  cacheDir: string;
  /** Local managed Host supervisor directory (`<home>/host-service`). */
  serviceDir: string;
  /** Electron Desktop userData/sessionData directory (`<home>/desktop`). */
  desktopDir: string;
  /** CLI private state directory (`<home>/cli`). */
  cliDir: string;
  /** Visible user spaces root (`~/Ramulus` by default, `<home>/spaces` when isolated, or `RAMULUS_SPACES_DIR`). */
  spacesDir: string;
  /** Personal Space workspace directory (`<spacesDir>/Personal`, or `RAMULUS_PERSONAL_DIR`). */
  personalDir: string;
  /** Default managed Companion workspaces root (`<home>/companions`). */
  companionsDir: string;
  /** Host-managed Git worktrees root (`<spacesDir>/Worktrees`). */
  worktreesDir: string;
}

export function resolveRamulusHome(env: NodeJS.ProcessEnv = process.env, userHome = homedir()): string {
  const configured = env.RAMULUS_HOME?.trim();
  return resolve(configured || join(userHome, DEFAULT_RAMULUS_HOME_DIR_NAME));
}

export function resolveRamulusPaths(env: NodeJS.ProcessEnv = process.env, userHome = homedir()): RamulusPaths {
  const defaultHome = resolve(join(userHome, DEFAULT_RAMULUS_HOME_DIR_NAME));
  const home = resolveRamulusHome(env, userHome);
  const isDefaultHome = home === defaultHome;

  const configuredSpaces = env.RAMULUS_SPACES_DIR?.trim();
  const spacesDir = configuredSpaces
    ? resolve(configuredSpaces)
    : isDefaultHome
      ? resolve(join(userHome, DEFAULT_RAMULUS_SPACES_DIR_NAME))
      : join(home, "spaces");

  const configuredPersonal = env.RAMULUS_PERSONAL_DIR?.trim();
  const personalDir = configuredPersonal ? resolve(configuredPersonal) : join(spacesDir, PERSONAL_SPACE_DIR_NAME);

  return {
    home,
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
}
