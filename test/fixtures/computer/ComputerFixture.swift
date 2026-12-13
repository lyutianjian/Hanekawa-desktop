import AppKit

// Deliberately acknowledges AX focus writes without transferring keyboard focus.
// A successful AX setter alone must never authorize typing into this view.
final class FocusIgnoringTextView: NSTextView {
    override func setAccessibilityFocused(_ accessibilityFocused: Bool) {}
}

// Observe AppKit routing without changing the key-equivalent or responder path.
final class DiagnosticTextView: NSTextView {
    var selectAllCalls = 0
    override func selectAll(_ sender: Any?) {
        selectAllCalls += 1
        super.selectAll(sender)
    }
}

let secureSentinel = "FIXTURE_SECRET_DO_NOT_LOG_9X"
let compactItems = (0..<4).map { "item-\($0)" }

@MainActor final class FixtureWindow: NSObject, NSWindowDelegate, NSTableViewDataSource {
    let name: String
    let window: NSWindow
    let text = DiagnosticTextView()
    let refusesFocus = FocusIgnoringTextView()
    let password = NSSecureTextField()
    let counter = NSTextField(labelWithString: "Count: 0")
    let delayed = NSTextField(labelWithString: "Delayed: 0")
    let table = NSTableView()
    var buttons: [String: NSButton] = [:]
    var count = 0
    var incrementEvents: [[String: Any]] = []
    var delayedCount = 0
    var pendingDelay = false
    var busy = false
    var generation = 0
    var items = compactItems
    var insertions = 0
    var openPanel: NSOpenPanel?
    var sheet: NSAlert?
    var pendingSheet = false
    var sheetInput: NSTextField?
    var sheetText = ""
    var save: (() -> Void)?

