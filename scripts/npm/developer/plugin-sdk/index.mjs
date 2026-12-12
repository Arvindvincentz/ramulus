import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

// The external process owns stdio. No Host extension loading, model calls,
// credential discovery, tool execution or filesystem access is implicit.
export async function runTextAgent({ name, version, respond }) {
  if (
    typeof name !== "string" ||
    !name.trim() ||
    typeof version !== "string" ||
    !version.trim() ||
    typeof respond !== "function"
  ) {
    throw new TypeError("Expected name, version and a text handler");
  }
  const sessions = new Map();
  const app = agent({ name })
    .onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name, version },
      agentCapabilities: { sessionCapabilities: { close: {} } },
      authMethods: [],
    }))
    .onRequest("session/new", () => {
      const sessionId = randomUUID();
      sessions.set(sessionId, null);
      return { sessionId, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } };
    })
    .onNotification("session/cancel", ({ params }) => sessions.get(params.sessionId)?.abort())
    .onRequest("session/close", ({ params }) => {
      sessions.get(params.sessionId)?.abort();
      sessions.delete(params.sessionId);
      return {};
    })
    .onRequest("session/prompt", async ({ params, signal, client }) => {
      const { sessionId, prompt } = params;
      if (!sessions.has(sessionId)) throw new Error("Unknown session");
      if (sessions.get(sessionId)) throw new Error("Session busy");
      const controller = new AbortController();
      sessions.set(sessionId, controller);
      const turn = AbortSignal.any([controller.signal, signal]);
      try {
        const text = prompt
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");
        const links = prompt.filter((block) => block.type === "resource_link").map(({ uri, name }) => ({ uri, name }));
        const reply = await respond({ sessionId, text, links, signal: turn });
        turn.throwIfAborted();
        if (typeof reply !== "string") throw new TypeError("Expected a text response");
        await client.notify("session/update", {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } },
        });
        return { stopReason: turn.aborted ? "cancelled" : "end_turn" };
      } catch {
        if (turn.aborted) return { stopReason: "cancelled" };
        // Handler exceptions may include access tokens or private prompt data.
        throw new Error("Text Agent failed to respond");
      } finally {
        if (sessions.has(sessionId)) sessions.set(sessionId, null);
      }
    });
  const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
  await app.connect(stream).closed;
}
