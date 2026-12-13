import AppKit
import ApplicationServices
import Darwin

/// Lazy runtime bridge to ApplicationServices symbols used for directed background
/// pointer routing. Never touched during `--self-test`; missing symbols degrade
/// gracefully to the existing foreground pointer path.
enum DirectedEventSPI {
    typealias SetWindowLocationFn = @convention(c) (CGEvent, CGPoint) -> Void
    typealias GetAXWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
    typealias GetAXActualPidFn = @convention(c) (AXUIElement, UnsafeMutablePointer<pid_t>) -> AXError

    private static let handle: UnsafeMutableRawPointer? = dlopen(
        "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
        RTLD_LAZY | RTLD_LOCAL
    )

    static let setWindowLocation: SetWindowLocationFn? = {
        guard let h = handle, let sym = dlsym(h, "CGEventSetWindowLocation") else { return nil }
        return unsafeBitCast(sym, to: SetWindowLocationFn.self)
    }()

    static let axGetWindow: GetAXWindowFn? = {
        guard let h = handle, let sym = dlsym(h, "_AXUIElementGetWindow") else { return nil }
        return unsafeBitCast(sym, to: GetAXWindowFn.self)
    }()

    static let axGetActualPid: GetAXActualPidFn? = {
        guard let h = handle, let sym = dlsym(h, "_AXUIElementGetActualPid") else { return nil }
        return unsafeBitCast(sym, to: GetAXActualPidFn.self)
    }()

    static var isSupported: Bool { setWindowLocation != nil && axGetWindow != nil && axGetActualPid != nil }
}

struct DirectedWindowTarget {
    let pid: pid_t
    let windowID: CGWindowID
    let frame: CGRect
    let isCatalyst: Bool
}

let cgEventWindowNumberField = CGEventField(rawValue: 51)
private let cgEventMouseSubtypeWindow: Int64 = 3

private func quartzWindowPoint(_ point: CGPoint, in frame: CGRect) -> CGPoint {
    CGPoint(x: point.x - frame.minX, y: point.y - frame.minY)
}

func windowLocalPoint(forScreenPoint screenPoint: CGPoint, in windowFrame: CGRect, isCatalyst: Bool) -> CGPoint {
    let local = quartzWindowPoint(screenPoint, in: windowFrame)
    return isCatalyst ? local : CGPoint(x: local.x, y: max(0, windowFrame.height - local.y))
}

func nsModifierFlags(from flags: CGEventFlags) -> NSEvent.ModifierFlags {
    var result: NSEvent.ModifierFlags = []
    if flags.contains(.maskCommand) { result.insert(.command) }
    if flags.contains(.maskControl) { result.insert(.control) }
    if flags.contains(.maskAlternate) { result.insert(.option) }
    if flags.contains(.maskShift) { result.insert(.shift) }
    return result
}

func splitScrollDeltas(dx: Int, dy: Int) -> [(Int, Int)] {
    let magnitude = max(abs(dx), abs(dy))
    guard magnitude > 10 else { return [(dx, dy)] }
    let steps = min(5, max(3, Int((Double(magnitude) / 100.0).rounded(.up))))
    var chunks: [(Int, Int)] = []
    var sentX = 0
    var sentY = 0
    for step in 1...steps {
        let targetX = step == steps ? dx : Int((Double(dx) * Double(step) / Double(steps)).rounded())
        let targetY = step == steps ? dy : Int((Double(dy) * Double(step) / Double(steps)).rounded())
        let stepX = targetX - sentX
        let stepY = targetY - sentY
        sentX = targetX
        sentY = targetY
        if stepX != 0 || stepY != 0 {
            chunks.append((stepX, stepY))
        }
    }
    return chunks.isEmpty ? [(dx, dy)] : chunks
}

func postDirected(_ event: CGEvent, to pid: pid_t, windowID: CGWindowID = 0) {
    if windowID != 0, let field = cgEventWindowNumberField {
        event.setIntegerValueField(field, value: Int64(windowID))
    }
    event.timestamp = CGEventTimestamp(clock_gettime_nsec_np(CLOCK_UPTIME_RAW))
    postInput(event, to: pid)
}

