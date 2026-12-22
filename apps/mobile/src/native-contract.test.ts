import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { DEFAULT_THEME_PALETTE, PALETTE_CHROME_COLORS } from "@ramulus/workbench-ui";
import { describe, expect, it } from "vitest";
import capacitorConfig from "../capacitor.config.ts";

const mobileRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(mobileRoot, "../..");
const androidRoot = resolve(mobileRoot, "android/app/src/main");

describe("@ramulus/mobile native contract & anti-drift invariants", () => {
  const pkg = JSON.parse(readFileSync(resolve(mobileRoot, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    capacitor?: unknown;
  };
  const mainTs = readFileSync(resolve(mobileRoot, "src/main.ts"), "utf8");
  const pushTs = readFileSync(resolve(mobileRoot, "src/push.ts"), "utf8");
  const manifestXml = readFileSync(resolve(androidRoot, "AndroidManifest.xml"), "utf8");
  const lightStylesXml = readFileSync(resolve(androidRoot, "res/values/styles.xml"), "utf8");
  const darkStylesPath = resolve(androidRoot, "res/values-night/styles.xml");
  const mainActivityJava = readFileSync(resolve(androidRoot, "java/dev/ramulus/mobile/MainActivity.java"), "utf8");
  const chromePluginPath = resolve(androidRoot, "java/dev/ramulus/mobile/RamulusNativeChromePlugin.java");
  const proguardRules = readFileSync(resolve(mobileRoot, "android/app/proguard-rules.pro"), "utf8");

  it("keeps iOS pairing records readable by the Capacitor CLI's native-run dependency", () => {
    const mobile = createRequire(import.meta.url);
    const cli = createRequire(mobile.resolve("@capacitor/cli/package.json"));
    const nativeRun = createRequire(cli.resolve("native-run/package.json"));
    const plist = nativeRun("plist");
    const record = Buffer.from(plist.build({ HostID: "test-device" }));
    const { PairRecordData } = plist.parse(plist.build({ PairRecordData: record }));

    // native-run calls toString() for XML and feeds binary data to bplist-parser.
    expect(Buffer.isBuffer(PairRecordData)).toBe(true);
    expect(plist.parse(PairRecordData.toString())).toEqual({ HostID: "test-device" });
  });

  it("declares all real Capacitor 9 dependencies in package.json with zero phantom plugins or doomed dynamic imports", () => {
    expect(pkg.capacitor).toBeUndefined();

    const requiredDeps = [
      "@capacitor/android",
      "@capacitor/app",
      "@capacitor/barcode-scanner",
      "@capacitor/browser",
      "@capacitor/camera",
      "@capacitor/clipboard",
      "@capacitor/core",
      "@capacitor/filesystem",
      "@capacitor/haptics",
      "@capacitor/keyboard",
      "@capacitor/local-notifications",
      "@capacitor/network",
      "@capacitor/preferences",
      "@capacitor/push-notifications",
      "@capacitor/screen-orientation",
      "@capacitor/share",
      "@capacitor/splash-screen",
      "@capacitor/status-bar",
    ];
    for (const dep of requiredDeps) {
      expect(pkg.dependencies[dep], `Missing Capacitor dependency ${dep}`).toBeTruthy();
    }
    expect(pkg.devDependencies["@capacitor/cli"]).toBeTruthy();

    // Never attempt doomed dynamic imports of optional/uninstalled community plugins at runtime.
    const combinedSrc = `${mainTs}\n${pushTs}`;
    expect(combinedSrc).not.toContain("import(/* @vite-ignore */");
    expect(combinedSrc).not.toContain("capacitor-plugin-safe-area");
    expect(combinedSrc).not.toContain("capacitor-secure-storage-plugin");
  });

  it("keeps the native platforms aligned with the installed Capacitor runtime", () => {
    const version = (name: string) =>
      JSON.parse(readFileSync(resolve(mobileRoot, "node_modules/@capacitor", name, "package.json"), "utf8")).version;
    const core = version("core");
    for (const name of ["android", "ios"]) expect(version(name)).toBe(core);
    expect(version("cli").split(".")[0]).toBe(core.split(".")[0]);
    const swift = readFileSync(resolve(mobileRoot, "ios/App/CapApp-SPM/Package.swift"), "utf8");
    expect(swift).toContain('path: "symlinks/capacitor-ios"');
    expect(swift).not.toContain("capacitor-swift-pm");
  });

  it("shares the exact Vite boot script SSOT across apps/web and apps/mobile (zero duplicated inline boot HTML)", () => {
    const mobileHtml = readFileSync(resolve(mobileRoot, "index.html"), "utf8");
    const webHtml = readFileSync(resolve(repoRoot, "apps/web/index.html"), "utf8");
    const mobileVite = readFileSync(resolve(mobileRoot, "vite.config.ts"), "utf8");
    const webVite = readFileSync(resolve(repoRoot, "apps/web/vite.config.ts"), "utf8");

    expect(mobileHtml).toContain("<!-- RAMULUS_WORKBENCH_BOOT -->");
    expect(webHtml).toContain("<!-- RAMULUS_WORKBENCH_BOOT -->");
    // No inline duplicated theme maps inside either index.html
    expect(mobileHtml).not.toContain("#fcfcf9");
    expect(webHtml).not.toContain("#fcfcf9");
    expect(mobileVite).toContain("ramulusWorkbenchBootPlugin");
    expect(webVite).toContain("ramulusWorkbenchBootPlugin");
  });

  it("declares app-container timestamps in both targets and app-only preferences in the main target", () => {
    const ios = resolve(mobileRoot, "ios/App");
    for (const target of ["App", "ShareExtension"]) {
      const manifest = readFileSync(resolve(ios, target, "PrivacyInfo.xcprivacy"), "utf8");
      expect(manifest).toContain("NSPrivacyAccessedAPICategoryFileTimestamp");
      expect(manifest).toContain("C617.1");
      expect(manifest.includes("NSPrivacyAccessedAPICategoryUserDefaults")).toBe(target === "App");
      expect(manifest.includes("CA92.1")).toBe(target === "App");
      expect(readFileSync(resolve(ios, target, "Info.plist"), "utf8")).not.toContain("ITSAppUsesNonExemptEncryption");
    }
    const project = readFileSync(resolve(ios, "App.xcodeproj/project.pbxproj"), "utf8");
    expect(project.match(/PrivacyInfo\.xcprivacy in Resources \*\//g)).toHaveLength(4);
  });

  it("ships a localized explanation for every declared iOS permission", () => {
    const ios = resolve(mobileRoot, "ios/App/App");
    const plist = readFileSync(resolve(ios, "Info.plist"), "utf8");
    const keys = Array.from(plist.matchAll(/<key>(NS\w+UsageDescription)<\/key>/g), (match) => match[1]).sort();
    expect(keys.length).toBeGreaterThan(0);
    for (const locale of ["en", "zh-Hans", "zh-Hant", "de", "es", "fr", "ja", "ko", "pt-BR", "ru"]) {
      const strings = readFileSync(resolve(ios, `${locale}.lproj/InfoPlist.strings`), "utf8");
      const localized = Array.from(strings.matchAll(/"(NS\w+UsageDescription)"\s*=\s*"[^"]+"/g), (match) => match[1]);
      expect(localized.sort(), locale).toEqual(keys);
    }
  });

  it("limits IPA export and TestFlight credentials to an explicit manual upload request", () => {
    const workflow = readFileSync(resolve(repoRoot, ".github/workflows/release-mobile.yml"), "utf8");
    const steps = workflow.split(/^[ \t]+- name: /m);
    const gated = steps.filter((step) => /-exportArchive|--upload-app|secrets\.APP_STORE_CONNECT_API_KEY/.test(step));
    expect(gated).toHaveLength(2);
    for (const step of gated) {
      expect(step).toMatch(
        /if: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.upload_testflight == true \}\}/,
      );
      expect(step).not.toContain("exit 0");
    }
    expect(gated[0]).toContain("-exportArchive");
    expect(gated[1]).toContain("--upload-app");
  });

  it("enforces official Capacitor 9 config invariants for SystemBars, Keyboard, SplashScreen, and iOS UX", () => {
    // Omit static backgroundColor so native Light/Dark window & LaunchCanvas styles take effect on cold boot
    // without flashing white in Dark OS before RamulusNativeChrome paints the active palette.
    expect(capacitorConfig.backgroundColor).toBeUndefined();
    expect(capacitorConfig.ios?.contentInset).toBe("never");
    expect(capacitorConfig.ios?.allowsLinkPreview).toBe(false);
    // Dead Capacitor 7 android option must never reappear.
    expect("adjustMarginsForEdgeToEdge" in (capacitorConfig.android ?? {})).toBe(false);

    expect(capacitorConfig.plugins?.SystemBars?.insetsHandling).toBe("disable");
    expect(capacitorConfig.plugins?.SystemBars?.initialViewportFitValueHint).toBe("cover");
    expect(capacitorConfig.plugins?.Keyboard?.resize).toBe("none");
    expect(capacitorConfig.plugins?.Keyboard?.resizeOnFullScreen).toBe(false);
    // Avoid per-keyboardWillShow `evaluateJavaScript(getComputedStyle(document.body))` stall on iOS;
    // with `resize: "none"` the WebView fills the full window so the UIWindow backdrop is never exposed.
    expect(capacitorConfig.plugins?.Keyboard?.autoBackdropColor).toBe("off");
    expect(capacitorConfig.plugins?.SplashScreen?.launchAutoHide).toBe(true);
    expect(capacitorConfig.plugins?.SplashScreen?.launchShowDuration).toBeGreaterThan(0);
  });

  it("registers Android 17 LAN permission in every build without changing the secure WebView origin", () => {
    const plugin = readFileSync(resolve(androidRoot, "java/dev/ramulus/mobile/RamulusLocalNetworkPlugin.java"), "utf8");
    expect(manifestXml).toContain('android:name="android.permission.ACCESS_LOCAL_NETWORK"');
    expect(mainActivityJava).toContain("registerPlugin(RamulusLocalNetworkPlugin.class)");
    expect(proguardRules).toContain("dev.ramulus.mobile.RamulusLocalNetworkPlugin");
    expect(plugin).toContain("Manifest.permission.ACCESS_LOCAL_NETWORK");
    expect(plugin).toContain("Build.VERSION.SDK_INT >= 37");
    expect(plugin).toContain('requestPermissionForAlias("lan", call, "accessResult")');
    expect(plugin).toContain("@PermissionCallback");
    expect(capacitorConfig.server?.androidScheme).toBe("https");
    expect(capacitorConfig.android?.allowMixedContent).toBe(true);
    expect(capacitorConfig.plugins?.CapacitorHttp?.enabled).not.toBe(true);
  });

  it("enforces Android Manifest permissions, adjustNothing IME mode, and Light/Dark splash & windowBackground SSOT", () => {
    // Capacitor BridgeWebChromeClient requires BOTH RECORD_AUDIO and MODIFY_AUDIO_SETTINGS for WebView mic capture.
    expect(manifestXml).toContain("android.permission.RECORD_AUDIO");
    expect(manifestXml).toContain("android.permission.MODIFY_AUDIO_SETTINGS");
    expect(manifestXml).toContain('android:windowSoftInputMode="adjustNothing"');

    expect(existsSync(darkStylesPath), "Missing Android dark-mode values-night/styles.xml").toBe(true);
    const darkStylesXml = readFileSync(darkStylesPath, "utf8");

    const lightHex = PALETTE_CHROME_COLORS[DEFAULT_THEME_PALETTE].light.surface.toUpperCase();
    const darkHex = PALETTE_CHROME_COLORS[DEFAULT_THEME_PALETTE].dark.surface.toUpperCase();

    expect(lightStylesXml.toUpperCase()).toContain(`NAME="ANDROID:WINDOWBACKGROUND">${lightHex}<`);
    expect(lightStylesXml.toUpperCase()).toContain(`NAME="WINDOWSPLASHSCREENBACKGROUND">${lightHex}<`);
    expect(lightStylesXml).toContain('<item name="android:windowLightStatusBar">true</item>');
    expect(darkStylesXml.toUpperCase()).toContain(`NAME="ANDROID:WINDOWBACKGROUND">${darkHex}<`);
    expect(darkStylesXml.toUpperCase()).toContain(`NAME="WINDOWSPLASHSCREENBACKGROUND">${darkHex}<`);
    expect(darkStylesXml).toContain('<item name="android:windowLightStatusBar">false</item>');

    const lightV29StylesPath = resolve(androidRoot, "res/values-v29/styles.xml");
    const darkV29StylesPath = resolve(androidRoot, "res/values-night-v29/styles.xml");
    expect(existsSync(lightV29StylesPath), "Missing Android values-v29/styles.xml").toBe(true);
    expect(existsSync(darkV29StylesPath), "Missing Android values-night-v29/styles.xml").toBe(true);
    const lightV29Xml = readFileSync(lightV29StylesPath, "utf8");
    const darkV29Xml = readFileSync(darkV29StylesPath, "utf8");
    expect(lightV29Xml).toContain('<item name="android:windowLightNavigationBar">true</item>');
    expect(lightV29Xml).toContain('<item name="android:enforceStatusBarContrast">false</item>');
    expect(lightV29Xml).toContain('<item name="android:enforceNavigationBarContrast">false</item>');
    expect(darkV29Xml).toContain('<item name="android:windowLightNavigationBar">false</item>');
    expect(darkV29Xml).toContain('<item name="android:enforceStatusBarContrast">false</item>');
    expect(darkV29Xml).toContain('<item name="android:enforceNavigationBarContrast">false</item>');
  });

  it("wires first-party RamulusNativeChromePlugin properly in MainActivity, Java plugin, and ProGuard rules", () => {
    expect(existsSync(chromePluginPath), "Missing RamulusNativeChromePlugin.java").toBe(true);
    const chromePluginJava = readFileSync(chromePluginPath, "utf8");

    // RamulusNativeChromePlugin must be registered AFTER bridgeBuilder.setPlugins(...) so non-FCM builds keep it.
    const setPluginsIdx = mainActivityJava.indexOf("bridgeBuilder.setPlugins(");
    const registerIdx = mainActivityJava.indexOf("registerPlugin(RamulusNativeChromePlugin.class)");
    const superLoadIdx = mainActivityJava.indexOf("super.load()");
    expect(setPluginsIdx).toBeGreaterThan(0);
    expect(registerIdx).toBeGreaterThan(setPluginsIdx);
    expect(registerIdx).toBeLessThan(superLoadIdx);
    expect(mainActivityJava).toContain("RamulusNativeChromePlugin.configureWebView");

    expect(chromePluginJava).toContain("setTextZoom(100)");
    expect(chromePluginJava).toContain("setVerticalScrollBarEnabled(false)");
    expect(chromePluginJava).toContain("setHorizontalScrollBarEnabled(false)");
    expect(chromePluginJava).toContain("View.OVER_SCROLL_NEVER");
    expect(chromePluginJava).toContain("WindowCompat.setDecorFitsSystemWindows(window, false)");
    expect(chromePluginJava).toContain("WindowInsetsAnimationCompat.Callback");
    expect(chromePluginJava).toContain("DISPATCH_MODE_STOP");
    expect(chromePluginJava).toContain("TABLET_SMALLEST_WIDTH_DP = 600");
    expect(chromePluginJava).toContain("smallestScreenWidthDp >= TABLET_SMALLEST_WIDTH_DP");
    expect(chromePluginJava).toContain("authoritative onProgress path");
    expect(chromePluginJava).toContain("pendingApplyImeSeq");
    expect(chromePluginJava).toContain("ANDROID_SHOW_EASING");
    expect(chromePluginJava).toContain("ANDROID_HIDE_EASING");
    expect(chromePluginJava).toContain("__ramulusImeFrame");
    expect(chromePluginJava).toContain("public void setAppearance(PluginCall call)");
    expect(chromePluginJava).toContain("public void setSystemChrome(PluginCall call)");
    expect(chromePluginJava).toContain("protected void handleOnResume()");
    expect(chromePluginJava).toContain("protected void handleOnConfigurationChanged(Configuration newConfig)");
    expect(chromePluginJava).toContain("isSystemDarkMode(newConfig)");
    expect(chromePluginJava).toContain("getDecorView().post(this::applyCurrentSystemChrome)");
    expect(chromePluginJava).toContain("public void getSafeAreaInsets(PluginCall call)");
    expect(chromePluginJava).toContain("RoundedCorner.POSITION_TOP_LEFT");
    expect(chromePluginJava).toContain("RoundedCorner.POSITION_BOTTOM_RIGHT");
    expect(chromePluginJava).toContain("--screen-corner-tl");

    expect(proguardRules).toContain("dev.ramulus.mobile.RamulusNativeChromePlugin");

    // Verify first-party iOS RamulusNativeChromePlugin & RamulusBridgeViewController wiring
    const iosAppRoot = resolve(mobileRoot, "ios/App/App");
    const iosChromePluginPath = resolve(iosAppRoot, "RamulusNativeChromePlugin.swift");
    expect(existsSync(iosChromePluginPath), "Missing iOS RamulusNativeChromePlugin.swift").toBe(true);
    const iosChromeSwift = readFileSync(iosChromePluginPath, "utf8");
    const sceneDelegateSwift = readFileSync(resolve(iosAppRoot, "SceneDelegate.swift"), "utf8");
    const mainStoryboard = readFileSync(resolve(iosAppRoot, "Base.lproj/Main.storyboard"), "utf8");
    const pbxproj = readFileSync(resolve(mobileRoot, "ios/App/App.xcodeproj/project.pbxproj"), "utf8");

    expect(iosChromeSwift).toContain('public let jsName = "RamulusNativeChrome"');
    expect(iosChromeSwift).toContain("@objc func setAppearance(_ call: CAPPluginCall)");
    expect(iosChromeSwift).toContain("overrideUserInterfaceStyle");
    expect(iosChromeSwift).toContain("setNeedsStatusBarAppearanceUpdate()");
    expect(iosChromeSwift).toContain("UIApplication.didBecomeActiveNotification");
    expect(iosChromeSwift).toContain("override public func viewDidAppear(_ animated: Bool)");
    expect(iosChromeSwift).toContain("override public func traitCollectionDidChange(");
    expect(iosChromeSwift).toContain("func handleSystemAppearanceChanged()");
    expect(iosChromeSwift).toContain("UIResponder.keyboardWillChangeFrameNotification");
    expect(iosChromeSwift).toContain("UIResponder.keyboardAnimationCurveUserInfoKey");
    expect(iosChromeSwift).toContain("UIResponder.keyboardAnimationDurationUserInfoKey");
    expect(iosChromeSwift).toContain("__ramulusImeFrame");
    expect(iosChromeSwift).toContain("contentInsetAdjustmentBehavior = .never");
    expect(iosChromeSwift).toContain("getAccessibilityPreferences");
    expect(iosChromeSwift).toContain("UIAccessibility.isReduceTransparencyEnabled");
    expect(iosChromeSwift).toContain("reduceTransparencyStatusDidChangeNotification");
    expect(sceneDelegateSwift).toContain("RamulusBridgeViewController()");
    expect(sceneDelegateSwift).toContain('UIColor(named: "LaunchCanvas")');
    expect(mainStoryboard).toContain('customClass="RamulusBridgeViewController"');
    expect(pbxproj).toContain("RamulusNativeChromePlugin.swift in Sources");

    const launchCanvas = JSON.parse(
      readFileSync(resolve(iosAppRoot, "Assets.xcassets/LaunchCanvas.colorset/Contents.json"), "utf8"),
    ) as { colors: Array<{ appearances?: Array<{ value: string }>; color: { components: Record<string, string> } }> };
    const darkCanvas = launchCanvas.colors.find((c) => c.appearances?.some((a) => a.value === "dark"));
    const darkRgb = darkCanvas
      ? `#${darkCanvas.color.components.red?.replace(/^0x/i, "")}${darkCanvas.color.components.green?.replace(/^0x/i, "")}${darkCanvas.color.components.blue?.replace(/^0x/i, "")}`.toUpperCase()
      : "";
    expect(darkRgb).toBe(PALETTE_CHROME_COLORS[DEFAULT_THEME_PALETTE].dark.surface.toUpperCase());
  });
});
