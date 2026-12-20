import { describe, expect, it } from "vitest";
import { defaultWorktreeBaseRef } from "./worktree-telemetry.ts";

describe("defaultWorktreeBaseRef", () => {
  it("prefers the origin-tracking default branch", () => {
    expect(
      defaultWorktreeBaseRef(
        {
          defaultBranch: "main",
          local: [
            {
              name: "main",
              current: false,
              isRemote: false,
              upstream: null,
              ahead: null,
              behind: null,
              worktreePath: null,
            },
          ],
          remote: [
            {
              name: "origin/main",
              current: false,
              isRemote: true,
              upstream: null,
              ahead: null,
              behind: null,
              worktreePath: null,
            },
          ],
        },
        "feat/current",
      ),
    ).toBe("origin/main");
  });

  it("falls back to the local default branch when origin is unavailable", () => {
    expect(
      defaultWorktreeBaseRef(
        {
          defaultBranch: "develop",
          local: [
            {
              name: "develop",
              current: false,
              isRemote: false,
              upstream: null,
              ahead: null,
              behind: null,
              worktreePath: null,
            },
          ],
          remote: [],
        },
        "feat/current",
      ),
    ).toBe("develop");
  });

  it("uses the current branch only when default metadata is unavailable", () => {
    expect(defaultWorktreeBaseRef(undefined, "feat/current")).toBe("feat/current");
    expect(defaultWorktreeBaseRef(undefined, null)).toBe("HEAD");
  });
});
