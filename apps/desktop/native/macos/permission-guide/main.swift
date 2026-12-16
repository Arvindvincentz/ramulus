// Native macOS floating Drag-to-Authorize helper for Ramulus Desktop.
// Launches alongside macOS System Settings › Privacy & Security, tracks the System Settings
// window via CoreGraphics (requiring zero Accessibility or Screen Recording permissions),
// and provides a true AppKit NSDraggingSource with a Finder-faithful pasteboard payload so
// users can drag Ramulus.app straight up into System Settings without window occlusion.
import AppKit
import CoreGraphics
import QuartzCore
import SwiftUI

// MARK: - Wire Protocol (JSON lines over stdin / stdout)

struct GuideCopy: Codable, Equatable {
    var waitingSettings: String
    var instruction: String
    var instructionDragging: String
    var instructionDropped: String
    var instructionGranted: String
    var instructionAllGranted: String
    var dragHint: String
    var dragBadge: String
    var draggingHint: String
    var droppedHint: String
    var grantedHint: String
    var relaunchHint: String
    var relaunchButton: String
    var nextButton: String
    var doneButton: String
    var revealTooltip: String
    var focusSettingsTooltip: String
    var closeTooltip: String
    var fallbackHint: String
    var devBadge: String
    var paneLabels: [String: String]

    static let defaultEnglish = GuideCopy(
        waitingSettings: "Opening System Settings…",
        instruction: "Drag {app} up into the list above to allow {pane}",
        instructionDragging: "Release over the {pane} list to add {app}",
        instructionDropped: "Dropped — confirm with Touch ID or password above",
        instructionGranted: "{pane} is enabled",
        instructionAllGranted: "All drag-to-authorize permissions are ready",
        dragHint: "Hold and drag straight up into System Settings",
        dragBadge: "Drag up",
        draggingHint: "Drop onto the list above…",
        droppedHint: "Waiting for macOS confirmation…",
        grantedHint: "Detected live permission grant",
        relaunchHint: "Relaunch Ramulus so macOS applies the new grant",
        relaunchButton: "Relaunch now",
        nextButton: "Next: {pane}",
        doneButton: "Back to Ramulus",
        revealTooltip: "Show in Finder",
        focusSettingsTooltip: "Bring System Settings forward",
        closeTooltip: "Close guide",
        fallbackHint: "If drop does not react, click Show in Finder or use the + button at the bottom of the list.",
        devBadge: "Dev",
        paneLabels: [
            "accessibility": "Accessibility",
            "screen_recording": "Screen Recording",
            "full_disk_access": "Full Disk Access",
        ]
    )
}

struct IncomingCommand: Codable {
    var type: String
    var pane: String?
    var queue: [String]?
    var statuses: [String: String]?
    var appPath: String?
    var appName: String?
    var bundleName: String?
    var iconPath: String?
    var appearance: String?
    var accentHex: String?
    var isDevBundle: Bool?
    var copy: GuideCopy?
}

enum EventEmitter {
    private static let lock = NSLock()

    static func emit(_ payload: [String: Any]) {
        lock.lock()
        defer { lock.unlock() }
        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let line = String(data: data, encoding: .utf8)
        else { return }
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
        fflush(stdout)
    }
}

// MARK: - Model & State

enum DragInteractionPhase: Equatable {
    case idle
    case dragging
    case droppedWaitingAuth
}

@MainActor
final class PermissionGuideModel: ObservableObject {
    @Published var activePane: String = "accessibility"
    @Published var queue: [String] = ["accessibility"]
    @Published var statuses: [String: String] = [:]
    @Published var appPath: String = ""
    @Published var appName: String = "Ramulus"
    @Published var bundleName: String = "Ramulus.app"
    @Published var iconPath: String?
    @Published var isDark: Bool = false
    @Published var accentColor: Color = Color(red: 0.122, green: 0.416, blue: 0.322)
    @Published var isDevBundle: Bool = false
    @Published var copy: GuideCopy = .defaultEnglish

    @Published var isAwaitingSettings: Bool = true
    @Published var isSettingsFrontmost: Bool = true
    @Published var isPressingCard: Bool = false
    @Published var dragPhase: DragInteractionPhase = .idle
    @Published var cancelCount: Int = 0
    @Published var grantedDuringSession: Set<String> = []
    @Published var dockPlacement: DockPlacement = .below
    var measuredContentHeight: CGFloat = 58
    var hasMeasuredActiveBody: Bool = false

    var onRequestSelectPane: ((String) -> Void)?
    var onRequestReopenSettings: (() -> Void)?
    var onRequestRevealFinder: (() -> Void)?
    var onRequestRelaunch: (() -> Void)?
    var onRequestReturnToApp: (() -> Void)?
    var onRequestClose: ((String) -> Void)?
    var onDragStateChanged: ((Bool) -> Void)?
    var onLayoutChanged: (() -> Void)?

    var activePaneLabel: String {
        copy.paneLabels[activePane] ?? activePane
    }

    var isNewlyGrantedActivePane: Bool {
        statuses[activePane] == "granted" && grantedDuringSession.contains(activePane)
    }

    var isActivePaneGranted: Bool {
        statuses[activePane] == "granted"
    }

    var nextMissingPane: String? {
        guard let currentIndex = queue.firstIndex(of: activePane) else {
            return queue.first(where: { statuses[$0] != "granted" })
        }
        let after = queue[(currentIndex + 1)...].first(where: { statuses[$0] != "granted" })
        if let after { return after }
        return queue[..<currentIndex].first(where: { statuses[$0] != "granted" })
    }

