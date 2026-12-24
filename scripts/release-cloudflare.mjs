import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { validateChannelsManifest } from "./release-channels.mjs";
import { compareReleaseTags, releaseVersion } from "./release-version.mjs";

// Immutable attachments contain snapshots of *both* channels at draft time.
// Only the tag being distributed can advance its own components.
export function mergePublication(current, snapshot, tag) {
  const channel = releaseVersion(tag).includes("-beta.") ? "beta" : "stable";
  const incoming = validateChannelsManifest(snapshot).channels[channel];
  if (incoming?.tag !== tag) throw new Error("Release tag does not match the attached channel");
  const merged = structuredClone(validateChannelsManifest(current));
  const previous = merged.channels[channel];
  if (previous && compareReleaseTags(tag, previous.tag) < 0)
    throw new Error(`Refusing to replace ${previous.tag} with ${tag}`);
  const next = structuredClone(incoming);
  function retain(old, candidate) {
    if (!old) return candidate;
    if (!candidate || compareReleaseTags(`v${old.version}`, `v${candidate.version}`) > 0) return old;
    if (old.version === candidate.version && candidate.version !== incoming.version) return old;
    return candidate;
  }
  for (const name of ["desktop", "host", "npm"]) {
    const component = retain(previous?.[name], next[name]);
    if (component) next[name] = component;
  }
  for (const platform of ["android", "ios"]) {
    const item = retain(previous?.mobile?.[platform], next.mobile?.[platform]);
    if (item) {
      next.mobile ??= {};
      next.mobile[platform] = item;
    }
  }
  merged.channels[channel] = next;
  if (Date.parse(snapshot.updatedAt) > Date.parse(merged.updatedAt)) merged.updatedAt = snapshot.updatedAt;
  return validateChannelsManifest(merged);
}

async function readCurrent(accountId, namespaceId, token) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/channels.json`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Cannot read current channel index (HTTP ${res.status}). Refusing blind replacement.`);
  return validateChannelsManifest(await res.json());
}

export async function putKvValue({
  accountId,
  namespaceId,
  token,
  key,
  value,
  contentType = "application/json; charset=utf-8",
}) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/${encodeURIComponent(key)}`;
  const res = await fetch(url, {
    method: "PUT",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": contentType,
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
  const snapshot = validateChannelsManifest(JSON.parse(channelsText));

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || "";
  const namespaceId = process.env.CLOUDFLARE_RELEASES_KV_NAMESPACE_ID?.trim() || "";
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim() || "";
  const hookUrl = process.env.SITE_DEPLOY_HOOK_URL?.trim() || "";
  const summaryLines = [];

  if ((accountId || namespaceId || token) && !(accountId && namespaceId && token))
    throw new Error("Incomplete Cloudflare KV configuration");
  if (accountId && namespaceId && token) {
    const current = await readCurrent(accountId, namespaceId, token);
    const manifest = mergePublication(current, snapshot, process.env.RELEASE_TAG);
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
