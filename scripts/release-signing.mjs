import { appendFileSync } from "node:fs";

// Preflight receives presence flags for secrets. Only the signing jobs receive the keys.
export function signingPlan(env) {
  const candidate = env.OPERATION === "candidate";
  const both = env.REQUIRE_SIGNING === "true";
  const mac = candidate || both || env.SIGN_MACOS === "true";
  const certificate = env.WIN_CERT_CONFIGURED === "true";
  const password = env.WIN_PASSWORD_CONFIGURED === "true";
  const fingerprint = env.WIN_SIGNER_SHA256 || "";
  // A partial configuration must never silently downgrade a signed Windows release.
  const win = both || (candidate && (certificate || password || fingerprint !== ""));
  if (mac && env.MAC_CONFIGURED !== "true")
    throw new Error(
      "Configure CSC_LINK, CSC_KEY_PASSWORD, APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD and APPLE_TEAM_ID for Mac signing and notarization.",
    );
  if (win && (!certificate || !password || !/^[a-f0-9]{64}$/i.test(fingerprint)))
    throw new Error(
      "Configure WIN_CSC_LINK, WIN_CSC_KEY_PASSWORD and the 64-digit WIN_SIGNER_SHA256 variable for Windows signing.",
    );
  return { mac, win };
}

export function isPublishable({ publishable, signed, signing }) {
  if (publishable !== true) return false;
  // Earlier releases recorded only the combined result for both platforms.
  if (signing === undefined) return signed === true;
  // With Mac signing mandatory, the combined result must match the Windows result.
  return signing?.mac === true && typeof signing.win === "boolean" && signed === signing.win;
}

if (import.meta.main) {
  appendFileSync(process.env.GITHUB_OUTPUT, `signing=${JSON.stringify(signingPlan(process.env))}\n`);
}