    var allQueueGranted: Bool {
        !queue.isEmpty && queue.allSatisfy { statuses[$0] == "granted" }
    }

    var needsRelaunch: Bool {
        grantedDuringSession.contains("screen_recording") || grantedDuringSession.contains("full_disk_access")
    }

    var appIconImage: NSImage {
        if let iconPath, !iconPath.isEmpty, FileManager.default.fileExists(atPath: iconPath),
           let loaded = NSImage(contentsOfFile: iconPath) {
            return loaded
        }
        if !appPath.isEmpty {
            return NSWorkspace.shared.icon(forFile: appPath)
        }
        return NSWorkspace.shared.icon(for: .applicationBundle)
    }

    func paneLabel(for id: String) -> String {
        copy.paneLabels[id] ?? id
    }

    func formatCopy(_ template: String, pane: String? = nil) -> String {
        let paneText = paneLabel(for: pane ?? activePane)
        return template
            .replacingOccurrences(of: "{pane}", with: paneText)
            .replacingOccurrences(of: "{app}", with: bundleName)
    }

    func apply(command: IncomingCommand) {
        let prevStatuses = statuses
        let prevPane = activePane

        if let appPath = command.appPath, !appPath.isEmpty {
            self.appPath = appPath
        }
        if let appName = command.appName, !appName.isEmpty {
            self.appName = appName
        }
        if let bundleName = command.bundleName, !bundleName.isEmpty {
            self.bundleName = bundleName
        }
        if let iconPath = command.iconPath {
            self.iconPath = iconPath.isEmpty ? nil : iconPath
        }
        if let isDevBundle = command.isDevBundle {
            self.isDevBundle = isDevBundle
        }
        if let copy = command.copy {
            self.copy = copy
        }
        if let appearance = command.appearance {
            self.isDark = (appearance == "dark")
        }
        if let hex = command.accentHex, let parsed = Color(hexString: hex) {
            self.accentColor = parsed
        }
        if let queue = command.queue, !queue.isEmpty {
            self.queue = queue
        }
        if let pane = command.pane, !pane.isEmpty {
            self.activePane = pane
            if !self.queue.contains(pane) {
                self.queue.insert(pane, at: 0)
            }
        }
        if let nextStatuses = command.statuses {
            for (id, status) in nextStatuses {
                if prevStatuses[id] != nil && prevStatuses[id] != "granted" && status == "granted" {
                    grantedDuringSession.insert(id)
                }
            }
            self.statuses = nextStatuses
        }

        if activePane != prevPane {
            dragPhase = .idle
            cancelCount = 0
        } else if isActivePaneGranted && dragPhase != .idle {
            dragPhase = .idle
            NSHapticFeedbackManager.defaultPerformer.perform(.levelChange, performanceTime: .now)
        }

        onLayoutChanged?()
    }
}

enum DockPlacement: Equatable {
    case below
    case besideRight
    case besideLeft
    case bottomInset
}

// MARK: - Color Hex Helper

private extension Color {
    init?(hexString: String) {
        let cleaned = hexString.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "#", with: "")
        guard cleaned.count == 6, let value = UInt64(cleaned, radix: 16) else { return nil }
        let r = Double((value >> 16) & 0xFF) / 255.0
        let g = Double((value >> 8) & 0xFF) / 255.0
        let b = Double(value & 0xFF) / 255.0
        self.init(red: r, green: g, blue: b)
    }
}

// MARK: - Finder-Identical NSURL Drag Source

private func makeRoundedDragIcon(from source: NSImage, size: CGFloat = 60, cornerRadius: CGFloat = 14) -> NSImage {
    let targetSize = NSSize(width: size, height: size)
    let out = NSImage(size: targetSize)
    out.lockFocus()
    defer { out.unlockFocus() }
    NSGraphicsContext.current?.imageInterpolation = .high
    let rect = NSRect(origin: .zero, size: targetSize)
    let path = NSBezierPath(roundedRect: rect, xRadius: cornerRadius, yRadius: cornerRadius)
    path.addClip()
    source.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1.0)
    return out
}

@MainActor
private final class AppDragSourceNSView: NSView, NSDraggingSource {
    private var appPath: String
    private var dragIcon: NSImage
    private var isEnabled: Bool
    private var mouseDownPoint: NSPoint?
    private var hasBegunDragging = false
    private var pushedClosedHandCursor = false
    private let hostingView: NSHostingView<AnyView>

    var onPressChange: ((Bool) -> Void)?
    var onDragStart: (() -> Void)?
    var onDragEnd: ((NSDragOperation) -> Void)?

    init(appPath: String, dragIcon: NSImage, isEnabled: Bool, content: AnyView) {
        self.appPath = appPath
        self.dragIcon = dragIcon
        self.isEnabled = isEnabled
        self.hostingView = NSHostingView(rootView: AnyView(content.allowsHitTesting(false)))
        if #available(macOS 13.3, *) {
            self.hostingView.sizingOptions = []
        }
        super.init(frame: .zero)

