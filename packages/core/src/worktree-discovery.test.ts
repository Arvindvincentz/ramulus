import { describe, expect, it } from "vitest";
import {
  classifyDiscoveredWorktrees,
  DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
  type DiscoveredWorktree,
  HostWorktreeDiscoverySettings,
  HostWorktreeDiscoverySettingsUpdate,
  normalizeDiscoveryPath,
  normalizePathComparisonKey,
  sanitizeHostWorktreeDiscoverySettings,
  suggestWorktreeDisplayName,
} from "./worktree-discovery.ts";

function makeWorktree(partial: Partial<DiscoveredWorktree> & { path: string }): DiscoveredWorktree {
  return {
    branch: "feat/demo",
    headCommit: "abc1234",
    primary: false,
    detached: false,
    locked: false,
    repoKey: "1111222233334444",
    sourceWorkspaceId: "w-main",
    sourceWorkspaceName: "main",
    suggestedName: partial.branch ?? "demo",
    updatedAt: 1_700_000_000_000,
    ...partial,
  };
}

describe("worktree-discovery core logic (unified Host settings without pattern rules)", () => {
  it("defaults to live auto-add including detached HEAD unless the Host has saved a choice", () => {
    const defaults = { mode: "auto", watchLive: true, includeDetached: true, ignoredPaths: [] };
    expect(DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS).toEqual(defaults);
    expect(HostWorktreeDiscoverySettings.parse({})).toEqual(defaults);
    expect(HostWorktreeDiscoverySettingsUpdate.parse({})).toEqual(defaults);
    expect(sanitizeHostWorktreeDiscoverySettings(undefined)).toEqual(defaults);
    expect(sanitizeHostWorktreeDiscoverySettings({ watchLive: false })).toEqual({ ...defaults, watchLive: false });
    expect(sanitizeHostWorktreeDiscoverySettings({ mode: "suggest", includeDetached: false })).toEqual({
      ...defaults,
      mode: "suggest",
      includeDetached: false,
    });
  });

  it("sanitizes unified Host settings and unwraps legacy defaults shape", () => {
    const clean = sanitizeHostWorktreeDiscoverySettings({
      mode: "auto",
      watchLive: false,
      includeDetached: true,
      ignoredPaths: ["/tmp/a", "/tmp/a", "  "],
    });
    expect(clean).toEqual({
      mode: "auto",
      watchLive: false,
      includeDetached: true,
      ignoredPaths: ["/tmp/a"],
    });

    const migrated = sanitizeHostWorktreeDiscoverySettings({
      defaults: { mode: "off", watchLive: false, includeDetached: true },
      projects: { "p-1": { mode: "auto" } },
    });
    expect(migrated).toEqual({
      mode: "off",
      watchLive: false,
      includeDetached: true,
      ignoredPaths: [],
    });
  });

  it("partitions candidates vs ignored and respects includeDetached", () => {
    const entries: DiscoveredWorktree[] = [
      makeWorktree({ path: "/Users/dev/wt-a", branch: "feat/a" }),
      makeWorktree({ path: "/Users/dev/wt-ignored", branch: "feat/ignored" }),
      makeWorktree({ path: "/Users/dev/wt-detached", branch: null, detached: true, suggestedName: "wt-detached" }),
    ];

    const settings: HostWorktreeDiscoverySettings = {
      ...DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
      ignoredPaths: ["/Users/dev/wt-ignored"],
    };

    const hiddenDetached = classifyDiscoveredWorktrees(entries, { ...settings, includeDetached: false });
    expect(hiddenDetached.candidates.map((c) => c.path)).toEqual(["/Users/dev/wt-a"]);
    expect(hiddenDetached.ignored.map((i) => i.path)).toEqual(["/Users/dev/wt-ignored"]);

    const shownDetached = classifyDiscoveredWorktrees(entries, settings);
    expect(shownDetached.candidates.map((c) => c.path)).toEqual(["/Users/dev/wt-a", "/Users/dev/wt-detached"]);
    expect(shownDetached.ignored.map((i) => i.path)).toEqual(["/Users/dev/wt-ignored"]);
  });

  it("supports case-insensitive path matching for ignoredPaths on macOS/Windows", () => {
    const entries: DiscoveredWorktree[] = [makeWorktree({ path: "/Users/Dev/WT-One", branch: "feat/one" })];
    const res = classifyDiscoveredWorktrees(
      entries,
      { ...DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS, ignoredPaths: ["/users/dev/wt-one"] },
      { caseInsensitive: true },
    );
    expect(res.candidates).toHaveLength(0);
    expect(res.ignored.map((i) => i.path)).toEqual(["/Users/Dev/WT-One"]);
  });

  it("preserves UNC roots when matching discovered and ignored worktrees", () => {
    expect(normalizeDiscoveryPath("\\\\NAS\\share\\demo\\")).toBe("//NAS/share/demo");
    expect(normalizePathComparisonKey("//NAS/share/demo", true)).toBe("//nas/share/demo");
    expect(normalizeDiscoveryPath("/nas//share/demo")).toBe("/nas/share/demo");
    expect(normalizeDiscoveryPath("D:\\")).toBe("D:/");
    const result = classifyDiscoveredWorktrees(
      [makeWorktree({ path: "//nas/share/demo" }), makeWorktree({ path: "/nas/share/demo" })],
      { ...DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS, ignoredPaths: ["\\\\NAS\\share\\demo"] },
      { caseInsensitive: true },
    );
    expect(result.ignored.map((w) => w.path)).toEqual(["//nas/share/demo"]);
  });

  it("suggests display names from branch or path basename", () => {
    expect(suggestWorktreeDisplayName("feat/billing", "/tmp/wt-1")).toBe("feat/billing");
    expect(suggestWorktreeDisplayName(null, "/tmp/wt-bisect/")).toBe("wt-bisect");
  });
});
