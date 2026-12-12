import Foundation
import ApplicationServices

private func unicodeKeyEvents(_ text: String) throws -> (CGEvent, CGEvent) {
    let units = Array(text.utf16)
    guard let down = CGEvent(keyboardEventSource: inputSource, virtualKey: ["\n", "\r", "\r\n"].contains(text) ? 36 : 0, keyDown: true),
          let up = CGEvent(keyboardEventSource: inputSource, virtualKey: ["\n", "\r", "\r\n"].contains(text) ? 36 : 0, keyDown: false) else {
        throw failure("NATIVE_ERROR", "Cannot create Unicode key events.")
    }
    for event in [down, up] {
        // Unicode content is independent of modifiers held by the user.
        event.flags = []
        units.withUnsafeBufferPointer { event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: $0.baseAddress) }
        var count = 0
        var recovered = [UniChar](repeating: 0, count: units.count)
        recovered.withUnsafeMutableBufferPointer {
            event.keyboardGetUnicodeString(maxStringLength: units.count, actualStringLength: &count, unicodeString: $0.baseAddress)
        }
        guard count == units.count, recovered == units else { throw failure("UNSUPPORTED", "macOS could not encode the complete Unicode key event.") }
    }
    return (down, up)
}

@MainActor private func dispatchText(_ text: String, delayMs: Int, startBy: TimeInterval? = nil, checkFocus: () throws -> Void,
                                     dispatch: (String) throws -> Void) async throws {
    var dispatched = 0
    do {
        for character in text {
            let value = String(character)
            try checkFocus()
            // Focus preparation and the very first AX check can consume the
            // host's remaining margin. Never apply this admission test mid-text.
            if dispatched == 0, let startBy, ProcessInfo.processInfo.systemUptime >= startBy {
                throw failure("INPUT_BUDGET", "Background type_text has too little time after focus checks. Increase timeoutMs or split the text.")
            }
            try dispatch(value)
            dispatched += value.utf16.count
            if delayMs > 0 { try await Task.sleep(nanoseconds: UInt64(delayMs) * 1_000_000) }
            else { await Task.yield() }
        }
    } catch let error as BridgeFailure {
        throw failure(error.code, "Unicode input stopped after dispatching \(dispatched) UTF-16 units (not readback verification). \(error.message)", dispatched > 0 ? "unknown" : error.delivery)
    }
}

@MainActor func sendUnicodeText(_ text: String, delayMs: Int = 0, startBy: TimeInterval? = nil, checkFocus: () throws -> Void,
                                 post: (CGEvent) -> Void) async throws {
    try await dispatchText(text, delayMs: delayMs, startBy: startBy, checkFocus: checkFocus) { glyph in
        let (down, up) = try unicodeKeyEvents(glyph)
        // No suspension or fallible work between the paired events.
        post(down); post(up)
    }
}

@MainActor func testKeyboardInput() async throws {
    let samples = ["中文 English 😀 e\u{301}\nSecond line", String(repeating: "👨‍👩‍👧‍👦", count: 200), "x" + String(repeating: "\u{301}", count: 100)]
    for text in samples {
        var dispatched: [String] = []
        try await dispatchText(text, delayMs: 0, checkFocus: {}) { dispatched.append($0) }
        precondition(dispatched.map { $0.utf16.count } == text.map { String($0).utf16.count })
        precondition(Array(dispatched.joined().utf16) == Array(text.utf16))
    }
    for key in ["cmd+tab", "cmd+space", "cmd+q", "ctrl+cmd+q", "cmd+h", "cmd+m",
                "cmd+alt+escape", "cmd+shift+4", "ctrl+up", "f3", "f4", "ctrl+f2", "cmd+alt+d"] {
        let (code, flags) = try parseKey(key)
        precondition(isBackgroundBlockedShortcut(code: code, flags: flags))
    }
    for key in ["cmd+a", "cmd+c", "cmd+v", "cmd+z", "cmd+f", "cmd+s", "cmd+w", "q"] {
        let (code, flags) = try parseKey(key)
        precondition(!isBackgroundBlockedShortcut(code: code, flags: flags))
    }
    for (name, code) in [("Super_L", 55), ("Control_R", 62), ("KP_9", 92), ("F20", 90)] {
        let parsed = try parseKey(name)
        precondition(parsed.0 == CGKeyCode(code) && parsed.1.isEmpty)
    }
    for count in [2000, 4096] {
        var checked = false
        do {
            try await dispatchText(String(repeating: "x", count: count), delayMs: 15, startBy: 0,
                                   checkFocus: { checked = true }, dispatch: { _ in preconditionFailure("Sent a key after the start deadline") })
            preconditionFailure("An expired typing budget must fail")
        } catch let error as BridgeFailure {
            precondition(checked && error.code == "INPUT_BUDGET" && error.delivery == "not_delivered")
        }
    }
    for failAt in [0, 2] {
        var checks = 0
        var posted = 0
        do {
            try await dispatchText("甲😀乙丙", delayMs: 0, checkFocus: {
                defer { checks += 1 }
                if checks == failAt { throw failure("WINDOW_CHANGED", "Injected focus change.") }
            }, dispatch: { _ in posted += 1 })
            preconditionFailure("Focus change must stop input")
        } catch let error as BridgeFailure {
            precondition(error.code == "WINDOW_CHANGED")
            precondition(posted == failAt)
            precondition(error.delivery == (failAt == 0 ? "not_delivered" : "unknown"))
            precondition(error.message.contains("dispatching \(failAt == 0 ? 0 : 3) UTF-16 units"))
        }
    }
}

