import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { matchesBirth, processBirths } from "./hermes-processes.ts";
import { hermesTasks } from "./hermes-tasks.ts";

it("rejects a reused worker or gateway PID even when the process is alive", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "hermes-owner-")));
  try {
    const pid = process.pid;
    const births = await processBirths([pid], null);
    const birth = births?.get(pid);
    expect(birth).toBeGreaterThan(0);
    if (!birth || !births) throw new Error("Missing process identity");
    expect(matchesBirth(births, pid, birth)).toBe(true);
    const owner = { kind: "hermes-gateway", pid, hermes_home: dir, start_time: birth };
    const row = {
      session_id: "proc_0123456789ab",
      parent_session_id: "root",
      owner_task_id: "root",
      pid_scope: "host",
      pid,
      owner_pid: pid,
      host_start_time: birth,
    };
    const source = hermesTasks(dir, "root");
    const gateway = (data: object) => writeFile(join(dir, "gateway.pid"), JSON.stringify(data));
    await gateway(owner);
    await writeFile(
      join(dir, "processes.json"),
      JSON.stringify([row, { ...row, session_id: "proc_111111111111", host_start_time: birth + 500 }]),
    );
    expect(await source.read()).toEqual([{ id: row.session_id, callId: null }]);
    await gateway({ ...owner, start_time: birth + 500 });
    expect(await source.read()).toEqual([]);
    await gateway({ ...owner, pidns: "foreign" });
    expect(await source.read()).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
