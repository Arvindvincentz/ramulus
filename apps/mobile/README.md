# @ramulus/mobile

[简体中文](README.zh-CN.md)

Capacitor 9 iOS, iPadOS, and Android shell for Ramulus.

Mounts `@ramulus/workbench-ui` in remote-Host-first mode over `createHostDirectoryStore`, bridging native Capacitor plugins through `WorkbenchPlatform` and modular lifecycle bridges.

The app suspends idle Host streams after 25 seconds in the background. While the system allows background execution, each update to an observed running conversation extends its stream for another two minutes. Returning to the foreground resumes observation from the applied cursor and refreshes active conversations. The SDK owns route discovery. The app only schedules periodic checks for quiet live Hosts after their heartbeat window.

## Architecture & Source Modules

- `src/main.ts`: Entry runtime (`startMobileWorkbench`, `createMobilePlatform`, `createMobileDeviceAdapter`, `installMobileLifecycleHooks`, `createMobileBindingsStorage`, `createMobileRemoteHosts`).
  - **Parallel cold boot, compact bindings & push prefetch**: `src/bootstrap.ts` passes `catalogReady` into `startMobileWorkbench` so saved binding load, `store.start()`, the selected workspace or Companion chat lookup via `preloadSavedConversation`, and push deep-link target prefetch (`agentId`/`companionId`) run in parallel with lazy i18n catalog loading before `<Workbench>` mounts. Host bindings and tokens omit `CachedHostTree` and use the optional `SecureStoragePlugin` when available, falling back to Preferences or localStorage. `HostDirectory` persists compact trees and Snapshot ETags in IndexedDB (`ramulus-tree-v1`).
  - **Honest fallback probing**: `device.scanQrCode` is attached only when `CapacitorBarcodeScanner` or `BarcodeScanner` is present in `Capacitor.Plugins`; `device.pickMedia` is attached only when `Camera` (`@capacitor/camera`) is present. Omitting unavailable methods lets `HostConnections.tsx` fall back cleanly to the browser camera / JS QR decoder and `Composer.tsx` fall back to `<input type="file">`.
  - Scanning and capture request only camera access and continue the original action after a grant. A denial shows app settings guidance. Cancellation closes the picker. The gallery remains independent of camera permission. Only one native picker can run at a time because the plugins retain a single pending callback.
- `src/push.ts`: Native Push Notifications bridge (`installMobilePushBridge`, `extractPushNotificationDeepLink`, `createHostDirectoryPushTargets`). The first automatic permission request waits for a connected Host that accepts push tokens. The bridge captures the APNs/FCM token, registers it with each connected remote Host via `client.registerPushToken?.({ platform, token, deviceLabel })`, and routes notification taps into the deep-link router. Agent, Companion and Plan targets are validated as channel-neutral data and resolved to this installation's scheme; legacy Host `ramulus://` links remain supported for those targets, while external URLs and OAuth/system links keep their channel rules.
- `src/biometrics.ts`: Biometric App Lock (`isBiometricLockEnabled`, `setBiometricLockEnabled`, `probeBiometricCapability`, `verifyBiometricUnlock`, `createBiometricResumeGate`). Persists opt-in state under `ramulus.mobile.biometricLock`, probes `NativeBiometric` / `BiometricAuth` gracefully, and gates foreground resume without ever locking out devices that lack biometric hardware or a native plugin.
- `src/share-intake.ts`: Inbound OS share intake (`parseIncomingShareUrl`, `parseSendIntentResult`, `formatIncomingShareText`, `installMobileShareIntake`). Parses `ramulus://share#...` URLs from the iOS Share Extension and Android `ACTION_SEND` / `ACTION_SEND_MULTIPLE` intents, emits `ramulus:share-intake`, and routes shared text, links, and media into the Workbench draft.
- `src/bootstrap.ts` + `index.html`: First-paint branch emblem and reload recovery shared with `@ramulus/web` via `@ramulus/workbench-ui/vite-boot`.
- `capacitor.config.ts`: Official Capacitor 9 `CapacitorConfig` (`appId: "dev.ramulus.mobile"` for Stable, Nightly build flag changes it to `dev.ramulus.mobile.nightly`; `webDir: "dist"`, `SystemBars`, `Keyboard.resize = "none"`, bounded native splash fallback, and `ios.allowsLinkPreview = false`).
- `android/app/src/main/java/dev/ramulus/mobile/RamulusNativeChromePlugin.java`: First-party Android native plugin owning edge-to-edge `WindowInsets`, frame-synced `WindowInsetsAnimationCompat` IME tracking (`adjustNothing`), system bar + WebView canvas tinting, and `WebView` typography/scrollbar normalization (`setTextZoom(100)`).
- `ios/App/App/RamulusNativeChromePlugin.swift`: First-party iOS/iPadOS native plugin (`RamulusBridgeViewController` + `RamulusNativeChrome`) owning `WKWebView.scrollView` offset lock, `UIKeyboardWillChangeFrameNotification` overlap tracking with real OS duration & UIKit spring curve (`easing`), live safe-area updates, `UIAccessibility.isReduceTransparencyEnabled` accessibility bridging (`getAccessibilityPreferences` / `accessibilityChanged` for iOS 15–17.3 WKWebView), and native window/status-bar chrome tinting.

