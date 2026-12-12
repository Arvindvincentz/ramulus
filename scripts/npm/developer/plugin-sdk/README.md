[简体中文](README.zh-CN.md)

# @ramulus-ai/plugin-sdk

Build a standalone text Agent using ACP v1 over standard input and output with Node 24.22.2 or later. Ramulus starts it as an external Custom ACP Agent. The Host does not load this module. Review the process and its OS access before registering it.

```sh
npm install --save-exact --ignore-scripts @ramulus-ai/plugin-sdk@beta
```

```js
import { runTextAgent } from "@ramulus-ai/plugin-sdk";

await runTextAgent({
  name: "local-count",
  version: "1.0.0",
  respond({ text, signal }) {
    signal.throwIfAborted();
    return String([...text].length);
  },
});
```

Save this as `agent.mjs`. In Custom ACP settings, choose Node as the command, add the absolute script path as one argument and disable model discovery. Try the handshake before saving. For an offline scaffold see `@ramulus-ai/create-plugin`.

Only ACP frames may use stdout. One handler runs per active turn per session. Return text or a promise for text. The handler receives session ID, text, resource links and an abort signal. Respect cancellation and treat inputs and URIs as untrusted. This helper provides no process sandbox, permission prompts, tools, model credentials or persistent session recovery.
