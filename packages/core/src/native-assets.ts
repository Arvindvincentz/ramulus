import { z } from "zod";
import { ExecutorId, Id } from "./model.ts";

// Commands and path rules are executable native configuration, separate from
// instructions or Skills that an Agent can author without operator consent.
const fileName = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/)
  .refine((name) => !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name));
const body = z
  .string()
  .max(32_768)
  .refine((value) => !!value.trim() && !value.includes("\0"));
const common = {
  workspaceId: Id.nullable(),
  executors: z
    .array(ExecutorId)
    .max(256)
    .refine((ids) => ids.length === new Set(ids).size),
  disabled: z.boolean(),
};
export const LibraryAsset = z.discriminatedUnion("kind", [
  z
    .object({
      ...common,
      kind: z.literal("environment"),
      name: z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{0,127}$/)
        .refine(
          (name) =>
            !/^(?:RAMULUS_|NODE_|DYLD_|LD_|BASH_|PYTHON|GIT_|ELECTRON_|VSCODE_|XDG_|NPM_|PATH$|HOME$|ENV$|SHELL$|ZDOTDIR$|TMPDIR$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|COMSPEC$|PATHEXT$)/.test(
              name,
            ),
        ),
      // Only variables explicitly exported by the Host operator are selectable.
      variable: z.string().regex(/^RAMULUS_EXPORT_[A-Z][A-Z0-9_]{0,111}$/),
    })
    .strict(),
  z
    .object({
      ...common,
      kind: z.literal("command"),
      name: fileName,
      description: z.string().trim().max(512),
      text: body,
    })
    .strict(),
  z
    .object({
      ...common,
      kind: z.literal("rule"),
      name: fileName,
      paths: z
        .array(
          z
            .string()
            .trim()
            .min(1)
            .max(500)
            .regex(/^[^\0\r\n]+$/),
        )
        .max(50),
      text: body,
    })
    .strict(),
]);
export type LibraryAsset = z.infer<typeof LibraryAsset>;

export function libraryAssetKey(asset: Pick<LibraryAsset, "kind" | "workspaceId" | "name">): string {
  return JSON.stringify([asset.kind, asset.workspaceId, asset.name]);
}

/** Shared native capabilities. Never widen a path-limited rule or discard positional arguments. */
export function supportsLibraryAsset(asset: LibraryAsset, executor: string): boolean {
  switch (asset.kind) {
    case "environment":
      return true;
    case "command":
      if (["claude", "opencode", "pi"].includes(executor)) return true;
      return ["gemini", "factory-droid"].includes(executor) && !/\$[1-9]\d*/.test(asset.text);
    case "rule":
      return (
        ["claude", "kiro"].includes(executor) ||
        (executor === "cline" && asset.paths.length === 0 && !asset.workspaceId)
      );
  }
}
export const LibraryAssets = z
  .array(LibraryAsset)
  .max(256)
  .refine(
    (assets) =>
      new Set(assets.map(libraryAssetKey)).size === assets.length &&
      assets.every((asset) => asset.executors.every((id) => supportsLibraryAsset(asset, id))),
  );
