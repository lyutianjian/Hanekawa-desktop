import AppKit
import ApplicationServices
import CoreGraphics

@MainActor private final class CanvasView: NSView {
    var events: [[String: Any]] = []
    var fill = NSColor(srgbRed: 0.12, green: 0.57, blue: 0.30, alpha: 1)
    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        fill.setFill()
        dirtyRect.fill()
    }

    private func record(_ kind: String, _ event: NSEvent, extra: [String: Any] = [:]) {
        let point = convert(event.locationInWindow, from: nil)
        var record: [String: Any] = ["kind": kind, "x": point.x, "y": point.y]
        record.merge(extra) { _, value in value }
        events.append(record)
    }

    override func mouseDown(with event: NSEvent) { record("down", event, extra: ["count": event.clickCount]) }
    func recordMove(_ event: NSEvent) { record("move", event) }
    override func mouseMoved(with event: NSEvent) { record("hover", event) }
    override func mouseUp(with event: NSEvent) { record("up", event) }
    override func rightMouseDown(with event: NSEvent) { record("right", event) }
    override func mouseDragged(with event: NSEvent) { record("drag", event) }
    override func scrollWheel(with event: NSEvent) {
        record("wheel", event, extra: ["dx": event.scrollingDeltaX, "dy": event.scrollingDeltaY, "precise": event.hasPreciseScrollingDeltas])
    }
}

private final class FixtureWindow: NSWindow {
    override var canBecomeKey: Bool { true }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .mouseMoved { (contentView as? CanvasView)?.recordMove(event) }
        super.sendEvent(event)
    }
}

@MainActor private final class FixturePopover: NSObject {
    let popover = NSPopover()

    override init() {
        super.init()
        let controller = NSViewController()
        controller.view = NSView(frame: NSRect(x: 0, y: 0, width: 140, height: 48))
        let item = NSTextField(labelWithString: "Fixture menu item")
        item.frame = NSRect(x: 12, y: 14, width: 116, height: 20)
        controller.view.addSubview(item)
        popover.contentViewController = controller
        popover.behavior = .transient
    }

    @objc func open(_ button: NSButton) {
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
    }
}

