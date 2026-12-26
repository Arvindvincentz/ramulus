import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readSimulatorFrame, SimulatorSessions } from "./simulator-session.ts";

const dirs: string[] = [];
const pool = new SimulatorSessions();
const udid = randomUUID();

function helper() {
  const dir = mkdtempSync(join(tmpdir(), "simulator-pipe-"));
  dirs.push(dir);
  const path = join(dir, "axe");
  writeFileSync(
    path,
    `#!/usr/bin/env node
const rl=require("node:readline").createInterface({input:process.stdin});
const emit=(command,result)=>console.log(JSON.stringify({command,schema:"axe.output.command-result",schemaVersion:"1",didError:false,data:{result}}));
const udid=process.argv[4];
emit("serve",{ready:true,udid:process.env.WRONG||udid});
rl.on("line",line=>{
 const command=line.split(" ")[0];
 if(command==="button")return process.exit(1);
 if(command==="tap")return emit("old",{});
 emit(command,{udid,set:process.argv[6],fallback:process.env.AXE_DEVICE_SET_PATH});
});
`,
    { mode: 0o700 },
  );
  return path;
}
afterEach(() => {
  pool.stop(udid);
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});
describe.skipIf(process.platform === "win32")("AXe session", () => {
  it("starts only for a selected simulator, binds the exact set, rejects concurrent requests and retires on replacement", async () => {
    const path = helper(),
      env = { ...process.env, SIMULATOR_DEVICE_SET_PATH: "/private/test set", AXE_DEVICE_SET_PATH: "/wrong" };
    expect(await pool.acquire(env, path, "one", udid, false)).toBeUndefined();
    expect(await pool.acquire(env, path, "one", "booted", true)).toBeUndefined();
    const pipe = await pool.acquire(env, path, "one", udid, true);
    if (!pipe) throw new Error("missing");
    const read = pipe.request(["displays"]);
    expect(await pool.acquire(env, path, "one", udid, false)).toBeUndefined();
    expect(await read).toEqual({ udid, set: env.SIMULATOR_DEVICE_SET_PATH });
    expect(await pool.acquire(env, path, "one", udid, false)).toBe(pipe);
    expect(() => pipe.request(["screenshot", "--output", "file\ntap"])).toThrow();
    expect(() => pipe.request(["key", "a"])).toThrow();
    expect(await pool.acquire(env, path, "two", udid, false)).toBeUndefined();
    await expect(pipe.request(["displays"])).rejects.toThrow();
  });
  it("retires the helper on the wrong ready line, missing receipt or out-of-order reply", async () => {
    const path = helper();
    expect(await pool.acquire({ ...process.env, WRONG: "unexpected" }, path, "one", udid, true)).toBeUndefined();
    for (const command of ["tap", "button"]) {
      const pipe = await pool.acquire(process.env, path, "one", udid, true);
      if (!pipe) throw new Error("missing");
      await expect(pipe.request([command])).rejects.toThrow();
      expect(await pool.acquire(process.env, path, "one", udid, false)).toBeUndefined();
    }
  });
});

it("binds landscape captures to the current screen and rejects a portrait response", async () => {
  const uuid = randomUUID();
  const info = {
    udid,
    activeScreen: { uuid, id: 5, rotation: 90, width: 852, height: 393, scale: 3 },
    otherScreens: [],
  };
  const request = vi.fn().mockResolvedValueOnce(info).mockResolvedValueOnce({ pixelWidth: 1179, pixelHeight: 2556 });
  await expect(readSimulatorFrame({ request }, udid, "screen.png")).rejects.toThrow();
  expect(request.mock.calls).toEqual([
    [["displays"]],
    [["screenshot", "--output", "screen.png", "--screen-id", "5", "--screen-uuid", uuid]],
  ]);
});

it("discards a fast native read if the display changed during capture", async () => {
  const activeScreen = { uuid: randomUUID(), id: 1, rotation: 0, width: 393, height: 852, scale: 3 };
  const info = { udid, activeScreen, otherScreens: [] };
  const request = vi
    .fn()
    .mockResolvedValueOnce(info)
    .mockResolvedValueOnce({ pixelWidth: 1179, pixelHeight: 2556 })
    .mockResolvedValueOnce({ ...info, activeScreen: { ...activeScreen, rotation: 180 } });
  await expect(readSimulatorFrame({ request }, udid, "screen.png")).rejects.toThrow("invalid");
  expect(request.mock.calls).toEqual([[["displays"]], [["screenshot", "--output", "screen.png"]], [["displays"]]]);
});
