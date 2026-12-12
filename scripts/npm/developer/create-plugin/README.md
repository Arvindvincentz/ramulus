[简体中文](README.zh-CN.md)

# @ramulus-ai/create-plugin

Generate a private Node 24.22.2+ project that runs a local text counter over ACP. From a directory you control, run the installed command.

```sh
create-ramulus-plugin local-count
cd local-count
npm install --ignore-scripts
```

For offline use, install the matching `@ramulus-ai/plugin-sdk` tarball instead of fetching from the registry. The generator only creates a new folder. It never overwrites files, installs dependencies or registers an Agent automatically.

Review `agent.mjs`. Test the handshake from the computer running your Host with `ramulus-ai executors custom-test --command node --arg "/absolute/path/to/agent.mjs"`. Use the real absolute path. Save it as a Custom ACP Agent with the same command and argument and disable model discovery. Edit the response handler for your workflow. External processes have access to OS resources, so run only trusted code.
