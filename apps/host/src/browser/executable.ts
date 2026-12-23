import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const CHROME_CANDIDATES: readonly string[] =
  process.platform === "darwin"
    ? [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        join(homedir(), "Applications", "Google Chrome.app/Contents/MacOS/Google Chrome"),
        join(homedir(), "Applications", "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"),
        join(homedir(), "Applications", "Chromium.app/Contents/MacOS/Chromium"),
        join(homedir(), "Applications", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
        join(homedir(), "Applications", "Brave Browser.app/Contents/MacOS/Brave Browser"),
      ]
    : process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/snap/bin/chromium",
          "/usr/bin/microsoft-edge",
        ];

export function findHeadlessBrowserExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.RAMULUS_BROWSER_BIN?.trim();
  if (override && isExecutable(override)) return override;
  for (const candidate of CHROME_CANDIDATES) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}
