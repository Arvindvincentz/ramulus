import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StudioProject } from "@ramulus/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { HostInstance } from "../host.ts";
import { focusClicks } from "./analysis.ts";
import { StudioService } from "./service.ts";
import { StudioStore } from "./store.ts";

const human = { kind: "local-operator" as const, actorId: "test" };
let store: StudioStore;
let root: string;
let service: StudioService;
const p: StudioProject = {
  id: `vs-${randomUUID()}`,
  workspaceId: "w",
  title: "Test",
  status: "ready",
  version: 0,
  updatedAt: 1,
  markers: [],
  takes: [],
  timeline: { clips: [], fps: 30, aspect: "source" },
  speech: [],
  warnings: [],
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "studio-recover-"));
  const dataDir = join(root, "host");
  store = new StudioStore(dataDir, "w", root);
  service = new StudioService({
    config: { dataDir },
    computerIpc: { helloInfo: () => null },
  } as unknown as HostInstance);
});
afterEach(async () => {
  await service.shutdown();
  await rm(root, { force: true, recursive: true });
});
it("recovers orphaned jobs once without restarting external actions", async () => {
  await store.save({ ...p, status: "processing", progress: "render" });
  const result = await service.request("w", root, { action: "get", id: p.id }, human);
  expect(result.projects[0]).toMatchObject({ status: "failed", error: "studio_interrupted" });
  expect((await store.get(p.id)).status).toBe("failed");
});
it("does not let an agent start sensitive devices or see quarantined projects", async () => {
  const actor = { kind: "agent", actorId: "x", agentPrincipal: { workspaceId: "w", agentId: "x" } } as Parameters<
    StudioService["request"]
  >[3];
  await store.save({ ...p, warnings: ["studio_marker_private"] });
  const req = service.request.bind(service, "w", root);
  expect((await req({ action: "list" }, actor)).projects).toEqual([]);
  await expect(req({ action: "get", id: p.id }, actor)).rejects.toMatchObject({ status: 403 });
  await expect(
    req(
      {
        action: "start",
        capture: { targetId: "window:456", fps: 30, camera: true, systemAudio: false, microphone: true },
      },
      actor,
    ),
  ).rejects.toMatchObject({ status: 403 });
  await expect(req({ action: "render", id: p.id, version: 0, timeline: p.timeline }, human)).rejects.toMatchObject({
    status: 403,
  });
});
it("retains a locked clip, groups related taps and anchors on the first click", () => {
  const clip = { id: "a", take: "t", startMs: 0, endMs: 6000, rate: 1 };
  const clips = [
    { ...clip, locked: true },
    { ...clip, id: "b" },
  ];
  focusClicks(clips, "t", [
    { ms: 1100, x: 0.25, y: 0.38 },
    { ms: 2010, x: 0.3, y: 0.4 },
  ]);
  expect(clips[0]).not.toHaveProperty("zoom");
  expect(clips[1]).toMatchObject({ zoom: { x: 0.25, y: 0.38, startMs: 650, endMs: 3310 } });
});
it.runIf(process.env.RAMULUS_STUDIO_MEDIA === "1")(
  "recovers a finalized screen after interruption and remuxes a separate synthetic camera exactly once",
  async () => {
    const dir = await store.createDir(p.id, "take");
    const path = join(dir, "recording.mp4");
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=120x100:duration=2",
      "-c:v",
      "libx264",
      path,
    ]);
    await writeFile(join(dir, "mic.wav"), Buffer.alloc(1024));
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=2", join(dir, "system.wav")]);
    await store.save({ ...p, status: "recording", pendingRecording: await store.path(path) });
    const {
      projects: [recovered],
    } = await service.request("w", root, { action: "get", id: p.id }, human);
    expect(recovered?.takes[0]?.width).toBe(120);
    expect(recovered?.takes[0]?.mic).toBeUndefined();
    expect(recovered?.takes[0]?.system).toBe(await store.path(join(dir, "system.wav")));
    expect(recovered?.warnings).toContain("studio_audio_missing");
    expect(await readFile(join(dir, "mic.wav"))).toEqual(Buffer.alloc(1024));
    expect(recovered?.status).toBe("failed");
    const reopened = await service.request("w", root, { action: "get", id: p.id }, human);
    expect(reopened.projects[0]).toEqual(recovered);
    const invalid = await store.path(join(dir, "mic.wav"));
    for (const source of [{ screen: invalid }, { screen: await store.path(path), mic: invalid }]) {
      await expect(service.request("w", root, { action: "import", ...source }, human)).rejects.toMatchObject({
        status: 400,
        code: "studio_invalid_media",
      });
    }
    const webm = join(dir, "test.webm");
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-i",
      path,
      "-c:v",
      "libvpx",
      "-deadline",
      "realtime",
      "-f",
      "webm",
      "-live",
      "1",
      webm,
    ]);
    const bytes = new Uint8Array(await readFile(webm)).buffer;
    await store.save({ ...recovered!, status: "ready", warnings: ["studio_camera_pending"] });
    const upload = () => service.camera("w", root, p.id, "take-1", bytes, 500);
    const {
      projects: [attached],
    } = await upload();
    expect(attached?.takes[0]?.cameraOffsetMs).toBe(500);
    expect(attached?.timeline.clips[0]?.camera?.layout).toBe("overlay");
    expect(attached?.takes[0]?.camera).toMatch(/seekable\.webm$/);
    await expect(upload()).rejects.toMatchObject({ code: "studio_camera_invalid" });
    await store.save({ ...recovered!, status: "ready", warnings: ["studio_camera_pending"] });
    const mp4 = new Uint8Array(await readFile(path)).buffer;
    const result = await service.camera("w", root, p.id, "take-1", mp4, 125);
    expect(result.projects[0]?.takes[0]).toMatchObject({
      camera: expect.stringMatching(/seekable\.mp4$/),
      cameraOffsetMs: 125,
    });
    const sub = join(root, "test.srt");
    await writeFile(sub, "1\n00:00:00,000 --> 00:00:01,000\n测试\n");
    const data = await service.request(
      "w",
      root,
      { action: "import", screen: await store.path(path), subtitles: "test.srt" },
      human,
    );
    expect(data.projects[0]?.speech[0]?.text).toBe("测试");
  },
  20000,
);

it("stores user-selected raster backgrounds in private Studio storage and rejects unsupported files", async () => {
  await store.save(p);
  await expect(service.wallpaper("w", root, p.id, new ArrayBuffer(0))).rejects.toMatchObject({
    code: "studio_invalid_wallpaper",
  });
  await expect(service.wallpaper("w", root, p.id, new TextEncoder().encode("<svg />").buffer)).rejects.toMatchObject({
    code: "studio_invalid_wallpaper",
  });
  const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 1, 0, 0, 0, 1, 0]);
  const { path } = await service.wallpaper("w", root, p.id, image.buffer);
  expect(path.startsWith(".ramulus-studio/library/sa-")).toBe(true);
  expect(path.startsWith("Video Studio/")).toBe(false);
  expect(path.endsWith(`/wallpaper-${p.id}.png`)).toBe(true);
  expect(new Uint8Array(await readFile(await store.asset(path)))).toEqual(image);
  await expect(service.wallpaper("w", root, "no-such-project", image.buffer)).rejects.toMatchObject({ status: 404 });
});
