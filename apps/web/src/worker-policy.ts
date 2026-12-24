import { readPolicy } from "@ramulus/client/release-policy";
import { officialWebAppChannel } from "@ramulus/core/official-urls";
import {
  acceptReleasePolicy,
  RELEASE_POLICY_PUBLIC_KEY,
  updateDisposition,
  verifyReleasePolicy,
} from "@ramulus/core/release-policy";

interface WorkerRelease {
  version: string;
  channel?: string;
  revision?: string;
  hosted?: { version: string; revision: string };
}

async function installedVersion(active: ServiceWorker) {
  const channel = new MessageChannel();
  try {
    return await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve(""), 2000);
      channel.port1.onmessage = (event) => {
        clearTimeout(timer);
        resolve(event.data?.release?.version ?? "");
      };
      active.postMessage({ type: "ramulus:update-info" }, [channel.port2]);
    });
  } finally {
    channel.port1.close();
  }
}

// Runs in the installing worker before creating a new shell cache and on explicit activation.
// The browser still controls first visits and ordinary activation when all old tabs close.
export async function authorize(release: WorkerRelease, active: ServiceWorker | null, key = RELEASE_POLICY_PUBLIC_KEY) {
  const channel = officialWebAppChannel(location.hostname);
  if (!channel || !key || !active) return;
  if (
    (channel === "nightly") !== (release.channel === "nightly") ||
    (release.hosted && release.hosted.version !== release.version)
  )
    throw Error("Web channel mismatch");
  const cache = await caches.open("ramulus-web-policy-v1");
  const path = new URL("/__ramulus_update_policy__", location.origin).href;
  const [next, installed] = await Promise.all([
    readPolicy(AbortSignal.timeout(8000)).then((raw) => verifyReleasePolicy(raw, key)),
    installedVersion(active),
  ]);
  const prior = (await (await cache.match(path))?.json()) as { envelope: unknown; bucket: number } | undefined;
  const previous = prior && (await verifyReleasePolicy(prior.envelope, key));
  acceptReleasePolicy(next, previous);
  const bucket = prior?.bucket ?? Math.floor(Math.random() * 100);
  if (!prior || previous?.policy.revision !== next.policy.revision)
    await cache.put(path, Response.json({ bucket, envelope: next.envelope }));
  const decision = updateDisposition(
    next.policy,
    {
      component: "web",
      platform: "web",
      channel,
      version: release.version,
      installed,
      revision: release.hosted?.revision ?? release.revision,
    },
    bucket,
  );
  if (decision === "hold") throw Error("Web update withheld");
}
