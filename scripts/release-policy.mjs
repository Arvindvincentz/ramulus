import { sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { validateManifest } from "../infra/releases-worker/nightly.mjs";
import {
  RELEASE_POLICY_MAX_BYTES,
  RELEASE_POLICY_PUBLIC_KEY,
  ReleasePolicyConfig,
  verifyReleasePolicy,
} from "../packages/core/src/release-policy.ts";
import { validateChannelsManifest } from "./release-channels.mjs";
import { putKvValue } from "./release-cloudflare.mjs";

const key = "policy-v1.json";

/** Build a reviewable policy from exact published artifacts. Never sign or upload during planning. */
export function planRollout(config, { channel, manifest, percent, revision, webWorker, prefetch = false }) {
  if (!["stable", "beta", "nightly"].includes(channel) || !Number.isInteger(percent) || percent < 0 || percent > 100)
    throw Error("Expected a channel and an integer rollout percentage");
  if (prefetch && channel !== "nightly") throw Error("Background APK staging requires Nightly");
  const rows = [];
  const add = (component, version, pins = {}) => rows.push({ component, channel, version, percent, ...pins });
  let hostPatch;
  const hashes = (assets) => assets.map((asset) => asset.sha256);
  if (channel === "nightly") {
    const { version, sha, assets, standalone, hostedWeb, android, summary } = validateManifest(manifest);
    add("desktop", version, {
      revision: sha,
      sha256: hashes(assets.filter((a) => a.kind === "desktop" && /\.(zip|exe|AppImage)$/.test(a.name))),
    });
    if (standalone && !summary.startsWith("[important] "))
      hostPatch = {
        scope: "all",
        version,
        sha256: hashes(assets.filter((a) => a.kind === "host" && a.name.endsWith(".tgz"))),
      };
    if (hostedWeb) add("web", version, { revision: sha });
    if (android) add("android", version, { sha256: hashes(assets.filter((a) => a.kind === "android")), prefetch });
  } else {
    const entry = validateChannelsManifest(manifest).channels[channel];
    if (!entry) throw Error("Channel missing");
    const { desktop, host, mobile, npm } = entry;
    if (desktop?.updates)
      add("desktop", desktop.version, { revision: desktop.buildSha, sha256: hashes(Object.values(desktop.updates)) });
    if (host && !entry.important)
      hostPatch = { scope: "all", version: host.version, sha256: hashes(Object.values(host.targets)) };
    if (mobile?.android)
      add("android", mobile.android.version, mobile.android.apk ? { sha256: [mobile.android.apk.sha256] } : {});
    if (mobile?.ios) add("ios", mobile.ios.version);
    if (npm?.archives?.["ramulus-ai"]) add("cli", npm.version, { sha256: [npm.archives["ramulus-ai"].sha256] });
    if (webWorker) {
      const build = JSON.parse(/^const build = (\{.*\});$/m.exec(webWorker)?.[1] ?? "null");
      const hosted = build?.release?.hosted;
      if (!build?.remote || !hosted || hosted.version !== build.release.version || build.release.channel === "nightly")
        throw Error("Expected the deployed hosted Web worker");
      add("web", hosted.version, { revision: hosted.revision });
    }
  }
  if (!rows.length && !hostPatch) throw Error("No eligible release assets");
  const rules = config.rules.filter(
    (rule) =>
      !(
        rule.channels?.length === 1 &&
        rule.channels[0] === channel &&
        rule.hostPatch?.scope === "all" &&
        Object.keys(rule).every((k) => ["channels", "hostPatch", "percent"].includes(k))
      ),
  );
  if (hostPatch) rules.push({ channels: [channel], percent, hostPatch });
  const other = (config.rollouts ?? []).filter(
    (item) => item.channel !== channel || !rows.some((row) => row.component === item.component),
  );
  return ReleasePolicyConfig.parse({ ...config, revision, rules, rollouts: [...other, ...rows] });
}

export async function signPolicy(input, privateKey, publicKey = RELEASE_POLICY_PUBLIC_KEY) {
  const payload = JSON.stringify({ ...ReleasePolicyConfig.parse(input), issuedAt: Date.now() });
  const signature = sign("sha256", Buffer.from(payload), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString(
    "base64",
  );
  const envelope = { payload, signature };
  await verifyReleasePolicy(envelope, publicKey);
  if (Buffer.byteLength(JSON.stringify(envelope)) > RELEASE_POLICY_MAX_BYTES)
    throw Error("Policy exceeds client limit");
  return envelope;
}

export async function publishPolicy(
  config,
  { accountId, namespaceId, token, privateKey },
  publicKey = RELEASE_POLICY_PUBLIC_KEY,
) {
  if (!accountId || !namespaceId || !token || !privateKey || !publicKey)
    throw Error("Policy signing and KV configuration required");
  const envelope = await signPolicy(config, privateKey, publicKey);
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/${key}`;
  const response = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (response.ok) {
    const previous = await verifyReleasePolicy(await response.json(), publicKey);
    if (previous.policy.revision >= config.revision) throw Error("Increase the policy revision, including on rollback");
  } else if (response.status !== 404 || config.revision !== 1) {
    throw Error("Cannot establish current policy revision");
  }
  await putKvValue({ accountId, namespaceId, token, key, value: JSON.stringify(envelope) });
}

if (import.meta.main) {
  const config = ReleasePolicyConfig.parse(
    JSON.parse(readFileSync(new URL("../infra/releases-worker/policy-v1.json", import.meta.url), "utf8")),
  );
  if (process.argv[2] === "plan") {
    const { values } = parseArgs({
      args: process.argv.slice(3),
      options: {
        manifest: { type: "string" },
        channel: { type: "string" },
        percent: { type: "string" },
        revision: { type: "string" },
        "web-worker": { type: "string" },
        prefetch: { type: "boolean" },
      },
    });
    if (!values.manifest || !values.percent || !values.revision)
      throw Error(
        "plan --manifest FILE --channel stable|beta|nightly --percent N --revision N [--web-worker FILE] [--prefetch]",
      );
    const result = planRollout(config, {
      manifest: JSON.parse(readFileSync(values.manifest, "utf8")),
      channel: values.channel,
      percent: Number(values.percent),
      revision: Number(values.revision),
      webWorker: values["web-worker"] && readFileSync(values["web-worker"], "utf8"),
      prefetch: values.prefetch,
    });
    console.log(JSON.stringify(result, null, 2));
  } else if (process.argv[2] === "publish") {
    await publishPolicy(config, {
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      namespaceId: process.env.CLOUDFLARE_RELEASES_KV_NAMESPACE_ID,
      token: process.env.CLOUDFLARE_API_TOKEN,
      privateKey: process.env.RELEASE_POLICY_PRIVATE_KEY,
    });
    console.log("Published release policy revision", config.revision);
  } else {
    console.log("Validated release policy revision", config.revision);
  }
}