func isCatalystApplication(pid: pid_t) -> Bool {
    guard let url = NSRunningApplication(processIdentifier: pid)?.bundleURL,
          let info = Bundle(url: url)?.infoDictionary else { return false }
    return info["LSRequiresIPhoneOS"] as? Bool == true
}

func cgWindowFrame(of windowID: CGWindowID, ownedBy pid: pid_t) -> CGRect? {
    guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], windowID) as? [[String: Any]],
          let info = list.first(where: {
              $0[kCGWindowNumber as String] as? CGWindowID == windowID && $0[kCGWindowOwnerPID as String] as? pid_t == pid
          }), let bounds = info[kCGWindowBounds as String] as? NSDictionary else { return nil }
    return CGRect(dictionaryRepresentation: bounds as CFDictionary)
}

func spiWindowID(_ element: AXUIElement) -> CGWindowID? {
    guard let getWindow = DirectedEventSPI.axGetWindow else { return nil }
    var id: CGWindowID = 0
    return getWindow(element, &id) == .success && id != 0 ? id : nil
}

func cgWindowID(for axWindow: AXUIElement, pid: pid_t, bounds: CGRect) -> CGWindowID? {
    if let id = spiWindowID(axWindow), let frame = cgWindowFrame(of: id, ownedBy: pid), sameRect(frame, bounds) {
        return id
    }
    return publicCGWindowID(pid: pid, bounds: bounds)
}

func publicCGWindowID(pid: pid_t, bounds: CGRect) -> CGWindowID? {
    guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    let matches = list.compactMap { info -> CGWindowID? in
        guard info[kCGWindowOwnerPID as String] as? pid_t == pid,
              info[kCGWindowLayer as String] as? Int == 0,
              let dict = info[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: dict as CFDictionary),
              sameRect(frame, bounds),
              let wid = info[kCGWindowNumber as String] as? CGWindowID, wid != 0 else { return nil }
        return wid
    }
    return matches.count == 1 ? matches.first : nil
}

/// Redirects pointer events targeting an attached out-of-process sheet (such as
/// NSOpenPanel / NSSavePanel hosted by openAndSavePanelService) or an in-process
/// AXSheet to its actual PID, CGWindowID, and window bounds.
func resolvePointerTarget(appRoot: AXUIElement, appPid: pid_t, axWindow: AXUIElement,
                          baseWindowID: CGWindowID, baseBounds: CGRect, screenPoint: CGPoint, captured: Bool) throws -> DirectedWindowTarget {
    let defaultTarget = DirectedWindowTarget(
        pid: appPid,
        windowID: baseWindowID,
        frame: baseBounds,
        isCatalyst: isCatalystApplication(pid: appPid)
    )
    // A still image excludes child windows. A known sheet must not
    // redirect a captured point, nor fall through to an obscured parent
    // when the sheet has no extractable frame, SPI PID or CG number.
    let covered = failure("WINDOW_CHANGED", "A sheet covers the captured window. Read current AX state.")
    var hit: AXUIElement?
    if AXUIElementCopyElementAtPosition(appRoot, Float(screenPoint.x), Float(screenPoint.y), &hit) == .success, let hit {
        let sheet = stringAttribute(hit, kAXRoleAttribute) == kAXSheetRole
        if captured {
            if sheet { throw covered }
            if let owner = attribute(hit, kAXTopLevelUIElementAttribute), CFGetTypeID(owner) == AXUIElementGetTypeID(),
               stringAttribute(unsafeBitCast(owner, to: AXUIElement.self), kAXRoleAttribute) == kAXSheetRole {
                throw covered
            }
        }
        if !sheet, isAttached(hit, to: axWindow),
           let redirected = sheetPointerTarget(hit, parent: axWindow, at: screenPoint, appPid: appPid, baseID: baseWindowID) {
            if captured { throw covered }
            return redirected
        }
    }
    // An occluding window can leave the app-level hit test at the parent window.
    let children = attribute(axWindow, kAXChildrenAttribute) as? [AXUIElement] ?? []
    for sheet in children where stringAttribute(sheet, kAXRoleAttribute) == kAXSheetRole {
        if captured { throw covered }
        guard let sheetBounds = rect(sheet), sheetBounds.contains(screenPoint) else { continue }
        var descendants = [sheet]
        var remaining = 96
        while remaining > 0, let candidate = descendants.popLast() {
            remaining -= 1
            if let bounds = rect(candidate), !bounds.contains(screenPoint) { continue }
            if let target = sheetPointerTarget(candidate, parent: axWindow, at: screenPoint,
                                               appPid: appPid, baseID: baseWindowID, remoteSheetBounds: sheetBounds) {
                return target
            }
            if let children = attribute(candidate, kAXChildrenAttribute) as? [AXUIElement] {
                descendants.append(contentsOf: children.prefix(remaining).reversed())
            }
        }
        if let target = sheetPointerTarget(sheet, parent: axWindow, at: screenPoint, appPid: appPid, baseID: baseWindowID) {
            return target
        }
    }
    return defaultTarget
}

