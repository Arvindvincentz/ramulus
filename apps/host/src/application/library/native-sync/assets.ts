import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { getNativeSyncSpec } from "@ramulus/agents";
import {
  type LibraryAsset,
  type LibrarySettings,
  libraryAssetKey,
  libraryProfileExecutor,
  type NativeSyncProblem,
  type NativeSyncStatus,
  supportsLibraryAsset,
} from "@ramulus/core";
import type { CommandStore, NativeAppliedRecord } from "../../ports.ts";
import type { NativeSyncBackupStore } from "./backups.ts";
import { sha256Hex } from "./markers.ts";

type FileAsset = Exclude<LibraryAsset, { kind: "environment" }>;

// The environment contains only names until immediately before launch.
// Workspace references override global ones. Credential and profile bindings
// are applied last by the caller. Never persist resolved values in adoption.
export function libraryEnvironment(
  assets: readonly LibraryAsset[] | undefined,
  workspaceId: string,
  executor: string,
  profileId: string | undefined,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const out: Record<string, string> = {};
  const profile = profileId ? libraryProfileExecutor(executor, profileId) : null;
  for (const scope of [null, workspaceId]) {
    for (const item of assets ?? []) {
      if (
        item.kind !== "environment" ||
        item.disabled ||
        item.workspaceId !== scope ||
        !(item.executors.includes(executor) || (profile && item.executors.includes(profile)))
      )
        continue;
      const value = env[item.variable];
      if (value === undefined) delete out[item.name];
      else out[item.name] = value;
    }
  }
  return out;
}

const workspaceRoots: Record<string, string> = {
  claude: ".claude",
  pi: ".pi",
  opencode: ".opencode",
  gemini: ".gemini",
  "factory-droid": ".factory",
  kiro: ".kiro",
};

function render(asset: FileAsset, executor: string) {
  const body = asset.text.trimEnd();
  if (asset.kind === "command") {
    const prompt =
      executor === "claude"
        ? body.replace(/\$(\d+)/g, (token, index) =>
            Number(index) ? `$ARGUMENTS[${Number(index) - 1}]` : `\\${token}`,
          )
        : executor === "gemini"
          ? body.replaceAll("$ARGUMENTS", "{{args}}")
          : body;
    const description = JSON.stringify(asset.description);
    if (executor === "gemini") return `description = ${description}\nprompt = ${JSON.stringify(prompt)}\n`;
    return `---\ndescription: ${description}\n---\n\n${prompt}\n`;
  }
  const paths = JSON.stringify(asset.paths);
  if (!asset.paths.length) return `${(body.startsWith("---") ? "---\n---\n\n" : "") + body}\n`;
  const header = executor === "kiro" ? `inclusion: fileMatch\nfileMatchPattern: ${paths}` : `paths: ${paths}`;
  return `---\n${header}\n---\n\n${body}\n`;
}

function filename(kind: FileAsset["kind"], name: string, executor: string) {
  if (kind === "rule") return join(executor === "kiro" ? "steering" : "rules", `${name}.md`);
  return join(executor === "pi" ? "prompts" : "commands", name + (executor === "gemini" ? ".toml" : ".md"));
}

function assetId(asset: LibraryAsset, executor: string) {
  return `asset:${executor}:${libraryAssetKey(asset)}`;
}

export function nativeAssetStatus(
  settings: LibrarySettings,
  env: NodeJS.ProcessEnv,
  applied: NativeAppliedRecord[],
  problems: NativeSyncProblem[],
): NativeSyncStatus["nativeAssets"] {
  const hashes = new Map(applied.map((r) => [r.id, r.hash]));
  const blocked = new Set(problems.map((p) => p.id));
  return (settings.nativeAssets ?? []).map((asset) => ({
    key: libraryAssetKey(asset),
    missingVariable: asset.kind === "environment" && env[asset.variable] === undefined,
    executors:
      asset.kind === "environment" || asset.disabled
        ? []
        : asset.executors.filter((id) => {
            const key = assetId(asset, id);
            return !blocked.has(key) && hashes.get(key) === sha256Hex(render(asset, id));
          }),
  }));
}

export function workspaceAssetPaths(repo: CommandStore, workspaceId: string, root: string): string[] {
  return repo
    .nativeApplied(`asset:${workspaceId}`)
    .filter((r) => r.meta?.workspaceId === workspaceId)
    .map((r) => relative(root, r.path).split(sep).join("/"))
    .filter((path) => path.startsWith(".") && !path.startsWith(".."));
}

