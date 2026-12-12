[简体中文](README.zh-CN.md)

# @ramulus-ai/sdk

Connect trusted Node.js code to an existing local Ramulus Host. Use Node 24.22.2 or later. No Desktop, Host or provider is installed by this package.

```sh
npm install --save-exact --ignore-scripts @ramulus-ai/sdk@beta
```

Supply the known loopback origin of your own Host and exactly one credential. Use an existing Agent session's scoped token, or supply the matching local operator token in your own trusted process. Operator credentials carry full local authority. Never expose them to a browser, plugin, logs or source control.

```js
import { connect } from "@ramulus-ai/sdk";

const client = connect({
  baseUrl: process.env.RAMULUS_HOST_URL,
  agentToken: process.env.RAMULUS_AGENT_TOKEN,
});
const view = await client.snapshot();
console.log(view.projects.length, view.workspaces.length);
for await (const change of client.events(view.seq, AbortSignal.timeout(30_000))) {
  console.log(change.type);
  break;
}
```

For operator access replace `agentToken` with `token`. This direct client accepts a loopback HTTP(S) origin only. Use the Ramulus CLI for a session restricted to a Unix socket or for paired remote Hosts.

- `snapshot()` returns the Host, cursor and summaries of visible projects, workspaces and Agents. `events(seq, signal)` yields durable event names and cursors. Reconnect from the last cursor on the same Host and data epoch. Refresh the snapshot on expiration or a changed identity.
- `createProject(name, id)`, `addWorkspace({ projectId, path }, id)` and `send(agentId, text, id)` submit commands. A missing project ID creates a project. Use a trusted absolute folder. Sending queues a turn and can incur provider charges. Read up to 20 recent turns and their user and Agent messages with `conversation(agentId)`.
- Store `newCommandId()` and the original input before each write. Check the receipt's status. If a `CommandOutcomeUnknownError` occurs, use `receipt(error.commandId)`. A missing receipt leaves the outcome unresolved. Reuse only the original ID and payload for a retry.

This preview mirrors the matching release's Host contract. Pin the version in automation.