## Native Capacitor 9 Plugin Matrix

Binary exports stream through the Filesystem bridge in 192 KiB blocks. Dismissing the share sheet removes the temporary file. On startup, resume or export completion, the shell checks its export cache at most once per hour. It reclaims files older than 24 hours and trims older exports toward 128 MiB, protecting ongoing shares and giving recent recipients at least an hour to read their files. The OS also manages its cache directory.

Each export has a private temporary directory so the share sheet shows the original filename and concurrent exports with the same name stay separate. Workspace downloads can supply a readable stream when the device cannot reach a signed URL. The Filesystem bridge consumes it in the same 192 KiB blocks as direct downloads. An interrupted read removes the partial export before the share sheet opens.

Runtime bridges probe `Capacitor.Plugins` safely so web previews and Vitest runs work without native binaries. Native iOS/Android builds use Capacitor `9.2.0` with:

| Capability                          | Capacitor Plugin Package                                                   | Native Plugin Key                                  |
| ----------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------- |
| Lifecycle, back button & URLs       | `@capacitor/app`                                                           | `App`                                              |
| External links                      | `@capacitor/browser`                                                       | `Browser`                                          |
| Camera & photo picker               | `@capacitor/camera`                                                        | `Camera`                                           |
| Clipboard read & write              | `@capacitor/clipboard`                                                     | `Clipboard`                                        |
| File export & storage               | `@capacitor/filesystem` + `@capacitor/share`                               | `Filesystem`, `Share`                              |
| Haptic feedback                     | `@capacitor/haptics`                                                       | `Haptics`                                          |
| Keyboard animations                 | `@capacitor/keyboard` + first-party `RamulusNativeChrome` (iOS & Android)  | `Keyboard` / `RamulusNativeChrome`                 |
| Local alerts                        | `@capacitor/local-notifications`                                           | `LocalNotifications`                               |
| Reachability                        | `@capacitor/network`                                                       | `Network`                                          |
| Preferences storage                 | `@capacitor/preferences`                                                   | `Preferences`                                      |
| APNs / FCM background push          | `@capacitor/push-notifications`                                            | `PushNotifications`                                |
| Orientation lock                    | `@capacitor/screen-orientation`                                            | `ScreenOrientation`                                |
| Outbound OS share sheet             | `@capacitor/share`                                                         | `Share`                                            |
| Splash screen                       | `@capacitor/splash-screen`                                                 | `SplashScreen`                                     |
| System & status bars / edge-to-edge | Capacitor 9 `SystemBars` + `@capacitor/status-bar` + `RamulusNativeChrome` | `RamulusNativeChrome` / `SystemBars` / `StatusBar` |
| Native QR scanning                  | `@capacitor/barcode-scanner` (or `@capacitor-mlkit/barcode-scanning`)      | `CapacitorBarcodeScanner` / `BarcodeScanner`       |
| Optional: Keychain / Keystore       | Optional community plugin (probed synchronously if registered)             | `SecureStoragePlugin`                              |
| Optional: Biometric App Lock        | Optional community plugin (probed synchronously if registered)             | `NativeBiometric` / `BiometricAuth`                |
| Optional: Android `ACTION_SEND`     | Optional community plugin (probed synchronously if registered)             | `SendIntent`                                       |

## Local Development & Capacitor Sync

iOS and iPadOS require version 16 or later. Run `pnpm --filter @ramulus/mobile cap:sync` before opening Xcode so Swift Package Manager can resolve the installed Capacitor sources. Android builds use JDK 21, Gradle 9.8.2 and SDK 37. The minimum Android API level remains 26.