        hostingView.translatesAutoresizingMaskIntoConstraints = false
        addSubview(hostingView)
        NSLayoutConstraint.activate([
            hostingView.leadingAnchor.constraint(equalTo: leadingAnchor),
            hostingView.trailingAnchor.constraint(equalTo: trailingAnchor),
            hostingView.topAnchor.constraint(equalTo: topAnchor),
            hostingView.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func update(appPath: String, dragIcon: NSImage, isEnabled: Bool, content: AnyView) {
        self.appPath = appPath
        self.dragIcon = dragIcon
        self.isEnabled = isEnabled
        hostingView.rootView = AnyView(content.allowsHitTesting(false))
        invalidateIntrinsicContentSize()
    }

    override var intrinsicContentSize: NSSize {
        let fitting = hostingView.fittingSize
        return NSSize(width: NSView.noIntrinsicMetric, height: max(68, fitting.height))
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        if isEnabled {
            addCursorRect(bounds, cursor: .openHand)
        }
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        guard bounds.contains(local) else { return nil }
        return self
    }

    override func mouseDown(with event: NSEvent) {
        guard isEnabled, !appPath.isEmpty else {
            super.mouseDown(with: event)
            return
        }
        mouseDownPoint = convert(event.locationInWindow, from: nil)
        hasBegunDragging = false
        onPressChange?(true)
        if !pushedClosedHandCursor {
            NSCursor.closedHand.push()
            pushedClosedHandCursor = true
        }
    }

    override func mouseDragged(with event: NSEvent) {
        guard isEnabled, !hasBegunDragging, let start = mouseDownPoint else { return }
        let current = convert(event.locationInWindow, from: nil)
        guard hypot(current.x - start.x, current.y - start.y) > 3.5 else { return }

        hasBegunDragging = true
        beginBundleDrag(with: event)
    }

    override func mouseUp(with event: NSEvent) {
        if pushedClosedHandCursor {
            NSCursor.pop()
            pushedClosedHandCursor = false
        }
        mouseDownPoint = nil
        hasBegunDragging = false
        onPressChange?(false)
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        .copy
    }

    func ignoreModifierKeys(for session: NSDraggingSession) -> Bool {
        true
    }

    func draggingSession(_ session: NSDraggingSession, willBeginAt screenPoint: NSPoint) {
        onDragStart?()
    }

    func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
        if pushedClosedHandCursor {
            NSCursor.pop()
            pushedClosedHandCursor = false
        }
        mouseDownPoint = nil
        hasBegunDragging = false
        onPressChange?(false)
        onDragEnd?(operation)
    }

    private func beginBundleDrag(with event: NSEvent) {
        // Using NSURL directly as the NSPasteboardWriting object lets AppKit synthesize the exact
        // Finder-compatible pasteboard types (`public.file-url`, `NSFilenamesPboardType`,
        // `Apple URL pasteboard type`, `furl`) without invalid-UTI warnings.
        let fileURL = URL(fileURLWithPath: appPath, isDirectory: true) as NSURL
        let draggingItem = NSDraggingItem(pasteboardWriter: fileURL)
        let icon = makeRoundedDragIcon(from: dragIcon, size: 60, cornerRadius: 14)
        let pt = convert(event.locationInWindow, from: nil)
        draggingItem.setDraggingFrame(
            NSRect(x: pt.x - 30, y: pt.y - 30, width: 60, height: 60),
            contents: icon
        )

        let session = beginDraggingSession(with: [draggingItem], event: event, source: self)
        session.animatesToStartingPositionsOnCancelOrFail = true
        session.draggingFormation = .none
    }
}

private struct NativeDragCardContainer<Content: View>: NSViewRepresentable {
    let appPath: String
    let dragIcon: NSImage
    let isEnabled: Bool
    let onPressChange: (Bool) -> Void
    let onDragStart: () -> Void
    let onDragEnd: (NSDragOperation) -> Void
    let content: Content

    init(
        appPath: String,
        dragIcon: NSImage,
        isEnabled: Bool,
        onPressChange: @escaping (Bool) -> Void,
        onDragStart: @escaping () -> Void,
        onDragEnd: @escaping (NSDragOperation) -> Void,
        @ViewBuilder content: () -> Content
    ) {
        self.appPath = appPath
        self.dragIcon = dragIcon
        self.isEnabled = isEnabled
        self.onPressChange = onPressChange
        self.onDragStart = onDragStart
        self.onDragEnd = onDragEnd
        self.content = content()
    }

    func makeNSView(context: Context) -> AppDragSourceNSView {
        let view = AppDragSourceNSView(
            appPath: appPath,
            dragIcon: dragIcon,
            isEnabled: isEnabled,
            content: AnyView(content)
        )
        view.onPressChange = onPressChange
        view.onDragStart = onDragStart
        view.onDragEnd = onDragEnd
        return view
    }

    func updateNSView(_ nsView: AppDragSourceNSView, context: Context) {
        nsView.update(
            appPath: appPath,
            dragIcon: dragIcon,
            isEnabled: isEnabled,
            content: AnyView(content)
        )
        nsView.onPressChange = onPressChange
        nsView.onDragStart = onDragStart
        nsView.onDragEnd = onDragEnd
    }
}

// MARK: - SwiftUI Visual Craft (Ramulus Generous Concentric Language)

private struct DirectionalArrowBadge: View {
    let phase: DragInteractionPhase
    let granted: Bool
    let placement: DockPlacement
    let accent: Color
    let isDark: Bool

    @State private var floatOffset: CGFloat = 0
    @State private var pulseScale: CGFloat = 1.0

    private var reduceMotion: Bool {
        NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    }

    private var symbolName: String {
        if granted { return "checkmark" }
        switch placement {
        case .below, .bottomInset:
            return "arrow.up"
        case .besideRight:
            return "arrow.left"
        case .besideLeft:
            return "arrow.right"
        }
    }

    private var badgeFill: Color {
        if granted { return Color.green.opacity(isDark ? 0.22 : 0.14) }
        if phase == .droppedWaitingAuth { return Color.orange.opacity(isDark ? 0.24 : 0.16) }
        return accent.opacity(isDark ? 0.24 : 0.14)
    }

