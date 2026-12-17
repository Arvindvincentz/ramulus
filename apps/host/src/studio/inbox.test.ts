// @vitest-environment node
import { link, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scanStudioInbox } from "./inbox.ts";

let root: string;
let inbox: string;
const save = (name: string, content: string) => writeFile(join(inbox, name), content);
const marker = (name: string, data: unknown) => save(`${name}.ready.json`, JSON.stringify(data));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "studio-inbox-"));
  inbox = join(root, "Video Studio", "Inbox");
  await mkdir(inbox, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("Studio completed inbox scans", () => {
  it("consumes only marked media in sequence and produces workspace-relative paths", async () => {
    await mkdir(join(inbox, "take"));
    for (const name of ["screen.mp4", "mic.wav", "camera.mov", "system.webm"]) await save(`take/${name}`, name);
    await save("other.mp4", "other");
    await save("unfinished.mp4", "partial");
    const first = {
      screen: "take/screen.mp4",
      mic: "take/mic.wav",
      camera: "take/camera.mov",
      system: "take/system.webm",
      title: "Tutorial",
    };
    await marker("b", { screen: "other.mp4" });
    await marker("a", first);
    await marker("c", { ...first, title: "duplicate" });
    await marker("take/ignored", { screen: "unfinished.mp4" });
    let active = false;
    const inputs: unknown[] = [];
    const result = await scanStudioInbox(root, async (input, key) => {
      if (active) throw new Error("unexpected concurrent import");
      active = true;
      await Promise.resolve();
      expect(key).toMatch(/^[a-f0-9]{64}$/);
      inputs.push(input);
      active = false;
      return String(inputs.length);
    });
    expect(result).toEqual({ projects: ["1", "2"], skipped: 1, failed: 0 });
    expect(inputs).toEqual([
      {
        screen: "Video Studio/Inbox/take/screen.mp4",
        mic: "Video Studio/Inbox/take/mic.wav",
        camera: "Video Studio/Inbox/take/camera.mov",
        system: "Video Studio/Inbox/take/system.webm",
        title: "Tutorial",
      },
      { screen: "Video Studio/Inbox/other.mp4" },
    ]);
    expect(JSON.parse(await readFile(join(inbox, "a.ready.json"), "utf8"))).toEqual(first);
  });

  it("keys reuse by track role, source path and content across independent scans", async () => {
    await save("a.mp4", "111");
    await save("b.mp4", "111");
    const seen = new Set<string>();
    const accept = async (_: unknown, id: string) => {
      if (seen.has(id)) return "";
      seen.add(id);
      return String(seen.size);
    };
    await marker("take", { screen: "a.mp4" });
    expect((await scanStudioInbox(root, accept)).projects).toEqual(["1"]);
    await marker("take", { screen: "a.mp4", title: "new title" });
    expect((await scanStudioInbox(root, accept)).skipped).toBe(1);
    await marker("take", { screen: "b.mp4" });
    expect((await scanStudioInbox(root, accept)).projects).toEqual(["2"]);
    await save("b.mp4", "222");
    await marker("take", { screen: "b.mp4" });
    expect((await scanStudioInbox(root, accept)).projects).toEqual(["3"]);
  });

  it("skips missing, empty, and changing tracks and isolates individual failures", async () => {
    await save("empty.mp4", "");
    await save("late.mp4", "changing");
    await marker("a", { screen: "empty.mp4" });
    await marker("b", { screen: "missing.mp4" });
    await marker("c", { screen: "late.mp4" });
    await utimes(join(inbox, "late.mp4"), new Date(), new Date(Date.now() + 120_000));
    await save("d.ready.json", "not JSON");
    await save("e.ready.json", " ".repeat(17000));
    await save("one.mov", "first");
    await save("two.mov", "second");
    await marker("f", { screen: "one.mov" });
    await marker("g", { screen: "two.mov" });
    const accept = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce("ok");
    expect(await scanStudioInbox(root, accept)).toEqual({ projects: ["ok"], skipped: 3, failed: 3 });
    expect(accept).toHaveBeenCalledTimes(2);
  });

  it("rejects escapes, hidden, transient and output paths, links and unknown fields", async () => {
    await save("screen.mp4", "demo");
    await save("export.mp4", "demo");
    await save("master.mp4", "demo");
    await mkdir(join(inbox, "Cache"));
    await save("Cache/one.mov", "cache");
    const paths = [
      "../screen.mp4",
      "/screen.mp4",
      "C:\\screen.mp4",
      "./screen.mp4",
      "Cache/one.mov",
      "master.mp4",
      "stage.partial.mp4",
      "private.txt",
      "folder//screen.mp4",
      "hard.mp4",
    ];
    await link(join(inbox, "screen.mp4"), join(inbox, "hard.mp4"));
    for (const [i, screen] of paths.entries()) await marker(String(i), { screen });
    await marker("unknown", { screen: "export.mp4", command: "ignore" });
    const accept = vi.fn();
    const result = await scanStudioInbox(root, accept);
    expect(result.failed).toBe(paths.length + 1);
    expect(accept).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "rejects symlinks through markers, tracks, directories and the Inbox itself",
    async () => {
      await mkdir(join(inbox, "take"));
      await save("take/a.mp4", "sample");
      await save("test.json", JSON.stringify({ screen: "take/a.mp4" }));
      await symlink(join(inbox, "test.json"), join(inbox, "a.ready.json"));
      await symlink(join(inbox, "take"), join(inbox, "alias"));
      await symlink(join(inbox, "take/a.mp4"), join(inbox, "track.mp4"));
      await marker("b", { screen: "alias/a.mp4" });
      await marker("c", { screen: "track.mp4" });
      const accept = vi.fn();
      expect((await scanStudioInbox(root, accept)).failed).toBe(3);
      await rm(inbox, { force: true, recursive: true });
      expect(await scanStudioInbox(root, accept)).toEqual({ projects: [], skipped: 0, failed: 0 });
      await symlink(root, inbox);
      expect((await scanStudioInbox(root, accept)).failed).toBe(1);
      expect(accept).not.toHaveBeenCalled();
    },
  );

  it("bounds queue work even if imports fail", async () => {
    for (let i = 0; i < 35; i++) {
      await save(`${i}.mp4`, "same");
      await marker(String(i), { screen: `${i}.mp4` });
    }
    const accept = vi.fn().mockRejectedValue(new Error("unavailable"));
    expect(await scanStudioInbox(root, accept)).toEqual({ projects: [], failed: 32, skipped: 3 });
    expect(accept).toHaveBeenCalledTimes(32);
  });
});
