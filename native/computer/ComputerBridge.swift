// Hanekawa's macOS driver. Private child stdio; no network service,
// arbitrary scripts, Codex binaries or proprietary implementation code.
import Foundation
import AppKit
import ApplicationServices
import Darwin

let protocolVersion = "hanekawa-computer/28"

private enum ActionDelivery: String {
    case axSemantic = "ax_semantic"
    case backgroundDirect = "bg_post_to_pid"
    case backgroundSyntheticFocus = "bg_synthetic_focus"
    case foreground = "fg_physical"
}
struct BridgeFailure: Error {
    let code: String
    let message: String
    var delivery = "not_delivered"
    var candidates: [AppCandidate] = []
}
func failure(_ code: String, _ message: String, _ delivery: String = "not_delivered") -> BridgeFailure {
    BridgeFailure(code: code, message: message, delivery: delivery)
}
// NSWorkspace can accept the open before identity checks or AX sampling fail.
private enum OpenReceipt: String {
    case skipped = "not_delivered"
    case uncertain = "unknown"
    case accepted = "delivered_unverified"

    func windows(_ list: [[String: Any]]) -> [String: Any] {
        ["windows": list, "delivery": rawValue]
    }

    @MainActor func preserving<T>(_ observe: () async throws -> T) async throws -> T {
        do { return try await observe() }
        catch var error as BridgeFailure {
            error.delivery = rawValue
            throw error
        } catch {
            throw failure("NATIVE_ERROR", "macOS operation failed: \(String(describing: error).prefix(500))", rawValue)
        }
    }
}

@MainActor private func testOpenReceipts() async throws {
    for (receipt, code) in [(OpenReceipt.accepted, "PROCESS_CHANGED"), (.accepted, "NATIVE_ERROR"), (.uncertain, "NATIVE_ERROR")] {
        do {
            try await receipt.preserving { throw failure(code, "Post-open check failed.") }
            preconditionFailure("Failed observation was treated as successful")
        } catch let error as BridgeFailure {
            precondition(error.code == code && error.delivery == receipt.rawValue)
        }
    }
    precondition(OpenReceipt.skipped.windows([])["delivery"] as? String == "not_delivered")
}

func integer(_ value: Any?) -> Int? {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite,
          n.doubleValue >= 0, n.doubleValue < Double(Int.max), n.doubleValue.rounded() == n.doubleValue else { return nil }
    return n.intValue
}
func number(_ value: Any?) -> Double? {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { return nil }
    return n.doubleValue
}
func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var result: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success ? result : nil
}
func boundedText(_ text: String, limit: Int) -> String {
    var result = ""
    var length = 0
    for character in text {
        let count = String(character).utf16.count
        if count > limit - length { break }
        result.append(character)
        length += count
    }
    return result
}
func attributeText(_ element: AXUIElement, _ name: String) -> String {
    guard let value = attribute(element, name) else { return "" }
    guard CFGetTypeID(value) == CFStringGetTypeID() || CFGetTypeID(value) == CFNumberGetTypeID() else { return "" }
    return String(describing: value)
}
func stringAttribute(_ element: AXUIElement, _ name: String, limit: Int = 200) -> String {
    // Keep the UTF-16 length within the TS protocol's string budget too.
    return boundedText(attributeText(element, name), limit: limit)
}
private let geometryAttributes = [kAXPositionAttribute, kAXSizeAttribute] as CFArray
func rect(_ element: AXUIElement) -> CGRect? {
    guard let pair = try? readAttributes(element, geometryAttributes) else { return nil }
    return axRect(position: pair[0], size: pair[1])
}
func axRect(position p: CFTypeRef, size s: CFTypeRef) -> CGRect? {
    guard CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero; var size = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(p, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeBitCast(s, to: AXValue.self), .cgSize, &size),
          point.x.isFinite, point.y.isFinite, size.width.isFinite, size.height.isFinite,
          size.width > 0, size.height > 0 else { return nil }
    return CGRect(origin: point, size: size)
}
func jsonRect(_ r: CGRect) -> [String: Double] { ["x": r.minX, "y": r.minY, "width": r.width, "height": r.height] }
func sameRect(_ a: CGRect, _ b: CGRect) -> Bool {
    abs(a.minX - b.minX) < 1 && abs(a.minY - b.minY) < 1 && abs(a.width - b.width) < 1 && abs(a.height - b.height) < 1
}
func actionNames(_ element: AXUIElement) -> [String]? {
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success, let list = names as? [String] else { return nil }
    return list.prefix(32).map { boundedText($0, limit: 50) }
}
func requireAX() throws {
    guard AXIsProcessTrusted() else { throw failure("PERMISSION_REQUIRED", "Grant Accessibility to Hanekawa (or Electron/its launching terminal during development) in System Settings > Privacy & Security > Accessibility.") }
}

@MainActor final class AppSession {
    private var binding: ApplicationBinding<NSRunningApplication>?
    var windows: [(String, AXUIElement)] = []
    var nextWindow = 1
    var revision = 0
    var elements: [AXUIElement] = []
    var ancestryLengths: [Int] = []
    var retainedForBatch = false
    var readableText: [Int: (fields: Set<String>, ancestors: [String])] = [:]
    var staticFingerprints: [[String]] = []
    var panelSheets: [AXUIElement?] = []
    var webWake = WebAccessibilityWake()
    var directKeyboardEligible = false
    var fingerprints: [[String]] = []
    var elementWindows: [AXUIElement?] = []
    var elementBounds: [CGRect?] = []
    var targetProbe: TargetProbe?
    var observedEdges: [Int: (parent: Int, offset: Int)] = [:]
    var observedScope: String?
    var scopedRoots: ScopedRoots?
    var scopedPaths: [AXUIElement: [AXUIElement]] = [:]
    var observedWindow: AXUIElement?
    var observedBounds: CGRect?
    var observedWindowID: String?
    var observedCGWindowID: CGWindowID?
    let pasteboard: () -> NSPasteboard
    init(pasteboard: @escaping () -> NSPasteboard = { .general }) { self.pasteboard = pasteboard }
    let identities = ElementIdentityRegistry()
    private lazy var virtualCursor = VirtualCursorWindow()
    private let syntheticFocus = TurnSyntheticFocusController()
    private var targetTakenOver = false
    private var selectedWindowId: String?
    private var preview: WindowPreviewStreamer?
    private var previewClosing: Task<Void, Never>?
    private var electronDragMonitor: TakeoverMonitor?

    func endTurn(immediately: Bool = false) {
        finishElectronDrag()
        syntheticFocus.deactivate()
        targetTakenOver = false
        targetProbe = nil
        if immediately { virtualCursor.hide() }
        else { virtualCursor.fadeOut() }
    }

    func closePreview() {
        guard let preview else { return }
        self.preview = nil
        previewClosing = preview.close()
    }

    func waitForPreviewToClose() async {
        await previewClosing?.value
    }

    func invalidate() {
        targetProbe = nil
        retainedForBatch = false
        directKeyboardEligible = false
        readableText.removeAll()
        panelSheets.removeAll()
        staticFingerprints.removeAll()
        elements.removeAll()
        ancestryLengths.removeAll()
        observedEdges.removeAll()
        fingerprints.removeAll()
        elementWindows.removeAll()
        elementBounds.removeAll()
        observedScope = nil
        scopedRoots = nil
        scopedPaths.removeAll()
        observedWindow = nil
        observedBounds = nil
        observedWindowID = nil
        observedCGWindowID = nil
    }

