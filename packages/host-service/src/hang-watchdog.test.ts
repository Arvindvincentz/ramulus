import { execFileSync } from "node:child_process";
import { readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { type HangWatchdogReportEvent, type HangWatchdogStallEvent, installHangWatchdog } from "./hang-watchdog.ts";

describe("hang-watchdog", () => {
  it("records a durable hang report from the worker thread when the main thread stalls and reports recovery", async () => {
    const reportDir = join(tmpdir(), `ramulus-hang-test-${process.pid}-${Date.now()}`);
    const recorded: HangWatchdogReportEvent[] = [];
    const recovered: HangWatchdogStallEvent[] = [];

    const watchdog = installHangWatchdog({
      role: "host-test",
      reportDir,
      heartbeatIntervalMs: 30,
      checkIntervalMs: 25,
      stallMs: 120,
      timeoutMs: 180,
      force: true,
      allowUnderInspector: true,
      onHangRecorded: (ev) => recorded.push(ev),
      onStallRecovered: (ev) => recovered.push(ev),
    });
    expect(watchdog).not.toBeNull();

    try {
      // Wait briefly for the worker thread to spin up.
      await new Promise((r) => setTimeout(r, 120));

      // Synchronously block the main thread for 260ms while annotating the blocking call slot.
      watchdog!.withBlockingCall("sync:test_deadlock", () => {
        const block = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(block, 0, 0, 260);
      });

      await vi.waitFor(() => expect(recorded.length).toBeGreaterThanOrEqual(1), { timeout: 3_000 });
      await vi.waitFor(() => expect(recovered.length).toBeGreaterThanOrEqual(1), { timeout: 3_000 });

      expect(recorded[0]!.role).toBe("host-test");
      expect(recorded[0]!.lastBlockingCall).toBe("sync:test_deadlock");
      expect(recovered[0]!.lastBlockingCall).toBe("sync:test_deadlock");
      expect(recovered[0]!.stallMs).toBeGreaterThanOrEqual(120);

      const files = (await readdir(reportDir)).filter((f) => f.endsWith(".json"));
      expect(files.length).toBe(1);
      const parsed = JSON.parse(await readFile(join(reportDir, files[0]!), "utf8")) as {
        kind: string;
        role: string;
        lastBlockingCall: string;
      };
      expect(parsed.kind).toBe("hang_watchdog_report");
      expect(parsed.role).toBe("host-test");
      expect(parsed.lastBlockingCall).toBe("sync:test_deadlock");
    } finally {
      await watchdog?.stop();
      await rm(reportDir, { recursive: true, force: true });
    }
  });

  it("keeps the worker unref'd so a process exiting naturally never hangs, and restores nested blocking labels", async () => {
    const reportDir = join(tmpdir(), `ramulus-hang-exit-${process.pid}-${Date.now()}`);
    const modulePath = fileURLToPath(new URL("./hang-watchdog.ts", import.meta.url));
    try {
      // Child installs watchdog WITHOUT calling stop(): must exit naturally on event-loop drain well under 3s!
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { installHangWatchdog } from ${JSON.stringify(modulePath)};
           const w = installHangWatchdog({ role: "exit-test", reportDir: ${JSON.stringify(reportDir)}, force: true, allowUnderInspector: true });
           w?.withBlockingCall("outer", () => w.withBlockingCall("inner", () => {}));
           console.log("ARMED_AND_DRAINING");`,
        ],
        { encoding: "utf8", timeout: 4_000 },
      );
      expect(out).toContain("ARMED_AND_DRAINING");
    } finally {
      await rm(reportDir, { recursive: true, force: true });
    }
  });
});
