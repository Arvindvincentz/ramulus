// One Windows launch decision, made before creating a process. Never replay a
// command after spawn: even a failing installer or login can have side effects.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";

export function windowsEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return env[key] ?? env[Object.keys(env).find((k) => k.toUpperCase() === key) ?? ""];
}

// Plain object spreads lose Windows' case-insensitive environment semantics.
// Prefer canonical keys added by profile isolation over inherited mixed-case aliases.
export function normalizeWindowsEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (key === upper || !Object.hasOwn(result, upper)) result[upper] = value;
  }
  return result;
}

export function windowsDirectories(dirs: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  return dirs.flatMap((raw) => {
    const dir = raw?.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || !(isAbsolute(dir) || win32.isAbsolute(dir)) || seen.has(dir.toLowerCase())) return [];
    seen.add(dir.toLowerCase());
    return [dir];
  });
}

// Restrict PATHEXT to formats we can actually launch. Native programs win
// within a directory. Keep standard launchers even with an incomplete PATHEXT.
export function windowsCandidates(name: string, pathext = ""): string[] {
  if (/\.(?:exe|com|cmd|bat|[cm]?js)$/i.test(name)) return [name];
  const exts = pathext.split(";").map((ext) => ext.trim().toLowerCase().replace(/^\.?/, "."));
  const names: string[] = [];
  for (const group of [
    [".exe", ".com"],
    [".cmd", ".bat"],
  ]) {
    for (const ext of new Set([...exts.filter((ext) => group.includes(ext)), ...group])) {
      names.push(name + ext);
      if (process.platform !== "win32") names.push(name + ext.toUpperCase());
    }
  }
  return [...names, name];
}

