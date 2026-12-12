[简体中文](README.zh-CN.md)

# @ramulus-ai/create-plugin

Use Node.js 24.x (24.22.2 or later) in a directory you control. The generator creates a private ACP text counter project and pins the matching plugin SDK. With registry access, install the dependencies in the generated directory.

```sh
npx --yes --ignore-scripts @ramulus-ai/create-plugin@beta local-count
cd local-count
npm install --ignore-scripts
```

The generator only creates a new folder. It never overwrites files, installs dependencies or registers an Agent automatically. Beta 2 prints an offline install command. For offline use, place the plugin SDK archive from the [same release](https://github.com/ramulus-ai/ramulus/releases) in the parent directory, verify its SHA-256 and follow the printed command.

Review `agent.mjs`. Test the handshake from the computer running your Host with `ramulus-ai executors custom-test --command node --arg "/absolute/path/to/agent.mjs"`. Use the real absolute path. Save it as a Custom ACP Agent with the same command and argument and disable model discovery. Edit the response handler for your workflow. External processes have access to OS resources, so run only trusted code.