```sh
# 1. Run unit tests and typecheck
pnpm --filter @ramulus/mobile test
pnpm --filter @ramulus/mobile typecheck

# 2. Build the web bundle into apps/mobile/dist/
pnpm --filter @ramulus/mobile build

# 3. Sync dist/ and native plugins into ios/ and android/
pnpm --filter @ramulus/mobile cap:sync

# 4. Build an Android Debug/Release APK reproducibly
pnpm --filter @ramulus/mobile build:android -- --out-dir <output-dir>

# 5. Open native IDE projects
pnpm --filter @ramulus/mobile cap:ios
pnpm --filter @ramulus/mobile cap:android

# 6. Project-native simulator/emulator T3 acceptance (ONLY when touching native bridges/chrome/IME/deep links)
pnpm accept:mobile doctor --json
pnpm accept:mobile boot --platform android --json
pnpm accept:mobile connect --platform android --accept-name <task> --root <accept-root> --open --json
```

The iOS system launch screen, Capacitor storyboard and Android launch drawable center the same branch as the HTML entry (48 pt on iOS, 48 dp on Android). iOS releases the native cover after the document paints. Android releases its pre-draw gate when the entry loads. The HTML surface fades on the first Workbench commit. Reduced motion keeps the mark still and skips the fade.

Native & PWA icons and splash assets are deterministically generated via `pnpm --filter @ramulus/mobile generate:icons` (`scripts/generate-icons.ts`).

## Native Projects (`ios/` & `android/`)

- **iOS (`ios/App/`)**:
  - `App/Info.plist`: Declares `ramulus://` (`CFBundleURLTypes`), `NSAppTransportSecurity` (`NSAllowsLocalNetworking`) and `NSLocalNetworkUsageDescription` for direct private-network HTTP Host connections, Camera, Photos, Microphone, Speech Recognition, Face ID usage strings, and `remote-notification` background mode.
  - `App/*.lproj/InfoPlist.strings` supplies permission descriptions for Camera, Face ID, Local Network, Microphone, Photo Library and Speech Recognition in all ten supported locales.
  - `App/App.entitlements`: Declares `aps-environment`, App Group `group.dev.ramulus.mobile` (shared with `ShareExtension`), and Associated Domains (`applinks:ramulus.app`).
  - `App/AppDelegate.swift`: Bridges custom URL schemes, Universal Links, and APNs registration callbacks into Capacitor.
  - `App/RamulusNativeChromePlugin.swift` + `App/SceneDelegate.swift`: First-party `RamulusBridgeViewController` + `RamulusNativeChrome` bridge for UIKit-synchronized keyboard animation curves, WKWebView scroll-offset lock, safe-area updates, and system chrome tinting.
  - `ShareExtension/Info.plist` + `ShareExtension/ShareViewController.swift`: Accepts text, URLs, images, and files from the iOS Share Sheet and forwards them to the host app via `ramulus://share#...`.
- **Android (`android/`)**:
  - `app/src/main/AndroidManifest.xml`: Declares `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_LOCAL_NETWORK`, `CAMERA`, `RECORD_AUDIO`, `MODIFY_AUDIO_SETTINGS`, `POST_NOTIFICATIONS`, `USE_BIOMETRIC`, `android:windowSoftInputMode="adjustNothing"`, channel-specific `ramulus://` / `ramulus-nightly://` deep links, official App Links (`https://ramulus.app/{pair,invite}` in `app/src/official/AndroidManifest.xml` only), and `ACTION_SEND` / `ACTION_SEND_MULTIPLE` share intake.
  - `RamulusLocalNetworkPlugin` requests local network access on first use of a LAN route on Android 17 (API 37) and later. After a denial, allow access in Android’s app permissions for Ramulus and retry. With Relay off, check that both devices are on the same trusted LAN and that the invited Host address is reachable. Generate a fresh invitation if the address changes. Plain HTTP leaves traffic unencrypted. Pairing still verifies the Host identity.
  - `app/src/main/res/values/styles.xml` & `values-night/styles.xml`: Match the default Light (`#FFFFFF`) and Dark (`#18191E`) palette surfaces for splash and window background.
  - `app/src/main/res/values-*/strings.xml` & `app/src/main/res/xml/locales_config.xml`: Referenced by `android:localeConfig="@xml/locales_config"` in `AndroidManifest.xml` to declare native per-app 10-locale support (`en`, `zh-CN`, `zh-TW`, `ja`, `ko`, `es`, `fr`, `de`, `pt-BR`, `ru`), paired with localized iOS `.lproj/InfoPlist.strings`, Android notification channels, biometric prompts, and share-intake drafts in the shell.
  - `app/build.gradle`: Configures `applicationId "dev.ramulus.mobile"`, `minSdk 26`, `targetSdk 37`, R8 minification & resource shrinking for release builds (plus optional `-PsplitAbi=true`), conditional `google-services.json` FCM activation, and environment-driven release signing with automatic unsigned fallback. The Nightly flavor uses `dev.ramulus.mobile.nightly`, `Ramulus Nightly`, and `ramulus-nightly://`; Stable keeps `dev.ramulus.mobile` and `ramulus://`. The Android bridge exposes push notifications only when the Firebase app resource is present for the build variant.

