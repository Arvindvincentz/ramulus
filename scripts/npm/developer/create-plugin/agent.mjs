import { runTextAgent } from "@ramulus-ai/plugin-sdk";
import manifest from "./package.json" with { type: "json" };

if (process.argv.includes("--version")) {
  console.log(manifest.version);
} else {
  await runTextAgent({
    name: manifest.name,
    version: manifest.version,
    // The example counts Unicode code points locally without echoing sensitive input.
    respond({ text, links }) {
      return JSON.stringify({ codePoints: [...text].length, links: links.length });
    },
  });
}
