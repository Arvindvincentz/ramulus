package dev.ramulus.mobile;

import android.Manifest;
import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/** Request the app-level permission shared by WebView fetch, streaming and WebSocket connections. */
@CapacitorPlugin(
  name = "RamulusLocalNetwork",
  permissions = @Permission(alias = "lan", strings = Manifest.permission.ACCESS_LOCAL_NETWORK)
)
public class RamulusLocalNetworkPlugin extends Plugin {
  @PluginMethod
  public void ensureAccess(PluginCall call) {
    if (Build.VERSION.SDK_INT >= 37) {
      PermissionState state = getPermissionState("lan");
      // Automatic reconnects must never repeat a declined prompt.
      if (state == PermissionState.PROMPT ||
          (state == PermissionState.PROMPT_WITH_RATIONALE && call.getBoolean("interactive", false))) {
        requestPermissionForAlias("lan", call, "accessResult");
        return;
      }
    }
    accessResult(call);
  }

  @PermissionCallback
  private void accessResult(PluginCall call) {
    JSObject result = new JSObject();
    result.put("granted", Build.VERSION.SDK_INT < 37 || getPermissionState("lan") == PermissionState.GRANTED);
    call.resolve(result);
  }
}