## Mobile update checks

Direct Android APKs built with `-PramulusDirectApk=true` and Android Nightly can receive [signed frontend fixes](../../docs/en/engineering/releases.md#direct-frontend-patches) on unmetered networks. The installed shell must contain the matching public key. The native loader verifies the files in private storage, uses the same Capacitor origin and keeps the original APK assets for recovery. Under Settings → About & updates, turn off Automatic interface fixes to return to the original interface at the next cold launch. This is independent of full APK downloads. Build Play bundles separately without the direct flag. Play installations and iOS do not use the loader.

Builds with a policy key check the [signed rollout](../../docs/en/engineering/releases.md#roll-out-a-fix-across-clients) for the actual iOS or Android release before offering it and before handoff. Only direct Android Nightly builds support automatic APK staging on unmetered, non-roaming networks. Enable it in the signed rule with `prefetch`. Under Settings → About & updates, select Notify me to disable it. A check initiated by the user never starts a download. A background transfer never opens the installer. A skipped, cancelled or previously prefetched version does not start another background transfer.

The native app checks for updates after launch, on resume or reconnect with a five-minute cooldown, and every six hours while visible and online. If an automatic Nightly manifest request fails in transit or returns 502, 503 or 504, the app checks once more after one minute if still visible and online. A longer or unsupported server delay suppresses that retry. **Settings → About** also offers a manual check and retry. Stable and Beta compare the platform’s own version in `channels.json`. Android Nightly checks the signed Android entry in `nightly/manifest.json` using the global build sequence.

**Later** hides the reminder for this session. **Skip this version** silences this release on this device across restarts. Both leave the update available in Settings. A new version has its own reminder.

Android tries a published Google Play link first. For a direct APK, the `RamulusApkUpdate` bridge sends the matching official asset to Android Download Manager on request. Android 10 and later save it in the public Downloads folder. Android 8 and 9 use the system-managed destination. The notice shows progress and lets you cancel a stalled transfer and retry. On return, Ramulus checks the saved download ID, file size and SHA-256 before opening the file. A fresh check can recover the same download without launching another app.

Nightly opens the Android installer in the foreground after a successful download. Android may ask you to allow installs from this source. You confirm the installation. Only Nightly declares the installation permission. If the installer cannot open, Ramulus opens Downloads and displays the file name in the notice. Other Android builds open Downloads for direct APKs. iOS prefers the App Store for Stable and TestFlight for Beta. The [official downloads page](https://ramulus.dev/download/#mobile) for the installed channel remains available if a check or download fails.

## AI sharing and store review

Only the native iOS app requests AI sharing permission. When registering a device with more than read access, choose **Pair & allow** to let all Hosts paired on this device send task content to their configured third-party AI services, or **Pair only** to keep sharing off. The choice covers current and future connections, survives restarts and model changes, and can be changed under **Settings → My Hosts**. Existing or Cloud-only connections start with sharing off until you opt in. With sharing off, this device blocks new AI tasks and retries without prompting. Reading, stopping work and disabling schedules remain available. This does not recall uploaded files, or stop running or previously scheduled tasks. Host grants and native Agent permissions remain independent.

Record the following checks for each release and deployment before submission.

Check the privacy link in **Settings → About** while signed out and compare it with the account sign-in and settings links. The public site defaults to [ramulus.dev](https://ramulus.dev/privacy/) with a localized path. The account UI may use the Cloud deployment's privacy URL. Verify the production pairing domain separately. Both native projects still reference `ramulus.app` for associated links.

1. The app and share extension each bundle `PrivacyInfo.xcprivacy`. The app declares `CA92.1` for [Preferences](https://capacitorjs.com/docs/apis/preferences). Both targets declare `C617.1` for [file timestamps](https://capacitorjs.com/docs/apis/filesystem), including shared directory cleanup by the extension. Review the Xcode archive privacy report and all SDKs. The project leaves `ITSAppUsesNonExemptEncryption` unset. Complete [Apple export compliance](https://developer.apple.com/help/app-store-connect/manage-app-information/overview-of-export-compliance/) for the actual encryption and sales regions.
2. Reconcile store disclosures and the public privacy policy with actual collection, sharing, purposes, retention, deletion and identity linkage. Check accounts, payments, diagnostic logs, messages, files, camera and photos, recordings and Host or system transcription, identifiers and push. Device tokens, labels and preferences can be registered with each connected Host. Verify what APNs, FCM, the push gateway and [AI providers](https://developer.apple.com/app-store/review/guidelines/#privacy) receive. Test declined and revoked permissions.
3. With a test account, verify the in-app account settings privacy link and [account deletion](https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion), including the `DELETE` confirmation, backend erasure, session invalidation and retention exceptions. Verify the public deletion URL supplied to [Google Play](https://support.google.com/googleplay/android-developer/answer/13327111) accepts requests without the app installed.
4. The build generates `dist/legal/`. Run `node scripts/verify-package.mjs <package-path>` here to check notices in .app, APK or AAB packages and the iOS manifests. Review native licenses and redistribution terms using the pinned SwiftPM versions and the Android workflow artifact `android-release-dependencies.txt` (Gradle `:app:dependencies --configuration releaseRuntimeClasspath`). Even without FCM setup, the plugins depend on ML Kit barcode scanning and Firebase Messaging. Check [ML Kit terms](https://developers.google.com/ml-kit/terms), [ML Kit data disclosures](https://developers.google.com/ml-kit/android-data-disclosure) and [Firebase disclosures](https://firebase.google.com/docs/android/play-data-disclosure) for the enabled features and SDK versions.

## Signing, APNs / FCM & Release CI

Release builds are automated in [`.github/workflows/release-mobile.yml`](../../.github/workflows/release-mobile.yml) via `workflow_dispatch` on `main` or `release/*`, passing the unified `version` string aligned with `vX.Y.Z`.

Tag pushes build artifacts only. Default builds use an unsigned Android release APK and the iOS Simulator. Request signing on `main` with `require_signing`. Review the signed APK and AAB or the iOS archive before distribution. The iOS archive uses the workflow run number for both targets. Check the marketing version and build number against the intended store release.

Android Nightly is built by [`.github/workflows/nightly-android.yml`](../../.github/workflows/nightly-android.yml) for a pinned commit and global `X.Y.Z-nightly.N` version. It produces one universal APK named `Ramulus-Nightly-<version>-android.apk` and records its SHA-256 in `SHA256SUMS`. The distinct application ID and URL scheme allow it to run beside Stable. The global Nightly sequence becomes Android `versionCode`, allowing later builds to upgrade the same installation.

Signed Nightly builds use the protected `nightly-signing` environment and its persistent Android keystore. Set the GitHub Environment variable `ANDROID_NIGHTLY_CERT_SHA256` to the lowercase SHA-256 fingerprint of the signing certificate. The workflow checks each signed APK against this pinned fingerprint and includes the fingerprint with the artifact, preventing an accidental key change from breaking upgrades. Unsigned rehearsals cannot upgrade signed installs.

Only a manual dispatch with `upload_testflight` and platform `ios` or `all` exports and uploads an IPA. That request requires iOS signing, a verified export and App Store Connect credentials. Store signing inputs in `release-signing` and upload credentials only in `mobile-store`. After human approval, a separate job verifies the IPA SHA-256 before upload. Verify processing separately.

- **Android signing & FCM**:
  - `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`
  - `ANDROID_GOOGLE_SERVICES_JSON_BASE64` (optional Firebase `google-services.json` for FCM)
- **iOS signing and TestFlight**
  - `APPLE_TEAM_ID`, `APPLE_CERTIFICATE_BASE64` (Apple Distribution P12) and `APPLE_CERTIFICATE_PASSWORD` for a protected certificate
  - `APPLE_PROVISIONING_PROFILE_BASE64` for `dev.ramulus.mobile` and `APPLE_SHARE_EXTENSION_PROVISIONING_PROFILE_BASE64` for `dev.ramulus.mobile.ShareExtension`. Use matching App Store profiles.
  - Upload only — `APP_STORE_CONNECT_API_KEY` (base64 P8), `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID`

Configure APNs delivery credentials separately at the push gateway. The release workflow does not need the gateway's private key.

## Scripts & Dependencies

- Scripts: `dev`, `build`, `preview`, `cap:sync`, `cap:ios`, `cap:android`, `build:android`, `generate:icons`, `typecheck`, `test`
- Workspace dependencies: `@ramulus/core`, `@ramulus/client`, `@ramulus/workbench-ui`, `@ramulus/i18n`

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
