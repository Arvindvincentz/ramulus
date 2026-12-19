import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { StudioAsset, StudioProject, type StudioTake } from "@ramulus/core";
import { FileAccessError, resolveInside, resolveMutationTarget } from "../workspace/files.ts";

export const STUDIO_MEDIA_PREFIX = ".ramulus-studio";
const STUDIO_LIBRARY_SEGMENT = "library";

export function issue(code: string, status: 400 | 403 | 404 | 409 | 413 | 503 = 409): never {
  throw new FileAccessError(status, code, { code });
}
// Authority, project metadata, generated media and imported source media live
// outside the workspace. Workspace-relative paths remain supported for files
// the user chooses to keep in a project.
export class StudioStore {
  readonly directory: string;
  readonly mediaRoot: string;
  readonly legacyDirectory: string;
  readonly legacyMediaRoot: string;
  readonly libraryRoot: string;
  readonly data: string;
  readonly root: string;
  readonly workspace: string;
  constructor(data: string, workspace: string, root: string) {
    this.data = data;
    this.root = root;
    this.workspace = workspace;
    const scope = createHash("sha256")
      .update(JSON.stringify([workspace]))
      .digest("hex");
    const legacyScope = createHash("sha256")
      .update(JSON.stringify([workspace, root]))
      .digest("hex");
    this.directory = join(data, "studio", scope);
    this.mediaRoot = join(data, "studio-media", scope);
    this.legacyDirectory = join(data, "studio", legacyScope);
    this.legacyMediaRoot = join(data, "studio-media", legacyScope);
    // The asset library belongs to this Host. Projects remain the only
    // boundary in the Studio UI and ordinary workspace files stay private to
    // their workspace.
    this.libraryRoot = join(data, "studio-assets");
  }
  private file(id: string, version?: number) {
    if (!/^vs-[a-f0-9-]{36}$/.test(id)) issue("studio_not_found", 404);
    return join(this.directory, id, version === undefined ? "current.json" : `v${version}.json`);
  }
  private legacyFile(id: string, version?: number) {
    if (!/^vs-[a-f0-9-]{36}$/.test(id)) issue("studio_not_found", 404);
    return join(this.legacyDirectory, id, version === undefined ? "current.json" : `v${version}.json`);
  }
  async has(id: string) {
    try {
      await stat(this.file(id));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        return stat(this.legacyFile(id))
          .then(() => true)
          .catch((legacyError: NodeJS.ErrnoException) => {
            if (legacyError.code === "ENOENT") return false;
            throw legacyError;
          });
      }
      throw e;
    }
  }
  async get(id: string, version?: number) {
    const data = await readFile(this.file(id, version), "utf8").catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return readFile(this.legacyFile(id, version), "utf8").catch(() => issue("studio_not_found", 404));
    });
    const p = StudioProject.parse(JSON.parse(data));
    if (p.id !== id || p.workspaceId !== this.workspace) issue("studio_not_found", 404);
    return p;
  }
  async list() {
    const ids = new Set<string>();
    for (const directory of [this.directory, this.legacyDirectory]) {
      for (const id of await readdir(directory).catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return [];
        throw e;
      }))
        ids.add(id);
    }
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
    await mkdir(this.mediaRoot, { recursive: true, mode: 0o700 });
    const base = await realpath(this.mediaRoot);
    let dir = base;
    for (const part of [id, name]) {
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
    const libraryPrefix = `${STUDIO_MEDIA_PREFIX}/${STUDIO_LIBRARY_SEGMENT}`;
    if (path === libraryPrefix || path.startsWith(`${libraryPrefix}/`)) {
      const rel = path.slice(libraryPrefix.length).replace(/^\/+/, "");
      const file = await resolveInside(this.libraryRoot, rel);
      if (!(await stat(file.abs)).isFile()) issue("studio_invalid_media", 400);
      return file.abs;
    }
    if (path === STUDIO_MEDIA_PREFIX || path.startsWith(`${STUDIO_MEDIA_PREFIX}/`)) {
      const rel = path.slice(STUDIO_MEDIA_PREFIX.length).replace(/^\/+/, "");
      for (const mediaRoot of [this.mediaRoot, this.legacyMediaRoot]) {
        const file = await resolveInside(mediaRoot, rel).catch(() => null);
        if (file && (await stat(file.abs).catch(() => null))?.isFile()) return file.abs;
      }
      issue("studio_invalid_media", 400);
    }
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
    const libraryRoot = await realpath(this.libraryRoot).catch(() => null);
    if (libraryRoot) {
      const libraryRel = relative(libraryRoot, abs);
      if (libraryRel && libraryRel !== ".." && !libraryRel.startsWith(`..${sep}`) && !libraryRel.includes(sep + sep)) {
        return `${STUDIO_MEDIA_PREFIX}/${STUDIO_LIBRARY_SEGMENT}/${libraryRel.split(sep).join("/")}`;
      }
    }
    const mediaRoot = await realpath(this.mediaRoot).catch(() => null);
    if (mediaRoot) {
      const mediaRel = relative(mediaRoot, abs);
      if (mediaRel && mediaRel !== ".." && !mediaRel.startsWith(`..${sep}`) && !mediaRel.includes(sep + sep)) {
        return `${STUDIO_MEDIA_PREFIX}/${mediaRel.split(sep).join("/")}`;
      }
    }
    const rel = relative(await realpath(this.root), abs)
      .split(sep)
      .join("/");
    const target = await resolveMutationTarget(this.root, rel);
    if (target.abs !== abs) issue("studio_invalid_path", 400);
    return rel;
  }

  /**
   * Translate an internal Studio path to the root/relative pair used by the
   * ordinary file preview and media ticket transport.
   */
  virtualFile(path: string) {
    if (path !== STUDIO_MEDIA_PREFIX && !path.startsWith(`${STUDIO_MEDIA_PREFIX}/`)) return null;
    const rel = path.slice(STUDIO_MEDIA_PREFIX.length).replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rel || rel.split("/").some((part) => part === "." || part === ".." || part === "")) {
      issue("studio_invalid_path", 400);
    }
    if (rel === STUDIO_LIBRARY_SEGMENT || rel.startsWith(`${STUDIO_LIBRARY_SEGMENT}/`)) {
      const libraryRel = rel.slice(STUDIO_LIBRARY_SEGMENT.length).replace(/^\/+/, "");
      if (!libraryRel) issue("studio_invalid_path", 400);
      return { root: this.libraryRoot, rel: libraryRel };
    }
    return {
      root: existsSync(join(this.mediaRoot, rel)) ? this.mediaRoot : this.legacyMediaRoot,
      rel,
    };
  }

  async listAssets() {
    const dirs = await readdir(this.libraryRoot, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    const refs = await this.assetReferences();
    const assets: StudioAsset[] = [];
    for (const entry of dirs) {
      if (!entry.isDirectory() || !/^sa-[a-f0-9-]{36}$/.test(entry.name)) continue;
      try {
        const raw = await readFile(join(this.libraryRoot, entry.name, "asset.json"), "utf8");
        const asset = StudioAsset.parse(JSON.parse(raw));
        assets.push({ ...asset, referencedBy: refs.get(asset.id)?.size ?? 0 });
      } catch {
        /* Ignore incomplete imports and leave their directory for a later cleanup. */
      }
    }
    return assets.sort((a, b) => b.importedAt - a.importedAt);
  }

  async createAsset(input: {
    name: string;
    mime: string;
    size: number;
    kind: StudioAsset["kind"];
    width?: number;
    height?: number;
    durationMs?: number;
    hasAudio?: boolean;
    bytes: Uint8Array;
  }) {
    if (!input.name || input.bytes.byteLength !== input.size) issue("studio_invalid_media", 400);
    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const duplicate = (await this.listAssets()).find((asset) => asset.sha256 === sha256);
    if (duplicate) return duplicate;
    const id = `sa-${randomUUID()}`;
    const dir = join(this.libraryRoot, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const safeName =
      Array.from(basename(input.name))
        .filter((char) => char >= " " && !["<", ">", ":", '"', "/", "\\", "|", "?", "*"].includes(char))
        .join("")
        .replace(/[. ]+$/, "")
        .slice(0, 180) || "asset";
    const file = join(dir, safeName);
    const path = `${STUDIO_MEDIA_PREFIX}/${STUDIO_LIBRARY_SEGMENT}/${id}/${safeName}`;
    const asset = StudioAsset.parse({
      id,
      name: safeName,
      mime: input.mime,
      size: input.size,
      sha256,
      importedAt: Date.now(),
      kind: input.kind,
      path,
      ...(input.width ? { width: input.width } : {}),
      ...(input.height ? { height: input.height } : {}),
      ...(input.durationMs ? { durationMs: input.durationMs } : {}),
      ...(input.hasAudio !== undefined ? { hasAudio: input.hasAudio } : {}),
      referencedBy: 0,
    });
    try {
      await writeFile(file, input.bytes, { flag: "wx", mode: 0o600 });
      await writeFile(join(dir, "asset.json"), JSON.stringify(asset), { flag: "wx", mode: 0o600 });
      return asset;
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async removeAsset(id: string) {
    if (!/^sa-[a-f0-9-]{36}$/.test(id)) issue("studio_asset_not_found", 404);
    const asset = (await this.listAssets()).find((item) => item.id === id);
    if (!asset) issue("studio_asset_not_found", 404);
    if (asset.referencedBy > 0) issue("studio_asset_in_use", 409);
    await rm(join(this.libraryRoot, id), { recursive: true, force: true });
  }

  private async assetReferences() {
    const refs = new Map<string, Set<string>>();
    const studioRoot = join(this.data, "studio");
    const scopes = await readdir(studioRoot, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    for (const scope of scopes) {
      if (!scope.isDirectory()) continue;
      const projects = await readdir(join(studioRoot, scope.name), { withFileTypes: true }).catch(() => []);
      for (const project of projects) {
        if (!project.isDirectory()) continue;
        const files = await readdir(join(studioRoot, scope.name, project.name), { withFileTypes: true }).catch(
          () => [],
        );
        for (const file of files) {
          if (!file.isFile() || !/^(?:current|v\d+)\.json$/.test(file.name)) continue;
          const raw = await readFile(join(studioRoot, scope.name, project.name, file.name), "utf8").catch(() => "");
          for (const id of raw.match(/\.ramulus-studio\/library\/(sa-[a-f0-9-]{36})\//g) ?? []) {
            const assetId = id.slice(".ramulus-studio/library/".length, -1);
            const projectsForAsset = refs.get(assetId) ?? new Set<string>();
            projectsForAsset.add(`${scope.name}/${project.name}`);
            refs.set(assetId, projectsForAsset);
          }
        }
      }
    }
    return refs;
  }
}
