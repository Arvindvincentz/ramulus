import { link, lstat, realpath, stat, symlink, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { AgentError } from "./errors.ts";

// A failing sibling must not race teardown and recreate a private directory
// or credential link after its owner has already removed it.
export async function stageInputs<const T extends readonly unknown[]>(tasks: T) {
  try {
    return await Promise.all(tasks);
  } catch (error) {
    await Promise.allSettled(tasks);
    throw error;
  }
}

const unavailable = new Set(["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EINVAL", "EXDEV"]);

function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "unknown";
}

/** Keep paths, config content and credential names out of readiness and logs. */
export class IsolationError extends AgentError {
  constructor(step: string, error: unknown) {
    const code = codeOf(error);
    const action =
      code === "EEXIST"
        ? "Check for conflicting entries in the private Agent directory."
        : "Check directory permissions. On Windows allow symbolic links or use a writable local NTFS temp directory on the profile volume.";
    super("library_configuration", `Agent isolation setup failed during ${step} (${code}). ${action}`);
  }
}

export function isolationFailure(step: string, error: unknown): never {
  if (error instanceof AgentError) throw error;
  throw new IsolationError(step, error);
}

/** Directory links never broaden to an ancestor or a recursive copy. */
export async function linkDirectory(source: string, target: string, platform = process.platform) {
  if (platform === "win32") {
    try {
      await symlink(resolve(source), target, "junction");
      return;
    } catch (error) {
      if (!unavailable.has(codeOf(error))) throw error;
    }
  }
  await symlink(resolve(source), target, "dir");
}

type LinkOptions = {
  kind?: "file" | "dir";
  /** Hard links cannot track atomic replacement. Never retain them across sessions. */
  disposable?: boolean;
  platform?: NodeJS.Platform;
  /** Only for formats with a credential-free, explicitly allowlisted projection. */
  projectSettings?: () => Promise<void>;
};

export async function linkInput(source: string, target: string, options: LinkOptions = {}): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const info = await stat(source).catch((error: unknown) => {
    if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") return null;
    return isolationFailure("input inspection", error);
  });
  if (!info) return false;
  if (options.kind === "dir" && !info.isDirectory()) return false;
  if (options.kind === "file" && !info.isFile()) return false;
  if (!info.isFile() && !info.isDirectory()) return false;
  let step = info.isDirectory() ? "directory link" : "file symlink";
  try {
    if (info.isDirectory()) {
      await linkDirectory(source, target, platform);
    } else {
      try {
        await symlink(resolve(source), target, "file");
      } catch (error) {
        if (platform !== "win32" || !unavailable.has(codeOf(error))) throw error;
        if (options.projectSettings) {
          step = "private settings";
          await options.projectSettings();
        } else {
          // Only an existing regular file in a disposable view. No dereference,
          // chmod, data copy, link to a containing directory or profile fallback.
          if (!options.disposable || !(await lstat(source)).isFile()) throw error;
          step = "file symlink and hard link";
          await link(source, target);
          const linked = await lstat(target, { bigint: true });
          const original = await lstat(source, { bigint: true });
          if (
            !linked.isFile() ||
            !original.isFile() ||
            linked.ino === 0n ||
            linked.dev !== original.dev ||
            linked.ino !== original.ino
          ) {
            await unlink(target);
            throw new Error("Link identity changed");
          }
        }
      }
    }
    return true;
  } catch (error) {
    // Persistent overlays may already contain the link on resume. Never
    // accept a stale destination from a different profile.
    if (codeOf(error) === "EEXIST" && !options.disposable) {
      const existing = await lstat(target).catch(() => null);
      if (existing?.isSymbolicLink() && (await realpath(target)) === (await realpath(source))) return true;
    }
    return isolationFailure(step, error);
  }
}

export async function linkFileIfPresent(source: string, target: string) {
  return linkInput(source, target, { kind: "file", disposable: true });
}

export async function linkDirIfPresent(source: string, target: string) {
  return linkInput(source, target, { kind: "dir" });
}
