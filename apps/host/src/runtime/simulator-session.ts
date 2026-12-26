import { type ChildProcessByStdio, spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";

const dimension = z.number().int().positive().max(16384);
export const screen = z.object({
  id: z.number().int().nonnegative(),
  uuid: z.string().uuid(),
  width: dimension,
  height: dimension,
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
});
export const display = z.object({
  udid: z.string().uuid(),
  activeScreen: screen.extend({ scale: z.number().positive().max(8) }),
  otherScreens: z.array(z.unknown()).max(0),
});

const response = z.object({
  schema: z.literal("axe.output.command-result"),
  schemaVersion: z.literal("1"),
  command: z.string(),
  didError: z.literal(false),
  data: z.object({ result: z.unknown() }),
});

export function simulatorReply(bytes: Buffer, command: string) {
  const result = response.parse(JSON.parse(bytes.toString()));
  if (result.command !== command) throw new Error("invalid");
  return result.data.result;
}

// One request in flight per pipe. No queued input, no streaming while paused.
// An orphan, invalid response or timeout retires the entire pipe, so no later
// command can be paired with a late receipt.
class Pipe {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private pending?: { resolve: (value: Buffer) => void; reject: (error: Error) => void } | undefined;
  private timer?: NodeJS.Timeout | undefined;
  private bytes: Buffer = Buffer.alloc(0);
  private closed = false;
  get available() {
    return !this.closed && !this.pending;
  }

  readonly key: string;
  private readonly retire: () => void;
  constructor(key: string, env: NodeJS.ProcessEnv, path: string, target: string[], retire: () => void) {
    this.key = key;
    this.retire = retire;
    this.child = spawn(path, ["serve", ...target], { cwd: homedir(), env, stdio: ["pipe", "pipe", "ignore"] });
    this.child.on("error", this.close);
    this.child.on("exit", this.close);
    this.child.stdin.on("error", this.close);
    this.child.stdout.on("error", this.close);
    this.child.stdout.on("data", (chunk: Buffer) => {
      if (!this.pending || this.bytes.length + chunk.length > 64 * 1024) return this.close();
      this.bytes = Buffer.concat([this.bytes, chunk]);
      const line = this.bytes.indexOf(10);
      if (line < 0) return;
      if (line !== this.bytes.length - 1) return this.close();
      this.pending.resolve(this.bytes);
      this.bytes = Buffer.alloc(0);
    });
  }
  close = () => {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.retire();
    this.pending?.reject(new Error("interrupted"));
    this.child.stdin.destroy();
    if (this.child.exitCode === null && !this.child.signalCode) this.child.kill("SIGKILL");
  };

  async receive(command: string, args?: string[]) {
    if (!this.available) throw new Error("unavailable");
    clearTimeout(this.timer);
    try {
      const bytes = await new Promise<Buffer>((resolve, reject) => {
        this.pending = { resolve, reject };
        this.timer = setTimeout(this.close, 6500);
        if (args) this.child.stdin.write(`${args.join(" ")}\n`);
      });
      return simulatorReply(bytes, command);
    } catch (error) {
      this.close();
      throw error;
    } finally {
      clearTimeout(this.timer);
      this.pending = undefined;
      if (!this.closed) this.timer = setTimeout(this.close, 8000).unref();
    }
  }
  request(command: string[]) {
    const [name] = command;
    // AXe serve consumes tokens separated by whitespace, not shell arguments.
    // Only generated numeric / UUID arguments and private temp paths are valid.
    if (
      !name ||
      !["displays", "screenshot", "tap", "swipe", "button"].includes(name) ||
      command.some((arg) => !/^[a-zA-Z0-9_./-]+$/.test(arg))
    )
      throw new Error("invalid");
    return this.receive(name, command);
  }
}

// Each Host owns a small pool of exact, already verified simulator targets.
// Only a screen read can start a helper. Input alone uses the one-shot CLI.
export class SimulatorSessions {
  private readonly pipes = new Map<string, Pipe>();
  async acquire(env: NodeJS.ProcessEnv, path: string, identity: string, udid: string, start: boolean) {
    const dir = env.SIMULATOR_DEVICE_SET_PATH;
    if (!z.string().uuid().safeParse(udid).success || (dir && !isAbsolute(dir))) return;
    const key = JSON.stringify([identity, path, env.DEVELOPER_DIR, dir, udid]);
    const existing = this.pipes.get(udid);
    if (existing?.key === key) return existing.available ? existing : undefined;
    if (existing) existing.close();
    if (!start || this.pipes.size >= 2) return;
    const clean = { ...env };
    delete clean.AXE_DEVICE_SET_PATH;
    const pipe = new Pipe(key, clean, path, ["--udid", udid, ...(dir ? ["--device-set", dir] : [])], () =>
      this.pipes.delete(udid),
    );
    this.pipes.set(udid, pipe);
    try {
      z.object({ ready: z.literal(true), udid: z.literal(udid) }).parse(await pipe.receive("serve"));
      return pipe;
    } catch {
      pipe.close();
    }
  }
  stop(udid: string) {
    this.pipes.get(udid)?.close();
  }
}

// AXe returns the unrotated framebuffer unless the screen is explicitly
// selected. Use the lightweight native capture only for a single unrotated
// screen. Validate its identity on both sides of the read before returning it.
export async function readSimulatorFrame(
  pipe: Pick<Pipe, "request">,
  udid: string,
  path: string,
  signal?: AbortSignal,
) {
  const info = display.parse(await pipe.request(["displays"]));
  signal?.throwIfAborted();
  if (info.udid.toUpperCase() !== udid.toUpperCase()) throw new Error("invalid");
  const panel = info.activeScreen;
  const width = Math.round(panel.width * panel.scale);
  const height = Math.round(panel.height * panel.scale);
  const target = panel.rotation === 0 ? [] : ["--screen-id", String(panel.id), "--screen-uuid", panel.uuid];
  const result = await pipe.request(["screenshot", "--output", path, ...target]);
  signal?.throwIfAborted();
  if (!target.length) {
    const after = display.parse(await pipe.request(["displays"]));
    const current = after.activeScreen;
    if (
      after.udid !== info.udid ||
      current.id !== panel.id ||
      current.uuid !== panel.uuid ||
      current.rotation !== panel.rotation ||
      current.width !== panel.width ||
      current.height !== panel.height ||
      current.scale !== panel.scale
    )
      throw new Error("invalid");
  }
  z.object({ pixelWidth: z.literal(width), pixelHeight: z.literal(height) }).parse(result);
  if ((await stat(path)).size > 24 * 1024 * 1024) throw new Error("invalid");
  const bytes = await readFile(path, { signal });
  if (bytes.readUInt32BE(0) !== 0x89504e47 || bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height)
    throw new Error("invalid");
  return bytes;
}
