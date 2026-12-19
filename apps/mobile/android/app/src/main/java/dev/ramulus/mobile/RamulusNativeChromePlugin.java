package dev.ramulus.mobile;

import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.view.RoundedCorner;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.annotation.NonNull;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsAnimationCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.WebViewListener;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.lang.ref.WeakReference;
import java.util.List;
import java.util.Locale;

/**
 * First-party Android native chrome, safe-area WindowInsets, WebView typography normalization,
 * and frame-synced IME animation bridge for @ramulus/mobile.
 *
 * Single-owner guarantees:
 * 1. Keeps decorView padding permanently at 0 so soft-keyboard transitions never resize 100dvh.
 * 2. Streams real WindowInsetsAnimationCompat IME frames to JS (`imeChanged`) with durationMs=0 on API 30+,
 *    so the Workbench can follow the system keyboard without resizing the WebView.
 * 3. Synchronizes top status bar + bottom navigation bar icon polarity and decorView/WebView canvas color
 *    together so Material default windowBackground (#FAFAFA/#303030) never bleeds through.
 * 4. Pins WebView textZoom to 100% and disables redundant native scrollbars & overscroll glow.
 */
@CapacitorPlugin(name = "RamulusNativeChrome")
public class RamulusNativeChromePlugin extends Plugin {

  private int safeTop = 0;
  private int safeRight = 0;
  private int safeBottom = 0;
  private int safeLeft = 0;
  private int cornerTopLeft = 0;
  private int cornerTopRight = 0;
  private int cornerBottomRight = 0;
  private int cornerBottomLeft = 0;
  private boolean hasSafeInsets = false;
  private boolean hasNativeCorners = false;

  // Match AOSP WindowInsetsControllerImpl SYNC_IME_INTERPOLATOR (smooth ease-in + long deceleration tail)
  // and dynamically upgrade to an emphasized curve when an OEM interpolator launches faster at t=0.15.
  private static final String ANDROID_SHOW_EASING = "cubic-bezier(0.2, 0, 0, 1)";
  private static final String ANDROID_SHOW_FAST_EASING = "cubic-bezier(0.16, 0.64, 0.18, 1)";
  private static final String ANDROID_HIDE_EASING = "cubic-bezier(0.2, 0, 0, 1)";
  private static final int ANDROID_SHOW_FALLBACK_MS = 260;
  private static final int ANDROID_HIDE_FALLBACK_MS = 220;
  private static final int TABLET_SMALLEST_WIDTH_DP = 600;

  private WindowInsetsAnimationCompat activeImeAnimation;
  private boolean activeImeStreaming = false;
  private double lastImeDp = -1.0;
  private boolean lastImeVisible = false;
  private int pendingApplyImeSeq = 0;

  private boolean listenersInstalled = false;
  private WebViewListener webViewListener;

  private String lastAppearanceMode = "system";
  private String lastResolvedAppearance = null;
  private String lastStatusBarHex = null;
  private String lastNavBarHex = null;
  private boolean lastOverlay = true;
  private Boolean lastHidden = null;
  private boolean hasAppliedChrome = false;

  @Override
  public void load() {
    super.load();
    getBridge().executeOnMainThread(() -> {
      Window window = getActivity().getWindow();
      configureEdgeToEdge(window);
      configureWebView(getBridge().getWebView());
      installWindowInsetsOwnership();
      // Re-assert after Capacitor's built-in SystemBars/StatusBar plugins finish startup main-thread work.
      if (window != null) {
        window.getDecorView().post(this::applyCurrentSystemChrome);
      }
    });
  }

  @Override
  protected void handleOnStart() {
    super.handleOnStart();
    if (webViewListener == null) {
      webViewListener = new WebViewListener() {
        @Override
        public void onPageCommitVisible(WebView view, String url) {
          super.onPageCommitVisible(view, url);
          configureWebView(view);
          if (hasAppliedChrome) {
            applyCurrentSystemChrome();
          }
          injectSafeAreaCssVars(
            safeTop,
            safeRight,
            safeBottom,
            safeLeft,
            cornerTopLeft,
            cornerTopRight,
            cornerBottomRight,
            cornerBottomLeft,
            hasNativeCorners
          );
          View decorView = getActivity().getWindow().getDecorView();
          ViewCompat.requestApplyInsets(decorView);
        }
      };
      getBridge().addWebViewListener(webViewListener);
    }
    getBridge().executeOnMainThread(() -> {
      configureWebView(getBridge().getWebView());
      installWindowInsetsOwnership();
      if (hasAppliedChrome) {
        applyCurrentSystemChrome();
      }
      ViewCompat.requestApplyInsets(getActivity().getWindow().getDecorView());
    });
  }