private func sheetPointerTarget(_ element: AXUIElement, parent: AXUIElement, at point: CGPoint,
                                appPid: pid_t, baseID: CGWindowID, remoteSheetBounds: CGRect? = nil) -> DirectedWindowTarget? {
    guard let getActualPid = DirectedEventSPI.axGetActualPid else { return nil }
    var pid: pid_t = 0
    guard getActualPid(element, &pid) == .success, pid > 0,
          let id = spiWindowID(element), pid != appPid || id != baseID else { return nil }
    if remoteSheetBounds != nil, pid == appPid { return nil }
    let cgFrame = cgWindowFrame(of: id, ownedBy: pid).flatMap { $0.contains(point) ? $0 : nil }
    // ViewBridge's remote window can have an AX window number without a
    // WindowServer list entry. Its visible coordinate space is the host sheet.
    guard let frame = cgFrame ?? remoteSheetBounds, frame.contains(point) else { return nil }
    if pid == appPid, stringAttribute(element, kAXRoleAttribute) != kAXSheetRole {
        guard let owner = attribute(element, kAXTopLevelUIElementAttribute), CFGetTypeID(owner) == AXUIElementGetTypeID() else { return nil }
        let sheet = unsafeBitCast(owner, to: AXUIElement.self)
        guard stringAttribute(sheet, kAXRoleAttribute) == kAXSheetRole, isAttached(sheet, to: parent) else { return nil }
    }
    return DirectedWindowTarget(pid: pid, windowID: id, frame: frame, isCatalyst: isCatalystApplication(pid: pid))
}

@MainActor private var directedEventSequence = 0

@MainActor private func nextDirectedEventNumber() -> Int {
    directedEventSequence += 1
    return directedEventSequence
}

@MainActor func makeDirectedMouseEvent(type: NSEvent.EventType, buttonNumber: Int64, screenPoint: CGPoint,
                                       target: DirectedWindowTarget, modifiers: CGEventFlags,
                                       clickCount: Int, pressure: Float, delta: CGPoint? = nil) throws -> CGEvent {
    guard let setWindowLocation = DirectedEventSPI.setWindowLocation else {
        throw failure("UNSUPPORTED", "Directed window pointer positioning is unavailable on this macOS version.")
    }
    guard let nsEvent = NSEvent.mouseEvent(
        with: type,
        location: windowLocalPoint(forScreenPoint: screenPoint, in: target.frame, isCatalyst: target.isCatalyst),
        modifierFlags: nsModifierFlags(from: modifiers),
        timestamp: 0,
        windowNumber: Int(target.windowID),
        context: nil,
        eventNumber: nextDirectedEventNumber(),
        clickCount: clickCount,
        pressure: pressure
    ), let cgEvent = nsEvent.cgEvent else {
        throw failure("NATIVE_ERROR", "Cannot create directed mouse event.")
    }
    cgEvent.flags = modifiers
    if let field = cgEventWindowNumberField {
        cgEvent.setIntegerValueField(field, value: Int64(target.windowID))
    }
    cgEvent.setIntegerValueField(.mouseEventButtonNumber, value: buttonNumber)
    cgEvent.setIntegerValueField(.mouseEventSubtype, value: cgEventMouseSubtypeWindow)
    cgEvent.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(target.windowID))
    cgEvent.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(target.windowID))
    cgEvent.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))
    if let delta {
        cgEvent.setIntegerValueField(.mouseEventDeltaX, value: Int64(delta.x.rounded()))
        cgEvent.setIntegerValueField(.mouseEventDeltaY, value: Int64(delta.y.rounded()))
    }
    setDirectedLocation(cgEvent, screenPoint, in: target.frame, setWindowLocation: setWindowLocation)
    return cgEvent
}

