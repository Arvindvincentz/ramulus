import { randomInt } from "node:crypto";
import { join } from "node:path";
import { RAMULUS_URLS } from "@ramulus/core/official-urls";
import {
  acceptReleasePolicy,
  type CheckRollout,
  RELEASE_POLICY_MAX_BYTES,
  RELEASE_POLICY_PUBLIC_KEY,
  updateDisposition,
  verifyReleasePolicy,
} from "@ramulus/core/release-policy";
import { fetchJsonBounded } from "./maintenance-feed.ts";
import { readJson, writeJson } from "./private-state.ts";

/** Desktop and the packaged npm launcher each own a private, installation-local cache. */
export function nodeRollout(directory: string, key = RELEASE_POLICY_PUBLIC_KEY): CheckRollout | undefined {
  if (!key) return undefined;
  const file = join(directory, "update-policy-v1.json");
  return async (candidate) => {
    const remote = await fetchJsonBounded(RAMULUS_URLS.releasePolicy, 8_000, RELEASE_POLICY_MAX_BYTES);
    const verified = await verifyReleasePolicy(remote, key);
    const prior = readJson<{ bucket: number; envelope: unknown }>(file);
    const previous = prior && (await verifyReleasePolicy(prior.envelope, key));
    acceptReleasePolicy(verified, previous ?? undefined);
    const bucket = prior?.bucket ?? randomInt(100);
    if (verified.policy.revision !== previous?.policy.revision)
      writeJson(file, { bucket, envelope: verified.envelope });
    return updateDisposition(verified.policy, candidate, bucket);
  };
}