  @Override
  protected void handleOnResume() {
    super.handleOnResume();
    if (hasAppliedChrome) {
      scheduleChromeReassert();
    }
  }

  @Override
  protected void handleOnConfigurationChanged(Configuration newConfig) {
    super.handleOnConfigurationChanged(newConfig);
    if ("system".equalsIgnoreCase(lastAppearanceMode)) {
      lastResolvedAppearance = isSystemDarkMode(newConfig) ? "dark" : "light";
    }
    // Capacitor's SystemBars and StatusBarPlugin reset bar polarity and decorView windowBackground
    // inside their own handleOnConfigurationChanged hooks (unordered HashMap iteration). Re-assert
    // immediately AND post to the next UI queue turn so RamulusNativeChrome strictly wins last.
    scheduleChromeReassert();
  }

  @Override
  protected void handleOnDestroy() {
    super.handleOnDestroy();
    if (webViewListener != null && getBridge() != null) {
      getBridge().removeWebViewListener(webViewListener);
      webViewListener = null;
    }
  }

  @PluginMethod
  public void getSafeAreaInsets(PluginCall call) {
    getBridge().executeOnMainThread(() -> {
      View decorView = getActivity().getWindow().getDecorView();
      WindowInsetsCompat root = ViewCompat.getRootWindowInsets(decorView);
      if (root != null) {
        Insets bars = root.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
        safeTop = toCssDp(bars.top);
        safeRight = toCssDp(bars.right);
        safeBottom = toCssDp(bars.bottom);
        safeLeft = toCssDp(bars.left);
        int[] corners = readRoundedCorners(root);
        if (corners != null) {
          cornerTopLeft = corners[0];
          cornerTopRight = corners[1];
          cornerBottomRight = corners[2];
          cornerBottomLeft = corners[3];
          hasNativeCorners = true;
        }
        hasSafeInsets = true;
      }
      call.resolve(
        buildInsetsPayload(
          safeTop,
          safeRight,
          safeBottom,
          safeLeft,
          cornerTopLeft,
          cornerTopRight,
          cornerBottomRight,
          cornerBottomLeft,
          hasNativeCorners
        )
      );
    });
  }

  @PluginMethod
  public void setAppearance(PluginCall call) {
    final String rawMode = call.getString("appearance", "system");
    final String bgHex = call.getString("bgColor", null);
    final String mode =
      "dark".equalsIgnoreCase(rawMode) ? "dark" : "light".equalsIgnoreCase(rawMode) ? "light" : "system";

    getBridge().executeOnMainThread(() -> {
      lastAppearanceMode = mode;
      String resolved = "system".equals(mode) ? (isSystemDarkMode(null) ? "dark" : "light") : mode;
      lastResolvedAppearance = resolved;
      if (bgHex != null && parseHexColor(bgHex) != null) {
        lastStatusBarHex = bgHex;
      }
      hasAppliedChrome = true;
      applyCurrentSystemChrome();
      JSObject result = new JSObject();
      result.put("resolved", resolved);
      call.resolve(result);
    });
  }

  @PluginMethod
  public void setSystemChrome(PluginCall call) {
    final String rawAppearance = call.getString("appearance", "light");
    final String resolved = "dark".equalsIgnoreCase(rawAppearance) ? "dark" : "light";
    final String statusBarHex = call.getString("statusBarColor", null);
    final String navBarHex = call.getString("navigationBarColor", null);
    final boolean overlay = Boolean.TRUE.equals(call.getBoolean("overlay", true));
    final Boolean hidden = call.getBoolean("hidden", null);

    getBridge().executeOnMainThread(() -> {
      lastResolvedAppearance = resolved;
      if (statusBarHex != null) {
        lastStatusBarHex = statusBarHex;
      }
      if (navBarHex != null) {
        lastNavBarHex = navBarHex;
      }
      lastOverlay = overlay;
      if (hidden != null) {
        lastHidden = hidden;
      } else if (Boolean.TRUE.equals(lastHidden)) {
        lastHidden = false;
      }
      hasAppliedChrome = true;
      applyCurrentSystemChrome();
      call.resolve();
    });
  }