func parseKey(_ key: String) throws -> (CGKeyCode, CGEventFlags) {
    var parts = key.lowercased().split(separator: "+", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
    guard let last = parts.popLast(), !last.isEmpty else { throw failure("INVALID_INPUT", "Invalid key combination.") }
    var flags: CGEventFlags = []
    for modifier in parts {
        switch modifier {
        case "cmd", "command", "super", "meta", "super_l", "super_r": flags.insert(.maskCommand)
        case "ctrl", "control", "control_l", "control_r": flags.insert(.maskControl)
        case "alt", "option", "alt_l", "alt_r": flags.insert(.maskAlternate)
        case "shift", "shift_l", "shift_r": flags.insert(.maskShift)
        default: throw failure("INVALID_INPUT", "Unknown key modifier.")
        }
    }
    var codes: [String: CGKeyCode] = ["a":0,"s":1,"d":2,"f":3,"h":4,"g":5,"z":6,"x":7,"c":8,"v":9,"b":11,"q":12,"w":13,"e":14,"r":15,"y":16,"t":17,"1":18,"2":19,"3":20,"4":21,"6":22,"5":23,"=":24,"9":25,"7":26,"-":27,"8":28,"0":29,
        "]":30,"o":31,"u":32,"[":33,"i":34,"p":35,"return":36,"enter":36,"l":37,"j":38,"'":39,"k":40,";":41,"\\":42,",":43,"/":44,"n":45,"m":46,".":47,"tab":48,"space":49,"`":50,"backspace":51,"escape":53,"esc":53,"home":115,"pageup":116,"delete":117,"end":119,"pagedown":121,"left":123,"right":124,"down":125,"up":126,
        "super_l":55,"super_r":54,"shift_l":56,"shift_r":60,"alt_l":58,"alt_r":61,"control_l":59,"control_r":62,
        "prior":116,"next":121,"page_up":116,"page_down":121,"kp_enter":76]
    for (i, code) in [122,120,99,118,96,97,98,100,101,109,103,111,105,107,113,106,64,79,80,90].enumerated() { codes["f\(i + 1)"] = CGKeyCode(code) }
    for (i, code) in [82,83,84,85,86,87,88,89,91,92].enumerated() { codes["kp_\(i)"] = CGKeyCode(code) }
    guard let code = codes[last] else { throw failure("INVALID_INPUT", "Unsupported key. Use type_text for Unicode text.") }
    return (code, flags)
}

/// System-global and app-lifecycle shortcuts that must never execute in the background
/// (or silently auto-pass without explicit `foreground: true`).
func isBackgroundBlockedShortcut(code: CGKeyCode, flags: CGEventFlags) -> Bool {
    if flags.contains(.maskCommand) {
        switch code {
        case 48, 49: return true          // Cmd+Tab, Cmd+Space
        case 12, 4, 46: return true       // Cmd+Q (incl. Ctrl+Cmd+Q), Cmd+H, Cmd+M
        case 53 where flags.contains(.maskAlternate): return true // Cmd+Opt+Esc
        case 20, 21, 23: return flags.contains(.maskShift) // Cmd+Shift+3/4/5
        case 2 where flags.contains(.maskAlternate): return true // Cmd+Opt+D
        default: break
        }
    }
    if [99, 118].contains(code) { return true } // Mission Control and Launchpad key positions
    if flags.contains(.maskControl) {
        return [123, 124, 125, 126, 120, 99, 118, 96, 97, 98, 100].contains(code)
    }
    return false
}

func parseHeldModifiers(_ input: String?) throws -> [(CGKeyCode, CGEventFlags)] {
    guard let input else { return [] }
    let (_, flags) = try parseKey(input + "+a")
    let modifiers: [(CGKeyCode, CGEventFlags)] = [(55, .maskCommand), (59, .maskControl), (58, .maskAlternate), (56, .maskShift)]
    return modifiers.filter { flags.contains($0.1) }
}

func holdKey(_ code: CGKeyCode, flags: CGEventFlags, releaseFlags: CGEventFlags? = nil, pid: pid_t?, windowID: CGWindowID = 0) throws {
    guard let down = CGEvent(keyboardEventSource: inputSource, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: inputSource, virtualKey: code, keyDown: false) else { throw failure("NATIVE_ERROR", "Cannot create key events.") }
    down.flags = flags; up.flags = releaseFlags ?? flags
    if let pid {
        try holdLedger.hold(down: { postDirected(down, to: pid, windowID: windowID) },
                            release: { postDirected(up, to: pid, windowID: windowID) })
    } else {
        try holdLedger.hold(down: { postInput(down, to: nil) }, release: { postInput(up, to: nil) })
    }
}