function prefix(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const bytes = Buffer.alloc(16_385);
    const n = readSync(fd, bytes);
    const text = bytes.toString("utf8", 0, n);
    if (n === bytes.length) return text.split(/\r?\n/, 1)[0] ?? "";
    return text.trim();
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function file(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function nodeShebang(text: string) {
  return /^#![ \t]*(?:\/usr\/bin\/env[ \t]+node|\/(?:usr\/)?bin\/node|node)[ \t]*(?:\r?\n|$)/.test(text);
}

// Match complete cmd-shim templates. Do not infer a target by searching
// arbitrary scripts for a node_modules path or just their final exec line.
const cmdHead = [
  "@echo off",
  "goto start",
  ":find_dp0",
  "set dp0=%~dp0",
  "exit /b",
  ":start",
  "setlocal",
  "call :find_dp0",
];
const nodeHead = [
  ...cmdHead,
  'if exist "%dp0%\\node.exe" (',
  'set "_prog=%dp0%\\node.exe"',
  ") else (",
  'set "_prog=node"',
  "set pathext=%pathext:;.js;=;%",
  ")",
].join("\n");
const shHead = [
  "#!/bin/sh",
  'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
  "case `uname` in",
  "*CYGWIN*|*MINGW*|*MSYS*)",
  "if command -v cygpath > /dev/null 2>&1; then",
  'basedir=`cygpath -w "$basedir"`',
  "fi",
  ";;",
  "esac",
].join("\n");

interface Forward {
  path: string;
  native?: boolean;
  leading?: string[];
}

export function forwardingTarget(binary: string, text: string): Forward | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let relative: string | undefined;
  let native = false;
  if (/\.cmd$/i.test(binary)) {
    const last = lines.pop() ?? "";
    const head = lines.join("\n").toLowerCase();
    const managed = "@echo off\nrem ramulus-managed-runtime-shim";
    if (head === managed || head === `${managed}\nsetlocal disabledelayedexpansion`) {
      const match =
        head === managed
          ? /^"([^"%!]+\.exe)"(?: (x|tool run))? %\*$/i.exec(last)
          : /^"((?:[^"%]|%%)+\.exe)"(?: (x|tool run))? %\*$/i.exec(last);
      const path = match?.[1]?.replaceAll("%%", "%");
      if (path && (win32.isAbsolute(path) || isAbsolute(path)))
        return { path, native: true, leading: match?.[2]?.split(" ") ?? [] };
    } else if (head === "" || head === "@echo off" || head === "echo off") {
      relative = /^@?(?:node(?:\.exe)?|"%~dp0[\\/]?node\.exe")\s+"%~dp0[\\/]?([^"%!]+)"\s+%\*$/i.exec(last)?.[1];
    } else if (head === nodeHead) {
      relative =
        /^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%"\s+"%dp0%[\\/]([^"%!]+)"\s+%\*$/i.exec(
          last,
        )?.[1];
    } else if (head === cmdHead.join("\n")) {
      relative = /^"%dp0%[\\/]([^"%!]+\.exe)"\s+%\*$/i.exec(last)?.[1];
      native = true;
    }
  } else if (lines[0] === "#!/bin/sh") {
    const script = lines.join("\n");
    const body = script.startsWith(`${shHead}\n`) ? script.slice(shHead.length + 1) : lines.slice(1).join("\n");
    const call = /^exec node +"\$basedir\/([^"$`\n\\]+)" "\$@"$/;
    const pair =
      /^if \[ -x "\$basedir\/(node(?:\.exe)?)" \]; then\nexec "\$basedir\/\1" +"\$basedir\/([^"$`\n\\]+)" "\$@"\nelse\nexec node +"\$basedir\/\2" "\$@"\nfi$/;
    relative = call.exec(body)?.[1] ?? pair.exec(body)?.[2];
    if (!relative) {
      relative = /^exec "\$basedir\/([^"$`\n\\]+\.exe)" +"\$@"$/i.exec(body)?.[1];
      native = true;
    }
  }
  if (!relative || win32.isAbsolute(relative) || relative.includes(":")) return null;
  const parts = relative.split(/[\\/]/);
  // npm local .bin launchers point to the sibling package via ../.
  if (
    parts.slice(parts[0] === ".." && win32.basename(dirname(binary)) === ".bin" ? 1 : 0).some((s) => !s || s === "..")
  )
    return null;
  return { path: resolve(dirname(binary), ...parts), native };
}

function scriptEntry(binary: string): Forward | null {
  if (/\.[cm]?js$/i.test(binary)) return { path: binary };
  const text = prefix(binary);
  if (!/\.(cmd|bat)$/i.test(binary) && nodeShebang(text)) return { path: binary };
  const target = forwardingTarget(binary, text);
  if (!target) return null;
  if (!file(target.path)) throw new Error("Windows launcher target is missing. Repair the CLI installation.");
  return target;
}

export function isWindowsLauncher(binary: string): boolean {
  if (/\.(?:exe|com|bat|[cm]?js)$/i.test(binary)) return true;
  try {
    return Boolean(scriptEntry(binary)) || /\.cmd$/i.test(binary);
  } catch {
    return false;
  }
}

export interface LaunchCommand {
  binary: string;
  args: readonly string[];
  windowsVerbatimArguments: boolean;
}

export function resolveLaunchCommand(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): LaunchCommand {
  const direct = (program: string, argv: readonly string[]): LaunchCommand => ({
    binary: program,
    args: argv,
    windowsVerbatimArguments: false,
  });
  if (platform !== "win32" || /\.(?:exe|com)$/i.test(binary)) return direct(binary, args);
  // Internal system utilities such as tar are invoked by name. Agent lookup
  // always supplies an absolute path.
  if (!isAbsolute(binary) && !win32.isAbsolute(binary) && !win32.extname(binary)) return direct(binary, args);

  const entry = scriptEntry(binary);
  if (entry) {
    if (entry.native) return direct(entry.path, [...(entry.leading ?? []), ...args]);
    const sibling = join(dirname(binary), "node.exe");
    const local = entry.path !== binary && file(sibling) ? sibling : null;
    const pathNode =
      !local && process.versions.electron
        ? windowsDirectories(windowsEnv(env, "PATH")?.split(";") ?? [])
            .map((dir) => join(dir, "node.exe"))
            .find(file)
        : undefined;
    return direct(local ?? pathNode ?? process.execPath, [entry.path, ...args]);
  }
  if (!/\.(cmd|bat)$/i.test(binary)) {
    throw new Error("Unsupported Windows launcher. Select an executable, npm shim or Node script.");
  }
  // Unknown batch files require cmd.exe. Do not take the interpreter from
  // Agent env, PATH or cwd. Reject expansion, operators and embedded quotes.
  if (!win32.isAbsolute(binary) && !isAbsolute(binary))
    throw new Error("Windows batch launcher requires an absolute path");
  if (/[\0\r\n"%!]/.test(binary) || args.some((value) => /[\0\r\n"%!&|<>^]/.test(value))) {
    throw new Error("Unsafe character in Windows batch invocation. Select a native executable or Node entry point.");
  }
  const root = process.env.SystemRoot || "C:\\Windows";
  const quote = (value: string) => `"${value.replace(/\\+$/, "$&$&")}"`;
  const line = [`"${binary}"`, ...args.map(quote)].join(" ");
  if (line.length > 8100)
    throw new Error("Windows batch invocation too long. Select a native executable or Node entry point.");
  return {
    binary: win32.join(root, "System32", "cmd.exe"),
    args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}