@MainActor func makeDirectedScrollEvent(dx: Int, dy: Int, screenPoint: CGPoint, target: DirectedWindowTarget) throws -> CGEvent {
    guard let setWindowLocation = DirectedEventSPI.setWindowLocation else {
        throw failure("UNSUPPORTED", "Directed window pointer positioning is unavailable on this macOS version.")
    }
    guard let event = CGEvent(scrollWheelEvent2Source: inputSource, units: .pixel, wheelCount: 2,
                              wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0) else {
        throw failure("NATIVE_ERROR", "Cannot create directed scroll event.", "unknown")
    }
    if let field = cgEventWindowNumberField {
        event.setIntegerValueField(field, value: Int64(target.windowID))
    }
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(target.windowID))
    event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(target.windowID))
    setDirectedLocation(event, screenPoint, in: target.frame, setWindowLocation: setWindowLocation)
    return event
}

private func setDirectedLocation(_ event: CGEvent, _ point: CGPoint, in frame: CGRect,
                                 setWindowLocation: DirectedEventSPI.SetWindowLocationFn) {
    event.location = point
    // The CGEvent record uses Quartz coordinates. AppKit flips this into its
    // bottom-origin locationInWindow when it reconstructs the NSEvent.
    setWindowLocation(event, quartzWindowPoint(point, in: frame))
}

@MainActor func pauseChecking(_ ms: Int, check: () throws -> Void) async throws {
    let end = ProcessInfo.processInfo.systemUptime + Double(ms) / 1000
    while ProcessInfo.processInfo.systemUptime < end {
        try await Task.sleep(nanoseconds: UInt64(min(0.02, max(0, end - ProcessInfo.processInfo.systemUptime)) * 1e9))
        try check()
    }
}

@MainActor func performDirectedClick(target: DirectedWindowTarget, screenPoint: CGPoint,
                                     button: CGMouseButton, clickCount: Int, holdMs: Int,
                                     modifiers: CGEventFlags,
                                     check: () throws -> Void) async throws {
    let downType: NSEvent.EventType = button == .right ? .rightMouseDown : button == .center ? .otherMouseDown : .leftMouseDown
    let upType: NSEvent.EventType = button == .right ? .rightMouseUp : button == .center ? .otherMouseUp : .leftMouseUp
    let buttonNumber: Int64 = button == .right ? 1 : button == .center ? 2 : 0

    try check()
    let hover = try makeDirectedMouseEvent(type: .mouseMoved, buttonNumber: 0, screenPoint: screenPoint,
                                           target: target, modifiers: modifiers, clickCount: 0, pressure: 0.0)
    postDirected(hover, to: target.pid)
    try await pauseChecking(8, check: check)

    let effectiveHold = holdMs > 0 ? holdMs : 16
    try await dispatchMousePairs(count: clickCount, checkTarget: check, makePair: { i in
        let down = try makeDirectedMouseEvent(type: downType, buttonNumber: buttonNumber, screenPoint: screenPoint,
                                              target: target, modifiers: modifiers, clickCount: i, pressure: 1.0)
        let up = try makeDirectedMouseEvent(type: upType, buttonNumber: buttonNumber, screenPoint: screenPoint,
                                            target: target, modifiers: modifiers, clickCount: i, pressure: 0.0)
        return (down, up)
    }, post: { postDirected($0, to: target.pid) }, whileHeld: { _ in
        try await pauseChecking(effectiveHold, check: check)
    }, betweenClicks: {
        try await pauseChecking(16, check: check)
    })
}

