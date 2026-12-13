import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { verifyDmgSignature } from "./verify-release-signatures.mjs";

// Finder takes the window size from the first image. electron-builder combines
// the PNG pair into a single multi-resolution TIFF before writing the volume.
export function artifactBuildStarted({ file }) {
  if (!file.endsWith(".dmg")) return;
  const output = resolve(import.meta.dirname, "../dist/.dmg");
  const artwork = resolve(import.meta.dirname, "../build/dmg-background.svg");
  mkdirSync(output, { recursive: true });
  const retina = resolve(output, "background@2x.png");
  execFileSync("/usr/bin/sips", ["-s", "format", "png", artwork, "--out", retina]);
  execFileSync("/usr/bin/sips", ["-Z", "568", retina, "--out", resolve(output, "background.png")]);
}

export async function artifactBuildCompleted({ file, packager }, verify = verifyDmgSignature) {
  if (!file.endsWith(".dmg") || !packager.config.dmg?.sign) return;
  // The builder can skip signing when it cannot find an identity. Never submit
  // an unsigned image or one signed by a different team to Apple's service.
  verify(file, process.env.APPLE_TEAM_ID);
  await packager.helper.notarizeIfProvided(file);
}