    private var iconColor: Color {
        if granted { return isDark ? Color(red: 0.35, green: 0.85, blue: 0.56) : Color(red: 0.11, green: 0.52, blue: 0.28) }
        if phase == .droppedWaitingAuth { return Color.orange }
        return accent
    }

    var body: some View {
        ZStack {
            Circle()
                .fill(badgeFill)
                .frame(width: 28, height: 28)

            if phase == .droppedWaitingAuth && !granted {
                ProgressView()
                    .controlSize(.small)
                    .scaleEffect(0.76)
            } else {
                Image(systemName: symbolName)
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(iconColor)
                    .offset(y: (!granted && placement == .below) ? floatOffset : 0)
                    .scaleEffect(phase == .dragging ? pulseScale : 1.0)
            }
        }
        .onAppear { updateAnimation() }
        .modifier(CompatChangeModifier(value: phase, action: updateAnimation))
        .modifier(CompatChangeModifier(value: granted, action: updateAnimation))
    }

    private func updateAnimation() {
        guard !reduceMotion else {
            floatOffset = 0
            pulseScale = 1.0
            return
        }
        if granted || phase == .droppedWaitingAuth {
            withAnimation(.easeOut(duration: 0.2)) {
                floatOffset = 0
                pulseScale = 1.0
            }
            return
        }
        if phase == .dragging {
            floatOffset = 0
            withAnimation(.easeInOut(duration: 0.55).repeatForever(autoreverses: true)) {
                pulseScale = 1.18
            }
        } else {
            pulseScale = 1.0
            floatOffset = 1.5
            withAnimation(.easeInOut(duration: 0.85).repeatForever(autoreverses: true)) {
                floatOffset = -2.5
            }
        }
    }
}

private struct CompatChangeModifier<V: Equatable>: ViewModifier {
    let value: V
    let action: () -> Void

    func body(content: Content) -> some View {
        if #available(macOS 14.0, *) {
            content.onChange(of: value) { _, _ in action() }
        } else {
            content.onChange(of: value) { _ in action() }
        }
    }
}

private struct GripDotsView: View {
    var body: some View {
        VStack(spacing: 3) {
            ForEach(0..<3, id: \.self) { _ in
                HStack(spacing: 3) {
                    Circle().frame(width: 3, height: 3)
                    Circle().frame(width: 3, height: 3)
                }
            }
        }
        .foregroundStyle(Color.primary.opacity(0.32))
    }
}

private struct PermissionGuidePanelView: View {
    @ObservedObject var model: PermissionGuideModel

    private var successGreen: Color {
        model.isDark
            ? Color(red: 0.22, green: 0.68, blue: 0.44)
            : Color(red: 0.13, green: 0.54, blue: 0.33)
    }

    private var surfaceVeil: Color {
        model.isDark
            ? Color(red: 0.10, green: 0.11, blue: 0.12).opacity(0.72)
            : Color(red: 0.99, green: 0.988, blue: 0.982).opacity(0.78)
    }

    private var cardBackground: Color {
        if model.isNewlyGrantedActivePane {
            return model.isDark
                ? Color.green.opacity(0.12)
                : Color.green.opacity(0.08)
        }
        if model.dragPhase == .droppedWaitingAuth {
            return model.isDark
                ? Color.orange.opacity(0.12)
                : Color.orange.opacity(0.08)
        }
        return model.isDark
            ? Color.white.opacity(model.isPressingCard ? 0.09 : 0.065)
            : Color.white.opacity(model.isPressingCard ? 0.96 : 0.86)
    }

    private var cardStroke: Color {
        if model.isNewlyGrantedActivePane {
            return Color.green.opacity(model.isDark ? 0.42 : 0.32)
        }
        if model.dragPhase == .dragging {
            return model.accentColor.opacity(0.65)
        }
        if model.dragPhase == .droppedWaitingAuth {
            return Color.orange.opacity(0.45)
        }
        return Color.primary.opacity(model.isDark ? 0.14 : 0.10)
    }

    private var headlineText: String {
        if model.allQueueGranted && !model.grantedDuringSession.isEmpty {
            return model.formatCopy(model.copy.instructionAllGranted)
        }
        if model.isNewlyGrantedActivePane {
            return model.formatCopy(model.copy.instructionGranted)
        }
        switch model.dragPhase {
        case .idle:
            return model.formatCopy(model.copy.instruction)
        case .dragging:
            return model.formatCopy(model.copy.instructionDragging)
        case .droppedWaitingAuth:
            return model.formatCopy(model.copy.instructionDropped)
        }
    }

    private var cardSubtitleText: String {
        if model.isNewlyGrantedActivePane {
            if model.needsRelaunch && model.nextMissingPane == nil {
                return model.copy.relaunchHint
            }
            return model.copy.grantedHint
        }
        switch model.dragPhase {
        case .idle:
            return model.copy.dragHint
        case .dragging:
            return model.copy.draggingHint
        case .droppedWaitingAuth:
            return model.copy.droppedHint
        }
    }

