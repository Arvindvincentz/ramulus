package dev.ramulus.mobile;

import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import androidx.lifecycle.Lifecycle;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Only handles this distribution's official update. No caller-supplied paths, download IDs or intents. */
@CapacitorPlugin(name = "RamulusApkUpdate")
public class RamulusApkUpdatePlugin extends Plugin {
  private static final String APK = "application/vnd.android.package-archive";
  private static final String RELEASES = "https://releases.ramulus.dev/";
  private final ExecutorService worker = Executors.newSingleThreadExecutor();
  private volatile int cancellation;

  @Override
  protected void handleOnDestroy() {
    cancellation++;
    worker.shutdownNow();
  }

  @PluginMethod
  public void start(PluginCall call) {
    run(call, Action.START);
  }

  @PluginMethod
  public void status(PluginCall call) {
    run(call, Action.STATUS);
  }

  @PluginMethod
  public void cancel(PluginCall call) {
    cancellation++;
    run(call, Action.CANCEL);
  }

  @PluginMethod
  public void showDownloads(PluginCall call) {
    getActivity().runOnUiThread(() -> {
      if (launch(new Intent(DownloadManager.ACTION_VIEW_DOWNLOADS))) call.resolve();
      else call.reject("Downloads unavailable");
    });
  }

  private enum Action { START, STATUS, CANCEL }

  private void run(PluginCall call, Action action) {
    // Serialize enqueue, inspection and cancellation without blocking Capacitor's bridge thread.
    int ticket = cancellation;
    worker.execute(() -> {
      try {
        update(call, action, ticket);
      } catch (Exception error) {
        call.reject("Android download unavailable", error);
      }
    });
  }

  private void update(PluginCall call, Action action, int ticket) throws IOException, NoSuchAlgorithmException {
    String version = call.getString("version", "");
    String sha = call.getString("sha256", "");
    long size = call.getData().optLong("size", 0);
    boolean nightly = getContext().getPackageName().startsWith("dev.ramulus.mobile.nightly");
    String base = "[0-9]+\\.[0-9]+\\.[0-9]+";
    if (version.length() > 64 || !version.matches(base + (nightly ? "-nightly\\.[1-9][0-9]*" : "(-beta\\.[0-9]+)?"))
        || !sha.matches("[0-9a-f]{64}") || size <= 0) {
      call.reject("Invalid update");
      return;
    }

    String name = (nightly ? "Ramulus-Nightly-" : "Ramulus-") + version + "-android.apk";
    String url = nightly ? RELEASES + "nightly/builds/" + version + "/" + name
        : (call.getBoolean("github", false) ? "https://github.com/ramulus-ai/ramulus/releases/download/" : RELEASES)
            + "v" + version + "/" + name;
    DownloadManager manager = getContext().getSystemService(DownloadManager.class);
    SharedPreferences prefs = getContext().getSharedPreferences("apk-update", Context.MODE_PRIVATE);
    String key = version + ":" + sha;
    long id = prefs.getLong(key, -1);
    JSObject result = new JSObject();
    if (id != -1) {
      try (Cursor row = manager.query(new DownloadManager.Query().setFilterById(id))) {
        if (row != null && row.moveToFirst()) {
          int status = row.getInt(row.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
          if (status == DownloadManager.STATUS_SUCCESSFUL) {
            if (action == Action.CANCEL) {
              // Completion can race a tap on Cancel. Keep the completed file and suppress the handoff.
              call.resolve();
              return;
            }
            Uri uri = manager.getUriForDownloadedFile(id);
            if (uri != null && matches(uri, size, sha)) {
              result.put("phase", "ready");
              result.put("name", row.getString(row.getColumnIndexOrThrow(DownloadManager.COLUMN_TITLE)));
              if (call.getBoolean("open", false)) {
                open(call, result, uri, nightly, ticket);
              } else {
                call.resolve(result);
              }
              return;
            }
            manager.remove(id);
            prefs.edit().remove(key).apply();
            result.put("phase", "invalid");
            call.resolve(result);
            return;
          }
          if (status != DownloadManager.STATUS_FAILED && action != Action.CANCEL) {
            result.put("phase", "downloading");
            result.put("waiting", status == DownloadManager.STATUS_PAUSED);
            result.put("bytes", row.getLong(row.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR)));
            call.resolve(result);
            return;
          }
          manager.remove(id);
        }
      }
      prefs.edit().remove(key).apply();
    }

    if (action == Action.START) {
      DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url))
          .setMimeType(APK)
          .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
      if (call.getBoolean("background", false)) {
        if (!nightly) {
          call.reject("Background staging requires Nightly");
          return;
        }
        request.setAllowedOverMetered(false).setAllowedOverRoaming(false);
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        // Never overwrite a previous download, including a copy saved by the browser.
        File downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
        String file = new File(downloads, name).exists()
            ? name.replace(".apk", "-" + System.currentTimeMillis() + ".apk") : name;
        request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, file).setTitle(file);
      } else {
        // Android 8–9 manage the destination without granting broad storage access.
        request.setTitle(name);
      }
      long next = manager.enqueue(request);
      prefs.edit().clear().putLong(key, next).apply();
      result.put("phase", "downloading");
      result.put("bytes", 0);
    } else {
      result.put("phase", id == -1 ? "idle" : "failed");
    }
    call.resolve(result);
  }

  private boolean matches(Uri uri, long size, String sha) throws IOException, NoSuchAlgorithmException {
    MessageDigest digest = MessageDigest.getInstance("SHA-256");
    long total = 0;
    try (InputStream input = getContext().getContentResolver().openInputStream(uri)) {
      if (input == null) return false;
      byte[] buffer = new byte[65536];
      int read;
      while ((read = input.read(buffer)) != -1) {
        total += read;
        if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
        if (total > size) return false;
        digest.update(buffer, 0, read);
      }
    } catch (FileNotFoundException deleted) {
      return false;
    }
    if (total != size) return false;
    byte[] bytes = digest.digest();
    for (int i = 0; i < bytes.length; i++) {
      if ((bytes[i] & 0xff) != Integer.parseInt(sha.substring(i * 2, i * 2 + 2), 16)) return false;
    }
    return true;
  }

  private void open(PluginCall call, JSObject result, Uri uri, boolean nightly, int ticket) {
    getActivity().runOnUiThread(() -> {
      if (ticket == cancellation && getActivity().getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED)) {
        Intent install = new Intent(Intent.ACTION_VIEW).setDataAndType(uri, APK)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        if (!nightly || !launch(install)) launch(new Intent(DownloadManager.ACTION_VIEW_DOWNLOADS));
      }
      call.resolve(result);
    });
  }

  private boolean launch(Intent intent) {
    try {
      getActivity().startActivity(intent);
      return true;
    } catch (RuntimeException unavailable) {
      return false;
    }
  }
}
