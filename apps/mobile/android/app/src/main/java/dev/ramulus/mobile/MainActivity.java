package dev.ramulus.mobile;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginLoadException;
import com.getcapacitor.PluginManager;
import java.util.List;

public class MainActivity extends BridgeActivity {
  private static final String PUSH_PLUGIN = "com.capacitorjs.plugins.pushnotifications.PushNotificationsPlugin";

  @Override
  protected void load() {
    // google-services adds this resource only when Firebase is configured for the variant.
    int firebaseAppId = getResources().getIdentifier("google_app_id", "string", getPackageName());
    if (firebaseAppId == 0) {
      try {
        List<Class<? extends Plugin>> plugins = new PluginManager(getAssets()).loadPluginClasses();
        plugins.removeIf(plugin -> PUSH_PLUGIN.equals(plugin.getName()));
        bridgeBuilder.setPlugins(plugins);
      } catch (PluginLoadException error) {
        // BridgeActivity could not load the registry either. Keep Capacitor's built-in plugins.
        Logger.error("Could not load the Android plugin registry.", error);
      }
    }
    // Register after setPlugins() so RamulusNativeChrome is never overwritten when FCM is absent.
    registerPlugin(RamulusNativeChromePlugin.class);
    registerPlugin(RamulusLocalNetworkPlugin.class);
    registerPlugin(RamulusApkUpdatePlugin.class);
    FrontendPatches frontend = FrontendPatches.forInstallation(this);
    if (frontend != null) {
      registerPlugin(RamulusFrontendPlugin.class);
      frontend.prepare(bridgeBuilder);
    }
    super.load();

    if (bridge != null && bridge.getWebView() != null) {
      RamulusNativeChromePlugin.configureWebView(bridge.getWebView());
      if (frontend != null) frontend.watch(this, bridge);
    }
  }
}