    var body: some View {
        Group {
            if model.isAwaitingSettings {
                loadingBody
            } else {
                activeBody
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .fixedSize(horizontal: false, vertical: true)
        .background(
            GeometryReader { geo in
                Color.clear
                    .onAppear {
                        reportHeight(geo.size.height)
                    }
                    .modifier(CompatChangeModifier(value: ceil(geo.size.height)) {
                        reportHeight(geo.size.height)
                    })
            }
        )
        .background(
            ZStack {
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .fill(.ultraThinMaterial)
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .fill(surfaceVeil)
            }
        )
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(Color.primary.opacity(model.isDark ? 0.16 : 0.10), lineWidth: 1)
        )
        .environment(\.colorScheme, model.isDark ? .dark : .light)
    }

    private func reportHeight(_ raw: CGFloat) {
        let h = ceil(raw)
        guard h > 30 else { return }
        let isActive = !model.isAwaitingSettings
        if isActive {
            model.hasMeasuredActiveBody = true
        }
        guard abs(h - model.measuredContentHeight) > 0.5 else { return }
        model.measuredContentHeight = h
        model.onLayoutChanged?()
    }

    private var loadingBody: some View {
        HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
            Text(model.copy.waitingSettings)
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(.primary)
                .frame(maxWidth: .infinity, alignment: .leading)
            circleIconButton(systemName: "xmark", tooltip: model.copy.closeTooltip) {
                model.onRequestClose?("user")
            }
        }
        .frame(minHeight: 34)
    }

    private var activeBody: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Header row
            HStack(alignment: .center, spacing: 9) {
                DirectionalArrowBadge(
                    phase: model.dragPhase,
                    granted: model.isNewlyGrantedActivePane,
                    placement: model.dockPlacement,
                    accent: model.accentColor,
                    isDark: model.isDark
                )
                Text(headlineText)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 5) {
                    if !model.isSettingsFrontmost {
                        circleIconButton(systemName: "gearshape", tooltip: model.copy.focusSettingsTooltip) {
                            model.onRequestReopenSettings?()
                        }
                    }
                    circleIconButton(systemName: "folder", tooltip: model.copy.revealTooltip) {
                        model.onRequestRevealFinder?()
                    }
                    circleIconButton(systemName: "xmark", tooltip: model.copy.closeTooltip) {
                        model.onRequestClose?("user")
                    }
                }
            }

            // Multi-pane pill selector (when guiding >1 permission)
            if model.queue.count > 1 {
                HStack(spacing: 6) {
                    ForEach(model.queue, id: \.self) { paneId in
                        let isActive = paneId == model.activePane
                        let isGranted = model.statuses[paneId] == "granted"
                        Button {
                            if paneId != model.activePane {
                                model.onRequestSelectPane?(paneId)
                            }
                        } label: {
                            HStack(spacing: 4) {
                                if isGranted {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 10, weight: .bold))
                                        .foregroundStyle(isActive ? .white : Color.green)
                                } else {
                                    Circle()
                                        .fill(isActive ? Color.white : model.accentColor.opacity(0.65))
                                        .frame(width: 5, height: 5)
                                }
                                Text(model.paneLabel(for: paneId))
                                    .font(.system(size: 11.5, weight: isActive ? .semibold : .medium))
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .foregroundStyle(isActive ? Color.white : Color.primary.opacity(isGranted ? 0.65 : 0.85))
                            .background(
                                Capsule()
                                    .fill(
                                        isActive
                                            ? (isGranted ? successGreen : model.accentColor)
                                            : Color.primary.opacity(model.isDark ? 0.09 : 0.06)
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                    }
                    Spacer(minLength: 0)
                }
            }

            // Hero draggable app card (switches to celebration / next-step bar once newly granted)
            if model.isNewlyGrantedActivePane {
                grantedActionCard
            } else {
                draggableAppCard
            }

            if !model.isNewlyGrantedActivePane && model.cancelCount >= 2 {
                Text(model.copy.fallbackHint)
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 2)
            }
        }
    }

    private var draggableAppCard: some View {
        NativeDragCardContainer(
            appPath: model.appPath,
            dragIcon: model.appIconImage,
            isEnabled: !model.appPath.isEmpty,
            onPressChange: { pressing in
                withAnimation(.easeOut(duration: 0.12)) {
                    model.isPressingCard = pressing
                }
            },
            onDragStart: {
                model.dragPhase = .dragging
                model.onDragStateChanged?(true)
                EventEmitter.emit(["type": "drag_started", "pane": model.activePane])
            },
            onDragEnd: { operation in
                model.onDragStateChanged?(false)
                if !operation.isEmpty {
                    model.dragPhase = .droppedWaitingAuth
                    NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
                    EventEmitter.emit(["type": "drop_accepted", "pane": model.activePane])
                } else {
                    model.dragPhase = .idle
                    model.cancelCount += 1
                    EventEmitter.emit(["type": "drop_cancelled", "pane": model.activePane])
                }
            }
        ) {
            HStack(spacing: 12) {
                Image(nsImage: model.appIconImage)
                    .resizable()
                    .interpolation(.high)
                    .frame(width: 44, height: 44)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .shadow(color: Color.black.opacity(model.isDark ? 0.35 : 0.12), radius: 4, y: 2)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(model.bundleName)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        if model.isDevBundle {
                            Text(model.copy.devBadge)
                                .font(.system(size: 10, weight: .semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .foregroundStyle(.secondary)
                                .background(Capsule().fill(Color.primary.opacity(0.08)))
                        }
                    }
                    Text(cardSubtitleText)
                        .font(.system(size: 12))
                        .foregroundStyle(model.dragPhase == .droppedWaitingAuth ? Color.orange : .secondary)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if model.dragPhase == .droppedWaitingAuth {
                    ProgressView()
                        .controlSize(.small)
                        .padding(.trailing, 4)
                } else {
                    HStack(spacing: 7) {
                        Text(model.copy.dragBadge)
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(model.accentColor)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(
                                Capsule().fill(model.accentColor.opacity(model.isDark ? 0.22 : 0.12))
                            )
                        GripDotsView()
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(cardBackground)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(cardStroke, lineWidth: model.dragPhase == .dragging ? 1.5 : 1)
            )
            .scaleEffect(model.isPressingCard ? 0.985 : 1.0)
        }
        .frame(maxWidth: .infinity)
    }

    private var grantedActionCard: some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(Color.green.opacity(model.isDark ? 0.22 : 0.14))
                    .frame(width: 44, height: 44)
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 22))
                    .foregroundStyle(Color.green)
            }

            VStack(alignment: .leading, spacing: 3) {
                Text(model.formatCopy(model.copy.instructionGranted))
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.primary)
                Text(cardSubtitleText)
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if let nextPane = model.nextMissingPane {
                Button {
                    model.onRequestSelectPane?(nextPane)
                } label: {
                    Text(model.formatCopy(model.copy.nextButton, pane: nextPane))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(Capsule().fill(model.accentColor))
                }
                .buttonStyle(.plain)
            } else if model.needsRelaunch {
                Button {
                    model.onRequestRelaunch?()
                } label: {
                    Text(model.copy.relaunchButton)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(Capsule().fill(model.accentColor))
                }
                .buttonStyle(.plain)
            } else {
                Button {
                    model.onRequestReturnToApp?()
                } label: {
                    Text(model.copy.doneButton)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(Capsule().fill(successGreen))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(cardBackground)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(cardStroke, lineWidth: 1)
        )
    }

    private func circleIconButton(systemName: String, tooltip: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(.secondary)
                .frame(width: 24, height: 24)
                .background(
                    Circle().fill(Color.primary.opacity(model.isDark ? 0.10 : 0.06))
                )
        }
        .buttonStyle(.plain)
        .help(tooltip)
    }
}

