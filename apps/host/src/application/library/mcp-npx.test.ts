import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { preinstallNpxMcp } from "./mcp-npx.ts";

it("preinstalls a Windows npx.cmd package using npm.cmd with a spaced cache path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "MCP 工具 "));
  try {
    writeFileSync(join(dir, "npm.cmd"), '@echo off\r\nnode "%~dp0\\npm.cjs" %*\r\n');
    writeFileSync(
      join(dir, "npm.cjs"),
      [
        'const fs = require("node:fs"), path = require("node:path");',
        "const args = process.argv.slice(2);",
        'fs.writeFileSync(path.join(__dirname, "args.json"), JSON.stringify(args));',
        'const modules = path.join(args[2], "node_modules");',
        'fs.mkdirSync(path.join(modules, "@org/files"), {recursive:true});',
        'fs.mkdirSync(path.join(modules, ".bin"));',
        'fs.writeFileSync(path.join(modules, "@org/files/package.json"), JSON.stringify({name:"@org/files",bin:"index.js"}));',
        'fs.writeFileSync(path.join(modules, ".bin/files.cmd"), "");',
      ].join("\n"),
    );
    if (process.platform !== "win32")
      vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    const result = await preinstallNpxMcp(
      dir,
      {
        transport: "stdio",
        command: "C:\\Program Files\\nodejs\\NPX.CMD",
        args: ["-y", "@org/files@1.0.0", "extra"],
        env: [],
      },
      { Path: dir },
    );
    expect(result.ok, result.message).toBe(true);
    const args = JSON.parse(readFileSync(join(dir, "args.json"), "utf8"));
    expect(args).toEqual([
      "install",
      "--prefix",
      expect.stringContaining(dir),
      "--no-audit",
      "--no-fund",
      "--silent",
      "@org/files@1.0.0",
    ]);
    expect(result.binPath).toBe(join(args[2], "node_modules", ".bin", "files.cmd"));
  } finally {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
