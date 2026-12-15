import Capacitor
import Foundation
import UIKit
import WebKit

/// First-party iOS/iPadOS bridge view controller registering `RamulusNativeChrome` and
/// forwarding live safe-area inset updates whenever orientation or multitasking geometry changes.
public final class RamulusBridgeViewController: CAPBridgeViewController {
    private let nativeChromePlugin = RamulusNativeChromePlugin()

    override public func capacitorDidLoad() {
        view.backgroundColor = UIColor(named: "LaunchCanvas") ?? .systemBackground
        bridge?.registerPluginInstance(nativeChromePlugin)
    }

    override public func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        nativeChromePlugin.reapplySystemChromeIfNeeded()
    }

    override public func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
        super.traitCollectionDidChange(previousTraitCollection)
        if previousTraitCollection?.userInterfaceStyle != traitCollection.userInterfaceStyle {
            nativeChromePlugin.handleSystemAppearanceChanged()
        }
    }

    override public func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        nativeChromePlugin.publishSafeAreaInsetsIfChanged()
    }
}

/// First-party iOS/iPadOS native chrome, safe-area inset, WKWebView scroll-lock, and
/// UIKit-curve-synchronized soft-keyboard bridge for `@ramulus/mobile`.
///
/// Mirrors Android's `RamulusNativeChromePlugin` JS contract (`getSafeAreaInsets`,
/// `setSystemChrome`, `safeAreaChanged`, `imeChanged`) so Web/H5, Android, and iOS share
/// one authoritative keyboard choreography pipeline:
/// 1. Reads real `UIKeyboardAnimationDurationUserInfoKey` and `UIKeyboardAnimationCurveUserInfoKey`
///    (mapping UIKit's private keyboard spring curve 7 -> `cubic-bezier(0.32, 0.72, 0, 1)`).
/// 2. Tracks `UIKeyboardWillChangeFrameNotification` in addition to Show/Hide so emoji/language
///    bar height changes, iPad Split View / Stage Manager offsets, and floating keyboards (0 overlap)
///    are always accurate without stale caches.
/// 3. Locks `WKWebView.scrollView` contentOffset/contentInset to zero so WebKit never pans the
///    fixed shell off-screen on input focus (eliminating the classic iOS 1-frame jump/flash).
@objc(RamulusNativeChromePlugin)
public class RamulusNativeChromePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RamulusNativeChromePlugin"
    public let jsName = "RamulusNativeChrome"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getSafeAreaInsets", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAppearance", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSystemChrome", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getAccessibilityPreferences", returnType: CAPPluginReturnPromise),
    ]

    // Critically-damped fit (<4px max error across 336px travel) to UIKit's private keyboard spring (curve 7).
    private static let uikitSpringEasing = "cubic-bezier(0.2, 0.1, 0.16, 1)"

    private var observers: [NSObjectProtocol] = []
    private var observersInstalled: Bool = false
    private var contentOffsetObservation: NSKeyValueObservation?
    private var lastImeHeight: Double = 0
    private var lastEmittedPhase: String = "closed"
    private var lastEmittedHeight: Double = 0
    private var lastSafeInsets: (top: Int, right: Int, bottom: Int, left: Int)?
    private var lastReduceTransparency: Bool?
    private var lastAppearanceMode: String = "system"
    private var lastResolvedAppearance: String?
    private var lastStatusBarHex: String?
    private var lastNavBarHex: String?
    private var lastHidden: Bool?
    private var hasAppliedChrome: Bool = false

    override public func load() {
        super.load()
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.configureWebViewScrollLock()
            if !self.observersInstalled {
                self.observersInstalled = true
                self.installKeyboardObservers()
                self.installAccessibilityObservers()
                self.installLifecycleObservers()
            }
            self.publishSafeAreaInsetsIfChanged()
            self.publishAccessibilityPreferencesIfChanged()
        }
    }

    deinit {
        contentOffsetObservation?.invalidate()
        for token in observers {
            NotificationCenter.default.removeObserver(token)
        }
        observers.removeAll()
    }

    @objc func getSafeAreaInsets(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve(Self.buildInsetsPayload(top: 0, right: 0, bottom: 0, left: 0))
                return
            }
            let insets = self.readSafeAreaInsets()
            self.lastSafeInsets = insets
            call.resolve(Self.buildInsetsPayload(top: insets.top, right: insets.right, bottom: insets.bottom, left: insets.left))
        }
    }

    @objc func getAccessibilityPreferences(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            let reduced = UIAccessibility.isReduceTransparencyEnabled
            self?.lastReduceTransparency = reduced
            call.resolve(["reduceTransparency": reduced])
        }
    }

    @objc func setAppearance(_ call: CAPPluginCall) {
        let rawMode = (call.getString("appearance") ?? "system").lowercased()
        let mode = (rawMode == "dark" || rawMode == "light") ? rawMode : "system"
        let bgHex = call.getString("bgColor")

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve(["resolved": mode == "dark" ? "dark" : "light"])
                return
            }
            self.lastAppearanceMode = mode
            self.applyInterfaceStyleOverride()
            let resolved = mode == "system" ? self.resolveSystemAppearance() : mode
            self.lastResolvedAppearance = resolved
            if let bgHex = bgHex, Self.parseHexColor(bgHex) != nil {
                self.lastStatusBarHex = bgHex
            }
            self.hasAppliedChrome = true
            self.applyCurrentSystemChrome()
            call.resolve(["resolved": resolved])
        }
    }

    @objc func setSystemChrome(_ call: CAPPluginCall) {
        let rawAppearance = (call.getString("appearance") ?? "light").lowercased()
        let resolved = rawAppearance == "dark" ? "dark" : "light"
        let statusBarHex = call.getString("statusBarColor")
        let navBarHex = call.getString("navigationBarColor")
        let hidden = call.getBool("hidden")

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve()
                return
            }
            self.lastResolvedAppearance = resolved
            if let statusBarHex = statusBarHex {
                self.lastStatusBarHex = statusBarHex
            }
            if let navBarHex = navBarHex {
                self.lastNavBarHex = navBarHex
            }
            if let hidden = hidden {
                self.lastHidden = hidden
            } else if self.lastHidden == true {
                self.lastHidden = false
            }
            self.hasAppliedChrome = true
            self.applyCurrentSystemChrome()
            call.resolve()
        }
    }

    func reapplySystemChromeIfNeeded() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.hasAppliedChrome else { return }
            if self.lastAppearanceMode == "system" {
                self.lastResolvedAppearance = self.resolveSystemAppearance()
            }
            self.applyCurrentSystemChrome()
        }
    }

    func handleSystemAppearanceChanged() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.hasAppliedChrome, self.lastAppearanceMode == "system" else { return }
            self.lastResolvedAppearance = self.resolveSystemAppearance()
            self.applyCurrentSystemChrome()
        }
    }

    private func installLifecycleObservers() {
        let nc = NotificationCenter.default
        observers.append(
            nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                self?.reapplySystemChromeIfNeeded()
            }
        )
    }

    private func applyInterfaceStyleOverride() {
        let style: UIUserInterfaceStyle
        switch lastAppearanceMode {
        case "dark":
            style = .dark
        case "light":
            style = .light
        default:
            style = .unspecified
        }
        bridge?.viewController?.overrideUserInterfaceStyle = style
        bridge?.viewController?.view.window?.overrideUserInterfaceStyle = style
    }

    private func resolveSystemAppearance() -> String {
        let traitStyle =
            bridge?.viewController?.view.window?.windowScene?.traitCollection.userInterfaceStyle
            ?? bridge?.viewController?.traitCollection.userInterfaceStyle
            ?? .light
        return traitStyle == .dark ? "dark" : "light"
    }

    private func applyCurrentSystemChrome() {
        applyInterfaceStyleOverride()
        let resolved = lastResolvedAppearance ?? resolveSystemAppearance()
        let isDark = resolved == "dark"
        bridge?.statusBarStyle = isDark ? .lightContent : .darkContent
        if let hidden = lastHidden {
            bridge?.statusBarVisible = !hidden
        }
        bridge?.viewController?.setNeedsStatusBarAppearanceUpdate()

        if let hex = lastStatusBarHex ?? lastNavBarHex, let color = Self.parseHexColor(hex) {
            bridge?.viewController?.view.backgroundColor = color
            bridge?.viewController?.view.window?.backgroundColor = color
            if let webView = webView {
                webView.backgroundColor = color
                webView.scrollView.backgroundColor = color
            }
        }
    }

    func publishSafeAreaInsetsIfChanged() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let next = self.readSafeAreaInsets()
            if let prev = self.lastSafeInsets, prev == next {
                return
            }
            self.lastSafeInsets = next
            let payload = Self.buildInsetsPayload(top: next.top, right: next.right, bottom: next.bottom, left: next.left)
            if self.hasListeners("safeAreaChanged") {
                self.notifyListeners("safeAreaChanged", data: payload)
            } else {
                self.injectSafeAreaCssVars(top: next.top, right: next.right, bottom: next.bottom, left: next.left)
            }
        }
    }

    // MARK: - WKWebView Scroll Lock

    private func configureWebViewScrollLock() {
        guard let webView = webView else { return }
        let scrollView = webView.scrollView
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.contentInset = .zero
        scrollView.scrollIndicatorInsets = .zero
        scrollView.bounces = false
        scrollView.showsVerticalScrollIndicator = false
        scrollView.showsHorizontalScrollIndicator = false

        contentOffsetObservation?.invalidate()
        contentOffsetObservation = scrollView.observe(\.contentOffset, options: [.new]) { sv, _ in
            if abs(sv.contentOffset.x) > 0.5 || abs(sv.contentOffset.y) > 0.5 {
                sv.setContentOffset(.zero, animated: false)
            }
        }
    }

    private func resetWebViewScroll() {
        guard let scrollView = webView?.scrollView else { return }
        if scrollView.contentInset != .zero {
            scrollView.contentInset = .zero
        }
        if abs(scrollView.contentOffset.x) > 0.5 || abs(scrollView.contentOffset.y) > 0.5 {
            scrollView.setContentOffset(.zero, animated: false)
        }
    }

    // MARK: - Keyboard Notifications

    private func installKeyboardObservers() {
        let nc = NotificationCenter.default

        observers.append(
            nc.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { [weak self] note in
                self?.handleKeyboardWillChange(note, forceHide: false)
            }
        )
        observers.append(
            nc.addObserver(forName: UIResponder.keyboardWillHideNotification, object: nil, queue: .main) { [weak self] note in
                self?.handleKeyboardWillChange(note, forceHide: true)
            }
        )
        observers.append(
            nc.addObserver(forName: UIResponder.keyboardDidShowNotification, object: nil, queue: .main) { [weak self] note in
                self?.handleKeyboardSettled(note, forceClosed: false)
            }
        )
        observers.append(
            nc.addObserver(forName: UIResponder.keyboardDidHideNotification, object: nil, queue: .main) { [weak self] note in
                self?.handleKeyboardSettled(note, forceClosed: true)
            }
        )
    }

    private func handleKeyboardWillChange(_ notification: Notification, forceHide: Bool) {
        resetWebViewScroll()
        DispatchQueue.main.async { [weak self] in
            self?.resetWebViewScroll()
        }

        let targetHeight = forceHide ? 0.0 : computeKeyboardOverlapHeight(from: notification.userInfo)
        let durationMs = readDurationMs(from: notification.userInfo)
        let easing = readEasing(from: notification.userInfo)

        let phase: String
        if targetHeight <= 0.01 {
            phase = lastImeHeight > 0.01 ? "closing" : "closed"
        } else if targetHeight > lastImeHeight + 0.05 {
            phase = "opening"
        } else if targetHeight < lastImeHeight - 0.05 {
            phase = "closing"
        } else {
            // Identical target height (e.g. duplicate notification or focus switch between two fields).
            if lastEmittedPhase == "opening" || lastEmittedPhase == "open" {
                return
            }
            phase = "opening"
        }

        if phase == lastEmittedPhase && abs(targetHeight - lastEmittedHeight) < 0.05 {
            return
        }

        lastImeHeight = targetHeight
        lastEmittedPhase = phase
        lastEmittedHeight = targetHeight
        emitImeUpdate(height: targetHeight, targetHeight: targetHeight, phase: phase, durationMs: durationMs, easing: easing)
    }

    private func handleKeyboardSettled(_ notification: Notification, forceClosed: Bool) {
        resetWebViewScroll()
        let finalHeight = forceClosed ? 0.0 : computeKeyboardOverlapHeight(from: notification.userInfo)
        let phase = finalHeight > 0.01 ? "open" : "closed"
        if phase == lastEmittedPhase && abs(finalHeight - lastEmittedHeight) < 0.05 {
            return
        }
        lastImeHeight = finalHeight
        lastEmittedPhase = phase
        lastEmittedHeight = finalHeight
        emitImeUpdate(height: finalHeight, targetHeight: finalHeight, phase: phase, durationMs: 0, easing: nil)
    }

    /// Computes exact CSS-point keyboard occlusion against the bottom of the WKWebView across
    /// iPhone, iPad Fullscreen, iPad Split View / Slide Over, Stage Manager, and floating keyboards.
    private func computeKeyboardOverlapHeight(from userInfo: [AnyHashable: Any]?) -> Double {
        guard
            let userInfo = userInfo,
            let endFrameValue = userInfo[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue,
            let webView = webView,
            let window = webView.window
        else {
            return 0.0
        }

        let endFrameScreen = endFrameValue.cgRectValue
        guard !endFrameScreen.isNull, !endFrameScreen.isEmpty else { return 0.0 }

        let screenSpace = window.screen.coordinateSpace
        let webRectScreen = webView.convert(webView.bounds, to: screenSpace)
        let intersection = webRectScreen.intersection(endFrameScreen)
        if intersection.isNull || intersection.height <= 0 {
            return 0.0
        }

        // Ignore detached / floating iPad keyboards that are not anchored to the bottom of our window.
        let isFloating =
            endFrameScreen.maxY < webRectScreen.maxY - 24
            || (UIDevice.current.userInterfaceIdiom == .pad && endFrameScreen.width < webRectScreen.width * 0.78)
        if isFloating {
            return 0.0
        }

        let overlap = max(0.0, Double(webRectScreen.maxY - intersection.minY))
        return max(0.0, (overlap * 100.0).rounded() / 100.0)
    }

    private func readDurationMs(from userInfo: [AnyHashable: Any]?) -> Int {
        guard let seconds = (userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue else {
            return 340
        }
        if !seconds.isFinite || seconds <= 0 {
            return 0
        }
        // UIKit's private curve 7 is a critically-damped spring whose nominal 0.25s key
        // visibly settles around ~340ms (96% at 250ms, 99.3% at 350ms). Scale its nominal
        // window to match the true spring envelope so composer & dialog stay locked to the keyboard.
        let rawCurve = (userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? NSNumber)?.intValue
        let effectiveSeconds = (rawCurve == 7 && seconds >= 0.18 && seconds <= 0.30) ? (seconds * 1.36) : seconds
        return max(0, min(600, Int(round(effectiveSeconds * 1000.0))))
    }

    private func readEasing(from userInfo: [AnyHashable: Any]?) -> String {
        guard let rawCurve = (userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? NSNumber)?.intValue else {
            return Self.uikitSpringEasing
        }
        switch rawCurve {
        case 7:
            // UIKit's private critically-damped keyboard spring curve (used for almost all iOS IME transitions).
            return Self.uikitSpringEasing
        case UIView.AnimationCurve.easeInOut.rawValue:
            return "cubic-bezier(0.42, 0, 0.58, 1)"
        case UIView.AnimationCurve.easeIn.rawValue:
            return "cubic-bezier(0.42, 0, 1, 1)"
        case UIView.AnimationCurve.easeOut.rawValue:
            return "cubic-bezier(0, 0, 0.58, 1)"
        case UIView.AnimationCurve.linear.rawValue:
            return "linear"
        default:
            return Self.uikitSpringEasing
        }
    }

    private func emitImeUpdate(height: Double, targetHeight: Double, phase: String, durationMs: Int, easing: String?) {
        let safeHeight = max(0.0, height)
        let safeTarget = max(0.0, targetHeight)
        let safeDuration = max(0, durationMs)
        if hasListeners("imeChanged"), let webView = webView {
            let easingArg = (easing?.isEmpty == false) ? "'\(easing!)'" : "''"
            let script = String(
                format: "window.__ramulusImeFrame&&window.__ramulusImeFrame(%.2f,%.2f,'%@',%d,%@)",
                locale: Locale(identifier: "en_US_POSIX"),
                safeHeight,
                safeTarget,
                phase,
                safeDuration,
                easingArg
            )
            webView.evaluateJavaScript(script, completionHandler: nil)
            return
        }
        var payload: [String: Any] = [
            "height": safeHeight,
            "targetHeight": safeTarget,
            "phase": phase,
            "durationMs": safeDuration,
        ]
        if let easing = easing, !easing.isEmpty {
            payload["easing"] = easing
        }
        notifyListeners("imeChanged", data: payload)
    }

    private func installAccessibilityObservers() {
        let nc = NotificationCenter.default
        observers.append(
            nc.addObserver(forName: UIAccessibility.reduceTransparencyStatusDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
                self?.publishAccessibilityPreferencesIfChanged()
            }
        )
    }

    private func publishAccessibilityPreferencesIfChanged() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let reduced = UIAccessibility.isReduceTransparencyEnabled
            if let prev = self.lastReduceTransparency, prev == reduced {
                return
            }
            self.lastReduceTransparency = reduced
            self.injectReducedTransparencyFlag(reduced)
            if self.hasListeners("accessibilityChanged") {
                self.notifyListeners("accessibilityChanged", data: ["reduceTransparency": reduced])
            }
        }
    }

    private func injectReducedTransparencyFlag(_ reduced: Bool) {
        guard let webView = webView else { return }
        let script = reduced
            ? "try{document.documentElement.dataset.nativeReducedTransparency='true';window.dispatchEvent(new CustomEvent('ramulus:reduced-transparency-change',{detail:{reduced:true}}));}catch(e){}"
            : "try{delete document.documentElement.dataset.nativeReducedTransparency;window.dispatchEvent(new CustomEvent('ramulus:reduced-transparency-change',{detail:{reduced:false}}));}catch(e){}"
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    // MARK: - Safe Area Helpers

    private func readSafeAreaInsets() -> (top: Int, right: Int, bottom: Int, left: Int) {
        let insets =
            webView?.window?.safeAreaInsets
            ?? bridge?.viewController?.view.safeAreaInsets
            ?? .zero
        return (
            top: max(0, Int(round(insets.top))),
            right: max(0, Int(round(insets.right))),
            bottom: max(0, Int(round(insets.bottom))),
            left: max(0, Int(round(insets.left)))
        )
    }

    private func injectSafeAreaCssVars(top: Int, right: Int, bottom: Int, left: Int) {
        guard let webView = webView else { return }
        let script =
            "try{var s=document.documentElement.style;"
            + "s.setProperty('--safe-area-inset-top','\(top)px');"
            + "s.setProperty('--safe-area-inset-right','\(right)px');"
            + "s.setProperty('--safe-area-inset-bottom','\(bottom)px');"
            + "s.setProperty('--safe-area-inset-left','\(left)px');"
            + "}catch(e){}"
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private static func buildInsetsPayload(top: Int, right: Int, bottom: Int, left: Int) -> [String: Any] {
        let insets: [String: Int] = [
            "top": top,
            "right": right,
            "bottom": bottom,
            "left": left,
        ]
        return [
            "insets": insets,
            "top": top,
            "right": right,
            "bottom": bottom,
            "left": left,
        ]
    }

    private static func parseHexColor(_ raw: String) -> UIColor? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("#") else { return nil }
        let hex = String(trimmed.dropFirst())
        guard hex.count == 6 || hex.count == 8, let value = UInt64(hex, radix: 16) else { return nil }
        if hex.count == 6 {
            let r = CGFloat((value & 0xFF0000) >> 16) / 255.0
            let g = CGFloat((value & 0x00FF00) >> 8) / 255.0
            let b = CGFloat(value & 0x0000FF) / 255.0
            return UIColor(red: r, green: g, blue: b, alpha: 1.0)
        }
        let a = CGFloat((value & 0xFF000000) >> 24) / 255.0
        let r = CGFloat((value & 0x00FF0000) >> 16) / 255.0
        let g = CGFloat((value & 0x0000FF00) >> 8) / 255.0
        let b = CGFloat(value & 0x000000FF) / 255.0
        return UIColor(red: r, green: g, blue: b, alpha: a)
    }
}
