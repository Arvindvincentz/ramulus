import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { generateAndroidNightlyResources } from "../scripts/generate-icons.ts";

const mobileDir = process.cwd();
const readMobileFile = (path: string) => readFileSync(resolve(mobileDir, path), "utf8");

const gradle = readMobileFile("android/app/build.gradle");
const manifest = readMobileFile("android/app/src/main/AndroidManifest.xml");
const builder = readMobileFile("scripts/build-android.ts");
const workflow = readFileSync(resolve(mobileDir, "../../.github/workflows/nightly-android.yml"), "utf8");

describe("Android Nightly packaging contract", () => {
  it("limits the package installer permission to the sideloaded Nightly flavor", () => {
    const permission = "android.permission.REQUEST_INSTALL_PACKAGES";
    expect(readMobileFile("android/app/src/nightly/AndroidManifest.xml")).toContain(permission);
    expect(manifest).not.toContain(permission);
    expect(readMobileFile("android/app/src/official/AndroidManifest.xml")).not.toContain(permission);
  });

  it("keeps the Android package, custom scheme, app label and version sequence distinct", () => {
    expect(gradle).toContain("def nightlyBuild = envOrProp('RAMULUS_DISTRIBUTION') == 'nightly'");
    expect(gradle).toContain("applicationId 'dev.ramulus.mobile.nightly'");
    expect(gradle).toContain("versionCode nightlyVersionCode.toInteger()");
    expect(manifest).not.toContain('android:host="ramulus.app"');
    expect(readMobileFile("android/app/src/official/AndroidManifest.xml")).toContain('android:host="ramulus.app"');
    expect(gradle).toContain("customUrlScheme: 'ramulus-nightly'");
    expect(gradle).toContain("res.srcDirs += ['../../assets/android/nightly-res']");
    expect(manifest).toContain(`android:label="\${appLabel}"`);
    expect(manifest).toContain(`android:scheme="\${customUrlScheme}"`);
  });

  it("builds and uploads only the Nightly APK under the agreed artifact contract", () => {
    expect(builder).toContain('"assembleNightlyRelease"');
    expect(builder).toContain("`" + `Ramulus-Nightly-\${releaseVersion}-android.apk` + "`");
    expect(workflow).toContain("name: ramulus-android-nightly");
    expect(workflow).toContain(`Ramulus-Nightly-\${{ inputs.version }}-android.apk`);
    expect(workflow).toContain(`environment: \${{ inputs.signed && 'nightly-signing' || 'unsigned-build' }}`);
    expect(workflow).toContain('CALLER_REF !== "refs/heads/main"');
    expect(workflow).toContain("git merge-base --is-ancestor");
    expect(workflow).toContain("const versionCode = Number(versionMatch[1]);");
    expect(workflow).toContain(`ANDROID_VERSION_CODE: \${{ needs.validate.outputs.version_code }}`);
    expect(workflow).toContain("manifest version-code");
    expect(workflow).toContain("manifest version-name");
    expect(workflow).toContain("sha256sum --check SHA256SUMS");
    expect(workflow).toContain("ANDROID_NIGHTLY_CERT_SHA256");
    expect(workflow).toContain("verify --print-certs");
  });

  it("checks in every generated Nightly adaptive icon resource", () => {
    const generated = generateAndroidNightlyResources();
    const expectedPaths = [
      "drawable/ic_launcher_background.xml",
      "drawable/ic_launcher_foreground.xml",
      "drawable/ic_launcher_monochrome.xml",
      "values/ic_launcher_colors.xml",
    ];

    expect(Object.keys(generated).sort()).toEqual(expectedPaths.sort());
    for (const [path, content] of Object.entries(generated)) {
      expect(readMobileFile(`assets/android/nightly-res/${path}`)).toBe(content);
    }

    for (const iconName of ["ic_launcher.xml", "ic_launcher_round.xml"]) {
      const adaptiveIcon = readMobileFile(`assets/android/res/mipmap-anydpi-v26/${iconName}`);
      expect(adaptiveIcon).toContain("@drawable/ic_launcher_background");
      expect(adaptiveIcon).toContain("@drawable/ic_launcher_foreground");
      expect(adaptiveIcon).toContain("@drawable/ic_launcher_monochrome");
    }
    expect(gradle).toContain("res.srcDirs += ['../../assets/android/nightly-res']");
  });

  it("uses the Nightly crescent icon overlay while leaving the shared launch mark alone", () => {
    const foreground = readMobileFile("assets/android/nightly-res/drawable/ic_launcher_foreground.xml");
    const background = readMobileFile("assets/android/nightly-res/drawable/ic_launcher_background.xml");
    const monochrome = readMobileFile("assets/android/nightly-res/drawable/ic_launcher_monochrome.xml");

    expect(foreground).toContain("#FFFFF9D7");
    expect(foreground).toContain("#FFFFDA93");
    expect(background).toContain("#FF191740");
    const paths = (xml: string) => [...xml.matchAll(/android:pathData="([^"]+)"/g)].map((m) => m[1] ?? "");
    const artwork = paths(foreground);
    expect(artwork).toHaveLength(2);
    expect(paths(monochrome)).toEqual(artwork);
    // The cubic curves stay inside the convex hull of their control points.
    for (const xml of [foreground, monochrome]) expect(xml).not.toContain("<group");
    for (const path of artwork) {
      const points = [...path.matchAll(/([\d.]+) ([\d.]+)/g)];
      expect(points.length).toBeGreaterThan(5);
      for (const [, x, y] of points) expect(Math.hypot(Number(x) - 54, Number(y) - 54)).toBeLessThan(33);
    }
    expect(gradle).toContain("nightly-res");
  });
});