// MARK: - CoreGraphics System Settings Window Tracker (Zero TCC Permissions Required)

@MainActor
final class SettingsWindowTracker {
    private let bundleIdentifier = "com.apple.systempreferences"
    private let pollInterval: TimeInterval = 1.0 / 30.0
    private let missThreshold = 18

    private var timer: Timer?
    private var hadWindow = false
    private var consecutiveMisses = 0
    private(set) var lastFrame: CGRect?

    var onFrameUpdate: ((CGRect) -> Void)?
    var onSettingsClosed: (() -> Void)?

    func start() {
        stop()
        timer = Timer.scheduledTimer(withTimeInterval: pollInterval, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.tick()
            }
        }
        timer?.tolerance = pollInterval * 0.25
        tick()
    }

    func stop() {
        timer?.invalidate()
        timer = nil
        hadWindow = false
        consecutiveMisses = 0
        lastFrame = nil
    }

    private func tick() {
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleIdentifier).first,
              !app.isTerminated
        else {
            handleMiss()
            return
        }

        if let frame = resolveMainWindowFrame(pid: app.processIdentifier) {
            hadWindow = true
            consecutiveMisses = 0
            if lastFrame == nil || frameChangedSignificantly(lastFrame!, frame) {
                lastFrame = frame
                onFrameUpdate?(frame)
            }
        } else {
            handleMiss()
        }
    }

    private func handleMiss() {
        guard hadWindow else { return }
        consecutiveMisses += 1
        if consecutiveMisses >= missThreshold {
            stop()
            onSettingsClosed?()
        }
    }

    private func frameChangedSignificantly(_ a: CGRect, _ b: CGRect) -> Bool {
        abs(a.origin.x - b.origin.x) > 0.5 ||
        abs(a.origin.y - b.origin.y) > 0.5 ||
        abs(a.width - b.width) > 0.5 ||
        abs(a.height - b.height) > 0.5
    }

    private func resolveMainWindowFrame(pid: pid_t) -> CGRect? {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }

        return list
            .filter { win in
                guard let ownerPid = win[kCGWindowOwnerPID as String] as? pid_t, ownerPid == pid else { return false }
                let layer = win[kCGWindowLayer as String] as? Int ?? 0
                let alpha = win[kCGWindowAlpha as String] as? Double ?? 1.0
                return layer == 0 && alpha > 0
            }
            .compactMap { win -> CGRect? in
                guard let boundsDict = win[kCGWindowBounds as String] as? NSDictionary,
                      let cgRect = CGRect(dictionaryRepresentation: boundsDict),
                      cgRect.width > 320, cgRect.height > 240
                else { return nil }
                return convertTopLeftCGToAppKit(cgRect)
            }
            .max { ($0.width * $0.height) < ($1.width * $1.height) }
    }

    private func convertTopLeftCGToAppKit(_ cgRect: CGRect) -> CGRect {
        let screens = NSScreen.screens.compactMap { screen -> (appKit: CGRect, cg: CGRect)? in
            guard let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
                return nil
            }
            return (appKit: screen.frame, cg: CGDisplayBounds(CGDirectDisplayID(num.uint32Value)))
        }
        let bestScreen = screens
            .filter { $0.cg.intersects(cgRect) }
            .max { lhs, rhs in
                let a = lhs.cg.intersection(cgRect)
                let b = rhs.cg.intersection(cgRect)
                return (a.width * a.height) < (b.width * b.height)
            }
        guard let screen = bestScreen else { return cgRect }
        let localX = cgRect.minX - screen.cg.minX
        let localY = cgRect.minY - screen.cg.minY
        return CGRect(
            x: screen.appKit.minX + localX,
            y: screen.appKit.maxY - localY - cgRect.height,
            width: cgRect.width,
            height: cgRect.height
        )
    }
}

// MARK: - Floating NSPanel Controller