  private boolean isSystemDarkMode(Configuration config) {
    if (getActivity() == null) return false;
    Configuration effective = config != null ? config : getActivity().getResources().getConfiguration();
    return (effective.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
  }

  private void scheduleChromeReassert() {
    if (getBridge() == null) return;
    getBridge().executeOnMainThread(() -> {
      applyCurrentSystemChrome();
      if (getActivity() != null && getActivity().getWindow() != null) {
        getActivity().getWindow().getDecorView().post(this::applyCurrentSystemChrome);
      }
    });
  }

  private void applyCurrentSystemChrome() {
    if (getActivity() == null || getActivity().isFinishing()) return;
    Window window = getActivity().getWindow();
    if (window == null) return;
    View decorView = window.getDecorView();
    WebView webView = getBridge() != null ? getBridge().getWebView() : null;

    WindowCompat.setDecorFitsSystemWindows(window, false);

    String effectiveAppearance =
      lastResolvedAppearance != null
        ? lastResolvedAppearance
        : ("dark".equalsIgnoreCase(lastAppearanceMode)
            ? "dark"
            : "light".equalsIgnoreCase(lastAppearanceMode)
              ? "light"
              : (isSystemDarkMode(null) ? "dark" : "light"));
    boolean isLight = !"dark".equalsIgnoreCase(effectiveAppearance);
    WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
    controller.setAppearanceLightStatusBars(isLight);
    controller.setAppearanceLightNavigationBars(isLight);
    controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);

    if (lastHidden != null) {
      if (lastHidden) {
        controller.hide(WindowInsetsCompat.Type.statusBars());
      } else {
        controller.show(WindowInsetsCompat.Type.statusBars());
      }
      ViewCompat.requestApplyInsets(decorView);
    }

    if (hasAppliedChrome) {
      Integer canvasColor = parseHexColor(lastStatusBarHex != null ? lastStatusBarHex : lastNavBarHex);
      if (canvasColor != null) {
        decorView.setBackgroundColor(canvasColor);
        if (webView != null) {
          webView.setBackgroundColor(canvasColor);
        }
      }
    }

    applySystemBarTransparency(window, lastOverlay, lastStatusBarHex, lastNavBarHex);
  }

  private static WeakReference<WebView> configuredWebViewRef = new WeakReference<>(null);

