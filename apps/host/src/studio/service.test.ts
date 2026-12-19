import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StudioAsset, StudioAssetList, type StudioRequest, StudioResult, studioRoute } from "@ramulus/core";
import { expect, it } from "vitest";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { createControlledAdapter } from "../testing/controlled-adapter.ts";
import { speechRanges } from "./analysis.ts";
import { StudioService } from "./service.ts";
import { StudioStore } from "./store.ts";

it("treats silent PCM as weak evidence rather than an instruction to remove the screen", () => {
  expect(speechRanges(Buffer.alloc(32000))).toEqual([]);
});
it.runIf(process.env.RAMULUS_STUDIO_MEDIA === "1")(
  "routes a real workspace import through the Host, enforces revision and source scope, renders a playable version",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-test-"));
    const personalDir = join(dir, "personal");
    const host = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir,
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Studio test",
      },
      {
        adapters: [createControlledAdapter("codex")],
        probeOnStart: false,
        nativeUsage: { enabled: false },
        env: { ...process.env, RAMULUS_VAULT_FILE_ONLY: "1" },
      },
    );
    try {
      const app = createApp(host);
      const ws = host.repo.workspaces()[0]!;
      const url = studioRoute(ws.id);
      function post(input: StudioRequest) {
        return app.request(`http://localhost${url}`, {
          method: "POST",
          headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
          body: JSON.stringify(input),
        });
      }
      async function request(input: StudioRequest) {
        const res = await post(input);
        const body = await res.json();
        expect(res.status, JSON.stringify(body).slice(0, 350)).toBe(200);
        return StudioResult.parse(body).projects[0]!;
      }
      const assetBytes = new Uint8Array([
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 82, 0, 0, 0, 1, 0, 0, 0, 0, 1,
      ]);
      const assetForm = new FormData();
      assetForm.append("file", new Blob([assetBytes], { type: "image/png" }), "library.png");
      const assetResponse = await app.request(`http://localhost${url}/assets`, {
        method: "POST",
        headers: { authorization: `Bearer ${host.token}` },
        body: assetForm,
      });
      expect(assetResponse.status).toBe(201);
      const asset = StudioAsset.parse(await assetResponse.json());
      expect(
        StudioAssetList.parse(
          await (
            await app.request(`http://localhost${url}/assets`, {
              headers: { authorization: `Bearer ${host.token}` },
            })
          ).json(),
        ).assets,
      ).toEqual([expect.objectContaining({ id: asset.id })]);
      const assetPreview = await app.request(`http://localhost${url.replace("/studio", "")}/file-preview/ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
        body: JSON.stringify({ path: asset.path }),
      });
      expect(assetPreview.status).toBe(200);
      expect(
        (
          await app.request(`http://localhost${url}/assets/${asset.id}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${host.token}` },
          })
        ).status,
      ).toBe(204);
      const outside = join(dir, "private.mov");
      writeFileSync(outside, "private");
      symlinkSync(outside, join(ws.path, "escape.mov"));
      expect((await post({ action: "import", screen: "escape.mov" })).status).toBe(403);
      expect((await post({ action: "import", screen: "../private.mov" })).status).toBe(400);
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=duration=2:size=320x180:rate=30",
        "-f",
        "lavfi",
        "-i",
        "sine=duration=2",
        "-c:v",
        "libx264",
        "-c:a",
        "aac",
        join(ws.path, "source.mp4"),
      ]);
      const p = await request({ action: "import", screen: "source.mp4" });
      expect(p.takes[0]?.durationMs).toBeGreaterThanOrEqual(1990);
      const { id } = p;
      const timeline = { ...p.timeline, aspect: "source" as const };
      const v = await request({ action: "save", id, version: p.version, timeline });
      expect((await post({ action: "save", id, version: p.version, timeline })).status).toBe(409);
      expect((await request({ action: "get", id, version: p.version })).timeline.aspect).toBe("16:9");
      const render = { action: "render" as const, id, version: v.version, timeline };
      const running = await request(render);
      expect(running.status).toBe("processing");
      expect((await post(render)).status).toBe(409);
      let result = running;
      for (let i = 0; i < 120 && result.status === "processing"; i++) {
        await new Promise((r) => setTimeout(r, 250));
        result = await request({ action: "get", id });
      }
      expect(result.error).toBeUndefined();
      expect(result.outputs?.master).toBeTruthy();
      const outputPath = join(host.config.dataDir, "studio-media");
      expect(existsSync(outputPath)).toBe(true);
      expect(result.outputs!.master.startsWith(".ramulus-studio/")).toBe(true);
      expect(existsSync(join(ws.path, "Video Studio", id))).toBe(false);
      const ticketResponse = await app.request(`http://localhost/api/workspaces/${ws.id}/file-preview/ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
        body: JSON.stringify({ path: result.outputs!.master }),
      });
      expect(ticketResponse.status).toBe(200);
      const ticket = (await ticketResponse.json()) as { path: string; size: number };
      expect(ticket.size).toBeGreaterThan(0);
      const streamResponse = await app.request(`http://localhost${ticket.path}`, {
        headers: { range: "bytes=0-31" },
      });
      expect(streamResponse.status).toBe(206);
      expect((await streamResponse.arrayBuffer()).byteLength).toBe(32);
      expect(
        execFileSync(
          "ffprobe",
          [
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type",
            await new StudioStore(host.config.dataDir, ws.id, ws.path).asset(result.outputs!.master),
          ],
          { encoding: "utf8" },
        ),
      ).toContain("codec_type=audio");
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60000,
);

it("keeps imported materials in the Host-level Studio library and protects referenced assets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-asset-test-"));
  const root = join(dir, "workspace");
  const dataDir = join(dir, "host");
  const store = new StudioStore(dataDir, "w", root);
  const siblingWorktreeStore = new StudioStore(dataDir, "w", join(dir, "other-worktree"));
  expect(siblingWorktreeStore.directory).toBe(store.directory);
  expect(siblingWorktreeStore.mediaRoot).toBe(store.mediaRoot);
  const service = new StudioService({ config: { dataDir } } as never);
  const project: import("@ramulus/core").StudioProject = {
    id: "vs-11111111-1111-4111-8111-111111111111",
    workspaceId: "w",
    title: "Asset test",
    status: "ready",
    version: 0,
    updatedAt: 1,
    markers: [],
    takes: [],
    timeline: { clips: [], fps: 30, aspect: "source" },
    speech: [],
    warnings: [],
  };
  try {
    await store.save(project);
    const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 82, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const asset = await service.importAsset("w", root, "screen.png", "image/png", image.buffer);
    expect((await service.importAsset("w", root, "renamed.png", "image/png", image.buffer)).id).toBe(asset.id);
    expect(asset.path).toMatch(/^\.ramulus-studio\/library\/sa-[a-f0-9-]{36}\/screen\.png$/);
    expect(await store.asset(asset.path)).toContain(join("host", "studio-assets", asset.id, "screen.png"));
    expect((await service.listAssets("w", root))[0]).toMatchObject({ id: asset.id, referencedBy: 0, kind: "image" });

    await store.save({ ...project, outputs: { master: asset.path } });
    expect((await service.listAssets("w", root))[0]?.referencedBy).toBe(1);
    await expect(service.deleteAsset("w", root, asset.id)).rejects.toMatchObject({ code: "studio_asset_in_use" });

    await store.save(project);
    await service.deleteAsset("w", root, asset.id);
    expect(await service.listAssets("w", root)).toEqual([]);
  } finally {
    await service.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