    private func targetChanged(_ error: ApplicationBindingFailure, binding: ApplicationBinding<NSRunningApplication>,
                               sample: ProcessIdentitySample, terminated: Bool, live: NSRunningApplication?) -> BridgeFailure {
        invalidate()
        windows.removeAll()
        selectedWindowId = nil
        // Discard focus bookkeeping without sending reset events to a reused PID.
        finishElectronDrag()
        syntheticFocus.deactivate(discard: true)
        virtualCursor.hide()
        var facts = sample.diagnostics(comparedWith: binding.identity)
        facts["pinnedTerminated"] = terminated
        facts["appKitRegistered"] = live != nil
        if let live { facts["appKitTerminated"] = live.isTerminated }
        let data = try? JSONSerialization.data(withJSONObject: facts, options: [.sortedKeys])
        let detail = data.flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        return failure("PROCESS_CHANGED", error.rawValue + " Target identity diagnostics: " + detail)
    }
    func app() throws -> NSRunningApplication {
        guard let binding else { throw failure("PROCESS_CHANGED", "No target process is bound.") }
        // AppKit supplies a usable activation object when available. Neither its
        // registry presence, launchDate nor bundle metadata proves birth identity.
        let live = NSRunningApplication(processIdentifier: binding.identity.pid)
        let terminated = binding.application.isTerminated
        let registered = live.map {
            RegisteredApplication(application: $0, pid: $0.processIdentifier, bundleID: $0.bundleIdentifier, terminated: $0.isTerminated)
        }
        let sample = sampleProcessIdentity(binding.identity.pid)
        do {
            return try binding.validatedApplication(sample: sample, pinnedTerminated: terminated, registered: registered)
        } catch let error as ApplicationBindingFailure {
            throw targetChanged(error, binding: binding, sample: sample, terminated: terminated, live: live)
        }
    }
    func bind(_ target: String, expectedProcessId: pid_t? = nil) throws -> [String: Any] {
        guard binding == nil else { throw failure("INVALID_INPUT", "Application is already bound.") }
        if let expectedProcessId {
            let expectedURL = AppResolver.canonical(URL(fileURLWithPath: target))
            guard let selected = NSRunningApplication(processIdentifier: expectedProcessId),
                  !selected.isTerminated, let url = selected.bundleURL,
                  AppResolver.canonical(url).path == expectedURL.path else {
                throw failure("PROCESS_CHANGED", "The launched process has not registered the approved application.")
            }
            return try pin(selected)
        }
        let candidate = try AppResolver.resolve(target)
        if let process = candidate.process { return try pin(process, name: candidate.name) }
        return candidate.launchTarget
    }
    func pin(_ selected: NSRunningApplication, name: String? = nil, expectedLaunchTimeMs: Double? = nil) throws -> [String: Any] {
        try requireAX()
        guard binding == nil, !selected.isTerminated, let bundleID = selected.bundleIdentifier else {
            throw failure("PROCESS_CHANGED", "Cannot verify the target application.")
        }
        let pid = selected.processIdentifier
        let executable = canonicalExecutablePath(selected.executableURL?.path)
        let candidate: ApplicationBinding<NSRunningApplication>
        do {
            candidate = try ApplicationBinding(application: selected, pid: pid, bundleID: bundleID,
                                               executable: executable, sample: sampleProcessIdentity(pid))
        } catch let error as ApplicationBindingFailure {
            throw failure("PROCESS_CHANGED", error.rawValue)
        }
        let launched = candidate.identity.launchTimeMs
        guard expectedLaunchTimeMs == nil || launched == expectedLaunchTimeMs else {
            throw failure("PROCESS_CHANGED", "Cannot verify the target process launch time.")
        }
        binding = candidate
        return ["protocol": protocolVersion, "bundleId": bundleID, "name": boundedText(name ?? selected.localizedName ?? bundleID, limit: 200),
                "processId": selected.processIdentifier, "launchTimeMs": launched, "windows": [] as [[String: Any]]]
    }
    func resumeBinding(_ input: [String: Any]) throws -> [String: Any] {
        guard let pid = integer(input["processId"]).flatMap(pid_t.init(exactly:)), pid > 0,
              let bundleId = input["bundleId"] as? String, let launchTimeMs = number(input["launchTimeMs"]),
              let lastWindowId = integer(input["lastWindowId"]), let lastRevision = integer(input["revision"]) else {
            throw failure("INVALID_INPUT", "Missing bound application identity.")
        }
        let replacing = binding == nil
        let live = replacing ? NSRunningApplication(processIdentifier: pid) : try app()
        guard let live, !live.isTerminated, let launched = processLaunchTimeMs(pid),
              live.processIdentifier == pid, live.bundleIdentifier == bundleId, launched == launchTimeMs else {
            throw failure("PROCESS_CHANGED", "The original application process changed while the screen was locked.")
        }
        if replacing {
            _ = try pin(live, expectedLaunchTimeMs: launched)
            // Never let an old window ID name a different window after a helper restart.
            nextWindow = lastWindowId + 1
            revision = lastRevision
        }
        invalidate()
        let listed = try listWindows()
        var selected: String?
        if replacing {
            if let windowNumber = integer(input["windowNumber"]).flatMap(CGWindowID.init(exactly:)),
               let frame = cgWindowFrame(of: windowNumber, ownedBy: pid) {
                let matches = windows.filter { rect($0.1).map { sameRect($0, frame) } == true }
                if matches.count == 1 { selected = matches.first?.0 }
            }
        } else if let windowId = input["windowId"] as? String,
                  listed.contains(where: { $0["id"] as? String == windowId }) {
            selected = windowId
        }
        var result: [String: Any] = ["protocol": protocolVersion, "processId": live.processIdentifier, "bundleId": bundleId,
                                     "launchTimeMs": launched, "windows": listed]
        if let selected { result["windowId"] = selected }
        return result
    }
    private func openApplication(_ url: URL, activate: Bool = false) async throws -> NSRunningApplication {
        let config = NSWorkspace.OpenConfiguration()
        config.activates = activate
        config.addsToRecentItems = false
        return try await NSWorkspace.shared.openApplication(at: url, configuration: config)
    }

    func launch(_ input: [String: Any]) async throws -> [String: Any] {
        try requireAX()
        guard let path = input["app"] as? String, path.hasPrefix("/") else {
            throw failure("INVALID_INPUT", "Launch requires a resolved app path.")
        }
        let url = URL(fileURLWithPath: path)
        guard binding == nil, let bundle = AppResolver.launchableBundle(url),
              let id = bundle.bundleIdentifier, input["bundleId"] as? String == id else {
            throw failure("PROCESS_CHANGED", "Approved application changed.")
        }
        let selected = try await openApplication(bundle.bundleURL, activate: input["activate"] as? Bool == true)
        return try await OpenReceipt.accepted.preserving {
            guard selected.bundleIdentifier == id,
                  selected.bundleURL.map({ AppResolver.canonical($0).path }) == bundle.bundleURL.path else {
                throw failure("PROCESS_CHANGED", "Launched application changed.")
            }
            let result = try pin(selected)
            _ = try await waitForWindows(milliseconds: integer(input["waitMs"]) ?? 10000, waitingForAX: true)
            return result
        }
    }

    func reopenWindows() async throws -> [String: Any] {
        let existing = try listWindows()
        guard existing.isEmpty else { return OpenReceipt.skipped.windows(existing) }
        let target = try app()
        guard target.activationPolicy == .regular, let url = target.bundleURL,
              let bundle = AppResolver.launchableBundle(url), bundle.bundleIdentifier == target.bundleIdentifier else { return OpenReceipt.skipped.windows(existing) }
        let deadline = ProcessInfo.processInfo.systemUptime + 2.5
        let reopened: NSRunningApplication
        do { reopened = try await openApplication(bundle.bundleURL) }
        catch {
            // Some apps do not handle reopen. Keep the binding and offer its menu bar.
            return try await OpenReceipt.uncertain.preserving {
                OpenReceipt.uncertain.windows(try listWindows())
            }
        }
        return try await OpenReceipt.accepted.preserving {
            guard reopened.processIdentifier == target.processIdentifier else {
                throw failure("PROCESS_CHANGED", "The application process changed during background reopen.")
            }
            let remaining = max(0, deadline - ProcessInfo.processInfo.systemUptime)
            return OpenReceipt.accepted.windows(try await waitForWindows(milliseconds: Int(remaining * 1000)))
        }
    }

