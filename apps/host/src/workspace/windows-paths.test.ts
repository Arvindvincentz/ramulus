import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { createHostClient } from "@ramulus/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { worktreeAddInput } from "../application/worktree-links.ts";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { relativePathInside } from "../util/paths.ts";
import { readCommitDiff, readDiff, stageChanges } from "./changes.ts";
import { renameEntry, resolveMutationTarget } from "./files.ts";
import { checkConflictsMergeTree, diffGitRefs, dirtyFilesOf } from "./worktree.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "工作区 git "));
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
}

function initRepo() {
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Ramulus");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgSign", "false");
  git("config", "core.autocrlf", "true");
  git("config", "core.quotePath", "true");
  git("config", "diff.renames", "true");
  git("config", "core.hooksPath", join(root, "no-hooks"));
}

it("recognizes explicit Windows worktree commands without guessing relative or dynamic paths", () => {
  const parse = (path: string) =>
    worktreeAddInput({ command: `git.exe worktree add -b topic "${path}" main` }, "win32");
  expect(parse("D:\\Work Trees\\测试")).toEqual({ branch: "topic", path: "D:\\Work Trees\\测试" });
  expect(parse("//nas/share/project/")).toEqual({ branch: "topic", path: "\\\\nas\\share\\project" });
  for (const path of ["D:relative", "\\rooted", "D:\\%USERPROFILE%", "D:\\$env:TEMP", "D:\\wild*"]) {
    expect(parse(path)).toBeNull();
  }
});

it("distinguishes volumes, UNC shares and Windows case variations", () => {
  expect(relativePathInside("C:\\repo", "D:\\repo\\docs", win32)).toBeNull();
  expect(relativePathInside("C:\\repo", "C:\\repo-other", win32)).toBeNull();
  expect(relativePathInside("C:\\repo", "c:/Repo", win32)).toBe("");
  expect(relativePathInside("C:\\Repo", "c:/repo/src/中文.txt", win32)).toBe("src/中文.txt");
  expect(relativePathInside("\\\\nas\\team", "\\\\nas\\other\\app", win32)).toBeNull();
  expect(relativePathInside("\\\\nas\\team", "\\\\server\\team\\app", win32)).toBeNull();
  expect(relativePathInside("\\\\nas\\team", "\\\\NAS\\Team\\branch", win32)).toBe("branch");
});