@MainActor func performDirectedDrag(target: DirectedWindowTarget, from: CGPoint, to: CGPoint,
                                    durationMs: Int, modifiers: CGEventFlags,
                                    check: () throws -> Void) async throws {
    guard let setWindowLocation = DirectedEventSPI.setWindowLocation else {
        throw failure("UNSUPPORTED", "Directed window pointer positioning is unavailable on this macOS version.")
    }
    try check()
    let hover = try makeDirectedMouseEvent(type: .mouseMoved, buttonNumber: 0, screenPoint: from,
                                           target: target, modifiers: modifiers, clickCount: 0, pressure: 0.0)
    postDirected(hover, to: target.pid)
    try await pauseChecking(8, check: check)

    try check()
    let down = try makeDirectedMouseEvent(type: .leftMouseDown, buttonNumber: 0, screenPoint: from,
                                          target: target, modifiers: modifiers, clickCount: 1, pressure: 1.0)
    let up = try makeDirectedMouseEvent(type: .leftMouseUp, buttonNumber: 0, screenPoint: from,
                                        target: target, modifiers: modifiers, clickCount: 1, pressure: 0.0)
    try await dispatchMousePairs(count: 1, checkTarget: check, makePair: { _ in (down, up) },
                                 post: { postDirected($0, to: target.pid) }, whileHeld: { up in
        let steps = max(6, min(60, Int((Double(durationMs) / 16).rounded())))
        var previous = from
        for step in 1...steps {
            try await pauseChecking(max(1, durationMs / steps), check: check)
            let t = Double(step) / Double(steps)
            let current = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
            let delta = CGPoint(x: current.x - previous.x, y: current.y - previous.y)
            previous = current
            let drag = try makeDirectedMouseEvent(type: .leftMouseDragged, buttonNumber: 0, screenPoint: current,
                                                  target: target, modifiers: modifiers, clickCount: 1, pressure: 1.0, delta: delta)
            try holdLedger.dragWhileHeld {
                setDirectedLocation(up, current, in: target.frame, setWindowLocation: setWindowLocation)
                postDirected(drag, to: target.pid)
            }
        }
    })
}

@MainActor func performDirectedScroll(target: DirectedWindowTarget, screenPoint: CGPoint, dx: Int, dy: Int,
                                      check: () throws -> Void) async throws {
    try check()
    let hover = try makeDirectedMouseEvent(type: .mouseMoved, buttonNumber: 0, screenPoint: screenPoint,
                                           target: target, modifiers: [], clickCount: 0, pressure: 0.0)
    postDirected(hover, to: target.pid)
    try await pauseChecking(8, check: check)

    let chunks = splitScrollDeltas(dx: dx, dy: dy)
    for (index, chunk) in chunks.enumerated() {
        if index == 0 { try check() }
        else { try recheckAfterDispatch(check) }
        let scroll = try makeDirectedScrollEvent(dx: chunk.0, dy: chunk.1, screenPoint: screenPoint, target: target)
        postDirected(scroll, to: target.pid)
        if index + 1 < chunks.count {
            try await pauseChecking(12) { try recheckAfterDispatch(check) }
        }
    }
}

/// Pure non-GUI self-test covering coordinate math, modifier mapping and scroll splitting.
func testPointerInputHelpers() {
    let frame = CGRect(x: 100, y: 200, width: 640, height: 480)
    let appKit = windowLocalPoint(forScreenPoint: CGPoint(x: 150, y: 260), in: frame, isCatalyst: false)
    precondition(appKit == CGPoint(x: 50, y: 420))
    precondition(quartzWindowPoint(CGPoint(x: 150, y: 260), in: frame) == CGPoint(x: 50, y: 60))
    let topEdge = windowLocalPoint(forScreenPoint: CGPoint(x: 100, y: 200), in: frame, isCatalyst: false)
    precondition(topEdge == CGPoint(x: 0, y: 480))
    let bottomEdge = windowLocalPoint(forScreenPoint: CGPoint(x: 740, y: 680), in: frame, isCatalyst: false)
    precondition(bottomEdge == CGPoint(x: 640, y: 0))
    let catalyst = windowLocalPoint(forScreenPoint: CGPoint(x: 150, y: 260), in: frame, isCatalyst: true)
    precondition(catalyst == CGPoint(x: 50, y: 60))

    let flags = nsModifierFlags(from: [.maskCommand, .maskShift])
    precondition(flags == [.command, .shift])
    precondition(nsModifierFlags(from: []).isEmpty)

    let small = splitScrollDeltas(dx: 0, dy: -8)
    precondition(small.count == 1 && small[0] == (0, -8))
    let large = splitScrollDeltas(dx: 120, dy: -400)
    precondition((3...5).contains(large.count))
    precondition(large.reduce(0) { $0 + $1.0 } == 120)
    precondition(large.reduce(0) { $0 + $1.1 } == -400)
}
