import { constants } from "node:fs";
import { copyFile, link, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

// Only a directly installed, user-owned executable can be recovered this way.
// A package manager, symlink or system install has its own activation protocol.
export async function prepareExecutableRecovery(path: string, env: NodeJS.ProcessEnv) {
  const home = process.platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME;
  if (!home || !isAbsolute(home)) return null;
  const directory = dirname(path);
  const parent = await realpath(directory);
  const rel = relative(await realpath(home), parent);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  const file = await lstat(path);
  if (!file.isFile() || file.nlink !== 1 || (process.getuid && file.uid !== process.getuid())) return null;
  const backupDir = await mkdtemp(join(parent, ".ramulus-update-"));
  const backup = join(backupDir, basename(path));
  const discard = () => rm(backupDir, { recursive: true, force: true, maxRetries: 2 });
  try {
    await copyFile(path, backup, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  } catch (error) {
    await discard();
    throw error;
  }
  return {
    discard,
    async recover(log: (line: string) => void) {
      try {
        if ((await realpath(directory)) !== parent) throw new Error("Installation directory changed");
        const after = await lstat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (!after) {
          // Atomic, exclusive creation. Never overwrite a replacement, even
          // when an installer finishes between the existence check and link.
          await link(backup, path);
          log(`Restored the previous executable at ${path}`);
        } else if (file.ino !== after.ino || file.size !== after.size || file.mtimeMs !== after.mtimeMs) {
          log(`The executable changed. Previous copy retained at ${backup}`);
          return;
        }
        await discard();
      } catch {
        log(`Check the installation before retrying. Recovery copy at ${backup}`);
      }
    },
  };
}
