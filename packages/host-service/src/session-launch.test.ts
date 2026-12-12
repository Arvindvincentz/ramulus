import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { describe, expect, it } from "vitest";
import { launchInSession, listenForSessionLaunches } from "./session-launch.ts";

const spec = {
  binary: process.execPath,
  args: ["-e", ""],
  env: {},
  cwd: process.cwd(),
  input: true,
  background: false,
};

describe.skipIf(process.platform === "win32")("macOS session launcher", () => {
  it("preserves large concurrent stdio, EOF, cwd and non-shell arguments", async () => {
    const server = await listenForSessionLaunches();
    try {
      expect(statSync(server.endpoint.socket).mode & 0o777).toBe(0o600);
      const payload = "中🙂".repeat(180_000);
      const child = launchInSession(server.endpoint, {
        ...spec,
        env: { VERIFY: "yes", LAUNCHCTL_ENV_REEXEC: "stale" },
        args: [
          "-e",
          `process.stderr.write(JSON.stringify([process.argv[1], process.cwd(), process.env.VERIFY,process.env.LAUNCHCTL_ENV_REEXEC]));
process.stdin.pipe(process.stdout);`,
          "a $word ' * ",
        ],
      });
      const result = Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
      child.stdin.end(payload);
      const [out, err, exit] = await result;
      expect(out === payload).toBe(true);
      expect(JSON.parse(err)).toEqual(["a $word ' * ", process.cwd(), "yes", null]);
      expect(exit).toEqual([0, null]);
    } finally {
      server.close();
    }
    await expect.poll(() => existsSync(server.endpoint.socket)).toBe(false);
  });

  it("fails closed on a different key and reports native spawn errors", async () => {
    const server = await listenForSessionLaunches();
    try {
      const child = launchInSession({ ...server.endpoint, key: "a".repeat(64) }, spec);
      await expect(once(child, "close")).rejects.toThrow("Unverified");
      const missing = launchInSession(server.endpoint, { ...spec, binary: join(spec.cwd, "no-such-binary") });
      await expect(once(missing, "close")).rejects.toThrow("ENOENT");
    } finally {
      server.close();
    }
  });

  it("signals only the owned process group and handles cancellation before connection", async () => {
    const server = await listenForSessionLaunches();
    try {
      const child = launchInSession(server.endpoint, {
        ...spec,
        input: false,
        background: true,
        args: ["-e", 'process.stdout.write("ready");setInterval(()=>{},1000)'],
      });
      const closed = once(child, "close");
      await once(child.stdout, "data");
      child.kill("SIGTERM");
      await expect(closed).resolves.toEqual([null, "SIGTERM"]);
      const early = launchInSession(server.endpoint, spec);
      const result = once(early, "close");
      early.kill("SIGKILL");
      await expect(result).rejects.toThrow();
    } finally {
      server.close();
    }
  });
});
