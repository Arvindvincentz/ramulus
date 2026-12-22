import type { EXECUTOR_DISPLAY_ORDER } from "@ramulus/core";

export type NativeExecutor = (typeof EXECUTOR_DISPLAY_ORDER)[number];

// Shared by the pure shortcut registry and the Library, including while a Host is offline.
export const NATIVE_EXECUTOR_NAMES = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
  gemini: "Gemini CLI",
  pi: "Pi",
  copilot: "GitHub Copilot",
  kiro: "Kiro",
  kimi: "Kimi Code",
  codebuddy: "CodeBuddy",
  hermes: "Hermes Agent",
  cline: "Cline",
  grok: "Grok Build",
  qoder: "Qoder",
  goose: "Goose",
  omp: "Oh My Pi",
  "deepseek-harness": "DeepSeek Harness",
  kilo: "Kilo",
  "factory-droid": "Factory Droid",
  "minimax-code": "MiniMax Code",
  devin: "Devin",
  agy: "Antigravity",
} satisfies Record<NativeExecutor, string>;