    init(name: String, origin: NSPoint) {
        self.name = name
        window = NSWindow(contentRect: NSRect(origin: origin, size: NSSize(width: 660, height: 688)),
                          styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        super.init()
        window.title = "Hanekawa Computer Fixture — \(name)"
        window.isReleasedWhenClosed = false
        window.delegate = self
        let content = window.contentView!
        counter.frame = NSRect(x: 20, y: 648, width: 250, height: 24)
        delayed.frame = NSRect(x: 300, y: 648, width: 250, height: 24)
        content.addSubview(counter)
        content.addSubview(delayed)

        let commands = [("increment", "Increment"), ("delay", "Delayed update"), ("sheet", "Show sheet"),
                        ("insert", "Insert row"), ("reverse", "Reverse rows"), ("replace", "Replace control"),
                        ("move", "Move window"), ("close", "Close window"), ("busy", "Block AX for two seconds"),
                        ("long", "Long list"), ("compact", "Reset compact list"), ("panel", "Open fixture folder")]
        for (index, command) in commands.enumerated() {
            addButton(command.0, title: command.1,
                      frame: NSRect(x: 20 + (index % 3) * 210, y: 605 - (index / 3) * 38, width: 200, height: 30))
        }

        let editor = NSScrollView(frame: NSRect(x: 20, y: 332, width: 620, height: 135))
        editor.hasVerticalScroller = true
        editor.borderType = .bezelBorder
        text.frame = NSRect(x: 0, y: 0, width: 600, height: 130)
        text.isRichText = false
        text.isVerticallyResizable = true
        text.autoresizingMask = [.width]
        text.textContainer?.widthTracksTextView = true
        text.setAccessibilityLabel("Editable text")
        text.setAccessibilityIdentifier("fixture-text")
        editor.documentView = text
        content.addSubview(editor)

        refusesFocus.frame = NSRect(x: 20, y: 290, width: 620, height: 28)
        refusesFocus.isRichText = false
        refusesFocus.setAccessibilityLabel("Refuses keyboard focus")
        content.addSubview(refusesFocus)

        password.frame = NSRect(x: 20, y: 255, width: 620, height: 28)
        password.stringValue = secureSentinel
        password.setAccessibilityLabel("Secure input")
        content.addSubview(password)

        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("item"))
        column.width = 590
        table.addTableColumn(column)
        #if COMPUTER_BENCHMARK
        column.width = 280
        let cost = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("cost"))
        cost.width = 280
        table.addTableColumn(cost)
        #endif
        table.headerView = nil
        table.rowHeight = 24
        table.dataSource = self
        table.setAccessibilityLabel("Fixture list")
        let list = NSScrollView(frame: NSRect(x: 20, y: 20, width: 620, height: 225))
        list.hasVerticalScroller = true
        list.borderType = .bezelBorder
        list.documentView = table
        content.addSubview(list)
        table.reloadData()
    }

    func addButton(_ id: String, title: String, frame: NSRect) {
        let button = NSButton(title: title, target: self, action: #selector(pressed(_:)))
        button.identifier = NSUserInterfaceItemIdentifier(id)
        button.setAccessibilityIdentifier("fixture-\(id)")
        button.frame = frame
        window.contentView!.addSubview(button)
        buttons[id] = button
    }

    @objc func pressed(_ sender: NSButton) {
        switch sender.identifier?.rawValue {
        case "increment":
            count += 1
            counter.stringValue = "Count: \(count)"
            var facts: [String: Any] = ["count": count, "timestamp": ProcessInfo.processInfo.systemUptime]
            if let event = NSApp.currentEvent { facts["currentEventType"] = event.type.rawValue }
            incrementEvents.append(facts)
            if incrementEvents.count > 12 { incrementEvents.removeFirst() }
        case "delay":
            guard !pendingDelay else { return }
            pendingDelay = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.65) { [weak self] in
                guard let self else { return }
                self.delayedCount += 1
                self.pendingDelay = false
                self.delayed.stringValue = "Delayed: \(self.delayedCount)"
                self.save?()
            }
        case "panel":
            let panel = NSOpenPanel()
            panel.directoryURL = URL(fileURLWithPath: CommandLine.arguments[1]).deletingLastPathComponent()
            panel.prompt = "Choose fixture"
            openPanel = panel
            panel.beginSheetModal(for: window) { [weak self] _ in self?.openPanel = nil }
        case "sheet":
            guard sheet == nil, !pendingSheet else { return }
            pendingSheet = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { [weak self] in
                guard let self else { return }
                self.pendingSheet = false
                let alert = NSAlert()
                alert.messageText = "Fixture sheet"
                alert.informativeText = "This sheet belongs only to the isolated test app."
                let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 28))
                field.setAccessibilityLabel("Fixture sheet input")
                alert.accessoryView = field
                self.sheetInput = field
                alert.addButton(withTitle: "Confirm fixture sheet")
                alert.addButton(withTitle: "Dismiss fixture sheet")
                self.sheet = alert
                alert.beginSheetModal(for: self.window) { [weak self] response in
                    if response == .alertFirstButtonReturn { self?.sheetText = field.stringValue }
                    self?.sheetInput = nil
                    self?.sheet = nil
                    self?.save?()
                }
                self.save?()
            }
        case "insert":
            insertions += 1
            items.insert("inserted-\(insertions)", at: 0)
            table.reloadData()
        case "reverse":
            items.reverse()
            table.reloadData()
            #if COMPUTER_BENCHMARK
            table.selectRowIndexes(IndexSet(integer: 1), byExtendingSelection: false)
            #endif
        case "long":
            items = (0..<80).map { "item-\($0)" + String(repeating: "\"", count: 190) }
            table.reloadData()
        case "compact":
            items = compactItems
            table.reloadData()
        case "replace":
            let old = buttons["increment"]!
            let frame = old.frame
            old.removeFromSuperview()
            generation += 1
            addButton("increment", title: "Increment", frame: frame)
        case "move":
            window.setFrameOrigin(NSPoint(x: window.frame.minX + 24, y: window.frame.minY + 16))
        case "close":
            window.performClose(nil)
        case "busy":
            busy = true
            save?()
            // A deliberate real AX stall, only inside this disposable test app.
            Thread.sleep(forTimeInterval: 2)
            busy = false
        default: return
        }
        save?()
    }

    func numberOfRows(in tableView: NSTableView) -> Int { items.count }
    func tableView(_ tableView: NSTableView, objectValueFor tableColumn: NSTableColumn?, row: Int) -> Any? {
        #if COMPUTER_BENCHMARK
        if tableColumn?.identifier.rawValue == "cost" { return "cost-" + items[row].suffix(1) }
        #endif
        return items[row]
    }
    func windowWillClose(_ notification: Notification) { save?() }

    func state() -> [String: Any] {
        ["count": count, "text": text.string, "refusesFocusText": refusesFocus.string, "selection": ["start": text.selectedRange().location, "length": text.selectedRange().length], "sheetText": sheetText, "secureLength": password.stringValue.utf16.count,
         "items": items, "selectedRow": table.selectedRow, "generation": generation,
         "delayedCount": delayedCount, "pendingDelay": pendingDelay, "busy": busy,
         "sheetVisible": sheet != nil, "pendingSheet": pendingSheet, "visible": window.isVisible,
         "focus": ["keyWindow": window.isKeyWindow, "mainWindow": window.isMainWindow,
                   "editable": window.firstResponder === text, "refusesFocus": window.firstResponder === refusesFocus,
                   "secure": window.firstResponder === password],
         "selectAllCalls": text.selectAllCalls,
         "frame": ["x": window.frame.minX, "y": window.frame.minY, "width": window.frame.width, "height": window.frame.height],
         "controls": buttons.keys.sorted()]
    }
}