private final class FloatingGuidePanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class FloatingGuideController {
    private let model = PermissionGuideModel()
    private let tracker = SettingsWindowTracker()
    private let panel: FloatingGuidePanel
    private let hostingView: NSHostingView<PermissionGuidePanelView>
    private let sizingView: NSHostingView<PermissionGuidePanelView>
    private var hasPositionedOnSettings = false
    private var lastSettingsFrame: CGRect?
    private var frontmostObserver: NSObjectProtocol?
    private var autoAdvanceWorkItem: DispatchWorkItem?

    private let sidebarWidth: CGFloat = 230
    private let edgeInset: CGFloat = 12
    private let panelGap: CGFloat = 10
    private var lastEmittedPanelFrame: NSRect?

    init() {
        let rootView = PermissionGuidePanelView(model: model)
        self.hostingView = NSHostingView(rootView: rootView)
        self.sizingView = NSHostingView(rootView: rootView)
        if #available(macOS 13.3, *) {
            self.hostingView.sizingOptions = []
            self.sizingView.sizingOptions = []
        }

        self.panel = FloatingGuidePanel(
            contentRect: NSRect(x: 0, y: 0, width: 420, height: 132),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.animationBehavior = .utilityWindow
        panel.contentView = hostingView

        wireCallbacks()
    }

    private func wireCallbacks() {
        model.onDragStateChanged = { [weak self] dragging in
            guard let self else { return }
            self.panel.ignoresMouseEvents = dragging
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.15
                self.panel.animator().alphaValue = dragging ? 0.72 : 1.0
            }
        }

        model.onRequestSelectPane = { [weak self] pane in
            self?.cancelAutoAdvance()
            EventEmitter.emit(["type": "select_pane", "pane": pane])
        }

        model.onRequestReopenSettings = { [weak self] in
            guard let self else { return }
            EventEmitter.emit(["type": "reopen_settings", "pane": self.model.activePane])
        }

        model.onRequestRevealFinder = {
            EventEmitter.emit(["type": "reveal_in_finder"])
        }

        model.onRequestRelaunch = {
            EventEmitter.emit(["type": "relaunch_app"])
        }

        model.onRequestReturnToApp = { [weak self] in
            EventEmitter.emit(["type": "return_to_app"])
            self?.close(reason: "user")
        }

        model.onRequestClose = { [weak self] reason in
            self?.close(reason: reason)
        }

        model.onLayoutChanged = { [weak self] in
            guard let self else { return }
            DispatchQueue.main.async {
                if let frame = self.lastSettingsFrame {
                    self.positionPanel(relativeTo: frame, animateEntrance: false)
                } else if self.panel.isVisible {
                    self.resizeWaitingPanel()
                }
                self.scheduleAutoAdvanceIfNeeded()
            }
        }

        tracker.onFrameUpdate = { [weak self] settingsFrame in
            guard let self else { return }
            let wasWaiting = self.model.isAwaitingSettings
            self.lastSettingsFrame = settingsFrame
            if wasWaiting {
                self.model.isAwaitingSettings = false
                EventEmitter.emit([
                    "type": "tracking",
                    "found": true,
                    "frame": [settingsFrame.origin.x, settingsFrame.origin.y, settingsFrame.width, settingsFrame.height],
                ])
                // Allow SwiftUI one turn to commit the active drag view before measuring final panel height.
                DispatchQueue.main.async { [weak self] in
                    guard let self, let latest = self.lastSettingsFrame else { return }
                    self.positionPanel(relativeTo: latest, animateEntrance: !self.hasPositionedOnSettings)
                    self.hasPositionedOnSettings = true
                }
                return
            }
            self.positionPanel(relativeTo: settingsFrame, animateEntrance: !self.hasPositionedOnSettings)
            self.hasPositionedOnSettings = true
        }

        tracker.onSettingsClosed = { [weak self] in
            self?.close(reason: "settings_closed")
        }

        frontmostObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            let isSettings = app?.bundleIdentifier == "com.apple.systempreferences"
            Task { @MainActor [weak self] in
                self?.model.isSettingsFrontmost = isSettings
            }
        }
    }

    func handle(command: IncomingCommand) {
        switch command.type {
        case "show":
            cancelAutoAdvance()
            model.apply(command: command)
            updateFrontmostFlag()
            if let frame = tracker.lastFrame {
                model.isAwaitingSettings = false
                positionPanel(relativeTo: frame, animateEntrance: !panel.isVisible)
                hasPositionedOnSettings = true
            } else {
                model.isAwaitingSettings = true
                showWaitingCentered()
                tracker.start()
            }
        case "update":
            model.apply(command: command)
            updateFrontmostFlag()
        case "close":
            close(reason: "command")
        default:
            break
        }
    }

    private func updateFrontmostFlag() {
        let front = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        model.isSettingsFrontmost = (front == "com.apple.systempreferences")
    }

    private func showWaitingCentered() {
        let width: CGFloat = 340
        let height = measuredHeight(for: width)
        let screenFrame = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let target = NSRect(
            x: screenFrame.midX - width / 2,
            y: screenFrame.midY - height / 2,
            width: width,
            height: height
        )
        panel.setFrame(target, display: true)
        panel.alphaValue = 1
        panel.orderFrontRegardless()
    }

    private func resizeWaitingPanel() {
        let width = panel.frame.width
        let height = measuredHeight(for: width)
        var frame = panel.frame
        frame.origin.y += (frame.height - height)
        frame.size.height = height
        panel.setFrame(frame, display: true)
    }

    private func measuredHeight(for width: CGFloat) -> CGFloat {
        if model.isAwaitingSettings {
            return max(58, min(model.measuredContentHeight, 72))
        }
        if model.hasMeasuredActiveBody && model.measuredContentHeight > 90 {
            return model.measuredContentHeight
        }
        let estimate: CGFloat = (model.queue.count > 1 ? 168 : 134) + (model.cancelCount >= 2 ? 32 : 0)
        return estimate
    }

    private func positionPanel(relativeTo settingsFrame: CGRect, animateEntrance: Bool) {
        let screen = screenContaining(settingsFrame) ?? NSScreen.main ?? NSScreen.screens.first
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)

        let desiredWidth = min(max(settingsFrame.width - sidebarWidth - 16, 392), 472)
        let height = measuredHeight(for: desiredWidth)

        let placement: DockPlacement
        var originX: CGFloat
        var originY: CGFloat

        let belowY = settingsFrame.minY - height - panelGap
        if belowY >= visible.minY + edgeInset {
            placement = .below
            originX = settingsFrame.maxX - desiredWidth - 10
            originY = belowY
        } else if settingsFrame.maxX + panelGap + desiredWidth + edgeInset <= visible.maxX {
            placement = .besideRight
            originX = settingsFrame.maxX + panelGap
            originY = max(visible.minY + edgeInset, min(settingsFrame.minY + 40, visible.maxY - height - edgeInset))
        } else if settingsFrame.minX - panelGap - desiredWidth - edgeInset >= visible.minX {
            placement = .besideLeft
            originX = settingsFrame.minX - panelGap - desiredWidth
            originY = max(visible.minY + edgeInset, min(settingsFrame.minY + 40, visible.maxY - height - edgeInset))
        } else {
            placement = .bottomInset
            originX = settingsFrame.maxX - desiredWidth - 14
            originY = visible.minY + edgeInset
        }

        originX = max(visible.minX + edgeInset, min(originX, visible.maxX - desiredWidth - edgeInset))
        originY = max(visible.minY + edgeInset, min(originY, visible.maxY - height - edgeInset))

        if model.dockPlacement != placement {
            model.dockPlacement = placement
        }

        let targetFrame = NSRect(x: round(originX), y: round(originY), width: round(desiredWidth), height: round(height))
        if lastEmittedPanelFrame == nil ||
            abs(lastEmittedPanelFrame!.origin.x - targetFrame.origin.x) > 1 ||
            abs(lastEmittedPanelFrame!.origin.y - targetFrame.origin.y) > 1 ||
            abs(lastEmittedPanelFrame!.width - targetFrame.width) > 1 ||
            abs(lastEmittedPanelFrame!.height - targetFrame.height) > 1 {
            lastEmittedPanelFrame = targetFrame
            EventEmitter.emit([
                "type": "panel_frame",
                "placement": String(describing: placement),
                "frame": [targetFrame.origin.x, targetFrame.origin.y, targetFrame.width, targetFrame.height],
            ])
        }
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

        if animateEntrance && !reduceMotion {
            let startFrame = NSRect(
                x: targetFrame.origin.x,
                y: targetFrame.origin.y - 14,
                width: targetFrame.width,
                height: targetFrame.height
            )
            panel.alphaValue = 0
            panel.setFrame(startFrame, display: true)
            panel.orderFrontRegardless()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.28
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                panel.animator().alphaValue = 1
                panel.animator().setFrame(targetFrame, display: true)
            }
        } else {
            panel.alphaValue = 1
            panel.setFrame(targetFrame, display: true)
            panel.orderFrontRegardless()
        }
    }

    private func screenContaining(_ rect: CGRect) -> NSScreen? {
        NSScreen.screens
            .filter { $0.frame.intersects(rect) }
            .max { lhs, rhs in
                let a = lhs.frame.intersection(rect)
                let b = rhs.frame.intersection(rect)
                return (a.width * a.height) < (b.width * b.height)
            }
    }

    private func scheduleAutoAdvanceIfNeeded() {
        cancelAutoAdvance()
        guard model.isActivePaneGranted,
              model.grantedDuringSession.contains(model.activePane),
              let nextPane = model.nextMissingPane
        else { return }

        let work = DispatchWorkItem { [weak self] in
            guard let self, self.model.isActivePaneGranted else { return }
            EventEmitter.emit(["type": "select_pane", "pane": nextPane])
        }
        autoAdvanceWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.4, execute: work)
    }

    private func cancelAutoAdvance() {
        autoAdvanceWorkItem?.cancel()
        autoAdvanceWorkItem = nil
    }

    func close(reason: String) {
        cancelAutoAdvance()
        tracker.stop()
        hasPositionedOnSettings = false
        lastSettingsFrame = nil
        lastEmittedPanelFrame = nil
        panel.ignoresMouseEvents = false

        let finish = {
            self.panel.orderOut(nil)
            EventEmitter.emit(["type": "closed", "reason": reason])
        }

        if panel.isVisible && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.16
                self.panel.animator().alphaValue = 0
            }, completionHandler: {
                Task { @MainActor in finish() }
            })
        } else {
            finish()
        }
    }
}

// MARK: - Entry Point

if CommandLine.arguments.contains("--smoke") {
    print("ramulus-permission-guide 1.0.0")
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let controller: FloatingGuideController = MainActor.assumeIsolated {
    FloatingGuideController()
}
EventEmitter.emit(["type": "ready"])

DispatchQueue.global(qos: .userInitiated).async {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let data = trimmed.data(using: .utf8) else { continue }
        do {
            let cmd = try JSONDecoder().decode(IncomingCommand.self, from: data)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    controller.handle(command: cmd)
                }
            }
        } catch {
            EventEmitter.emit(["type": "error", "message": "invalid_command"])
        }
    }
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            controller.close(reason: "eof")
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
            NSApplication.shared.terminate(nil)
        }
    }
}

app.run()
