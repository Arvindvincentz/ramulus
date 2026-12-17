import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { StudioProject, type StudioTake } from "@ramulus/core";
import { FileAccessError, resolveInside, resolveMutationTarget } from "../workspace/files.ts";

export function issue(code: string, status: 400 | 403 | 404 | 409 | 413 | 503 = 409): never {
  throw new FileAccessError(status, code, { code });
}
// Authority and version lineage live outside the workspace. Project media is deliberately
// workspace-local for the ordinary file-preview transport and end-user access.
export class StudioStore {
  readonly directory: string;
  readonly root: string;
  readonly workspace: string;
  constructor(data: string, workspace: string, root: string) {
    this.root = root;
    this.workspace = workspace;
    this.directory = join(
      data,
      "studio",
      createHash("sha256")
        .update(JSON.stringify([workspace, root]))
        .digest("hex"),
    );
  }
  private file(id: string, version?: number) {
    if (!/^vs-[a-f0-9-]{36}$/.test(id)) issue("studio_not_found", 404);
    return join(this.directory, id, version === undefined ? "current.json" : `v${version}.json`);
  }
  async has(id: string) {
    try {
      await stat(this.file(id));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
  }
  async get(id: string, version?: number) {
    const data = await readFile(this.file(id, version), "utf8").catch(() => issue("studio_not_found", 404));
    const p = StudioProject.parse(JSON.parse(data));
    if (p.id !== id || p.workspaceId !== this.workspace) issue("studio_not_found", 404);
    return p;
  }
  async list() {
    const ids = await readdir(this.directory).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    const values: StudioProject[] = [];
    for (const id of ids) {
      try {
        values.push(await this.get(id));
      } catch (e) {
        if (!(e instanceof FileAccessError && e.status === 404)) throw e;
      }
    }
    return values.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async createDir(id: string, name: string) {
    this.file(id);
    const base = await realpath(this.root);
    let dir = base;
    for (const part of ["Video Studio", id, name]) {
      dir = join(dir, part);
      await mkdir(dir, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST" || part === name) throw e;
      });
      const info = await lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(dir)) !== dir)
        issue("studio_invalid_directory", 403);
    }
    return dir;
  }
  async save(project: StudioProject, bump = false) {
    const p = StudioProject.parse({ ...project, version: project.version + (bump ? 1 : 0), updatedAt: Date.now() });
    const dir = join(this.directory, p.id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const write = async (file: string) => {
      const tmp = join(dir, `${randomUUID()}.tmp`);
      await writeFile(tmp, JSON.stringify(p), { mode: 0o600, flag: "wx" });
      await rename(tmp, file);
    };
    if (bump || p.version === 0) await write(this.file(p.id, p.version));
    await write(this.file(p.id));
    return p;
  }
  async asset(path: string) {
    const file = await resolveInside(this.root, path);
    if (
      file.rel.split("/").includes(".git") ||
      relative(file.root, file.abs).split(sep).includes(".git") ||
      !(await stat(file.abs)).isFile()
    )
      issue("studio_invalid_media", 400);
    return file.abs;
  }
  async absolute(take: StudioTake) {
    const result = { ...take };
    for (const key of ["screen", "mic", "camera", "system", "events"] as const) {
      const path = take[key];
      if (path) result[key] = await this.asset(path);
    }
    return result;
  }
  async path(abs: string) {
    const rel = relative(await realpath(this.root), abs)
      .split(sep)
      .join("/");
    const target = await resolveMutationTarget(this.root, rel);
    if (target.abs !== abs) issue("studio_invalid_path", 400);
    return rel;
  }
}