@MainActor final class FixtureApp: NSObject, NSApplicationDelegate {
    let stateURL: URL
    var keyboardMonitor: Any?
    var keyboardEvents: [[String: Any]] = []
    var selectAllItem: NSMenuItem?
    var panels: [FixtureWindow] = []
    var timer: Timer?
    var previous: Data?
    var pasteAttempts = 0
    var pastedHTML = ""
    var pasteDelayMs = 0.0
    var pasteRestoreMs: Double?

    init(stateURL: URL) { self.stateURL = stateURL }
    func applicationDidFinishLaunching(_ notification: Notification) {
        panels = [FixtureWindow(name: "A", origin: NSPoint(x: 60, y: 80)),
                  FixtureWindow(name: "B", origin: NSPoint(x: 180, y: 120))]
        for panel in panels {
            panel.save = { [weak self] in self?.persist() }
            panel.window.orderFront(nil)
        }
        let menu = NSMenu()
        let appItem = NSMenuItem(title: "Fixture", action: nil, keyEquivalent: "")
        let appMenu = NSMenu(title: "Fixture")
        appMenu.addItem(withTitle: "Quit fixture", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        menu.addItem(appItem)
        let edit = NSMenuItem(title: "Edit", action: nil, keyEquivalent: "")
        let editMenu = NSMenu(title: "Edit")
        selectAllItem = editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let paste = editMenu.addItem(withTitle: "Paste fixture", action: #selector(pasteFixture), keyEquivalent: "v")
        paste.target = self
        edit.submenu = editMenu
        menu.addItem(edit)
        let tests = NSMenuItem(title: "Fixture tests", action: nil, keyEquivalent: "")
        let testsMenu = NSMenu(title: "Fixture tests")
        let show = NSMenuItem(title: "Show sheet in A", action: #selector(menuSheet), keyEquivalent: "")
        show.target = self
        testsMenu.addItem(show)
        tests.submenu = testsMenu
        menu.addItem(tests)
        NSApp.mainMenu = menu
        #if !COMPUTER_BENCHMARK
        keyboardMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .flagsChanged]) { [weak self] event in
            MainActor.assumeIsolated { self?.recordKeyboardEvent(event) }
            return event
        }
        #endif
        persist()
        // AXValue changes need not send delegate callbacks. Read actual controls.
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.persist() }
        }
    }
    @objc func pasteFixture() {
        pasteAttempts += 1
        persist()
        let directory = stateURL.deletingLastPathComponent()
        guard let editor = NSApp.keyWindow?.firstResponder as? NSTextView,
              !FileManager.default.fileExists(atPath: directory.appendingPathComponent("skip-paste-read").path) else { return }
        let started = ContinuousClock.now
        pasteRestoreMs = nil
        Task { @MainActor in
            do { try await Task.sleep(for: .milliseconds(280)) } catch { return }
            let board = NSPasteboard(name: NSPasteboard.Name("org.hanekawa.fixture." + directory.lastPathComponent))
            let generation = board.changeCount
            pasteDelayMs = milliseconds(started.duration(to: .now))
            guard let text = board.string(forType: .string) else { return }
            pastedHTML = board.string(forType: .html) ?? ""
            let readFinished = ContinuousClock.now
            editor.insertText(text, replacementRange: editor.selectedRange())
            while board.changeCount == generation && ContinuousClock.now < readFinished + .milliseconds(200) {
                do { try await Task.sleep(for: .milliseconds(2)) } catch { return }
            }
            if board.changeCount != generation { pasteRestoreMs = milliseconds(readFinished.duration(to: .now)) }
            persist()
        }
    }
    private func milliseconds(_ duration: Duration) -> Double {
        let parts = duration.components
        return Double(parts.seconds) * 1000 + Double(parts.attoseconds) / 1e15
    }
    @objc func menuSheet() { panels[0].buttons["sheet"]?.performClick(nil) }
    func recordKeyboardEvent(_ event: NSEvent) {
        let keyEvent = event.type == .keyDown || event.type == .keyUp
        let commandA = event.keyCode == 0 && event.modifierFlags.contains(.command)
        let commandFlags = event.type == .flagsChanged && [54, 55].contains(event.keyCode)
        guard keyEvent || commandFlags else { return }
        var facts: [String: Any] = ["type": event.type.rawValue, "keyCode": event.keyCode,
            "modifiers": event.modifierFlags.rawValue, "timestamp": event.timestamp,
            "active": NSApp.isActive,
            "editableFocus": panels.contains { $0.window.isKeyWindow && $0.window.firstResponder === $0.text }]
        // NSEvent character accessors are valid only for keyDown/keyUp, never flagsChanged.
        if keyEvent && commandA {
            let ignoringModifiers = event.charactersIgnoringModifiers
            facts["charactersUnits"] = event.characters?.utf16.count ?? 0
            facts["ignoringModifiersUnits"] = ignoringModifiers?.utf16.count ?? 0
            facts["selectAllEquivalent"] = ignoringModifiers?.lowercased() == "a"
        }
        keyboardEvents.append(facts)
        if keyboardEvents.count > 12 { keyboardEvents.removeFirst() }
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func persist() {
        let process = sampleProcessIdentity(ProcessInfo.processInfo.processIdentifier)
        #if COMPUTER_BENCHMARK
        let state: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier,
            "bundleId": Bundle.main.bundleIdentifier ?? "", "ready": true,
            "kernelExecutableMatches": process.identity?.executable == canonicalExecutablePath(Bundle.main.executableURL?.path),
            "sampledAt": Date().timeIntervalSince1970 * 1000,
            "windows": Dictionary(uniqueKeysWithValues: panels.map { ($0.name, $0.state()) })]
        #else
        let selectAllTarget = NSApp.target(forAction: #selector(NSText.selectAll(_:))) as? NSTextView
        let state: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier,
            "bundleId": Bundle.main.bundleIdentifier ?? "", "ready": true,
            "frontmostPID": NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0,
            "pasteAttempts": pasteAttempts, "pastedHTML": pastedHTML, "pasteDelayMs": pasteDelayMs, "pasteRestoreMs": pasteRestoreMs as Any? ?? NSNull(),
            "sampledAt": Date().timeIntervalSince1970 * 1000,
            "processIdentity": process.diagnostics(),
            "kernelExecutableMatches": process.identity?.executable == canonicalExecutablePath(Bundle.main.executableURL?.path),
            "keyboardEvents": keyboardEvents,
            "incrementEvents": Dictionary(uniqueKeysWithValues: panels.map { ($0.name, $0.incrementEvents) }),
            "menuDiagnostics": ["selectAllEnabled": selectAllItem?.isEnabled ?? false,
                "modifiers": selectAllItem?.keyEquivalentModifierMask.rawValue ?? 0,
                "targetIsEditable": panels.contains { $0.text === selectAllTarget }],
            "windows": Dictionary(uniqueKeysWithValues: panels.map { ($0.name, $0.state()) })]
        #endif
        do {
            let data = try JSONSerialization.data(withJSONObject: state, options: [.sortedKeys])
            if data != previous {
                try data.write(to: stateURL, options: .atomic)
                previous = data
            }
        } catch {
            fputs("Fixture state write failed: \(error)\n", stderr)
            NSApp.terminate(nil)
        }
    }
}

@main struct Main {
    @MainActor static func main() {
        guard CommandLine.arguments.count == 2 else {
            fputs("Usage: ComputerFixture <isolated-state.json>\n", stderr)
            exit(2)
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let delegate = FixtureApp(stateURL: URL(fileURLWithPath: CommandLine.arguments[1]))
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
