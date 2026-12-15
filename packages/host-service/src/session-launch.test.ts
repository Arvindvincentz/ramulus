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

  it("ignores stdout when output is false to avoid backpressure deadlocks and tracks exit metadata", async () => {
    const server = await listenForSessionLaunches();
    try {
      const child = launchInSession(server.endpoint, {
        ...spec,
        input: false,
        output: false,
        env: {
          KEEP_ME: "ok",
          ELECTRON_RUN_AS_NODE: "1",
          NODE_CHANNEL_FD: "3",
          NODE_CHANNEL_SERIALIZATION_MODE: "json",
        },
        args: [
          "-e",
          `process.stdout.write("x".repeat(300_000));
process.stderr.write(JSON.stringify({
  keep: process.env.KEEP_ME ?? null,
  electronAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
  nodeChannelFd: process.env.NODE_CHANNEL_FD ?? null,
  nodeChannelMode: process.env.NODE_CHANNEL_SERIALIZATION_MODE ?? null,
}));`,
        ],
      });
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
      expect(child.killed).toBe(false);
      // Intentionally never read child.stdout — only consume stderr.
      const [err, exit] = await Promise.all([text(child.stderr), once(child, "close")]);
      expect(exit).toEqual([0, null]);
      expect(child.exitCode).toBe(0);
      expect(child.signalCode).toBeNull();
      expect(child.killed).toBe(false);
      expect(JSON.parse(err)).toEqual({
        keep: "ok",
        electronAsNode: null,
        nodeChannelFd: null,
        nodeChannelMode: null,
      });
    } finally {
      server.close();
    }
  });

  it("defaults kill() to SIGTERM, updates killed/signalCode, and handles mid-run server disconnect cleanly", async () => {
    const server = await listenForSessionLaunches();
    try {
      const child = launchInSession(server.endpoint, {
        ...spec,
        input: false,
        output: false,
        args: ["-e", 'process.stderr.write("up");setInterval(()=>{},1000)'],
      });
      await once(child.stderr, "data");
      const closed = once(child, "close");
      expect(child.kill()).toBe(true);
      expect(child.killed).toBe(true);
      await expect(closed).resolves.toEqual([null, "SIGTERM"]);
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBe("SIGTERM");
      expect(child.kill("SIGKILL")).toBe(false);

      // Start a second child and close the launcher server mid-run without attaching an error listener.
      const child2 = launchInSession(server.endpoint, {
        ...spec,
        input: false,
        output: false,
        args: ["-e", 'process.stderr.write("up2");setInterval(()=>{},1000)'],
      });
      await once(child2.stderr, "data");
      const exited2 = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
        child2.once("exit", (code, sig) => resolve([code, sig]));
      });
      server.close();
      await expect(exited2).resolves.toEqual([null, "SIGKILL"]);
      expect(child2.killed).toBe(true);
      expect(child2.signalCode).toBe("SIGKILL");
    } finally {
      server.close();
    }
  });

  it("chunks oversized single-write stdout/stderr bursts safely under the frame limit and supports stderr: false", async () => {
    const server = await listenForSessionLaunches();
    try {
      // A single >512 KiB write would exceed the client's 256 KiB base64 line limit without server-side chunking.
      const child = launchInSession(server.endpoint, {
        ...spec,
        input: false,
        args: [
          "-e",
          `const bigOut = "O".repeat(600_000);
const bigErr = "E".repeat(600_000);
process.stdout.write(bigOut);
process.stderr.write(bigErr);`,
        ],
      });
      const [out, err, exit] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
      expect(exit).toEqual([0, null]);
      expect(out.length).toBe(600_000);
      expect(err.length).toBe(600_000);
      expect(out.startsWith("OOOO") && out.endsWith("OOOO")).toBe(true);
      expect(err.startsWith("EEEE") && err.endsWith("EEEE")).toBe(true);

      // stderr: false drops large stderr bursts without blocking stdout.
      const quietErr = launchInSession(server.endpoint, {
        ...spec,
        input: false,
        output: true,
        stderr: false,
        args: ["-e", 'process.stderr.write("Z".repeat(300_000)); process.stdout.write("stdout-ok");'],
      });
      const [qOut, qExit] = await Promise.all([text(quietErr.stdout), once(quietErr, "close")]);
      expect(qExit).toEqual([0, null]);
      expect(qOut).toBe("stdout-ok");
    } finally {
      server.close();
    }
  });
});
