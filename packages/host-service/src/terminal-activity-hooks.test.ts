import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  inspectTerminalActivityHooks,
  installTerminalActivityHooks,
  TERMINAL_ACTIVITY_HOOK_MARKER,
  uninstallTerminalActivityHooks,
} from "./terminal-activity-hooks.ts";

const execFileAsync = promisify(execFile);

describe("opt-in terminal activity hooks", () => {
  it("installs at TOML root, isolates OpenCode plugin, preserves user configs, and executes live HTTP callbacks", async () => {
    const home = await mkdtemp(join(tmpdir(), "ramulus-term-hooks-"));
    const received: Array<{ auth: string | undefined; body: Record<string, unknown> }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({
          auth: req.headers.authorization,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;

    try {
      const claudeDir = join(home, ".claude");
      const codexDir = join(home, ".codex");
      const opencodeDir = join(home, ".config", "opencode");
      await mkdir(claudeDir, { recursive: true });
      await mkdir(codexDir, { recursive: true });
      await mkdir(opencodeDir, { recursive: true });

      await writeFile(
        join(claudeDir, "settings.json"),
        JSON.stringify({
          theme: "dark",
          hooks: { Stop: [{ matcher: "custom", hooks: [{ type: "command", command: "echo keep" }] }] },
        }),
      );
      await writeFile(
        join(codexDir, "config.toml"),
        'model = "o3"\nnotify = ["echo", "prior-notify"]\n\n[mcp_servers.demo]\ncommand = "demo"\n',
      );
      await writeFile(join(opencodeDir, "opencode.json"), JSON.stringify({ model: "gpt-5" }));

      // Inspecting never mutates files.
      const before = inspectTerminalActivityHooks({ home, env: { HOME: home } });
      expect(before.every((s) => !s.installed)).toBe(true);

      // Install across all 3 agents idempotently.
      const installed = installTerminalActivityHooks({ home, env: { HOME: home } });
      expect(installed.every((s) => s.installed)).toBe(true);
      installTerminalActivityHooks({ home, env: { HOME: home } }); // Idempotent re-run

      const claudeDoc = JSON.parse(await readFile(join(claudeDir, "settings.json"), "utf8")) as {
        theme: string;
        hooks: { Stop: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
      };
      expect(claudeDoc.theme).toBe("dark");
      expect(claudeDoc.hooks.Stop.length).toBe(2);
      expect(claudeDoc.hooks.Stop.some((h) => h.matcher === "custom")).toBe(true);

      // Empirically execute the installed Claude hook command against a real loopback HTTP server!
      const managedClaudeCmd = claudeDoc.hooks.Stop.find((h) => h.matcher === "")?.hooks[0]?.command;
      expect(managedClaudeCmd).toBeTruthy();
      await execFileAsync("sh", ["-c", managedClaudeCmd ?? ""], {
        env: {
          ...process.env,
          RAMULUS_ACTIVITY_URL: `http://127.0.0.1:${port}/api/terminals/t-1/activity`,
          RAMULUS_ACTIVITY_TOKEN: "live-secret-token",
        },
      });
      expect(received).toHaveLength(1);
      expect(received[0]?.auth).toBe("Ramulus-Terminal-Activity live-secret-token");
      expect(received[0]?.body).toEqual({ state: "idle", source: "claude" });

      // Codex TOML: managed `notify` MUST appear at root BEFORE `[mcp_servers.demo]`, commenting prior root notify.
      const codexToml = await readFile(join(codexDir, "config.toml"), "utf8");
      expect(codexToml).toContain('model = "o3"');
      expect(codexToml).toContain(TERMINAL_ACTIVITY_HOOK_MARKER);
      const notifyPos = codexToml.indexOf("notify = [");
      const tablePos = codexToml.indexOf("[mcp_servers.demo]");
      expect(notifyPos).toBeGreaterThan(-1);
      expect(tablePos).toBeGreaterThan(notifyPos);
      // Must NOT double-wrap `sh -c` inside `["sh", "-c", "..."]`.
      expect(codexToml).not.toContain('["sh", "-c", "sh -c');

      // OpenCode: uses standalone plugin file and NEVER pollutes `opencode.json`.
      const opencodeJson = JSON.parse(await readFile(join(opencodeDir, "opencode.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(opencodeJson).toEqual({ model: "gpt-5" });
      const opencodePluginPath = join(opencodeDir, "plugins", "ramulus-terminal-activity.js");
      expect(existsSync(opencodePluginPath)).toBe(true);
      expect(await readFile(opencodePluginPath, "utf8")).toContain(TERMINAL_ACTIVITY_HOOK_MARKER);

      // Uninstall removes only managed entries, removes OpenCode plugin, and restores prior Codex notify!
      const after = uninstallTerminalActivityHooks({ home, env: { HOME: home } });
      expect(after.every((s) => !s.installed)).toBe(true);

      const claudeCleaned = JSON.parse(await readFile(join(claudeDir, "settings.json"), "utf8")) as {
        theme: string;
        hooks: { Stop: Array<{ matcher: string }> };
      };
      expect(claudeCleaned.theme).toBe("dark");
      expect(claudeCleaned.hooks.Stop).toHaveLength(1);
      expect(claudeCleaned.hooks.Stop[0]?.matcher).toBe("custom");

      const codexCleaned = await readFile(join(codexDir, "config.toml"), "utf8");
      expect(codexCleaned).toContain('model = "o3"');
      expect(codexCleaned).toContain('notify = ["echo", "prior-notify"]');
      expect(codexCleaned).toContain("[mcp_servers.demo]");
      expect(codexCleaned).not.toContain(TERMINAL_ACTIVITY_HOOK_MARKER);
      expect(existsSync(opencodePluginPath)).toBe(false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await rm(home, { recursive: true, force: true });
    }
  });
});
