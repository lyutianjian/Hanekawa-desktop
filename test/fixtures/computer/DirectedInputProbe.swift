import AppKit
import CoreGraphics

private let marker: Int64 = 48237031
private let probeText = "后台 English 😀"

@main struct DirectedInputProbe {
    @MainActor static func main() throws {
        let arguments = Array(CommandLine.arguments.dropFirst())
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        switch arguments.first {
        case "receive", "receive-keyboard":
            guard arguments.count == 2 else { exit(2) }
            let output = URL(fileURLWithPath: arguments[1])
            let probeEditor = arguments.first == "receive-keyboard"
            let editor = NSTextView(frame: NSRect(x: 0, y: 0, width: 300, height: 120))
            var window: NSWindow?
            if probeEditor {
                app.setActivationPolicy(.accessory)
                let probeWindow = NSWindow(contentRect: NSRect(x: 30, y: 80, width: 300, height: 120),
                                           styleMask: [.titled, .closable], backing: .buffered, defer: false)
                probeWindow.title = "Hanekawa Directed Input Probe"
                probeWindow.contentView = editor
                probeWindow.orderBack(nil)
                probeWindow.makeFirstResponder(editor)
                window = probeWindow
            }
            var counts: [String: Int] = [:]
            var activations = 0
            let names: [NSEvent.EventType: String] = [.keyDown: "keyDown", .keyUp: "keyUp",
                .leftMouseDown: "mouseDown", .leftMouseUp: "mouseUp", .scrollWheel: "scroll"]
            func writeState() {
                let status: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier,
                    "active": app.isActive, "activations": activations, "events": counts, "hasKeyWindow": window?.isKeyWindow ?? false,
                    "editorMatched": probeEditor && editor.string == probeText, "editorCodeUnits": editor.string.utf16.count]
                do { try JSONSerialization.data(withJSONObject: status).write(to: output, options: .atomic) }
                catch { fputs("Could not write the isolated event probe state.\n", stderr); exit(1) }
            }
            guard let monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .leftMouseDown, .leftMouseUp, .scrollWheel], handler: { event in
                if event.cgEvent?.getIntegerValueField(.eventSourceUserData) == marker, let name = names[event.type] {
                    counts[name, default: 0] += 1
                    writeState()
                    if probeEditor && (event.type == .keyDown || event.type == .keyUp) { return event }
                    return nil
                }
                return event
            }) else { exit(1) }
            let textChanged = NotificationCenter.default.addObserver(forName: NSText.didChangeNotification, object: editor, queue: .main) { _ in
                MainActor.assumeIsolated { writeState() }
            }
            let becameActive = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: app, queue: .main) { _ in
                MainActor.assumeIsolated { activations += 1; writeState() }
            }
            writeState()
            withExtendedLifetime((monitor, textChanged, becameActive, window)) { app.run() }
        case "send", "send-keyboard":
            guard arguments.count == 3 else { exit(2) }
            let keyboardOnly = arguments.first == "send-keyboard"
            guard let pid = pid_t(arguments[1]), let target = NSRunningApplication(processIdentifier: pid),
                  target.bundleIdentifier == arguments[2], arguments[2].hasPrefix("com.hanekawa.computerprobe."),
                  target.activationPolicy == (keyboardOnly ? .accessory : .prohibited), !target.isActive, CGPreflightPostEventAccess(),
                  let source = CGEventSource(stateID: .privateState) else { exit(77) }
            let before = CGEvent(source: nil)?.location
            func post(_ event: CGEvent) {
                event.flags = []
                event.setIntegerValueField(.eventSourceUserData, value: marker)
                event.postToPid(pid)
            }
            for glyph in keyboardOnly ? probeText : "a" {
                guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                      let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else { exit(1) }
                let units = Array(String(glyph).utf16)
                for event in [down, up] {
                    units.withUnsafeBufferPointer { event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: $0.baseAddress) }
                    post(event)
                }
                // Keep event pairs distinct and let the inactive editor drain its queue.
                if keyboardOnly { Thread.sleep(forTimeInterval: 0.025) }
            }
            if !keyboardOnly {
                let point = CGPoint(x: -10_000, y: -10_000)
                guard let mouseDown = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
                      let mouseUp = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left),
                      let scroll = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 1, wheel1: 4, wheel2: 0, wheel3: 0) else { exit(1) }
                scroll.location = point
                for event in [mouseDown, mouseUp, scroll] {
                    post(event)
                    Thread.sleep(forTimeInterval: 0.025)
                }
            }
            let after = CGEvent(source: nil)?.location
            let report = ["cursorSampleAvailable": before != nil && after != nil,
                          "cursorStayedAtSampledPosition": before != nil && before == after]
            print(String(decoding: try JSONSerialization.data(withJSONObject: report, options: .sortedKeys), as: UTF8.self))
        default: exit(2)
        }
    }
}
