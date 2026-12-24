package dev.ramulus.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** User preference only. Native startup owns selection and installation. */
@CapacitorPlugin(name = "RamulusFrontend")
public final class RamulusFrontendPlugin extends Plugin {
  @PluginMethod
  public void status(PluginCall call) {
    JSObject result = new JSObject();
    result.put("enabled", FrontendPatches.preferences(getContext()).getBoolean("enabled", true));
    call.resolve(result);
  }

  @PluginMethod
  public void setEnabled(PluginCall call) {
    Boolean enabled = call.getBoolean("enabled");
    if (enabled == null || !FrontendPatches.preferences(getContext()).edit().putBoolean("enabled", enabled).commit()) {
      call.reject("Could not save frontend preference");
      return;
    }
    status(call);
  }
}
