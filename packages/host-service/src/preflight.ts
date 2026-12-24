import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { DESKTOP_HOST_PROTOCOL, type LocalHostBuild, type LocalHostStep } from "./index.ts";
import { compatibleTarget } from "./maintenance.ts";
import { checkNightlyRelease, compareReleases, isNightlyHost, ReleaseError } from "./maintenance-feed.ts";
import {
  buildEnv,
  desktopVersion,
  olderBuild,
  type VerifiedBuild,
  verifiedHostTarget,
} from "./maintenance-releases.ts";
import { candidateBuild, fileRevision, type ServiceConfig } from "./private-state.ts";

// The current supervisor normally owns this check. A client taking over from
// an older supervisor or an expired login session must run it before shutdown too.
export async function preflightReplacement({
  config,
  build,
  env,
  runtime,
  runningVersion,
  expectedHostId,
  selected,
  runningSupervisor,
}: {
  config: ServiceConfig;
  build: LocalHostBuild;
  env: NodeJS.ProcessEnv;
  runtime: { node: string; electronAsNode: boolean };
  runningVersion: string | undefined;
  expectedHostId: string | undefined;
  selected?: VerifiedBuild | undefined;
  runningSupervisor?: { entry: string; revision: string | null };
}) {
  const current = () => candidateBuild({ ...config, entry: build.entry })?.revision === build.revision;
  if (!current()) throw new Error("The reviewed replacement entry changed");
  if (!selected && olderBuild(build.entry, runningVersion, !!config.desktopEntry))
    throw new Error("Refusing an older Host build");
  // A deferred update may have been staged hours ago. Verify the whole selected tree
  // before executing even the read-only database check.
  const verified = verifiedHostTarget(config, build, selected);
  const expectedVersion = verified?.version ?? (config.desktopEntry ? desktopVersion(build.entry) : undefined);
  if (expectedVersion && isNightlyHost(expectedVersion) !== (config.distribution === "nightly"))
    throw new ReleaseError("integrity");
  // Only a forward switch needs a fresh publication receipt. Explicit rollback
  // and failure recovery must still work offline after the candidate was withdrawn.
  if (
    selected &&
    config.distribution === "nightly" &&
    runningVersion &&
    compareReleases(selected.version, runningVersion) > 0
  ) {
    const currentRelease = await checkNightlyRelease(runningVersion, config.desktopEntry ? "desktop-patch" : "npm");
    if (
      currentRelease?.kind !== "download" ||
      currentRelease.version !== selected.version ||
      currentRelease.asset.digest !== selected.nightlyDigest ||
      currentRelease.asset.nightlyDesktopSha !== selected.nightlyDesktopSha
    ) {
      throw new ReleaseError("integrity");
    }
  }
  if (!(await readFile(build.entry)).includes("--preflight-host-db")) {
    if (config.desktopEntry || selected || (config.distribution === "nightly" && build.entry.endsWith(".mjs")))
      throw new ReleaseError("integrity");
    return;
  }

  const options = {
    cwd: config.home,
    timeout: 15_000,
    maxBuffer: 32 * 1024,
    windowsHide: true,
    env: {
      ...env,
      ...(selected || config.desktopEntry ? buildEnv(build.entry) : {}),
      RAMULUS_HOME: config.home,
      RAMULUS_MANAGED_HOST_ID: expectedHostId,
      ELECTRON_RUN_AS_NODE: runtime.electronAsNode ? "1" : undefined,
    },
  };
  // A Host and supervisor are separate entry points. An older Electron must be able to
  // load both before we give up the working child or the service lease.
  const nextSupervisor = join(dirname(build.entry), "supervisor.mjs");
  const probeSupervisor =
    config.desktopEntry &&
    (nextSupervisor !== runningSupervisor?.entry || fileRevision(nextSupervisor) !== runningSupervisor?.revision);
  const run = promisify(execFile);
  const [{ stdout }, supervisor] = await Promise.all([
    run(runtime.node, [build.entry, "--preflight-host-db"], options),
    probeSupervisor
      ? run(runtime.node, [nextSupervisor, "--preflight-desktop-host"], options)
          .then((result) => JSON.parse(result.stdout.trim()))
          .catch(() => null)
      : null,
  ]);
  if (
    probeSupervisor &&
    (supervisor?.desktopHostProtocol !== DESKTOP_HOST_PROTOCOL || supervisor.releaseVersion !== expectedVersion)
  )
    throw new ReleaseError("integrity");
  const check = JSON.parse(stdout.trim());
  if (
    !Number.isSafeInteger(check.version) ||
    !Number.isSafeInteger(check.target) ||
    check.version > check.target ||
    !current()
  )
    throw new Error("The reviewed replacement or database changed during preflight");
  const metadata = {
    requiresMigration: check.version !== check.target,
    releaseVersion: check.releaseVersion as string | undefined,
    maintenanceProtocol: check.maintenanceProtocol as number | undefined,
    desktopHostProtocol: check.desktopHostProtocol as number | undefined,
  };
  if (
    config.distribution === "nightly" &&
    build.entry.endsWith(".mjs") &&
    (!metadata.releaseVersion || !isNightlyHost(metadata.releaseVersion))
  )
    throw new ReleaseError("integrity");
  if (expectedVersion && !compatibleTarget(config, metadata, expectedVersion)) throw new ReleaseError("integrity");
  return metadata;
}

export function storageFailure(message: string): Pick<LocalHostStep, "failure" | "space"> {
  const match = /SQLite migration \(need (\d+) MiB, available (\d+) MiB\)/.exec(message);
  if (match) {
    const requiredMiB = Number(match[1]);
    const availableMiB = Number(match[2]);
    if (Number.isSafeInteger(requiredMiB) && Number.isSafeInteger(availableMiB) && requiredMiB > availableMiB)
      return { failure: "storage_full", space: { requiredMiB, availableMiB } };
  }
  if (/insufficient disk space|database or disk is full|ENOSPC|SQLITE_FULL/i.test(message))
    return { failure: "storage_full" };
  return /SQLite|backup|database|Host identity/i.test(message) ? { failure: "database_check" } : {};
}
