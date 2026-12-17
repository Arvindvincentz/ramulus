import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type StudioRequest, StudioResult, studioRoute } from "@ramulus/core";
import { expect, it } from "vitest";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { createControlledAdapter } from "../testing/controlled-adapter.ts";
import { speechRanges } from "./analysis.ts";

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
      expect(existsSync(join(ws.path, result.outputs!.master))).toBe(true);
      expect(
        execFileSync(
          "ffprobe",
          ["-v", "error", "-show_entries", "stream=codec_type", join(ws.path, result.outputs!.master)],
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