type Options = {
  repo: CommandStore;
  settings: LibrarySettings;
  home: string;
  env: NodeJS.ProcessEnv;
  active: (executor: string) => boolean;
  backups: NativeSyncBackupStore;
  problems: NativeSyncProblem[];
  force: ReadonlySet<string>;
  now: number;
};

// A distinct namespace keeps command/rule files out of Skill and instruction
// reconciliation. No contents, environment values or arbitrary paths are
// accepted from a settings payload.
export function syncNativeAssets({ repo, settings, home, env, active, backups, problems, force, now }: Options) {
  const before = repo.nativeApplied().filter((r) => r.id.startsWith("asset:"));
  const prev = new Map(before.map((r) => [r.id, r]));
  const wanted = new Map<string, { asset: FileAsset; executor: string }>();
  for (const asset of settings.nativeAssets ?? []) {
    if (asset.disabled || asset.kind === "environment" || (asset.workspaceId && !settings.nativeSync.projectSync))
      continue;
    for (const executor of asset.executors) {
      if (supportsLibraryAsset(asset, executor) && active(executor))
        wanted.set(assetId(asset, executor), { asset, executor });
    }
  }
  for (const id of new Set([...prev.keys(), ...wanted.keys()])) {
    const old = prev.get(id);
    const next = wanted.get(id);
    const name = next?.asset.name ?? old?.entryKey;
    const executor = next?.executor ?? old?.meta?.executor;
    const kind = next?.asset.kind ?? old?.meta?.kind;
    const workspaceId = next?.asset.workspaceId ?? old?.meta?.workspaceId ?? null;
    if (!executor || !name || (kind !== "rule" && kind !== "command")) continue;
    const spec = getNativeSyncSpec(executor);
    const workspace = workspaceId ? repo.workspace(workspaceId) : null;
    if (!spec || (workspaceId && !workspace)) continue;
    const root = workspace ? workspace.path : spec.configRoot(home, env);
    const subdir = workspace ? workspaceRoots[executor] : "";
    if (subdir === undefined) continue;
    const path = resolve(root, subdir, filename(kind, name, executor));
    const report = (code: NativeSyncProblem["code"], message: string) =>
      problems.push({
        id,
        executor,
        kind: kind === "rule" ? "instruction" : "skill",
        entryId: null,
        nativeAsset: { kind, workspaceId },
        name,
        path,
        code,
        message,
        detectedAt: now,
      });
    try {
      if (old && old.path !== path) {
        report("io_error", "The native configuration root changed. Review the previous file before retrying.");
        continue;
      }
      if (workspace && (workspace.archived || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory())) continue;
      const dir = dirname(path);
      if (
        !path.startsWith(resolve(root) + sep) ||
        [dir, ...(workspace ? [dirname(dir)] : [])].some((p) =>
          lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink(),
        )
      ) {
        report("io_error", "The native destination must be a local directory.");
        continue;
      }
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.size > 1024 * 1024)) {
        report("io_error", "The native destination is not a small regular file.");
        continue;
      }
      const current = stat ? sha256Hex(readFileSync(path, "utf8")) : null;
      const content = next ? render(next.asset, executor) : null;
      const hash = content === null ? null : sha256Hex(content);
      if (!next && old && current !== old.hash) {
        // Edited files revert to user ownership, never remove them.
        repo.deleteNativeApplied(id);
        continue;
      }
      if (stat && current !== old?.hash && !force.has(id)) {
        report(old ? "user_modified" : "user_owned_clash", "Existing native file preserved.");
        continue;
      }
      if (old && hash === current && hash === old.hash) continue;
      if (stat && !backups.snapshot([path], "native_asset", now)?.paths.includes(path)) {
        report("io_error", "Could not create a backup.");
        continue;
      }
      if (content === null || hash === null) {
        if (stat) rmSync(path);
        repo.deleteNativeApplied(id);
        continue;
      }
      mkdirSync(dir, { recursive: true });
      if (!stat) writeFileSync(path, content, { mode: 0o600, flag: "wx" });
      else {
        const temp = `${path}.${randomUUID()}.tmp`;
        try {
          writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
          renameSync(temp, path);
        } finally {
          rmSync(temp, { force: true });
        }
      }
      repo.saveNativeApplied({
        id,
        executor: `asset:${workspaceId ?? "global"}`,
        entryKey: name,
        kind: kind === "rule" ? "instruction" : "skill",
        entryId: null,
        path,
        hash,
        syncedAt: now,
        meta: { kind, executor, ...(workspaceId ? { workspaceId } : {}) },
      });
    } catch {
      report("io_error", "Could not update the native file. Check its permissions and retry.");
    }
  }
}
