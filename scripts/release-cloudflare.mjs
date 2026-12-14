import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { validateChannelsManifest } from "./release-channels.mjs";

async function putKvValue({ accountId, namespaceId, token, key, value }) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/${encodeURIComponent(key)}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: value,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`Cloudflare KV PUT ${key} failed with HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}

async function triggerDeployHook(hookUrl) {
  const res = await fetch(hookUrl, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`Site deploy hook failed with HTTP ${res.status}`);
  }
}

async function main() {
  const dir = resolve(process.argv[2] || ".");
  const channelsPath = join(dir, "channels.json");
  const channelsText = readFileSync(channelsPath, "utf8");
  const manifest = validateChannelsManifest(JSON.parse(channelsText));

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || "";
  const namespaceId = process.env.CLOUDFLARE_RELEASES_KV_NAMESPACE_ID?.trim() || "";
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim() || "";
  const hookUrl = process.env.SITE_DEPLOY_HOOK_URL?.trim() || "";
  const summaryLines = [];

  if (accountId && namespaceId && token) {
    const entries = [["channels.json", `${JSON.stringify(manifest, null, 2)}\n`]];
    for (const channel of ["stable", "beta"]) {
      if (manifest.channels[channel]) {
        entries.push([
          `${channel}.json`,
          `${JSON.stringify({ schema: 1, updatedAt: manifest.updatedAt, channel, ...manifest.channels[channel] }, null, 2)}\n`,
        ]);
      }
    }
    for (const [key, value] of entries) {
      await putKvValue({ accountId, namespaceId, token, key, value });
      summaryLines.push(`- Updated Cloudflare KV \`${key}\` for \`releases.ramulus.dev\``);
    }
  } else {
    summaryLines.push(
      "- Skipped Cloudflare KV sync (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_RELEASES_KV_NAMESPACE_ID`, or `CLOUDFLARE_API_TOKEN` not configured yet; `channels.json` is attached to the GitHub Release)",
    );
  }

  if (hookUrl) {
    await triggerDeployHook(hookUrl);
    summaryLines.push("- Triggered `ramulus.dev` Cloudflare Pages deploy hook");
  } else {
    summaryLines.push("- Skipped `ramulus.dev` deploy hook (`SITE_DEPLOY_HOOK_URL` not configured)");
  }

  console.log(summaryLines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `\n### Cloudflare Distribution Sync\n\n${summaryLines.join("\n")}\n`,
    );
  }
}

if (import.meta.main) await main();