  static void configureWebView(WebView webView) {
    if (webView == null) return;
    if (configuredWebViewRef.get() == webView) return;
    configuredWebViewRef = new WeakReference<>(webView);
    WebSettings settings = webView.getSettings();
    if (settings.getTextZoom() != 100) {
      settings.setTextZoom(100);
    }
    webView.setVerticalScrollBarEnabled(false);
    webView.setHorizontalScrollBarEnabled(false);
    webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, true);
    }
  }

  private void configureEdgeToEdge(Window window) {
    WindowCompat.setDecorFitsSystemWindows(window, false);
    applySystemBarTransparency(window, true, null, null);
  }

  @SuppressWarnings("deprecation")
  private void applySystemBarTransparency(Window window, boolean overlay, String statusHex, String navHex) {
    if (overlay) {
      window.setStatusBarColor(Color.TRANSPARENT);
      window.setNavigationBarColor(Color.TRANSPARENT);
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        window.setStatusBarContrastEnforced(false);
        window.setNavigationBarContrastEnforced(false);
      }
      return;
    }
    Integer statusColor = parseHexColor(statusHex);
    Integer navColor = parseHexColor(navHex);
    if (statusColor != null) {
      window.setStatusBarColor(statusColor);
    }
    if (navColor != null) {
      window.setNavigationBarColor(navColor);
    }
  }

  private void installWindowInsetsOwnership() {
    if (listenersInstalled) return;
    listenersInstalled = true;

    final View decorView = getActivity().getWindow().getDecorView();

    ViewCompat.setOnApplyWindowInsetsListener(decorView, (view, insets) -> {
      // Never pad decorView for system bars or IME — layout viewport (100dvh) stays rock-solid.
      if (view.getPaddingLeft() != 0 || view.getPaddingTop() != 0 || view.getPaddingRight() != 0 || view.getPaddingBottom() != 0) {
        view.setPadding(0, 0, 0, 0);
      }

      Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
      int top = toCssDp(bars.top);
      int right = toCssDp(bars.right);
      int bottom = toCssDp(bars.bottom);
      int left = toCssDp(bars.left);
      int[] corners = readRoundedCorners(insets);
      boolean cornersKnown = corners != null;
      int tl = cornersKnown ? corners[0] : cornerTopLeft;
      int tr = cornersKnown ? corners[1] : cornerTopRight;
      int br = cornersKnown ? corners[2] : cornerBottomRight;
      int bl = cornersKnown ? corners[3] : cornerBottomLeft;

      if (
        !hasSafeInsets ||
        top != safeTop ||
        right != safeRight ||
        bottom != safeBottom ||
        left != safeLeft ||
        cornersKnown != hasNativeCorners ||
        tl != cornerTopLeft ||
        tr != cornerTopRight ||
        br != cornerBottomRight ||
        bl != cornerBottomLeft
      ) {
        safeTop = top;
        safeRight = right;
        safeBottom = bottom;
        safeLeft = left;
        cornerTopLeft = tl;
        cornerTopRight = tr;
        cornerBottomRight = br;
        cornerBottomLeft = bl;
        hasSafeInsets = true;
        hasNativeCorners = cornersKnown;
        // Inject CSS vars directly only before JS registers its safeAreaChanged listener to avoid double evaluateJavascript.
        if (!hasListeners("safeAreaChanged")) {
          injectSafeAreaCssVars(top, right, bottom, left, tl, tr, br, bl, cornersKnown);
        } else {
          notifyListeners("safeAreaChanged", buildInsetsPayload(top, right, bottom, left, tl, tr, br, bl, cornersKnown));
        }
      }

      if (activeImeAnimation == null) {
        boolean imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime());
        double imeDp = imeVisible ? toCssDpDouble(insets.getInsets(WindowInsetsCompat.Type.ime()).bottom) : 0.0;
        if (Math.abs(imeDp - lastImeDp) >= 0.01 || imeVisible != lastImeVisible) {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // On Android 11+ (API 30+), onApplyWindowInsets can fire 1 frame BEFORE WindowInsetsAnimationCompat.onPrepare.
            // Defer reconciliation by 2 animation frames so an incoming WindowInsetsAnimationCompat takes clean ownership
            // without prematurely flashing straight to targetHeight, while non-animated IME changes still settle promptly.
            final int seq = ++pendingApplyImeSeq;
            decorView.postOnAnimation(() ->
              decorView.postOnAnimation(() -> {
                if (seq != pendingApplyImeSeq || activeImeAnimation != null) return;
                WindowInsetsCompat root = ViewCompat.getRootWindowInsets(decorView);
                if (root == null) return;
                boolean curVisible = root.isVisible(WindowInsetsCompat.Type.ime());
                double curDp = curVisible ? toCssDpDouble(root.getInsets(WindowInsetsCompat.Type.ime()).bottom) : 0.0;
                if (Math.abs(curDp - lastImeDp) >= 0.01 || curVisible != lastImeVisible) {
                  lastImeDp = curDp;
                  lastImeVisible = curVisible;
                  emitImeUpdate(
                    curDp,
                    curVisible ? "open" : "closed",
                    curVisible ? ANDROID_SHOW_FALLBACK_MS : ANDROID_HIDE_FALLBACK_MS,
                    curDp,
                    curVisible ? ANDROID_SHOW_EASING : ANDROID_HIDE_EASING,
                    false
                  );
                }
              })
            );
          } else {
            lastImeDp = imeDp;
            lastImeVisible = imeVisible;
            emitImeUpdate(
              imeDp,
              imeVisible ? "open" : "closed",
              imeVisible ? ANDROID_SHOW_FALLBACK_MS : ANDROID_HIDE_FALLBACK_MS,
              imeDp,
              imeVisible ? ANDROID_SHOW_EASING : ANDROID_HIDE_EASING,
              false
            );
          }
        }
      }

      // Strip IME insets before propagating to WebView children so Chromium never shrinks visualViewport
      // simultaneously while our unified KeyboardController drives `--kb-inset`.
      if (insets.getInsets(WindowInsetsCompat.Type.ime()).equals(Insets.NONE)) {
        return insets;
      }
      return new WindowInsetsCompat.Builder(insets)
        .setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE)
        .build();
    });

    // Post so this attaches cleanly after KeyboardPlugin.load() registers its callback.
    decorView.post(() -> installImeAnimationCallback(decorView));
  }

  private void installImeAnimationCallback(final View decorView) {
    final boolean tabletDevice =
      decorView.getResources().getConfiguration().smallestScreenWidthDp >= TABLET_SMALLEST_WIDTH_DP;
    ViewCompat.setWindowInsetsAnimationCallback(
      decorView,
      new WindowInsetsAnimationCompat.Callback(WindowInsetsAnimationCompat.Callback.DISPATCH_MODE_STOP) {
        private double startDp;
        private double targetDp;
        private boolean targetVisible;

        @Override
        public void onPrepare(@NonNull WindowInsetsAnimationCompat animation) {
          if ((animation.getTypeMask() & WindowInsetsCompat.Type.ime()) != 0) {
            pendingApplyImeSeq++;
            activeImeAnimation = animation;
            activeImeStreaming = false;
            startDp = Math.max(0.0, lastImeDp);
          }
        }

        @NonNull
        @Override
        public WindowInsetsAnimationCompat.BoundsCompat onStart(
          @NonNull WindowInsetsAnimationCompat animation,
          @NonNull WindowInsetsAnimationCompat.BoundsCompat bounds
        ) {
          if (animation == activeImeAnimation) {
            pendingApplyImeSeq++;
            WindowInsetsCompat root = ViewCompat.getRootWindowInsets(decorView);
            targetVisible = root != null && root.isVisible(WindowInsetsCompat.Type.ime());
            int rootImePx = root != null ? root.getInsets(WindowInsetsCompat.Type.ime()).bottom : 0;
            // Some OEM ROMs report 0 in rootInsets on frame 0 while BoundsCompat.upperBound already carries the
            // authoritative target IME height. Only fall back when rootImePx == 0 so emoji->text shrinks keep rootImePx.
            int targetPx = targetVisible ? (rootImePx > 0 ? rootImePx : bounds.getUpperBound().bottom) : 0;
            targetDp = toCssDpDouble(targetPx);
            String phase = targetDp < startDp ? "closing" : (targetVisible ? "opening" : "closing");
            String easing = resolveAndroidImeEasing(animation, phase);
            long rawDur = animation.getDurationMillis();

            // Prefer single-IPC GPU compositor-thread WAAPI whenever the OS provides a finite animation duration
            // and authoritative target height (eliminating 120Hz evaluateJavascript IPC beat-frequency stutter).
            // Fall back to subpixel direct-fast-path onProgress streaming for interactive drags (rawDur <= 0) or
            // OEM ROMs that omit targetPx on frame 0.
            // A tablet's IME animation is often driven by an OEM surface at a different refresh rate than the
            // WebView. Keep tablets on the authoritative onProgress path so the composer follows the real frame
            // instead of racing a guessed WebView WAAPI curve. Phones retain the single-IPC compositor path.
            boolean canDriveCompositorWaapi =
              Build.VERSION.SDK_INT < Build.VERSION_CODES.R ||
              (!tabletDevice && ((!targetVisible || targetPx > 0) && rawDur > 0));
            if (canDriveCompositorWaapi) {
              activeImeStreaming = false;
              int fallbackMs = "closing".equals(phase) ? ANDROID_HIDE_FALLBACK_MS : ANDROID_SHOW_FALLBACK_MS;
              // Compensate ~8ms WebView evaluateJavascript IPC lead so compositor WAAPI stays flush with SurfaceFlinger.
              long leadCompensated = rawDur >= 180 ? rawDur - 8 : rawDur;
              int animMs = rawDur > 0 ? (int) Math.max(100, Math.min(450, leadCompensated)) : fallbackMs;
              lastImeDp = targetDp;
              lastImeVisible = targetVisible;
              emitImeUpdate(targetDp, phase, animMs, targetDp, easing, true);
            } else {
              activeImeStreaming = true;
              emitImeUpdate(startDp, phase, 0, targetDp, null, true);
            }
          }
          return super.onStart(animation, bounds);
        }

        @NonNull
        @Override
        public WindowInsetsCompat onProgress(
          @NonNull WindowInsetsCompat insets,
          @NonNull List<WindowInsetsAnimationCompat> runningAnimations
        ) {
          boolean hasIme = false;
          for (WindowInsetsAnimationCompat anim : runningAnimations) {
            if ((anim.getTypeMask() & WindowInsetsCompat.Type.ime()) != 0) {
              hasIme = true;
              break;
            }
          }
          if (
            activeImeStreaming &&
            activeImeAnimation != null &&
            runningAnimations.contains(activeImeAnimation) &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
          ) {
            double frameDp = toCssDpDouble(insets.getInsets(WindowInsetsCompat.Type.ime()).bottom);
            // A replacement animation may restart at zero halfway through a show. Hold the
            // last displayed inset until its frames catch up, including when reversing a hide.
            if (targetDp > startDp) frameDp = Math.max(startDp, frameDp);
            else if (targetDp < startDp) frameDp = Math.min(startDp, frameDp);
            if (Math.abs(frameDp - lastImeDp) >= 0.05) {
              lastImeDp = frameDp;
              lastImeVisible = frameDp > 0.0;
              String phase = targetDp < startDp ? "closing" : (targetVisible ? "opening" : "closing");
              emitImeUpdate(frameDp, phase, 0, targetDp, null, true);
            }
          }
          return hasIme
            ? new WindowInsetsCompat.Builder(insets).setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE).build()
            : insets;
        }

        @Override
        public void onEnd(@NonNull WindowInsetsAnimationCompat animation) {
          super.onEnd(animation);
          if (animation != activeImeAnimation) return;
          WindowInsetsCompat root = ViewCompat.getRootWindowInsets(decorView);
          if (root != null && root.isVisible(WindowInsetsCompat.Type.ime()) != targetVisible) {
            // Cancellation can publish the old endpoint just before Android prepares its
            // replacement. Let the next layout take ownership before publishing a settled state.
            decorView.postOnAnimation(() -> decorView.postOnAnimation(() -> {
              if (animation == activeImeAnimation) settle(ViewCompat.getRootWindowInsets(decorView));
            }));
          } else {
            settle(root);
          }
        }

        private void settle(WindowInsetsCompat root) {
          pendingApplyImeSeq++;
          activeImeAnimation = null;
          activeImeStreaming = false;
          if (root == null) return;
          lastImeVisible = root.isVisible(WindowInsetsCompat.Type.ime());
          lastImeDp = lastImeVisible ? toCssDpDouble(root.getInsets(WindowInsetsCompat.Type.ime()).bottom) : 0.0;
          emitImeUpdate(lastImeDp, lastImeVisible ? "open" : "closed", 0, lastImeDp, null, false);
        }
      }
    );
  }

  private static String resolveAndroidImeEasing(WindowInsetsAnimationCompat animation, String phase) {
    if ("closing".equals(phase)) {
      return ANDROID_HIDE_EASING;
    }
    if (animation != null && animation.getInterpolator() != null) {
      try {
        float early = animation.getInterpolator().getInterpolation(0.15f);
        if (Float.isFinite(early) && early >= 0.52f) {
          return ANDROID_SHOW_FAST_EASING;
        }
      } catch (Throwable ignored) {
        // Fall back to AOSP standard IME easing when an OEM interpolator throws outside draw.
      }
    }
    return ANDROID_SHOW_EASING;
  }

  private void emitImeUpdate(
    double heightDp,
    String phase,
    int durationMs,
    double targetHeightDp,
    String easing,
    boolean allowFastPath
  ) {
    double safeHeight = Math.max(0.0, heightDp);
    double safeTarget = Math.max(0.0, targetHeightDp);
    int safeDuration = Math.max(0, durationMs);
    if (allowFastPath && hasListeners("imeChanged") && getBridge() != null) {
      WebView webView = getBridge().getWebView();
      if (webView != null) {
        String easingArg = easing != null && !easing.isEmpty() ? "'" + easing + "'" : "''";
        String script = String.format(
          Locale.US,
          "window.__ramulusImeFrame&&window.__ramulusImeFrame(%.2f,%.2f,'%s',%d,%s)",
          safeHeight,
          safeTarget,
          phase,
          safeDuration,
          easingArg
        );
        webView.evaluateJavascript(script, null);
        return;
      }
    }
    JSObject payload = new JSObject();
    payload.put("height", safeHeight);
    payload.put("targetHeight", safeTarget);
    payload.put("phase", phase);
    payload.put("durationMs", safeDuration);
    if (easing != null && !easing.isEmpty()) {
      payload.put("easing", easing);
    }
    notifyListeners("imeChanged", payload);
  }

  private int[] readRoundedCorners(WindowInsetsCompat compat) {
    if (compat == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return null;
    WindowInsets platform = compat.toWindowInsets();
    if (platform == null) return null;
    return new int[] {
      cornerRadiusDp(platform.getRoundedCorner(RoundedCorner.POSITION_TOP_LEFT)),
      cornerRadiusDp(platform.getRoundedCorner(RoundedCorner.POSITION_TOP_RIGHT)),
      cornerRadiusDp(platform.getRoundedCorner(RoundedCorner.POSITION_BOTTOM_RIGHT)),
      cornerRadiusDp(platform.getRoundedCorner(RoundedCorner.POSITION_BOTTOM_LEFT)),
    };
  }

  private int cornerRadiusDp(RoundedCorner corner) {
    if (corner == null) return 0;
    return toCssDp(corner.getRadius());
  }

  private void injectSafeAreaCssVars(
    int top,
    int right,
    int bottom,
    int left,
    int tl,
    int tr,
    int br,
    int bl,
    boolean cornersKnown
  ) {
    if (getBridge() == null) return;
    getBridge().executeOnMainThread(() -> {
      WebView webView = getBridge().getWebView();
      if (webView == null) return;
      String cornerScript = cornersKnown
        ? String.format(
            Locale.US,
            "s.setProperty('--screen-corner-tl','%dpx');" +
              "s.setProperty('--screen-corner-tr','%dpx');" +
              "s.setProperty('--screen-corner-br','%dpx');" +
              "s.setProperty('--screen-corner-bl','%dpx');",
            tl,
            tr,
            br,
            bl
          )
        : "";
      String script = String.format(
        Locale.US,
        "try{var s=document.documentElement.style;" +
          "s.setProperty('--safe-area-inset-top','%dpx');" +
          "s.setProperty('--safe-area-inset-right','%dpx');" +
          "s.setProperty('--safe-area-inset-bottom','%dpx');" +
          "s.setProperty('--safe-area-inset-left','%dpx');" +
          "%s" +
          "}catch(e){}",
        top,
        right,
        bottom,
        left,
        cornerScript
      );
      webView.evaluateJavascript(script, null);
    });
  }

  private int toCssDp(int px) {
    if (px <= 0) return 0;
    float density = getActivity().getResources().getDisplayMetrics().density;
    if (density <= 0f) return px;
    return Math.max(0, Math.round(px / density));
  }

  private double toCssDpDouble(int px) {
    if (px <= 0) return 0.0;
    float density = getActivity().getResources().getDisplayMetrics().density;
    if (density <= 0f) return px;
    return Math.max(0.0, Math.round((px / (double) density) * 100.0) / 100.0);
  }

  private static JSObject buildInsetsPayload(
    int top,
    int right,
    int bottom,
    int left,
    int tl,
    int tr,
    int br,
    int bl,
    boolean cornersKnown
  ) {
    JSObject insets = new JSObject();
    insets.put("top", top);
    insets.put("right", right);
    insets.put("bottom", bottom);
    insets.put("left", left);
    JSObject wrapper = new JSObject();
    wrapper.put("insets", insets);
    wrapper.put("top", top);
    wrapper.put("right", right);
    wrapper.put("bottom", bottom);
    wrapper.put("left", left);
    if (cornersKnown) {
      JSObject corners = new JSObject();
      corners.put("topLeft", tl);
      corners.put("topRight", tr);
      corners.put("bottomRight", br);
      corners.put("bottomLeft", bl);
      wrapper.put("corners", corners);
    }
    return wrapper;
  }

  private static Integer parseHexColor(String raw) {
    if (raw == null) return null;
    String trimmed = raw.trim();
    if (!trimmed.startsWith("#")) return null;
    try {
      return Color.parseColor(trimmed);
    } catch (IllegalArgumentException ignored) {
      return null;
    }
  }
}