    private func waitForWindows(milliseconds: Int, waitingForAX: Bool = false) async throws -> [[String: Any]] {
        let deadline = ProcessInfo.processInfo.systemUptime + Double(milliseconds) / 1000
        while true {
            let listed: [[String: Any]]
            do { listed = try listWindows() }
            catch let error as BridgeFailure where waitingForAX && error.code == "NATIVE_ERROR" { listed = [] }
            if !listed.isEmpty || ProcessInfo.processInfo.systemUptime >= deadline { return listed }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    // Resolving a pinned handle needs live ownership and geometry, but no
    // window titles, roles or focus. Only catalogue callers need those.
    private func refreshWindowHandles() throws -> AXUIElement {
        try requireAX()
        let pid = try app().processIdentifier
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.5)
        var value: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(root, kAXWindowsAttribute as CFString, &value)
        _ = try app()
        if status == .noValue || status == .attributeUnsupported {
            windows = []
            return root
        }
        guard status == .success, let live = value as? [AXUIElement] else {
            throw failure("NATIVE_ERROR", "Application did not expose its AX windows.")
        }
        guard live.count <= 100 else { throw failure("UNSUPPORTED", "Too many application windows.") }
        var current: [(String, AXUIElement)] = []
        for element in live {
            var owner: pid_t = 0
            guard AXUIElementGetPid(element, &owner) == .success, owner == pid else { continue }
            AXUIElementSetMessagingTimeout(element, 0.5)
            guard !hasSecureAncestor(element), rect(element) != nil else { continue }
            if let previous = windows.first(where: { CFEqual($0.1, element) }) { current.append(previous) }
            else { current.append(("w\(nextWindow)", element)); nextWindow += 1 }
        }
        windows = current
        return root
    }
    func listWindows() throws -> [[String: Any]] {
        let root = try refreshWindowHandles()
        let active = windows.count > 1
            ? attribute(root, kAXFocusedWindowAttribute) ?? attribute(root, kAXMainWindowAttribute)
            : nil
        return windows.compactMap { id, element -> [String: Any]? in
            guard let bounds = rect(element) else { return nil }
            let role = stringAttribute(element, kAXRoleAttribute, limit: 100)
            var info: [String: Any] = ["id": id, "title": stringAttribute(element, kAXTitleAttribute), "role": role, "bounds": jsonRect(bounds)]
            if role == kAXWindowRole, let active, CFEqual(active, element) { info["current"] = true }
            return info
        }
    }
    func window(_ id: String) throws -> AXUIElement {
        _ = try refreshWindowHandles()
        guard let selected = windows.first(where: { $0.0 == id })?.1 else { throw failure("WINDOW_CHANGED", "Selected window closed. Read get_state and choose a current window.") }
        return selected
    }
    func setTargetWindow(_ input: [String: Any]) async throws -> [String: Any] {
        guard let enabled = input["enabled"] as? NSNumber, CFGetTypeID(enabled) == CFBooleanGetTypeID(),
              input["windowId"] == nil || input["windowId"] is String else {
            throw failure("INVALID_INPUT", "set_target_window requires enabled and an optional windowId.")
        }
        guard enabled.boolValue else {
            selectedWindowId = nil
            endTurn(immediately: true)
            invalidate()
            return ["ok": true]
        }
        let pid = try app().processIdentifier
        let id = input["windowId"] as? String
        let window = windows.first(where: { $0.0 == id })?.1
        let next = window == nil ? nil : id
        if next != selectedWindowId {
            syntheticFocus.deactivate()
            virtualCursor.hide()
        }
        selectedWindowId = next
        var result: [String: Any] = ["ok": true]
        result["background"] = NSWorkspace.shared.frontmostApplication?.processIdentifier != pid
        if let window, let bounds = rect(window), let windowNumber = publicCGWindowID(pid: pid, bounds: bounds) {
            result["windowNumber"] = windowNumber
        }
        return result
    }
    func setPreview(_ input: [String: Any]) async throws -> [String: Any] {
        guard let enabled = input["enabled"] as? NSNumber, CFGetTypeID(enabled) == CFBooleanGetTypeID() else {
            throw failure("INVALID_INPUT", "set_preview requires enabled.")
        }
        closePreview()
        await waitForPreviewToClose()
        guard enabled.boolValue else { return ["open": false] }
        guard let streamID = integer(input["streamId"]), streamID > 0,
              let pid = integer(input["processId"]).flatMap(pid_t.init(exactly:)), pid > 0,
              let launched = number(input["launchTimeMs"]),
              let windowID = integer(input["windowNumber"]).flatMap(CGWindowID.init(exactly:)), windowID > 0 else {
            throw failure("INVALID_INPUT", "预览目标标识无效")
        }
        guard processLaunchTimeMs(pid) == launched, let bounds = cgWindowFrame(of: windowID, ownedBy: pid) else {
            throw failure("WINDOW_CHANGED", "要预览的窗口已关闭")
        }
        guard CGPreflightScreenCaptureAccess() else {
            throw failure("PERMISSION_REQUIRED", "请在系统设置中授予 Hanekawa 屏幕录制权限")
        }
        let root = AXUIElementCreateApplication(pid)
        let windows = attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
        let matches = windows.filter {
            stringAttribute($0, kAXRoleAttribute) == kAXWindowRole && rect($0).map { sameRect($0, bounds) } == true
        }
        guard matches.count == 1, let target = matches.first, processLaunchTimeMs(pid) == launched else {
            throw failure("WINDOW_CHANGED", "无法唯一识别要预览的窗口")
        }
        let streamer = WindowPreviewStreamer(target: target, bounds: bounds, pid: pid, windowID: windowID,
            streamID: streamID, executing: input["executing"] as? Bool == true, onClose: { [weak self] message in
                self?.closePreview()
                writeJSONLine(["event": "preview_closed", "streamId": streamID, "message": message])
            })
        preview = streamer
        await streamer.open()
        return ["open": preview === streamer]
    }

    func updatePreviewActivity(_ input: [String: Any]) throws -> [String: Any] {
        guard let executing = input["executing"] as? NSNumber, CFGetTypeID(executing) == CFBooleanGetTypeID() else {
            throw failure("INVALID_INPUT", "preview_activity requires executing.")
        }
        preview?.setExecuting(executing.boolValue)
        return ["ok": true]
    }

    private func showPointer(in window: AXUIElement, bounds: CGRect, point: CGPoint,
                             cue: CursorCue, windowID: CGWindowID? = nil) {
        if let id = selectedWindowId, let selected = windows.first(where: { $0.0 == id })?.1, CFEqual(selected, window) {
            emitWindowCursor(windowID: id, bounds: bounds, point: point, cue: cue)
        }
        guard let app = binding?.application, let id = windowID ?? cgWindowID(for: window, pid: app.processIdentifier, bounds: bounds) else { return }
        virtualCursor.present(at: point, in: window, ownedBy: app.processIdentifier, windowID: id, bounds: bounds, cue: cue)
    }

    private func showElement(_ element: AXUIElement, cue: CursorCue) {
        guard let window = ownerWindow(element), let bounds = rect(window),
              let frame = rect(element)?.intersection(bounds), !frame.isEmpty else { return }
        let cachedID = observedWindow.map { CFEqual($0, window) } == true ? observedCGWindowID : nil
        showPointer(in: window, bounds: bounds, point: CGPoint(x: frame.midX, y: frame.midY), cue: cue, windowID: cachedID)
    }
    func probeTarget(_ input: [String: Any]) throws -> [String: Any] {
        let unavailable = ["available": false]
        guard !targetTakenOver else { throw failure("USER_TAKEOVER", "The user activated the target application.") }
        guard let targetProbe, integer(input["revision"]) == revision, integer(input["index"]) == targetProbe.index,
              let id = observedWindowID, id == selectedWindowId, input["windowId"] as? String == id,
              let window = observedWindow, let bounds = observedBounds else { return unavailable }
        let listed = try listWindows()
        let pid = try app().processIdentifier
        let probe = ScopeProbe.live(pid: pid, window: window, deadline: ProcessInfo.processInfo.systemUptime + 0.25)
        guard windows.contains(where: { $0.0 == id && $0.1 == window }), rect(window) == bounds,
              targetProbe.matches(probe, fingerprint: fingerprints[targetProbe.index]), rect(window) == bounds
        else { return unavailable }
        _ = try app()
        return ["available": true, "processId": pid, "revision": revision, "windowId": id,
                "index": targetProbe.index, "windows": listed]
    }

    func checkedSnapshot(_ input: [String: Any]) throws -> (AXUIElement?, CGRect?, AXUIElement?) {
        let result = try validateSnapshot(input, forText: false)
        return (result.window, result.bounds, result.element)
    }

    func validateSnapshot(_ input: [String: Any], forText: Bool) throws ->
        (window: AXUIElement?, bounds: CGRect?, element: AXUIElement?, sample: NodeAttributes?) {
        try requireAX()
        _ = try app()
        guard !targetTakenOver else { throw failure("USER_TAKEOVER", "The user activated the target application.") }
        guard integer(input["revision"]) == revision, let scope = observedScope else { throw failure("STALE_SNAPSHOT", "Read fresh state before acting.") }
        var current: AXUIElement?
        var bounds: CGRect?
        if scope != "application" {
            guard let old = observedWindow, let priorBounds = observedBounds, let id = observedWindowID else { throw failure("STALE_SNAPSHOT", "Read a window snapshot before acting.") }
            let live = try window(id)
            guard CFEqual(live, old), let liveBounds = rect(live), sameRect(priorBounds, liveBounds) else { throw failure("WINDOW_CHANGED", "Window moved, resized or changed. Observe again.") }
            if let number = observedCGWindowID {
                try checkCaptureWindow(live, id: id, bounds: priorBounds, number: number)
            }
            current = live; bounds = liveBounds
        }
        var element: AXUIElement?
        var sample: NodeAttributes?
        if let index = input["index"] {
            guard let i = integer(index), elements.indices.contains(i) else { throw failure("STALE_SNAPSHOT", "Invalid AX index.") }
            element = elements[i]
            let scopedPath = scopedPaths[elements[i]]
            var probe: ScopeProbe?
            if let scope = NarrowScope(rawValue: scope) {
                guard let current, let roots = scopedRoots, roots.scope == scope, let scopedPath else {
                    throw failure("STALE_SNAPSHOT", "Element has no verified AX scope.")
                }
                let live = ScopeProbe.live(pid: try app().processIdentifier, window: current,
                                           deadline: ProcessInfo.processInfo.systemUptime + 1)
                guard live.contains(elements[i], in: roots, expected: scopedPath)
                else { throw failure("STALE_SNAPSHOT", "Element left the requested AX scope.") }
                probe = live
            }
            if forText {
                guard !retainedForBatch, input["keepSnapshot"] == nil else { throw failure("INVALID_INPUT", "Read text outside a batch.") }
                try checkTextAttachment(element!, root: current, index: i)
            }
            guard !hasSecureAncestor(element!) else { throw failure("WINDOW_CHANGED", "Element is secure or missing.") }
            let liveNode = try NodeAttributes(element!, probe: probe, from: scopedPath?.dropFirst().first)
            guard !liveNode.secure else { throw failure("WINDOW_CHANGED", "Element became secure during validation.") }
            let batch = retainedForBatch || input["keepSnapshot"] as? Bool == true
            if batch {
                guard staticFingerprints[i] == liveNode.staticFingerprint else { throw failure("WINDOW_CHANGED", "AX element identity changed during batch.") }
            } else {
                let live = liveNode.contentFingerprint
                let matches = forText ? sameTextSample(fingerprints[i], live) : fingerprints[i] == live
                guard matches else { throw failure("STALE_SNAPSHOT", "AX element content changed since observation. Read fresh state.") }
            }
            let owner = ownerWindow(element!)
            if let sheet = panelSheets[i] {
                guard let current, isAttached(sheet, to: current), isAttached(element!, to: sheet) else { throw failure("WINDOW_CHANGED", "Panel detached from selected window.") }
            }
            if panelSheets[i] == nil, let current, let owner, !CFEqual(current, owner) { throw failure("WINDOW_CHANGED", "Element belongs to a different window.") }
            if let prior = elementWindows[i] {
                guard let owner, CFEqual(prior, owner), let before = elementBounds[i], let now = rect(owner), sameRect(before, now) else { throw failure("WINDOW_CHANGED", "Element window changed. Observe again.") }
            } else if owner != nil { throw failure("WINDOW_CHANGED", "Element acquired a different window. Observe again.") }
            var pid: pid_t = 0
            guard !hasSecureAncestor(element!), AXUIElementGetPid(element!, &pid) == .success, (pid == (try app()).processIdentifier || (panelSheets[i] != nil && panelService(pid))),
                  !stringAttribute(element!, kAXRoleAttribute).isEmpty else { throw failure("WINDOW_CHANGED", "Element is secure, missing or no longer owned by this app.") }
            guard (attribute(element!, kAXEnabledAttribute) as? Bool) != false else { throw failure("UNSUPPORTED", "Element is disabled.") }
            if forText {
                try checkTextAttachment(element!, root: current, index: i)
                sample = liveNode
            }
            if let probe, let roots = scopedRoots, !probe.contains(elements[i], in: roots, expected: scopedPath) {
                throw failure("STALE_SNAPSHOT", "AX scope changed during validation.")
            }
        }
        // Semantic refs and text continuations need the real window for
        // validation, but must not authorize arbitrary window-local input.
        return scope == "window" ? (current, bounds, element, sample) : (nil, nil, element, sample)
    }
    // Validate the lease only. The host already holds the exact sanitized
    // display rows. Never re-observe content, dispatch input or replace refs.
    func verifyPage(_ input: [String: Any]) throws -> [String: Any] {
        guard Set(input.keys) == ["id", "method", "revision"], !retainedForBatch,
              let scope = observedScope, !elements.isEmpty else {
            throw failure("STALE_SNAPSHOT", "No AX snapshot for continuation.")
        }
        _ = try checkedSnapshot(input)
        let pid = try app().processIdentifier
        var result: [String: Any] = ["revision": revision, "processId": pid, "scope": scope]
        if scope == "application" {
            // No selected window in application scope. Recheck the entire
            // original layout on the host, including non-selected owners.
            result["windows"] = try listWindows().map { $0.filter { $0.key == "id" || $0.key == "bounds" } }
        } else {
            guard let id = observedWindowID, id == selectedWindowId,
                  let window = observedWindow, let bounds = observedBounds else {
                throw failure("WINDOW_CHANGED", "Pinned AX window changed.")
            }
            if let narrow = NarrowScope(rawValue: scope) {
                let probe = ScopeProbe.live(pid: pid, window: window, deadline: ProcessInfo.processInfo.systemUptime + 1)
                // For a rootRef observation elements[0] may be *below* the
                // original scope roots. Verify that exact path as well.
                guard let roots = scopedRoots, roots.scope == narrow, probe.stillCurrent(roots),
                      let path = scopedPaths[elements[0]],
                      probe.contains(elements[0], in: roots, expected: path, revalidate: false) else {
                    throw failure("STALE_SNAPSHOT", "AX scope changed since observation.")
                }
            }
            result["windowId"] = id
            result["windows"] = [["id": id, "bounds": jsonRect(bounds)]]
        }
        _ = try app()
        return result
    }

    func electronDragViewport(_ input: [String: Any]) throws -> [String: Any] {
        let (window, bounds, _) = try checkedSnapshot(input)
        guard let window, let bounds, stringAttribute(window, kAXRoleAttribute) == kAXWindowRole else {
            throw failure("UNSUPPORTED", "Background Electron drag requires a window snapshot.")
        }
        let title = stringAttribute(window, kAXTitleAttribute)
        var pending = attribute(window, kAXChildrenAttribute) as? [AXUIElement] ?? []
        var viewports: [CGRect] = []
        var visited = 0
        while let child = pending.popLast(), visited < 96 {
            visited += 1
            guard !secure(child) else { continue }
            let role = stringAttribute(child, kAXRoleAttribute)
            if role == kAXSheetRole { throw failure("UNSUPPORTED", "Close the window's sheet before doing a background drag.") }
            if role == "AXWebArea", let frame = rect(child) {
                let visible = bounds.intersection(frame)
                if !visible.isEmpty { viewports.append(visible) }
                continue
            }
            pending.append(contentsOf: attribute(child, kAXChildrenAttribute) as? [AXUIElement] ?? [])
        }
        guard pending.isEmpty, viewports.count == 1, let viewport = viewports.first else {
            throw failure("UNSUPPORTED", "Background Electron drag requires one unambiguous Chromium content area.")
        }
        return ["title": title, "window": jsonRect(bounds), "viewport": jsonRect(viewport)]
    }
    func beginElectronDrag(_ input: [String: Any]) throws {
        let (window, bounds, _) = try checkedSnapshot(input)
        guard let window, let bounds, let x = number(input["fromX"]), let y = number(input["fromY"]),
              let endX = number(input["toX"]), let endY = number(input["toY"]),
              let duration = integer(input["durationMs"]), (100...10000).contains(duration) else {
            throw failure("INVALID_INPUT", "Missing drag points or duration.")
        }
        let from = CGPoint(x: bounds.minX + x, y: bounds.minY + y)
        let to = CGPoint(x: bounds.minX + endX, y: bounds.minY + endY)
        guard bounds.contains(from), bounds.contains(to) else { throw failure("INVALID_INPUT", "Drag points are outside the window.") }
        if let number = observedCGWindowID {
            let pid = try app().processIdentifier
            let root = AXUIElementCreateApplication(pid)
            for point in [from, to] {
                _ = try resolvePointerTarget(appRoot: root, appPid: pid, axWindow: window, baseWindowID: number,
                    baseBounds: bounds, screenPoint: point, captured: true)
            }
        }
        electronDragMonitor = TakeoverMonitor(pid: try app().processIdentifier, onTakeover: { [weak self] in
            MainActor.assumeIsolated {
                self?.virtualCursor.hide()
                writeJSONLine(["event": "electron_drag_takeover"])
            }
        })
        showPointer(in: window, bounds: bounds, point: from, cue: .drag(to, Double(duration) / 1000), windowID: observedCGWindowID)
    }

    func finishElectronDrag() {
        guard let monitor = electronDragMonitor else { return }
        monitor.stop()
        electronDragMonitor = nil
    }
    func act(_ method: String, _ input: [String: Any]) async throws -> [String: Any] {
        // Compare durations, never uptime across the host/helper processes.
        let startBy = integer(input["startWithinMs"]).map { ProcessInfo.processInfo.systemUptime + Double($0) / 1000 }
        let pointer = ["click_at", "drag", "scroll", "move"].contains(method)
        var performed = false
        defer { if !performed || input["keepSnapshot"] as? Bool != true { invalidate() } }
        let (window, bounds, element) = try checkedSnapshot(input)
        // AXPress may synchronously finish a sheet animation before replying.
        // The short observation timeout must not become the action timeout.
        if let element { AXUIElementSetMessagingTimeout(element, 1.0) }
        let monitor = TakeoverMonitor(pid: try app().processIdentifier)
        defer {
            monitor.stop()
            holdLedger.releaseAllSynchronously()
            if monitor.hasTakenOver || targetTakenOver {
                syntheticFocus.deactivate()
                virtualCursor.hide()
            }
        }
        var status: AXError
        var delivery: ActionDelivery = .axSemantic
        switch method {
        case "click", "perform_action":
            guard let element else { throw failure("INVALID_INPUT", "An element ref is required.") }
            let action = method == "click" ? kAXPressAction : input["action"] as? String ?? ""
            guard actionNames(element)?.contains(action) == true else { throw failure("UNSUPPORTED", "Element does not expose the requested AX action. Read its actions list.") }
            if let raw = input["targetGuard"] {
                // Keep cursor geometry reads out of the gap between the final
                // context check and AXPress. The button may disappear on success.
                let frame = rect(element)
                guard method == "click", let window, let bounds, rect(window) == bounds,
                      let button = integer(input["index"]),
                      let evidence = raw as? [String: Any],
                      matchesClickTarget(evidence, button: button, elements: elements, edges: observedEdges,
                                         fingerprints: fingerprints, probe: ScopeProbe.live(
                                            pid: try app().processIdentifier, window: window,
                                            deadline: ProcessInfo.processInfo.systemUptime + 1)) else {
                    throw failure("TARGET_UNVERIFIED", "The button or its AX context changed before pressing.")
                }
                guard !monitor.hasTakenOver, !targetTakenOver else {
                    throw failure("USER_TAKEOVER", "The user activated the target application.")
                }
                // ScopeProbe uses a shorter timeout for reads.
                AXUIElementSetMessagingTimeout(element, 1.0)
                status = AXUIElementPerformAction(element, action as CFString)
                if status == .success, let visible = frame?.intersection(bounds), !visible.isEmpty {
                    showPointer(in: window, bounds: bounds, point: CGPoint(x: visible.midX, y: visible.midY),
                                cue: .click, windowID: observedCGWindowID)
                }
            } else {
                showElement(element, cue: .click)
                status = AXUIElementPerformAction(element, action as CFString)
            }
        case "focus", "select_text":
            guard let element else { throw failure("INVALID_INPUT", "An element ref is required.") }
            let name = method == "focus" ? kAXFocusedAttribute : kAXSelectedTextRangeAttribute
            var settable: DarwinBoolean = false
            guard AXUIElementIsAttributeSettable(element, name as CFString, &settable) == .success, settable.boolValue else {
                throw failure("UNSUPPORTED", "Requested AX attribute is not writable. No keyboard fallback was attempted.")
            }
            if method == "focus" {
                showElement(element, cue: .move)
                status = AXUIElementSetAttributeValue(element, name as CFString, kCFBooleanTrue)
            }
            else {
                guard let selection = input["selection"] as? [String: Any],
                      let raw = attribute(element, kAXValueAttribute), CFGetTypeID(raw) == CFStringGetTypeID() else { throw failure("UNSUPPORTED", "Element does not expose a text value.") }
                var range = try textSelection(String(describing: raw), selection)
                guard let value = AXValueCreate(.cfRange, &range) else { throw failure("NATIVE_ERROR", "Cannot encode AX text selection.") }
                showElement(element, cue: .typing)
                status = AXUIElementSetAttributeValue(element, name as CFString, value)
            }
        case "set_value":
            guard let element, let value = input["value"] as? String, value.utf16.count <= 4096 else { throw failure("INVALID_INPUT", "Invalid set_value input.") }
            var settable: DarwinBoolean = false
            guard AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue else { throw failure("UNSUPPORTED", "AXValue is not writable.") }
            showElement(element, cue: .typing)
            status = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString)
            if status == .success, input["confirm"] as? Bool == true, actionNames(element)?.contains("AXConfirm") == true {
                status = AXUIElementPerformAction(element, "AXConfirm" as CFString)
            }
        case "click_at", "press_key", "type_text", "scroll", "paste", "drag", "move":
            guard let window, let bounds else { throw failure("UNSUPPORTED", "Physical input requires a window snapshot; read get_state with window scope first.") }
            let keyboard = ["press_key", "type_text", "paste"].contains(method)
            let appRoot = AXUIElementCreateApplication(try app().processIdentifier)
            func focusedElement() -> AXUIElement? {
                guard let value = attribute(appRoot, kAXFocusedUIElementAttribute), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
                return unsafeBitCast(value, to: AXUIElement.self)
            }
            // Finder exposes its rename editor in AXWindows, without AXWindow
            // or AXFocusedWindow. It must already be the exact focused surface.
            let topLevelEditor = stringAttribute(window, kAXRoleAttribute) == kAXTextFieldRole
            if topLevelEditor {
                guard keyboard else { throw failure("UNSUPPORTED", "Top-level text editors support keyboard input only; select a real window for pointer input.") }
                guard let focused = focusedElement(), CFEqual(focused, window),
                      element == nil || CFEqual(element!, window) else {
                    throw failure("WINDOW_CHANGED", "The selected top-level editor is not the keyboard focus. Observe again.")
                }
            } else if stringAttribute(window, kAXRoleAttribute) != kAXWindowRole {
                throw failure("UNSUPPORTED", "This AX top-level surface does not support physical input.")
            }
            // Validate all payloads before any foreground/focus side effect.
            let forceForeground = input["foreground"] as? Bool == true
            let requireBackground = input["backgroundOnly"] as? Bool == true
            if forceForeground && requireBackground {
                throw failure("INVALID_INPUT", "foreground and backgroundOnly cannot both be true.")
            }
            let key = method == "press_key" ? try parseKey(input["key"] as? String ?? "") : nil
            let text = input["text"] as? String ?? ""
            if method == "type_text" && (text.isEmpty || text.utf16.count > 4096) { throw failure("INVALID_INPUT", "Invalid text.") }
            let pasteFormat = input["format"] as? String ?? "text"
            if method == "paste" && (text.isEmpty || text.utf16.count > 65536 || !["text", "md", "html"].contains(pasteFormat)) {
                throw failure("INVALID_INPUT", "Invalid paste text or format.")
            }
            var point = CGPoint(x: bounds.midX, y: bounds.midY)
            if method == "click_at" {
                guard let x = number(input["x"]), let y = number(input["y"]), x >= 0, y >= 0, x < bounds.width, y < bounds.height,
                      ["left", "right", "middle"].contains(input["button"] as? String ?? ""), let count = integer(input["clickCount"]), (1...3).contains(count) else { throw failure("INVALID_INPUT", "Point must be within the observed window in window-local points.") }
                point = CGPoint(x: bounds.minX + x, y: bounds.minY + y)
            }
            if method == "scroll" {
                guard ["up", "down", "left", "right"].contains(input["direction"] as? String ?? ""),
                      input["amount"] == nil || integer(input["amount"]).map({ (1...2000).contains($0) }) == true else {
                    throw failure("INVALID_INPUT", "Invalid scroll direction or amount.")
                }
            }
            func localPoint(_ x: String, _ y: String) throws -> CGPoint {
                guard let dx = number(input[x]), let dy = number(input[y]), dx >= 0, dy >= 0, dx < bounds.width, dy < bounds.height else {
                    throw failure("INVALID_INPUT", "Point is outside the selected window.")
                }
                return CGPoint(x: bounds.minX + dx, y: bounds.minY + dy)
            }
            let duration = integer(input["durationMs"]) ?? (method == "drag" ? 350 : 0)
            guard (method == "drag" ? 100...10000 : 0...30000).contains(duration) else { throw failure("INVALID_INPUT", "Invalid durationMs.") }
            let modifiers = try parseHeldModifiers(input["holdKey"] as? String)
            var destination = point
            if method == "drag" {
                point = try localPoint("fromX", "fromY")
                destination = try localPoint("toX", "toY")
                guard hypot(point.x - destination.x, point.y - destination.y) >= 2 else { throw failure("INVALID_INPUT", "Drag distance must be at least two points.") }
            }
            if method == "scroll", input["x"] != nil || input["y"] != nil { point = try localPoint("x", "y") }
            if method == "move" {
                if let element {
                    guard input["x"] == nil, input["y"] == nil else { throw failure("INVALID_INPUT", "Provide either a ref or both x and y.") }
                    guard let visible = rect(element).map(bounds.intersection), !visible.isEmpty else {
                        throw failure("WINDOW_CHANGED", "Hover target has no visible bounds.")
                    }
                    point = CGPoint(x: visible.midX, y: visible.midY)
                } else {
                    point = try localPoint("x", "y")
                }
            }
            let scrollDirection = input["direction"] as? String ?? ""
            let scrollCue: CursorCue = .scroll(["up": "↑", "down": "↓", "left": "←", "right": "→"][scrollDirection] ?? "")
            if method == "scroll", !forceForeground, let element, let viewport = rect(element) {
                let direction = scrollDirection
                let vertical = direction == "up" || direction == "down"
                let name = vertical ? kAXVerticalScrollBarAttribute : kAXHorizontalScrollBarAttribute
                if let bar = attribute(element, name), CFGetTypeID(bar) == AXUIElementGetTypeID() {
                    let scrollbar = unsafeBitCast(bar, to: AXUIElement.self)
                    var writable: DarwinBoolean = false
                    var barPID: pid_t = 0
                    if AXUIElementGetPid(scrollbar, &barPID) == .success, barPID == (try app()).processIdentifier,
                       !hasSecureAncestor(scrollbar),
                       AXUIElementIsAttributeSettable(scrollbar, kAXValueAttribute as CFString, &writable) == .success, writable.boolValue,
                       let current = attribute(scrollbar, kAXValueAttribute) as? Double,
                       let knob = attribute(scrollbar, "AXKnobProportion") as? Double, knob > 0, knob < 1 {
                        let extent = vertical ? viewport.height : viewport.width
                        let points = number(input["pages"]).map { $0 * extent * 0.85 } ?? Double(integer(input["amount"]) ?? 400)
                        let delta = points / extent * knob / (1 - knob)
                        let value = max(0, min(1, current + (direction == "up" || direction == "left" ? -delta : delta)))
                        showElement(element, cue: scrollCue)
                        status = AXUIElementSetAttributeValue(scrollbar, kAXValueAttribute as CFString, NSNumber(value: value))
                        break
                    }
                }
            }
            let target = try app()
            if let (code, flags) = key, isBackgroundBlockedShortcut(code: code, flags: flags) {
                let reserved = (flags.contains(.maskCommand) && [48, 49].contains(code))
                    || (flags.contains(.maskControl) && [123, 124, 125, 126].contains(code))
                if reserved || !forceForeground {
                    throw failure("UNSUPPORTED", "System or app-lifecycle shortcut is unavailable on this input route.")
                }
            }
            let targetWindowID: CGWindowID? = !topLevelEditor
                ? (observedCGWindowID ?? cgWindowID(for: window, pid: target.processIdentifier, bounds: bounds))
                : nil
            enum InputRoute { case foreground, backgroundDirect, backgroundPointer, backgroundSyntheticFocus }
            let route: InputRoute
            if forceForeground {
                route = .foreground
                monitor.beginForeground()
                syntheticFocus.deactivate()
            } else if method == "paste" {
                guard targetWindowID != nil else {
                    throw failure("UNSUPPORTED", "Background paste requires a resolvable window. Use type_text or set_value, or explicitly request foreground paste.")
                }
                route = .backgroundSyntheticFocus
            } else if topLevelEditor {
                throw failure("UNSUPPORTED", "A top-level editor requires foreground: true and must already be focused.")
            } else if method == "click_at" || method == "drag" {
                route = (DirectedEventSPI.isSupported && targetWindowID != nil) ? .backgroundSyntheticFocus : .foreground
            } else if pointer {
                route = (DirectedEventSPI.isSupported && targetWindowID != nil) ? .backgroundPointer : .foreground
            } else {
                let menuFlags: CGEventFlags = [.maskCommand, .maskControl, .maskAlternate]
                let canDirect = directKeyboardEligible
                    && (key?.1 ?? []).intersection(menuFlags).isEmpty
                    && attribute(appRoot, kAXFocusedWindowAttribute).map { CFEqual($0, window) } == true
                    && focusedElement().map { current in !hasSecureAncestor(current) && (element.map { CFEqual($0, current) } ?? true) } == true
                if canDirect {
                    route = .backgroundDirect
                } else if targetWindowID != nil {
                    route = .backgroundSyntheticFocus
                } else {
                    route = .foreground
                }
            }
            if !forceForeground && route == .foreground {
                throw failure("UNSUPPORTED", "This target cannot accept background input. Use a supported AX action or explicitly allow foreground input.")
            }
            switch route {
            case .foreground: delivery = .foreground
            case .backgroundDirect, .backgroundPointer: delivery = .backgroundDirect
            case .backgroundSyntheticFocus: delivery = .backgroundSyntheticFocus
            }
            if let element, method == "scroll" {
                guard let b = rect(element), bounds.intersects(b) else { throw failure("WINDOW_CHANGED", "Scroll target has no visible bounds.") }
                point = CGPoint(x: b.intersection(bounds).midX, y: b.intersection(bounds).midY)
            }
            var pointerTarget: DirectedWindowTarget?
            if pointer, let number = targetWindowID, route != .foreground || observedCGWindowID != nil {
                func resolve(_ location: CGPoint) throws -> DirectedWindowTarget {
                    try resolvePointerTarget(appRoot: appRoot, appPid: target.processIdentifier, axWindow: window,
                        baseWindowID: number, baseBounds: bounds, screenPoint: location, captured: observedCGWindowID != nil)
                }
                pointerTarget = try resolve(point)
                if observedCGWindowID != nil, method == "drag" { _ = try resolve(destination) }
            }
            if route == .backgroundSyntheticFocus, let targetWindowID {
                try monitor.check()
                _ = try app()
                let focusPID = pointerTarget?.pid ?? target.processIdentifier
                let focusWindow = pointerTarget?.windowID ?? targetWindowID
                try await syntheticFocus.activate(pid: focusPID, windowID: focusWindow, frame: pointerTarget?.frame ?? bounds,
                                                  owner: target.processIdentifier, prepare: {
                    if focusPID == target.processIdentifier, focusWindow == targetWindowID,
                       (attribute(window, kAXMainAttribute) as? Bool) != true {
                        _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
                    }
                }, onUserActivation: { [weak self] in
                    self?.targetTakenOver = true
                    self?.virtualCursor.hide()
                    writeJSONLine(["event": "synthetic_focus_takeover"])
                })
                try monitor.check()
                _ = try app()
            }
            if let element, keyboard && !topLevelEditor && route != .backgroundDirect {
                if focusedElement().map({ CFEqual($0, element) }) != true {
                    let focused = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                    guard focused == .success else { throw failure("UNSUPPORTED", "Cannot focus this AX element.", "unknown") }
                    if route == .backgroundSyntheticFocus {
                        for _ in 0..<8 {
                            if focusedElement().map({ CFEqual($0, element) }) == true { break }
                            try await Task.sleep(nanoseconds: 15_000_000)
                        }
                    }
                }
            }
            // Bring exactly this window forward only on the foreground route.
            if route == .foreground && !topLevelEditor {
                guard target.activate(options: []) else { throw failure("NATIVE_ERROR", "Cannot activate target application.", "unknown") }
                guard AXUIElementPerformAction(window, kAXRaiseAction as CFString) == .success else { throw failure("UNSUPPORTED", "Cannot raise selected window.", "unknown") }
                for _ in 0..<20 {
                    if NSWorkspace.shared.frontmostApplication?.processIdentifier == target.processIdentifier { break }
                    try await Task.sleep(nanoseconds: 25_000_000)
                }
            }
            func checkState() throws {
                // A matching window is not proof the original process is alive.
                // Check every key, pointer pair and hold checkpoint on both routes.
                try monitor.check()
                _ = try app()
                if pointer, let number = observedCGWindowID {
                    guard let frame = cgWindowFrame(of: number, ownedBy: target.processIdentifier),
                          sameRect(frame, bounds), rect(window) == bounds else {
                        throw failure("WINDOW_CHANGED", "Capture window moved or disappeared during input.", "unknown")
                    }
                }
                // A top-level rename field resizes as text arrives. Keyboard
                // delivery follows its exact focus/identity, never coordinates.
                if route == .foreground {
                    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == target.processIdentifier,
                          let live = rect(window), topLevelEditor || sameRect(bounds, live) else { throw failure("USER_TAKEOVER", "User changed the foreground app/window. Input stopped.", "unknown") }
                    if topLevelEditor {
                        guard let focused = focusedElement(), CFEqual(focused, window),
                              let live = attribute(appRoot, kAXWindowsAttribute) as? [AXUIElement], live.contains(where: { CFEqual($0, window) }) else {
                            throw failure("WINDOW_CHANGED", "Top-level editor focus or identity changed. Input stopped.", "unknown")
                        }
                        return
                    }
                    guard let focused = attribute(appRoot, kAXFocusedWindowAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID(), CFEqual(focused, window) else { throw failure("USER_TAKEOVER", "Selected window is no longer focused. Input stopped.", "unknown") }
                    return
                }
                guard let live = rect(window), sameRect(bounds, live) else {
                    throw failure("WINDOW_CHANGED", "Window moved, resized or changed during background input. Input stopped.", "unknown")
                }
                if route == .backgroundDirect {
                    guard let focused = attribute(appRoot, kAXFocusedWindowAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID(), CFEqual(focused, window) else { throw failure("USER_TAKEOVER", "Selected window is no longer focused. Input stopped.", "unknown") }
                }
            }
            try checkState()
            let expectedFocus = keyboard ? (element ?? focusedElement()) : nil
            func keyboardFocus() throws {
                try checkState()
                let current = focusedElement()
                if let expectedFocus {
                    var owner: pid_t = 0
                    guard let current, CFEqual(current, expectedFocus),
                          AXUIElementGetPid(current, &owner) == .success, owner == target.processIdentifier,
                          !hasSecureAncestor(current),
                          (topLevelEditor ? CFEqual(current, window) : (CFEqual(current, window) || ownerWindow(current).map { CFEqual($0, window) } == true)) else {
                        throw failure("WINDOW_CHANGED", "Keyboard focus changed, is secure or cannot be verified in the selected window. Input stopped.", "unknown")
                    }
                } else {
                    guard current == nil, method == "press_key",
                          attribute(appRoot, kAXFocusedWindowAttribute).map({ CFEqual($0, window) }) == true else {
                        throw failure("UNSUPPORTED", "Cannot verify the keyboard target. No keyboard input was sent.")
                    }
                }
            }
            if keyboard { try keyboardFocus() }
            switch method {
            case "click_at": showPointer(in: window, bounds: bounds, point: point, cue: .click, windowID: targetWindowID)
            case "drag": showPointer(in: window, bounds: bounds, point: point, cue: .drag(destination, Double(duration) / 1000), windowID: targetWindowID)
            case "move": showPointer(in: window, bounds: bounds, point: point, cue: .move, windowID: targetWindowID)
            case "scroll": showPointer(in: window, bounds: bounds, point: point, cue: scrollCue, windowID: targetWindowID)
            case "type_text", "paste", "press_key": if let expectedFocus { showElement(expectedFocus, cue: .typing) }
            default: break
            }
            let directedPID = route == .foreground ? nil : target.processIdentifier
            let directedWindowID = route == .foreground ? CGWindowID(0) : (targetWindowID ?? 0)
            if method == "click_at" || method == "drag" {
                let button: CGMouseButton = input["button"] as? String == "right" ? .right : input["button"] as? String == "middle" ? .center : .left
                var flags = CGEventFlags()
                for (_, flag) in modifiers { flags.insert(flag) }
                if route == .backgroundSyntheticFocus, let pointerTarget {
                    if method == "click_at" {
                        let count = integer(input["clickCount"]) ?? 1
                        try await performDirectedClick(target: pointerTarget, screenPoint: point, button: button, clickCount: count, holdMs: duration, modifiers: flags, check: checkState)
                    } else {
                        try await performDirectedDrag(target: pointerTarget, from: point, to: destination, durationMs: duration, modifiers: flags, check: checkState)
                    }
                    holdLedger.releaseAllSynchronously()
                } else {
                    var heldFlags = CGEventFlags()
                    for (code, flag) in modifiers {
                        let previousFlags = heldFlags
                        heldFlags.insert(flag)
                        try holdKey(code, flags: heldFlags, releaseFlags: previousFlags, pid: nil)
                    }
                    let count = integer(input["clickCount"]) ?? 1
                    try await dispatchMousePairs(count: count, checkTarget: checkState, makePair: {
                        try foregroundMousePair(point: point, button: button, flags: heldFlags, index: $0)
                    }, post: { postInput($0) }, whileHeld: { up in
                        if method == "drag" {
                            let steps = max(8, min(60, Int((Double(duration) / 16).rounded())))
                            for step in 1...steps {
                                try await pauseChecking(duration / steps, check: checkState)
                                let t = Double(step) / Double(steps)
                                let p = CGPoint(x: point.x + (destination.x - point.x) * t, y: point.y + (destination.y - point.y) * t)
                                guard let move = CGEvent(mouseEventSource: inputSource, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left) else { throw failure("NATIVE_ERROR", "Cannot continue drag.", "unknown") }
                                try holdLedger.dragWhileHeld {
                                    up.location = p
                                    move.flags = heldFlags
                                    postInput(move)
                                }
                            }
                        } else { try await pauseChecking(duration, check: checkState) }
                    })
                    holdLedger.releaseAllSynchronously()
                }
            } else if method == "press_key", let (code, flags) = key {
                try keyboardFocus()
                try holdKey(code, flags: flags, pid: directedPID, windowID: directedWindowID)
                let holdDuration = route == .backgroundSyntheticFocus && flags.contains(.maskCommand) ? max(16, duration) : duration
                try await pauseChecking(holdDuration) { try recheckAfterDispatch(keyboardFocus) }
                holdLedger.releaseLast()
            } else if method == "type_text" {
                try await sendUnicodeText(text, delayMs: route == .foreground ? 0 : 15, startBy: startBy, checkFocus: keyboardFocus, post: { event in
                    if let directedPID { postDirected(event, to: directedPID, windowID: directedWindowID) }
                    else { postInput(event, to: nil) }
                })
            } else if method == "paste" {
                try await pasteWithRestore(text, format: pasteFormat, board: pasteboard(), checkFocus: keyboardFocus) {
                    try holdKey(9, flags: .maskCommand, pid: directedPID, windowID: directedWindowID)
                    defer { holdLedger.releaseLast() }
                    try await Task.sleep(for: .milliseconds(16))
                }
            } else if method == "move" {
                if let pointerTarget {
                    let event = try makeDirectedMouseEvent(type: .mouseMoved, buttonNumber: 0, screenPoint: point,
                        target: pointerTarget, modifiers: [], clickCount: 0, pressure: 0)
                    postDirected(event, to: pointerTarget.pid)
                } else {
                    guard let event = CGEvent(mouseEventSource: inputSource, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) else {
                        throw failure("NATIVE_ERROR", "Cannot create mouse move event.")
                    }
                    postInput(event)
                }
            } else if method == "scroll" {
                let horizontal = ["left", "right"].contains(scrollDirection)
                let extent = element.flatMap(rect).map { horizontal ? $0.intersection(bounds).width : $0.intersection(bounds).height }
                let page = extent.map { 0.85 * $0 } ?? 400
                let amount = number(input["pages"]).map { Int(max(1, min(100000, ($0 * page).rounded()))) } ?? integer(input["amount"]) ?? 400
                let direction = scrollDirection
                let dy = direction == "up" ? amount : direction == "down" ? -amount : 0
                let dx = direction == "left" ? amount : direction == "right" ? -amount : 0
                if route == .backgroundPointer, let pointerTarget {
                    try await performDirectedScroll(target: pointerTarget, screenPoint: point, dx: dx, dy: dy, check: checkState)
                } else {
                    guard let move = CGEvent(mouseEventSource: inputSource, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left),
                          let event = CGEvent(scrollWheelEvent2Source: inputSource, units: .pixel, wheelCount: 2, wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0) else { throw failure("NATIVE_ERROR", "Cannot create scroll events.", "unknown") }
                    postInput(move); event.location = point; postInput(event)
                }
            }
            status = .success
        default: throw failure("UNSUPPORTED", "Unsupported native action.")
        }
        guard status == .success else { throw failure("NATIVE_ERROR", "AX action returned \(status.rawValue). Observe before repeating.", "unknown") }
        await Task.yield()
        try monitor.check()
        retainedForBatch = input["keepSnapshot"] as? Bool == true
        performed = true
        return ["performed": true, "observeRequired": true, "delivery": delivery.rawValue]
    }
    // AX identity, CG identity and geometry must all survive both samples
    // and the next input. A different window can reuse the same rectangle.
    func checkCaptureWindow(_ selected: AXUIElement, id: String, bounds: CGRect, number: CGWindowID) throws {
        let pid = try app().processIdentifier
        try WindowStillCapture.requireAccess()
        guard id == selectedWindowId, rect(selected) == bounds,
              stringAttribute(selected, kAXRoleAttribute) == kAXWindowRole,
              (attribute(selected, kAXMinimizedAttribute) as? Bool) != true,
              publicCGWindowID(pid: pid, bounds: bounds) == number else {
            throw failure("WINDOW_CHANGED", "Cannot verify the selected window and its capture frame.")
        }
        if let axNumber = spiWindowID(selected) {
            guard axNumber == number else { throw failure("WINDOW_CHANGED", "The AX window number changed.") }
        } else {
            // Geometry alone is insufficient if another AX window could
            // map onto the same public capture surface.
            for (other, element) in windows where other != id {
                guard let frame = rect(element), !sameRect(frame, bounds) else {
                    throw failure("WINDOW_CHANGED", "Ambiguous AX capture window.")
                }
            }
        }
    }

    func screenshot(_ input: [String: Any]) async throws -> [String: Any] {
        invalidate()
        guard #available(macOS 14.4, *) else { throw failure("UNSUPPORTED", "Window screenshots require macOS 14.4 or newer. AX remains available.") }
        try WindowStillCapture.requireAccess()
        guard let id = input["windowId"] as? String,
              let number = integer(input["windowNumber"]).flatMap(CGWindowID.init(exactly:)), number != 0 else {
            throw failure("WINDOW_CHANGED", "A pinned capture window is required.")
        }
        let selected = try window(id)
        guard let bounds = rect(selected) else { throw failure("WINDOW_CHANGED", "Window bounds unavailable.") }
        let pid = try app().processIdentifier
        try checkCaptureWindow(selected, id: id, bounds: bounds, number: number)
        let shot = try await WindowStillCapture.capture(pid: pid, bounds: bounds, number: number)
        guard try app().processIdentifier == pid else { throw failure("PROCESS_CHANGED", "Application process changed during capture.") }
        guard shot.windowNumber == number, CFEqual(try window(id), selected) else { throw failure("WINDOW_CHANGED", "Window changed during capture.") }
        try checkCaptureWindow(selected, id: id, bounds: bounds, number: number)
        revision += 1; observedScope = "window"; observedWindow = selected; observedBounds = bounds; observedWindowID = id; observedCGWindowID = shot.windowNumber
        return ["revision": revision, "processId": pid, "windowId": id, "bounds": jsonRect(bounds), "sampledAt": shot.sampledAt, "windowNumber": shot.windowNumber,
            "width": shot.width, "height": shot.height, "png": shot.png]
    }
}

#if !COMPUTER_FIXTURE
@main
#endif
struct Main {
    @MainActor static func main() {
        if CommandLine.arguments.dropFirst().first == WindowStillCapture.argument {
            WindowStillCapture.run(CommandLine.arguments)
        }
        if CommandLine.arguments.dropFirst().first == ElectronDragRelay.argument {
            ElectronDragRelay.run(CommandLine.arguments)
        }
        if CommandLine.arguments.contains("--self-test") {
            Task { @MainActor in
                await selfTest()
                CFRunLoopStop(CFRunLoopGetMain())
            }
            CFRunLoopRun()
            return
        }
        run { AppSession() }
    }

    @MainActor static func selfTest() async {
        precondition(integer(NSNumber(value: true)) == nil && integer(NSNumber(value: 1.5)) == nil && integer(NSNumber(value: 2)) == 2)
        precondition(number(NSNumber(value: true)) == nil)
        let started = processLaunchTimeMs(getpid())
        precondition(started.map { $0 > 0 } == true && processLaunchTimeMs(getpid()) == started)
        precondition((try? parseKey("cmd+s"))?.0 == 1 && (try? parseKey("bad+s")) == nil)
        let family = "👨‍👩‍👧‍👦"
        precondition(boundedText(String(repeating: family, count: 200), limit: 200) == String(repeating: family, count: 18))
        precondition(boundedText("a😀b", limit: 3) == "a😀")
        precondition(boundedText("e\u{301}x", limit: 1).isEmpty)
        let observationSamples = testObservationSemantics()
        testElementIdentities()
        testWebAccessibility()
        testObservationLimits()
        testObservationScopes()
        testTargetProbe()
        AppResolver.selfTest()
        testProcessIdentity()
        testApplicationBinding()
        let mouseInputChecks: Int
        do {
            try await testOpenReceipts()
            try testHoldLedger()
            try await testPasteboardGuard()
            testTextSelection()
            try testReadText()
            try await testKeyboardInput()
            testPointerInputHelpers()
            mouseInputChecks = try await testMouseInput()
            try testSyntheticFocusHelpers()
        } catch {
            fputs("Computer helper self-test failed: \(error)\n", stderr)
            exit(1)
        }
        writeJSONLine(["passed": true, "protocol": protocolVersion, "scope": "protocol helpers only; no GUI access",
                       "mouseInputChecks": mouseInputChecks, "observationSamples": observationSamples])
    }

    @MainActor static func run(_ makeSession: () -> AppSession) {
        let application = NSApplication.shared
        application.setActivationPolicy(.accessory)
        let signalHandler = installTerminationHandler()
        let session = makeSession()
        Task { @MainActor in
            await serve(session)
            session.endTurn(immediately: true)
            session.closePreview()
            await session.waitForPreviewToClose()
            signalHandler.cancel()
            application.stop(nil)
            _exit(0)
        }
        application.run()
    }

    @MainActor static func serve(_ session: AppSession) async {
        var action: Task<Bool, Never>?
        var presentation: Task<Bool, Never>?
        while let line = await Task.detached(operation: { readLine() }).value {
            guard let data = line.data(using: .utf8), data.count <= 512 * 1024,
                  let input = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let id = integer(input["id"]), id > 0, let method = input["method"] as? String else { break }
            // Only capture start/stop can run while normal input is suspended.
            // The client serializes each slot and uses a single request ID space.
            if method == "set_preview" || method == "preview_activity" {
                if let presentation, !(await presentation.value) { break }
                presentation = Task { await respond(session, id, method, input) }
            } else {
                if let action, !(await action.value) { break }
                action = Task { await respond(session, id, method, input) }
            }
        }
        _ = await action?.value
        _ = await presentation?.value
    }

    @MainActor private static func respond(_ session: AppSession, _ id: Int, _ method: String, _ input: [String: Any]) async -> Bool {
        var response: [String: Any] = ["id": id]
        do {
            let result: Any
            switch method {
            case "status":
                var supported = false
                if #available(macOS 14.4, *) { supported = true }
                result = ["protocol": protocolVersion, "accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess(), "postEvent": CGPreflightPostEventAccess(), "listenEvent": CGPreflightListenEventAccess(), "screenshotSupported": supported]
            case "list_apps":
                result = AppResolver.listApps(includeLaunchable: input["includeLaunchable"] as? Bool == true)
            case "resolve_launch":
                result = try AppResolver.resolve(input["app"] as? String ?? "", launchOnly: true).launchTarget
            case "launch": result = try await session.launch(input)
            case "bind":
                guard let target = input["app"] as? String else { throw failure("INVALID_INPUT", "app is required.") }
                let expected = integer(input["expectedProcessId"]).flatMap(pid_t.init(exactly:))
                guard input["expectedProcessId"] == nil || (expected ?? 0) > 0 else {
                    throw failure("INVALID_INPUT", "Invalid expected process ID.")
                }
                result = try session.bind(target, expectedProcessId: expected)
            case "resume_binding": result = try session.resumeBinding(input)
            case "list_windows": result = try session.listWindows()
            case "reopen_windows": result = try await session.reopenWindows()
            case "set_target_window": result = try await session.setTargetWindow(input)
            case "end_turn":
                session.endTurn()
                result = ["ok": true]
            case "set_preview": result = try await session.setPreview(input)
            case "preview_activity": result = try session.updatePreviewActivity(input)
            case "observe": result = try await session.observe(input)
            case "probe_target": result = try session.probeTarget(input)
            case "verify_page": result = try session.verifyPage(input)
            case "read_text": result = try session.readText(input)
            case "observe_with_screenshot": result = try await session.observeWithScreenshot(input)
            case "electron_drag_viewport": result = try session.electronDragViewport(input)
            case "electron_drag_begin":
                try session.beginElectronDrag(input)
                result = ["ok": true]
            case "electron_drag_end":
                session.finishElectronDrag()
                result = ["ok": true]
            case "screenshot": result = try await session.screenshot(input)
            case "click", "focus", "select_text", "set_value", "perform_action", "click_at", "press_key", "type_text", "scroll", "drag", "paste", "move": result = try await session.act(method, input)
            default: throw failure("UNSUPPORTED", "Unknown native operation.")
            }
            response["result"] = result
        } catch let error as BridgeFailure {
            var detail: [String: Any] = ["code": error.code, "message": error.message, "delivery": error.delivery]
            if !error.candidates.isEmpty { detail["candidates"] = error.candidates.map { $0.listed() } }
            response["error"] = detail
        } catch { response["error"] = ["code": "NATIVE_ERROR", "message": "macOS operation failed: \(String(describing: error).prefix(500))", "delivery": "unknown"] }
        return writeReply(response, id: id, method: method) {
            if method != "set_preview" && method != "preview_activity" { session.invalidate() }
        }
    }
}
