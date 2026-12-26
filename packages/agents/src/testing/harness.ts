// Test support for fixture-driven adapter tests (not exported from the package).
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentEvent, AgentSession, StartOptions } from "@ramulus/core";
import { binaryOverrideVar } from "../internal/process.ts";

const FIXTURES = resolve(import.meta.dirname, "../../fixtures");

export interface FixtureEnv {
  env: NodeJS.ProcessEnv;
  dir: string;
  /** Frames and argv the fake CLI recorded, in order. */
  log(): Record<string, unknown>[];
  /** Frames the adapter wrote to the fake CLI. */
  inbound(): Record<string, unknown>[];
  /** Arguments of the first launch the fake CLI recorded. */
  argv(): string[];
}

export function fixtureEnv(executorId: string, fixture: string, extra: NodeJS.ProcessEnv = {}): FixtureEnv {
  const dir = mkdtempSync(join(process.env.RAMULUS_TEST_TMP ?? tmpdir(), `ramulus-agents-${executorId}-`));
  const script = join(FIXTURES, fixture);
  chmodSync(script, 0o755);
  const logFile = join(dir, "frames.jsonl");
  writeFileSync(logFile, "");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: join(dir, ".config"),
    CLAUDE_CONFIG_DIR: join(dir, ".claude"),
    CODEX_HOME: join(dir, ".codex"),
    GEMINI_CLI_HOME: dir,
    OMP_AGENT_DIR: join(dir, ".omp", "agent"),
    PI_CODING_AGENT_DIR: join(dir, ".pi", "agent"),
    CLINE_DIR: join(dir, ".cline"),
    GROK_HOME: join(dir, ".grok"),
    COPILOT_HOME: join(dir, ".copilot"),
    HERMES_HOME: join(dir, ".hermes"),
    DSH_HOME: join(dir, ".dsh"),
    [binaryOverrideVar(executorId)]: script,
    FAKE_LOG: logFile,
    ...extra,
  };
  for (const key of [
    "RAMULUS_AGENT_TOKEN",
    "RAMULUS_HOST_SOCKET",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_MODEL",
    "CLAUDE_CODE_EFFORT_LEVEL",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_DB",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GEMINI_BASE_URL",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "KILO_CONFIG",
    "KILO_CONFIG_DIR",
    "KILO_CONFIG_CONTENT",
    "KILO_AUTH_CONTENT",
    "KILO_API_KEY",
    "KILO_DB",
    "XDG_DATA_HOME",
    "FACTORY_API_KEY",
    "MINIMAX_DATA_DIR",
    "MAVIS_DATA_DIR",
    "MINIMAX_PROFILE",
    "MCODE_PROVIDER_API_KEY",
  ]) {
    if (!(key in extra)) delete env[key];
  }
  const log = () =>
    readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    env,
    dir,
    log,
    inbound: () => log().flatMap((e) => (e.in ? [e.in as Record<string, unknown>] : [])),
    argv: () => (log().find((e) => Array.isArray(e.argv))?.argv as string[] | undefined) ?? [],
  };
}

export function startOptions(dir: string, overrides: Partial<StartOptions> = {}): StartOptions {
  return { cwd: dir, model: null, effort: null, permissionMode: "ask", ...overrides };
}

/** Drains a session's single event stream so tests can wait for events. */
export class EventLog {
  readonly events: AgentEvent[] = [];
  done = false;
  #waiters: (() => void)[] = [];

  constructor(session: AgentSession) {
    void (async () => {
      for await (const event of session.events()) {
        this.events.push(event);
        this.#notify();
      }
      this.done = true;
      this.#notify();
    })();
  }

  #notify() {
    for (const waiter of this.#waiters.splice(0)) waiter();
  }

  of<T extends AgentEvent["type"]>(type: T): Extract<AgentEvent, { type: T }>[] {
    return this.events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);
  }

  async waitFor<T extends AgentEvent["type"]>(type: T, timeoutMs = 5_000): Promise<Extract<AgentEvent, { type: T }>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.of(type)[0];
      if (found) return found;
      if (this.done) throw new Error(`stream ended without ${type}; got ${this.events.map((e) => e.type).join(",")}`);
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new Error(`timed out waiting for ${type}; got ${this.events.map((e) => e.type).join(",")}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.#waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async waitEnd(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.done) {
      if (Date.now() > deadline) throw new Error("stream did not end");
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  /** Wait until `predicate` holds for the log written by the fake CLI. */
  static async until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("condition not met in time");
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}
