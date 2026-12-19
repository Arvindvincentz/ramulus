import { describe, expect, it } from "vitest";
import { binaryFilePreview } from "./file-preview.ts";
import {
  hostFsAbsolutePath,
  hostFsLocation,
  hostFsRootPath,
  isHostFsWorkspaceId,
  parseHostFsWorkspaceId,
  workspaceIdScope,
} from "./host-fs.ts";

describe("Host filesystem workspace IDs", () => {
  it("maps POSIX and Windows absolute paths to root workspaces and back", () => {
    expect(hostFsLocation("/Volumes/Data/a/b.png")).toEqual({
      workspaceId: "hostfs_root",
      path: "Volumes/Data/a/b.png",
      root: "posix",
    });
    expect(hostFsLocation("C:\\Users\\me\\x.txt")).toEqual({
      workspaceId: "hostfs_c",
      path: "Users/me/x.txt",
      root: "c",
    });
    expect(hostFsAbsolutePath("hostfs_root", "Volumes/Data/a/b.png")).toBe("/Volumes/Data/a/b.png");
    expect(hostFsAbsolutePath("hostfs_c", "Users/me/x.txt")).toBe("C:/Users/me/x.txt");
    expect(hostFsRootPath("posix")).toBe("/");
  });

  it("keeps the multi-Host scope of the source ID", () => {
    const located = hostFsLocation("/tmp/../etc/./hosts", "peer~w-main");
    expect(located).toEqual({ workspaceId: "peer~hostfs_root", path: "etc/hosts", root: "posix" });
    expect(parseHostFsWorkspaceId("peer~hostfs_root")).toEqual({ scope: "peer~", root: "posix" });
    expect(hostFsAbsolutePath("peer~hostfs_root", "etc/hosts")).toBe("/etc/hosts");
    expect(workspaceIdScope("w-main")).toBe("");
  });

  it("rejects relative paths, filesystem roots and foreign IDs", () => {
    expect(hostFsLocation("relative/path.md")).toBeNull();
    expect(hostFsLocation("/")).toBeNull();
    expect(isHostFsWorkspaceId("w-main")).toBe(false);
    expect(isHostFsWorkspaceId("hostfs_")).toBe(false);
    expect(isHostFsWorkspaceId("hostfs_cd")).toBe(false);
    expect(isHostFsWorkspaceId("companionfs_p1")).toBe(false);
  });

  it("recognizes WebM audio and Matroska video alongside image previews", () => {
    expect(binaryFilePreview("recordings/clip.weba")).toMatchObject({ kind: "audio", mime: "audio/webm" });
    expect(binaryFilePreview("recordings/clip.MKV")).toMatchObject({ kind: "video", mime: "video/x-matroska" });
    expect(binaryFilePreview("shots/ui.png")).toMatchObject({ kind: "image", mime: "image/png" });
  });
});
