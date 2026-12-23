import { describe, expect, it } from "vitest";
import { normalizeGitCloneInput, redactGitUrlCredentials } from "./worktree.ts";

describe("normalizeGitCloneInput & redactGitUrlCredentials", () => {
  it("normalizes GitHub shorthands, github: prefix, and @branch suffixes", () => {
    expect(normalizeGitCloneInput("acme/web")).toEqual({
      url: "https://github.com/acme/web.git",
      displayUrl: "https://github.com/acme/web.git",
      repoName: "web",
      slug: "acme/web",
      branch: null,
      depth: null,
    });

    expect(normalizeGitCloneInput("github:Acme/Web@release/v2")).toEqual({
      url: "https://github.com/Acme/Web.git",
      displayUrl: "https://github.com/Acme/Web.git",
      repoName: "Web",
      slug: "acme/web",
      branch: "release/v2",
      depth: null,
    });

    expect(normalizeGitCloneInput("acme/api@develop")).toEqual({
      url: "https://github.com/acme/api.git",
      displayUrl: "https://github.com/acme/api.git",
      repoName: "api",
      slug: "acme/api",
      branch: "develop",
      depth: null,
    });
  });

  it("extracts URL, branch, and depth from pasted git clone shell commands", () => {
    const parsed = normalizeGitCloneInput(
      "git clone -b feat/progress --depth 1 https://github.com/acme/ramulus.git my-dir",
    );
    expect(parsed.url).toBe("https://github.com/acme/ramulus.git");
    expect(parsed.branch).toBe("feat/progress");
    expect(parsed.depth).toBe(1);
    expect(parsed.repoName).toBe("ramulus");
    expect(parsed.slug).toBe("acme/ramulus");

    const eqForm = normalizeGitCloneInput("git clone --branch=next --depth=5 git@github.com:acme/api.git");
    expect(eqForm.url).toBe("git@github.com:acme/api.git");
    expect(eqForm.branch).toBe("next");
    expect(eqForm.depth).toBe(5);
    expect(eqForm.slug).toBe("acme/api");
  });

  it("extracts canonical clone URL and branch from GitHub /tree/ and /blob/ browser URLs", () => {
    const tree = normalizeGitCloneInput("https://github.com/acme/platform/tree/develop/packages/ui");
    expect(tree.url).toBe("https://github.com/acme/platform.git");
    expect(tree.branch).toBe("develop");
    expect(tree.slug).toBe("acme/platform");
    expect(tree.repoName).toBe("platform");

    const blob = normalizeGitCloneInput("https://github.com/acme/platform/blob/main/README.md");
    expect(blob.url).toBe("https://github.com/acme/platform.git");
    expect(blob.branch).toBe("main");
  });

  it("redacts embedded HTTPS credentials from displayUrl and arbitrary strings while keeping raw url intact", () => {
    const parsed = normalizeGitCloneInput("https://x-access-token:ghp_secret123@github.com/acme/private.git");
    expect(parsed.url).toBe("https://x-access-token:ghp_secret123@github.com/acme/private.git");
    expect(parsed.displayUrl).toBe("https://github.com/acme/private.git");
    expect(parsed.displayUrl).not.toContain("ghp_secret123");

    const nonGh = normalizeGitCloneInput("https://user:topsecret@git.example.com/team/repo.git");
    expect(nonGh.url).toBe("https://user:topsecret@git.example.com/team/repo.git");
    expect(nonGh.displayUrl).toBe("https://git.example.com/team/repo.git");

    expect(redactGitUrlCredentials("fatal: could not read https://user:topsecret@example.com/r.git")).toBe(
      "fatal: could not read https://example.com/r.git",
    );
  });

  it("extracts Windows git.exe and PowerShell clone commands with drive or UNC sources", () => {
    expect(normalizeGitCloneInput('git.exe clone --depth 2 "D:\\Team Repos\\app.git\\"')).toMatchObject({
      url: "D:\\Team Repos\\app.git\\",
      repoName: "app",
      depth: 2,
    });
    expect(
      normalizeGitCloneInput('& "C:\\Program Files\\Git\\cmd\\git.exe" clone -b next "\\\\server\\share\\my repo.git"'),
    ).toMatchObject({
      url: "\\\\server\\share\\my repo.git",
      repoName: "my-repo",
      branch: "next",
    });
    expect(normalizeGitCloneInput('"C:\\Program Files\\Git\\bin\\git.exe" clone "acme/demo"').slug).toBe("acme/demo");
  });

  it("preserves local paths and file:// URLs without rewriting", () => {
    expect(normalizeGitCloneInput("/tmp/bare-repo.git")).toMatchObject({
      url: "/tmp/bare-repo.git",
      repoName: "bare-repo",
      slug: null,
    });
    expect(normalizeGitCloneInput("file:///tmp/my-repo.git")).toMatchObject({
      url: "file:///tmp/my-repo.git",
      repoName: "my-repo",
      slug: null,
    });
  });
});