@main struct BackgroundInputFixture {
    @MainActor static func main() {
        let args = CommandLine.arguments
        if args.count == 3, args[1] == "activate", let pid = pid_t(args[2]) {
            guard NSRunningApplication(processIdentifier: pid)?.activate(options: []) == true else { exit(2) }
            return
        }
        if args.count == 3, args[1] == "minimize", let pid = pid_t(args[2]) {
            let target = AXUIElementCreateApplication(pid)
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(target, kAXWindowsAttribute as CFString, &value) == .success,
                  let windows = value as? [AXUIElement], windows.count == 1,
                  AXUIElementSetAttributeValue(windows[0], kAXMinimizedAttribute as CFString, kCFBooleanTrue) == .success else { exit(2) }
            return
        }
        if args.count == 2, args[1] == "window-order" {
            let descriptions = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] ?? []
            let windows = descriptions.map { info in
                ["id": info[kCGWindowNumber as String] ?? 0, "level": info[kCGWindowLayer as String] ?? 0,
                 "pid": info[kCGWindowOwnerPID as String] ?? 0, "title": info[kCGWindowName as String] ?? ""]
            }
            print(String(decoding: try! JSONSerialization.data(withJSONObject: windows), as: UTF8.self))
            return
        }
        guard args.count >= 7, let x = Double(args[3]), let y = Double(args[4]),
              let width = Double(args[5]), let height = Double(args[6]), let screen = NSScreen.screens.first else { exit(2) }
        let role = args[1]
        let observer = role.hasSuffix("observer")
        let targetPIDs = Set(args.dropFirst(7).compactMap { pid_t($0) })
        let output = URL(fileURLWithPath: args[2])
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let primaryScreenTop = screen.frame.maxY
        let frame = NSRect(x: x, y: primaryScreenTop - y - height, width: width, height: height)
        let style: NSWindow.StyleMask = observer ? .borderless : [.titled, .closable, .miniaturizable]
        let window = FixtureWindow(contentRect: frame, styleMask: style,
                              backing: .buffered, defer: false)
        window.title = observer ? "Hanekawa Input Observer" : "Hanekawa AppKit Input Target"
        if role == "pip-target" { window.title = "Hanekawa " + String(repeating: "用于验证标题省略的窗口", count: 14) }
        if role == "pip-secondary" { window.title = "Hanekawa Second Window" }
        let canvas = CanvasView(frame: .zero)
        if observer { canvas.fill = .darkGray }
        window.contentView = canvas
        window.acceptsMouseMovedEvents = !observer
        let menu: FixturePopover? = role == "turn-target" ? FixturePopover() : nil
        if let menu {
            let button = NSButton(title: "Fixture menu", target: menu, action: #selector(FixturePopover.open(_:)))
            button.frame = NSRect(x: 300, y: 54, width: 120, height: 32)
            canvas.addSubview(button)
        }
        if !observer {
            canvas.setAccessibilityElement(true)
            canvas.setAccessibilityRole(.group)
            canvas.setAccessibilityLabel("Fixture canvas")
            canvas.addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: canvas))
        }
        var resigns = 0
        var deactivations = 0
        var cursorStart: CGPoint?
        var maxCursorOffset = 0.0
        let center = NotificationCenter.default
        let keyToken = center.addObserver(forName: NSWindow.didResignKeyNotification, object: window, queue: .main) { _ in
            MainActor.assumeIsolated { resigns += 1 }
        }
        let activeToken = center.addObserver(forName: NSApplication.didResignActiveNotification, object: app, queue: .main) { _ in
            MainActor.assumeIsolated { deactivations += 1 }
        }
        if observer {
            if role == "sheet-observer" { window.level = .statusBar }
            else if role != "z-observer" { window.level = .floating }
            window.makeKeyAndOrderFront(nil)
            app.activate(ignoringOtherApps: true)
        } else {
            window.makeKeyAndOrderFront(nil)
        }
        var panelResult: String?
        let panel: NSOpenPanel? = role == "sheet-target" ? NSOpenPanel() : nil
        if let panel {
            panel.directoryURL = output.deletingLastPathComponent()
            panel.title = "Hanekawa temporary open panel"
            panel.beginSheetModal(for: window) { response in
                panelResult = response == .cancel ? "cancelled" : "accepted"
            }
        }
        let idleFill = canvas.fill
        let timer = Timer(timeInterval: 0.01, repeats: true) { _ in
            MainActor.assumeIsolated {
                let active = NSRunningApplication.current.isActive
                if role == "pip-target" {
                    let fill = active ? NSColor.blue : idleFill
                    if canvas.fill != fill {
                        canvas.fill = fill
                        canvas.needsDisplay = true
                    }
                }
                if observer, let cursor = CGEvent(source: nil)?.location {
                    if cursorStart == nil, active && window.isKeyWindow { cursorStart = cursor }
                    if let cursorStart {
                        maxCursorOffset = max(maxCursorOffset, hypot(cursor.x - cursorStart.x, cursor.y - cursorStart.y))
                    }
                }
                var covered: [pid_t] = []
                if observer, let descriptions = CGWindowListCopyWindowInfo([.optionOnScreenBelowWindow, .excludeDesktopElements], CGWindowID(window.windowNumber))
                    as? [[String: Any]] {
                    let quartzFrame = CGRect(x: window.frame.minX, y: primaryScreenTop - window.frame.maxY,
                                             width: window.frame.width, height: window.frame.height)
                    covered = descriptions.compactMap { info in
                        guard let owner = info[kCGWindowOwnerPID as String] as? pid_t, targetPIDs.contains(owner),
                              let bounds = info[kCGWindowBounds as String] as? NSDictionary,
                              let targetFrame = CGRect(dictionaryRepresentation: bounds as CFDictionary),
                              quartzFrame.contains(targetFrame) else { return nil }
                        return owner
                    }
                }
                var state: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier,
                    "windowID": window.windowNumber, "active": active, "key": window.isKeyWindow,
                    "appKitActive": app.isActive,
                    "resigns": resigns, "deactivations": deactivations, "cursorMeasured": cursorStart != nil,
                    "maxCursorOffset": maxCursorOffset, "events": canvas.events, "coveredPIDs": covered]
                if let panelResult { state["panelResult"] = panelResult }
                if let menu { state["menuOpen"] = menu.popover.isShown }
                do { try JSONSerialization.data(withJSONObject: state).write(to: output, options: .atomic) }
                catch { fputs("Could not write fixture state.\n", stderr); exit(1) }
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        withExtendedLifetime((window, timer, keyToken, activeToken, panel, menu)) { app.run() }
    }
}
