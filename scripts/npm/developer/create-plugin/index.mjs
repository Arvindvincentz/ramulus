import { constants, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const [name] = args;
const env = process.env;
const zh = /^zh/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale);
const usage = zh
  ? "用法：create-ramulus-plugin <新目录名>（2 至 48 个小写字母、数字或连字符，以字母开头）"
  : "Usage: create-ramulus-plugin <new-folder> (2 to 48 lowercase letters, digits or hyphens, starting with a letter)";

if (args.length === 1 && ["-h", "--help"].includes(name)) {
  console.log(usage);
} else if (
  args.length !== 1 ||
  !/^[a-z][a-z0-9-]{1,47}$/.test(name) ||
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|node_modules)$/.test(name)
) {
  console.error(usage);
  process.exitCode = 1;
} else {
  const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  const manifest = {
    name,
    version: "0.1.0",
    type: "module",
    private: true,
    dependencies: { "@ramulus-ai/plugin-sdk": version },
  };
  try {
    // Reject existing directories including symlinks and never run npm on behalf of the user.
    mkdirSync(name);
    copyFileSync(new URL("./agent.mjs", import.meta.url), join(name, "agent.mjs"), constants.COPYFILE_EXCL);
    writeFileSync(join(name, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    console.log(
      zh
        ? "已创建本地 ACP 项目。请先将校验过的同版插件 SDK 压缩包放在当前目录，离线安装后在 Host 所在电脑测试握手。"
        : "Created a local ACP project. Place the verified matching plugin SDK archive in this directory, install offline and test the handshake on the Host machine.",
    );
    console.log(
      `cd ${name}\nnpm install --ignore-scripts --offline ../ramulus-ai-plugin-sdk-${version}.tgz\nramulus-ai executors custom-test --command node --arg "$PWD/agent.mjs"`,
    );
  } catch (error) {
    console.error(
      error.code === "EEXIST"
        ? zh
          ? "目标目录已存在。请选择新目录。"
          : "Destination exists. Choose a new directory."
        : zh
          ? "无法写入项目。请检查目录和写入权限。"
          : "Could not write the project. Check directory permissions.",
    );
    process.exitCode = 1;
  }
}
