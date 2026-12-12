import { isAbsolute } from "node:path";
import { createHostClient, newCommandId } from "@ramulus/client/host-client";

export {
  CommandOutcomeUnknownError,
  HostEventDecodeError,
  HostProtocolDecodeError,
  HostRequestError,
  newCommandId,
} from "@ramulus/client/host-client";

function required(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`Expected a nonempty ${field}`);
  return value;
}

function commandKey(value = newCommandId()) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(value)) throw new TypeError("Invalid commandId");
  return value;
}

// Only explicitly supplied credentials may leave this process. Never read
// another profile's operator token or discover a remote target implicitly.
export function connect({ baseUrl, token, agentToken }) {
  const url = new URL(baseUrl);
  if (
    !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
    !["http:", "https:"].includes(url.protocol) ||
    url.origin !== baseUrl.replace(/\/$/, "")
  ) {
    throw new TypeError("Expected a loopback Host origin");
  }
  if ((token === undefined) === (agentToken === undefined))
    throw new TypeError("Supply exactly one token or agentToken");
  const credential = required(token ?? agentToken, "credential");
  const pinned = process.env.RAMULUS_AGENT_TOKEN?.trim();
  if (
    (pinned || process.env.RAMULUS_AGENT_ID) &&
    (!pinned || agentToken !== pinned || url.origin !== process.env.RAMULUS_HOST_URL?.replace(/\/$/, ""))
  ) {
    throw new Error("Pinned Agent credentials and Host must match");
  }
  const client = createHostClient({
    baseUrl: url.origin,
    ...(agentToken === undefined ? { token: credential } : { agentToken: credential }),
    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
  });

  return {
    async snapshot(signal) {
      const { seq, host, projects, workspaces, agents } = await client.snapshot(signal, {
        compact: true,
        deferHeavy: true,
      });
      return {
        seq,
        host: { id: host.id, name: host.name, version: host.version, dataEpoch: host.dataEpoch },
        projects: projects.map(({ id, name, personal }) => ({ id, name, personal })),
        workspaces: workspaces.map(({ id, projectId, name, path, branch }) => ({ id, projectId, name, path, branch })),
        agents: agents.map(({ id, workspaceId, title, executor, state }) => ({
          id,
          workspaceId,
          title,
          executor,
          state,
        })),
      };
    },
    async *events(since, signal) {
      if (!Number.isSafeInteger(since) || since < 0) throw new TypeError("Invalid event cursor");
      const lifetime = new AbortController();
      try {
        for await (const event of client.observe(since, AbortSignal.any([signal, lifetime.signal]))) {
          if (Number.isSafeInteger(event.seq)) yield { seq: event.seq, type: event.type };
        }
      } finally {
        lifetime.abort();
      }
    },
    async conversation(agentId, signal) {
      const { turns, items, hasMore } = await client.conversation(required(agentId, "Agent ID"), {
        signal,
        compact: true,
        limit: 20,
      });
      return {
        hasMore: Boolean(hasMore),
        turns: turns.map(({ id, status }) => ({ id, status })),
        messages: items
          .filter(({ kind }) => kind === "user_message" || kind === "agent_message")
          .map(({ id, turnId, kind, text, streaming }) => ({ id, turnId, kind, text, streaming: Boolean(streaming) })),
      };
    },
    async createProject(name, commandId) {
      return client.command("project.create", { name: required(name, "project name") }, commandKey(commandId));
    },
    async addWorkspace({ projectId = null, path, name = null }, commandId) {
      if (!isAbsolute(path)) throw new TypeError("Expected an absolute workspace path");
      return client.command("workspace.add", { path, projectId, name }, commandKey(commandId));
    },
    async send(agentId, text, commandId) {
      return client.command(
        "agent.send",
        {
          agentId: required(agentId, "Agent ID"),
          text: required(text, "prompt"),
          mentions: [],
          mode: "queue",
        },
        commandKey(commandId),
      );
    },
    async receipt(commandId, signal) {
      return client.getReceipt(commandKey(required(commandId, "commandId")), signal);
    },
  };
}