it("reports unusable Windows names before attempting to create a file or directory", async () => {
  if (process.platform !== "win32") vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  try {
    for (const name of [
      "NUL",
      "con.txt",
      "Aux /file",
      "com1.log",
      "lpt².txt",
      "file.",
      "dir /name",
      "a:b",
      "a?b",
      "tab\tname",
    ]) {
      await expect(resolveMutationTarget(root, name), name).rejects.toMatchObject({ status: 400 });
    }
    for (const name of ["CONtext.txt", "COM10.txt", "打印机/文档.txt"]) {
      await expect(resolveMutationTarget(root, name)).resolves.toMatchObject({ rel: name });
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it("stages, unstages and discards selections longer than a Windows command line through the Host", async () => {
  initRepo();
  const files = Array.from({ length: 200 }, (_, i) => `note ${i}${"-".repeat(158)}.txt`);
  expect(files.join(" ").length).toBeGreaterThan(32767);
  for (const file of files) writeFileSync(join(root, file), "content\r\n");
  writeFileSync(join(root, "unselected.txt"), "ignored\r\n");
  const home = mkdtempSync(join(tmpdir(), "batch-host-"));
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Windows path tests",
    },
    { adapters: [], probeOnStart: false, nativeSyncHome: home },
  );
  try {
    const app = createApp(host);
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: host.token,
      fetch: (input, init) =>
        Promise.resolve(
          app.fetch(input instanceof Request ? input : new Request(input, init), {
            incoming: { socket: { remoteAddress: "127.0.0.1" } },
          }),
        ),
    });
    const added = await client.command("workspace.add", { projectId: null, path: root, name: "Long paths" });
    expect(added.status).toBe("accepted");
    const id = added.result!.workspaceId!;
    const staged = await client.stageChanges!(id, files);
    expect(staged.files.filter((f) => f.area === "staged")).toHaveLength(files.length);
    expect(staged.files.find((f) => f.path === "unselected.txt")?.untracked).toBe(true);
    const unstaged = await client.unstageChanges!(id, files);
    expect(unstaged.files.filter((f) => f.untracked)).toHaveLength(files.length + 1);
    const remaining = await client.discardChanges!(id, { paths: files });
    expect(remaining.files.map((f) => f.path)).toEqual(["unselected.txt"]);
    await expect(client.stageChanges!(id, Array(2001).fill("unselected.txt"))).rejects.toMatchObject({ status: 400 });
    await expect(client.stageChanges!(id, ["a".repeat(1024 * 1024)])).rejects.toMatchObject({ status: 413 });
  } finally {
    await host.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30_000);

it("renames files and directories by case without replacing other entries", async () => {
  mkdirSync(join(root, "Docs"));
  writeFileSync(join(root, "Docs", "Readme.md"), "original\r\n");
  writeFileSync(join(root, "Docs", "Other.md"), "other");
  expect(await renameEntry(root, "Docs\\Readme.md", "Docs\\README.md")).toMatchObject({
    to: "Docs/README.md",
    kind: "file",
  });
  expect(await renameEntry(root, "Docs", "docs")).toMatchObject({ to: "docs", kind: "dir" });
  expect(readdirSync(root)).toEqual(["docs"]);
  expect(readdirSync(join(root, "docs"))).toContain("README.md");
  await expect(renameEntry(root, "docs/README.md", "docs/Other.md")).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(join(root, "docs", "README.md"), "utf8")).toBe("original\r\n");
  expect(readFileSync(join(root, "docs", "Other.md"), "utf8")).toBe("other");
});

it("reads staged, unstaged, untracked and committed diffs using Windows separators", async () => {
  initRepo();
  const signal = new AbortController().signal;
  const file = "docs\\版本 1.txt";
  mkdirSync(join(root, "docs"));
  const abs = join(root, "docs", "版本 1.txt");
  writeFileSync(abs, "first\r\n");
  expect((await readDiff(root, file, "unstaged", signal)).patch).toContain("+first");
  await stageChanges(root, [file], signal);
  expect((await readDiff(root, file, "staged", signal)).patch).toContain("+first");
  git("commit", "-qm", "init");
  expect((await readCommitDiff(root, git("rev-parse", "HEAD"), file, signal)).patch).toContain("+first");
  writeFileSync(abs, "next\r\n");
  expect((await readDiff(root, file, "unstaged", signal)).patch).toContain("+next");
  for (const bad of ["..\\escape", "\\root", "C:\\repo\\file", "\\\\nas\\share\\file"]) {
    await expect(readDiff(root, bad, "unstaged", signal)).rejects.toMatchObject({ status: 400 });
  }
});

it("keeps Unicode paths in worktree status, rename stats, patches and conflict reports", async () => {
  initRepo();
  mkdirSync(join(root, "docs"));
  const file = "docs/冲突 [1].txt";
  const renamed = "docs/新 名字.txt";
  writeFileSync(join(root, file), "base\r\n");
  writeFileSync(join(root, "old.txt"), "before\r\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "topic");
  git("mv", "old.txt", renamed);
  writeFileSync(join(root, file), "topic\r\n");
  git("commit", "-qam", "topic");
  git("checkout", "-q", "main");
  writeFileSync(join(root, file), "main\r\n");
  git("commit", "-qam", "main");
  git("mv", "old.txt", renamed);
  writeFileSync(join(root, "待提交.txt"), "dirty\r\n");
  const dirty = await dirtyFilesOf(root);
  expect([...dirty].sort()).toEqual([renamed, "待提交.txt"].sort());
  const params = {
    repoKey: "demo",
    repoPath: root,
    targetPath: root,
    baseWorkspaceId: "w-main",
    targetWorkspaceId: "w-topic",
    baseBranch: "main",
    targetBranch: "topic",
    baseRef: "main",
    targetRef: "topic",
    mode: "three-dot" as const,
  };
  const diff = await diffGitRefs(params);
  expect(diff.files.map((f) => f.path).sort()).toEqual([file, renamed].sort());
  expect(diff.files.find((f) => f.path === file)).toMatchObject({ additions: 1, deletions: 1 });
  expect((await diffGitRefs({ ...params, path: file.replace("/", "\\") })).patch).toContain("+topic");
  const conflict = await checkConflictsMergeTree({
    ...params,
    sourceWorkspaceId: "w-main",
    sourcePath: root,
    sourceRef: "main",
  });
  expect(conflict.clean).toBe(false);
  expect(conflict.conflictedFiles).toEqual([file]);
  expect(await dirtyFilesOf(root)).toEqual(dirty);
});
