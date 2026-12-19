import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StudioProject, StudioRequest } from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComputerActor } from "../computer/coordinator.ts";
import type { HostInstance } from "../host.ts";
import { roughCut } from "./analysis.ts";
import { StudioService } from "./service.ts";
import { StudioStore } from "./store.ts";

const send = vi.hoisted(() => vi.fn());
vi.mock("../application/commands.ts", () => ({ executeCommand: send }));
// Keep the job open until explicitly cancelled. No device or external model is used.
vi.mock("./render.ts", () => ({
  renderStudio: ({ signal }: { signal: AbortSignal }) =>
    new Promise((_, reject) => {
      signal.throwIfAborted();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
}));
const human: ComputerActor = { kind: "local-operator", actorId: "operator" };
function agent(agentId: string, readOnly = false): ComputerActor {
  return {
    kind: "agent",
    actorId: `agent:${agentId}`,
    agentPrincipal: { agentId, workspaceId: "w", readOnly },
  } as ComputerActor;
}
const eligible = { id: "editor", workspaceId: "w", executor: "codex", permissionMode: "ask" };
const lookup = vi.fn(() => eligible);
let root: string, service: StudioService, store: StudioStore, project: StudioProject;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "studio-agent-"));
  const dataDir = join(root, "host");
  store = new StudioStore(dataDir, "w", root);
  send.mockReset().mockResolvedValue({ status: "accepted" });
  lookup.mockReset().mockReturnValue(eligible);
  service = new StudioService({
    config: { dataDir },
    computerIpc: { helloInfo: () => null },
    repo: { agent: lookup },
  } as unknown as HostInstance);
  await writeFile(join(root, "demo.mp4"), "test");
  project = await store.save(
    {
      id: `vs-${randomUUID()}`,
      workspaceId: "w",
      title: "Demo",
      version: 0,
      status: "ready",
      updatedAt: 0,
      markers: [],
      warnings: [],
      speech: [],
      takes: [
        { id: "take", width: 40, height: 40, durationMs: 1000, markers: [], hasAudio: false, screen: "demo.mp4" },
      ],
      timeline: { fps: 30, aspect: "source", clips: [{ id: "one", take: "take", startMs: 0, endMs: 1000, rate: 1 }] },
    },
    true,
  );
});
afterEach(async () => {
  await service.shutdown();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
function request(input: StudioRequest, actor = human) {
  return service.request("w", root, input, actor);
}
it.each(["recording", "processing"] as const)(
  "keeps agent list and get free of recovery side effects for %s",
  async (status) => {
    const saved = await store.save({ ...project, status });
    for (const a of [agent("viewer", true), agent("editor")]) {
      for (const action of [{ action: "get", id: project.id }, { action: "list" }] as const) {
        const result = await request(action, a);
        expect(result.projects).toEqual([saved]);
        expect(result.capabilities.recording).toBe(false);
        expect(await store.get(project.id)).toEqual(saved);
      }
    }
    expect(send).not.toHaveBeenCalled();
  },
);
it("ties cancellation to the job owner instead of a historical collaborator", async () => {
  const { id, timeline } = project;
  await store.save({ ...project, agentId: "prior" });
  const cancel = { action: "cancel", id } as const;
  for (const initiator of [agent("runner"), human]) {
    const { version } = await store.get(id);
    await request({ action: "render", id, version, timeline }, initiator);
    await expect(request(cancel, agent("prior"))).rejects.toMatchObject({ status: 403 });
    if (initiator === human) await expect(request(cancel, agent("runner"))).rejects.toMatchObject({ status: 403 });
    expect((await request(cancel, initiator)).projects[0]?.status).toBe("cancelled");
  }
  expect(send).not.toHaveBeenCalled();
});
it.each([
  { nativeSubagent: { ownerAgentId: "owner" } },
  { permissionMode: "read-only" },
  { scopeFence: { kind: "spec" } },
  { builtinSkills: { enabled: false, disabled: [] } },
  { builtinSkills: { enabled: true, disabled: ["ramulus-video-studio"] } },
])("does not hand off to an ineligible conversation %#", async (patch) => {
  lookup.mockReturnValue({ ...eligible, ...patch });
  await expect(request({ action: "analyze", id: project.id, agentId: "editor" })).rejects.toMatchObject({
    code: "studio_agent_unavailable",
  });
  expect(send).not.toHaveBeenCalled();
  expect(await store.get(project.id)).toEqual(project);
});
it("pins handoff to the analyzed version, with no delegation from another agent", async () => {
  const input = { action: "analyze", id: project.id, agentId: "editor" } as const;
  await expect(request(input, agent("caller"))).rejects.toMatchObject({ status: 403 });
  expect(send).not.toHaveBeenCalled();
  await request(input);
  await vi.waitFor(async () => expect((await store.get(project.id)).status).toBe("review"));
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[1].text).toContain(`'{"action":"get","id":"${project.id}"}' --full --json`);
  expect(send.mock.calls[0]?.[1]).toMatchObject({
    type: "agent.send",
    agentId: "editor",
    mode: "queue",
    commandId: `studio-${project.id}-2`,
    text: expect.stringContaining(`project ID ${project.id} and version 2`),
  });
  expect(send.mock.calls[0]?.[1].text).toContain("stop and report the stale request");
});
it("does not restore stale dispatch state over a newer revision", async () => {
  send.mockImplementationOnce(async () => {
    const now = await store.get(project.id);
    await store.save({ ...now, status: "ready", title: "Newer edit", progress: undefined }, true);
    return { status: "accepted" };
  });
  await request({ action: "analyze", id: project.id, agentId: "editor" });
  await vi.waitFor(async () => expect((await store.get(project.id)).version).toBe(3));
  await service.shutdown();
  expect(await store.get(project.id)).toMatchObject({ version: 3, title: "Newer edit", status: "ready" });
});
it("does not dispatch if the analyzed revision was superseded before enqueueing the turn", async () => {
  const save = StudioStore.prototype.save;
  vi.spyOn(StudioStore.prototype, "save").mockImplementation(async function (this: StudioStore, p, bump) {
    const result = await save.call(this, p, bump);
    if (result.progress === "codex" && result.status === "processing") {
      await save.call(this, { ...result, title: "Newer edit", status: "ready", progress: undefined }, true);
    }
    return result;
  });
  await request({ action: "analyze", id: project.id, agentId: "editor" });
  await vi.waitFor(async () => expect((await store.get(project.id)).version).toBe(3));
  await service.shutdown();
  expect(send).not.toHaveBeenCalled();
  expect(await store.get(project.id)).toMatchObject({ version: 3, title: "Newer edit", status: "ready" });
});
it("keeps jobs distinct for matching inbox ids across workspaces", async () => {
  const other = new StudioStore(join(root, "host"), "other", root);
  const { id, version, timeline } = await other.save({ ...project, workspaceId: "other" });
  const render = { action: "render", id, version, timeline } as const;
  await request(render);
  await service.request("other", root, render, human);
  await request({ action: "cancel", id });
  expect((await other.get(id)).status).toBe("processing");
  await service.request("other", root, { action: "cancel", id }, human);
  expect((await other.get(id)).status).toBe("cancelled");
});

it("offers scoped application audio while protected display audio fails before opening a session", async () => {
  const openSession = vi.fn();
  const humanStudio = new StudioService({
    config: { dataDir: join(root, "host") },
    computerIpc: {
      helloInfo: () => ({
        capabilities: { studioRecording: true, studioApplicationAudio: true, targetedRecording: true },
      }),
    },
    computer: { canRecordStudioSystemAudio: () => false, canRecordStudioAppAudio: () => true, openSession },
  } as unknown as HostInstance);
  const result = await humanStudio.request("w", root, { action: "list" }, human);
  expect(result.capabilities).toMatchObject({
    systemAudio: false,
    applicationAudio: true,
    microphone: true,
    camera: true,
  });
  await expect(
    humanStudio.request(
      "w",
      root,
      {
        action: "start",
        capture: { targetId: "display:12", fps: 30, systemAudio: true, microphone: false, camera: false },
      },
      human,
    ),
  ).rejects.toMatchObject({ code: "studio_system_audio_protected" });
  expect(openSession).not.toHaveBeenCalled();
});
it("forwards camera, notes and control exclusions on display capture and only application audio on window capture", async () => {
  const record = vi.fn(async () => {
    throw Error("test driver stopped");
  });
  const humanStudio = new StudioService({
    config: { dataDir: join(root, "host") },
    computerIpc: {
      helloInfo: () => ({
        capabilities: { studioRecording: true, studioApplicationAudio: true, targetedRecording: true },
      }),
    },
    computer: {
      canRecordStudioSystemAudio: () => false,
      canRecordStudioAppAudio: () => true,
      record,
      closeSession: vi.fn(),
      openSession: vi
        .fn()
        .mockResolvedValueOnce({ id: "cs-duplicate", target: { kind: "display" } })
        .mockResolvedValueOnce({ id: "cs-fake", target: { kind: "display" } })
        .mockResolvedValueOnce({ id: "cs-fake2", target: { kind: "window" } }),
    },
  } as unknown as HostInstance);
  const common = { fps: 30 as const, systemAudio: false, microphone: true };
  await expect(
    humanStudio.request(
      "w",
      root,
      {
        action: "start",
        capture: { ...common, targetId: "display:12", camera: true, cameraWindowId: 42, controlsWindowId: 42 },
      },
      human,
    ),
  ).rejects.toMatchObject({ code: "studio_invalid_target" });
  expect(record).not.toHaveBeenCalled();
  await expect(
    humanStudio.request(
      "w",
      root,
      {
        action: "start",
        capture: {
          ...common,
          targetId: "display:12",
          camera: true,
          cameraWindowId: 42,
          notesWindowId: 43,
          controlsWindowId: 44,
        },
      },
      human,
    ),
  ).rejects.toThrow("test driver stopped");
  expect(record).toHaveBeenCalledWith(
    "cs-fake",
    expect.objectContaining({
      studio: expect.objectContaining({ excluded_window_ids: [42, 43, 44], system_audio: false, microphone: true }),
    }),
    human,
  );
  await expect(
    humanStudio.request(
      "w",
      root,
      { action: "start", capture: { ...common, targetId: "window:12", camera: false, applicationAudio: true } },
      human,
    ),
  ).rejects.toThrow("test driver stopped");
  expect(record).toHaveBeenCalledWith(
    "cs-fake2",
    expect.objectContaining({ studio: expect.objectContaining({ system_audio: false, application_audio: true }) }),
    human,
  );
});

it.each([30, 60] as const)("persists the selected %i fps through recording and resume", async (fps) => {
  const record = vi.fn();
  const studio = new StudioService({
    config: { dataDir: join(root, "host") },
    computerIpc: { helloInfo: () => ({ capabilities: { targetedRecording: true } }) },
    computer: {
      openSession: async () => ({ id: "cs-demo", target: { kind: "window" } }),
      record,
      closeSession: vi.fn(),
    },
  } as unknown as HostInstance);
  const capture = { fps, targetId: "window:12", camera: false, systemAudio: false, microphone: false };
  const result = await studio.request("w", root, { action: "start", capture }, human);
  expect(record).toHaveBeenCalledWith("cs-demo", expect.objectContaining({ fps }), human);
  expect(result.projects[0]?.timeline.fps).toBe(fps);
  await store.save({ ...project, status: "paused", timeline: { ...project.timeline, fps: 60 } });
  const resumed = await studio.request("w", root, { action: "resume", id: project.id, capture }, human);
  expect(resumed.projects[0]?.timeline.fps).toBe(60);
  await studio.shutdown();
});

it("applies person cutout to opted-in camera takes only", () => {
  const take = { ...project.takes[0]!, camera: "camera.webm" };
  const clips = roughCut(
    [take, { ...take, id: "second", cameraCutout: true }, { ...project.takes[0]!, id: "third", cameraCutout: true }],
    [],
  );
  expect(clips.map((clip) => clip.camera?.layout)).toEqual(["overlay", "cutout", undefined]);
});
