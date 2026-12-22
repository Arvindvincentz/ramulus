// Opt-in real Codex app-server + local Responses fixture. No account, gateway or live model.
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@ramulus/core";
import { expect, it } from "vitest";
import { createCodexAdapter } from "./codex.ts";
import { redact } from "./internal/json.ts";
import { EventLog, startOptions } from "./testing/harness.ts";

it.skipIf(process.env.RAMULUS_CODEX_WRITER_TEST !== "1")(
  "hands a persisted fork between real Codex writers with the parent still open",
  { timeout: 120_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "ramulus-codex-writer-"));
    const home = join(root, "codex");
    const cwd = join(root, "workspace");
    const sessions = new Set<AgentSession>();
    const own = async (opening: Promise<AgentSession>) => {
      const session = await opening;
      sessions.add(session);
      return session;
    };
    const close = async (session: AgentSession) => {
      await session.close();
      sessions.delete(session);
    };
    const runTurn = async (session: AgentSession, log: EventLog, text: string) => {
      const offset = log.events.length;
      await session.send({ text, mentions: [] });
      const terminal = () => log.events.slice(offset).find((e) => e.type === "turn.done" || e.type === "error");
      await EventLog.until(() => !!terminal() || log.done, 15_000);
      const event = terminal();
      if (event?.type === "error") {
        throw new Error([text, event.code, event.nativeCode, event.message, event.detail].filter(Boolean).join(" · "));
      }
      expect(event).toMatchObject({ type: "turn.done", status: "completed" });
    };
    let responses = 0;
    const requests: string[] = [];
    const server = createServer((req, res) => {
      req.resume();
      const path = req.url?.split("?")[0];
      if (req.method !== "POST" || (path !== "/v1/responses" && path !== "/responses")) {
        requests.push(`${req.method} other 404`);
        res.writeHead(404).end();
        return;
      }
      requests.push("POST responses 200");
      const id = `resp_${++responses}`;
      const response = { id, object: "response", created_at: Math.floor(Date.now() / 1000), model: "auto/gpt-6-luna" };
      const part = { type: "output_text", text: "ok", annotations: [], logprobs: [] };
      const item = {
        id: `msg_${responses}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [part],
      };
      const content = { item_id: item.id, output_index: 0, content_index: 0 };
      const usage = {
        input_tokens: 3,
        output_tokens: 1,
        total_tokens: 4,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      };
      let sequence = 0;
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const frame of [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.content_part.added", ...content, part: { ...part, text: "" } },
        { type: "response.output_text.delta", ...content, delta: "ok", logprobs: [] },
        { type: "response.output_text.done", ...content, text: "ok", logprobs: [] },
        { type: "response.content_part.done", ...content, part },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { ...response, status: "completed", output: [item], usage } },
      ]) {
        res.write(`event: ${frame.type}\ndata: ${JSON.stringify({ ...frame, sequence_number: sequence++ })}\n\n`);
      }
      res.end();
    });

    const errors: unknown[] = [];
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No local Responses listener");
      mkdirSync(home);
      mkdirSync(cwd);
      writeFileSync(
        join(home, "config.toml"),
        `model = "auto/gpt-6-luna"
model_provider = "fixture"
cli_auth_credentials_store = "file"
[analytics]
enabled = false
[model_providers.fixture]
name = "Local fixture"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
requires_openai_auth = false
env_key = "FIXTURE_KEY"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
`,
      );
      const adapter = createCodexAdapter({
        env: {
          PATH: process.env.PATH,
          NO_PROXY: "127.0.0.1,localhost",
          FIXTURE_KEY: "local-test-only",
          HOME: root,
          USERPROFILE: root,
          CODEX_HOME: home,
          TMPDIR: root,
          TEMP: root,
          TMP: root,
          ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
        },
      });
      const opts = startOptions(cwd, {
        permissionMode: "read-only",
        model: "auto/gpt-6-luna",
        env: { RAMULUS_HOST_SOCKET: join(root, "fixture.sock") },
      });
      const parent = await own(adapter.start(opts));
      const events = new EventLog(parent);
      await runTurn(parent, events, "Seed a persisted parent");
      const source = parent.nativeRef()!;
      expect(parent.forkSession).toBeUndefined();
      const writer = await own(adapter.fork!(source, { ...opts, forkOnly: true }));
      const ref = writer.nativeRef()!;
      expect(ref.nativeId).not.toBe(source.nativeId);

      // Negative control: a CLI without exclusive writers cannot prove this regression.
      await expect(own(adapter.resume(ref, opts))).rejects.toMatchObject({
        code: "start_failed",
        retryable: true,
        message: expect.stringMatching(/active writer/i),
      });
      await close(writer);
      const child = await own(adapter.resume(ref, opts));
      expect(child.nativeRef()).toEqual(ref);
      const childEvents = new EventLog(child);
      await runTurn(child, childEvents, "Continue the child");
      await close(child);
      expect((await own(adapter.resume(ref, opts))).nativeRef()).toEqual(ref);
      await runTurn(parent, events, "Continue the parent");
      expect(parent.nativeRef()).toEqual(source);
      expect(responses).toBe(3);
    } catch (error) {
      errors.push(error);
    } finally {
      const results = await Promise.allSettled([...sessions].map(close));
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const result of results) if (result.status === "rejected") errors.push(result.reason);
      if (!sessions.size) rmSync(root, { recursive: true, force: true });
    }
    if (errors.length) {
      const reasons = errors.map((err) =>
        redact(err instanceof Error ? err.message : String(err))
          .replaceAll(root, "<temp>")
          .slice(0, 800),
      );
      throw new Error(
        `Codex writer lifecycle failed (fixture requests: ${requests.join(", ") || "none"})\n${reasons.join("\n")}`,
      );
    }
  },
);
