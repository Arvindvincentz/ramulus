# Keep Capacitor bridge and Ramulus Android entry point + first-party plugins intact when R8/ProGuard is enabled.
-keep class dev.ramulus.mobile.MainActivity { *; }
-keep class dev.ramulus.mobile.RamulusNativeChromePlugin { *; }
-keep class dev.ramulus.mobile.RamulusLocalNetworkPlugin { *; }
-keep class dev.ramulus.mobile.RamulusApkUpdatePlugin { *; }
-keep class dev.ramulus.mobile.RamulusFrontendPlugin { *; }
-keep class com.getcapacitor.** { *; }
-keep class com.capacitorjs.** { *; }
