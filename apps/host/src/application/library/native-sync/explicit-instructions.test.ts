import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createHost } from "../../../host.ts";
import { createApp } from "../../../server.ts";
import { createControlledAdapter } from "../../../testing/controlled-adapter.ts";
import { executeCommand } from "../../commands.ts";

it("checks the selected file and the Library text before a backed-up explicit write", async () => {
  const root = mkdtempSync(join(tmpdir(), "library-explicit-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const host = createHost(
    {
      home,
      personalDir: join(root, "workspace"),
      dataDir: join(root, "data"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Write preview",
    },
    {
      adapters: [createControlledAdapter("codex")],
      probeOnStart: false,
      nativeSyncHome: home,
      env: { HOME: home, PATH: "" },
    },
  );
  try {
    const app = createApp(host);
    const ws = host.snapshot().workspaces[0];
    if (!ws) throw Error("Missing test workspace");
    const headers = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" };
    const path = `/api/workspaces/${ws.id}/agent-files/write-block`;
    const file = "AGENTS.override.md";
    const targetPath = join(ws.path, file);
    const original = "My workspace notes.\n";
    writeFileSync(targetPath, original);
    const add = async (name: string) => {
      const result = await executeCommand(host, {
        type: "library.add",
        commandId: `add-${name}`,
        resource: { kind: "instruction", name, text: name, order: 0 },
        targets: [{ workspaceId: null, executor: "codex" }],
      });
      expect(result.status).toBe("accepted");
    };
    const inspect = async () => {
      const result = await app.request(`${path}?file=AGENTS.override.md&executor=codex`, { headers });
      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toBe("no-store");
      return (await result.json()) as {
        local: boolean;
        version: string;
        preview: { instructions: string; instructionBlocks: { text: string }[] };
      };
    };
    const submit = (version?: string) =>
      app.request(path, { headers, method: "POST", body: JSON.stringify({ file, executor: "codex", version }) });
    await add("review");
    expect((await app.request(`${path}?file=notes.txt&executor=codex`, { headers })).status).toBe(400);
    const before = await inspect();
    expect(before.local).toBe(true);
    expect(before.preview.instructionBlocks[0]?.text).toBe(original);
    expect(readFileSync(targetPath, "utf8")).toBe(original);
    const changed = "Recently edited.\n";
    writeFileSync(targetPath, changed);
    expect((await submit(before.version)).status).toBe(409);
    expect(readFileSync(targetPath, "utf8")).toBe(changed);
    const prior = await inspect();
    await add("testing");
    expect((await submit(prior.version)).status).toBe(409);
    const latest = await inspect();
    expect(latest.preview.instructions).toContain("testing");
    const fail = vi.spyOn(host.nativeSync.backups, "snapshot").mockReturnValueOnce(null);
    expect((await submit(latest.version)).status).toBe(400);
    expect(readFileSync(targetPath, "utf8")).toBe(changed);
    fail.mockRestore();
    expect((await submit(latest.version)).status).toBe(200);
    const written = readFileSync(targetPath, "utf8");
    expect(written).toContain(changed);
    expect(written).toContain("review");
    expect(written).toContain("testing");
    expect(host.repo.librarySettings().nativeSync.localInstructionFiles).toContainEqual({ workspaceId: ws.id, file });
    const backup = host.nativeSync.backups
      .list()
      .find((b) => b.reason === "workspace-write-block" && b.paths.includes(targetPath));
    if (!backup) throw Error("Missing explicit write backup");
    const edited = written.replace("review", "hand edit");
    writeFileSync(targetPath, edited);
    expect((await submit()).status).toBe(409);
    await host.nativeSync.syncNow("test_preserve");
    expect(readFileSync(targetPath, "utf8")).toBe(edited);
    await host.nativeSync.restoreBackup(backup.id);
    expect(readFileSync(targetPath, "utf8")).toBe(changed);
    const again = await inspect();
    rmSync(targetPath);
    expect((await submit(again.version)).status).toBe(409);
    expect(existsSync(targetPath)).toBe(false);
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
