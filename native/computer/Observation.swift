import Foundation
import AppKit
import ApplicationServices

func ownerWindow(_ element: AXUIElement) -> AXUIElement? {
    guard let owner = attribute(element, kAXWindowAttribute), CFGetTypeID(owner) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(owner, to: AXUIElement.self)
}

func hasSecureAncestor(_ element: AXUIElement) -> Bool {
    var current = element
    for _ in 0..<40 {
        if secure(current) { return true }
        guard let parent = attribute(current, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { return false }
        let next = unsafeBitCast(parent, to: AXUIElement.self)
        if CFEqual(next, current) { return true }
        current = next
    }
    return true
}

func observationLabel(title: String, description: String) -> String {
    // Compare the source strings before bounding either field. Distinct strings
    // can share the entire visible prefix.
    let fields = title.utf8.elementsEqual(description.utf8) ? [title] : [title, description]
    return fields.filter { !$0.isEmpty }.map { boundedText($0, limit: 100) }.joined(separator: " ")
}

private let coreNames = [kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, "AXDOMIdentifier",
    kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXEnabledAttribute, kAXWindowAttribute,
    kAXPositionAttribute, kAXSizeAttribute, kAXSelectedTextRangeAttribute, kAXChildrenAttribute]
private let coreAttributes = coreNames as CFArray

struct NodeAttributes {
    private let values: [CFTypeRef]
    init(_ element: AXUIElement) throws {
        var result: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, coreAttributes, [], &result) == .success,
              let values = result as? [CFTypeRef], values.count == coreNames.count else {
            throw failure("WINDOW_CHANGED", "AX node disappeared during observation.")
        }
        self.values = values
    }
    subscript(_ name: String) -> CFTypeRef { values[coreNames.firstIndex(of: name)!] }
    func text(_ name: String) -> String {
        let value = self[name]
        guard CFGetTypeID(value) == CFStringGetTypeID() || CFGetTypeID(value) == CFNumberGetTypeID() else { return "" }
        return String(describing: value)
    }
    var secure: Bool { text(kAXSubroleAttribute) == "AXSecureTextField" }
    var structuralKey: [String] {
        let key = [kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, "AXDOMIdentifier"].map(text)
        return key[0] == "AXButton" && key[2].isEmpty && key[3].isEmpty ? key + [text(kAXTitleAttribute)] : key
    }
    var staticFingerprint: [String] { secure ? structuralKey : structuralKey + [kAXTitleAttribute, kAXDescriptionAttribute].map(text) }
    var contentFingerprint: [String] { secure ? staticFingerprint : staticFingerprint + [text(kAXValueAttribute)] }
    var bounds: CGRect? {
        var point = CGPoint.zero, size = CGSize.zero
        let p = self[kAXPositionAttribute], s = self[kAXSizeAttribute]
        guard CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID(),
              AXValueGetValue(unsafeBitCast(p, to: AXValue.self), .cgPoint, &point),
              AXValueGetValue(unsafeBitCast(s, to: AXValue.self), .cgSize, &size),
              size.width > 0, size.height > 0 else { return nil }
        return CGRect(origin: point, size: size)
    }
}

func panelService(_ pid: pid_t) -> Bool {
    NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.appkit.xpc.openAndSavePanelService"
}

func isAttached(_ element: AXUIElement, to ancestor: AXUIElement) -> Bool {
    var current = element
    for _ in 0..<40 {
        if CFEqual(current, ancestor) { return true }
        guard let parent = attribute(current, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
        current = unsafeBitCast(parent, to: AXUIElement.self)
    }
    return false
}

private func probeWindow(_ window: AXUIElement, pid: pid_t, limit: Int, depthLimit: Int) -> (web: Bool, count: Int) {
    var stack = [(window, 0)], count = 0, web = false
    while count < limit, let (element, depth) = stack.popLast() {
        var owner: pid_t = 0
        guard AXUIElementGetPid(element, &owner) == .success, owner == pid, !secure(element) else { continue }
        count += 1
        if stringAttribute(element, kAXRoleAttribute) == "AXWebArea" { web = true }
        if depth < depthLimit, let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] {
            stack += children.prefix(limit).map { ($0, depth + 1) }
        }
    }
    return (web, count)
}

func supportsChromiumAccessibility(_ app: AXUIElement) -> Bool {
    var names: CFArray?
    return AXUIElementCopyAttributeNames(app, &names) == .success &&
        (names as? [String])?.contains("AXManualAccessibility") == true
}

@MainActor extension AppSession {
    func ensureAccessibilityAwakeIfNeeded(appRoot: AXUIElement, window: AXUIElement, pid: pid_t) async throws {
        guard !manualAXRequested, supportsChromiumAccessibility(appRoot) else { return }
        let shell = probeWindow(window, pid: pid, limit: 32, depthLimit: 4)
        guard !shell.web, shell.count <= 24 else { return }
        manualAXRequested = true
        guard AXUIElementSetAttributeValue(appRoot, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success else { return }
        let end = ProcessInfo.processInfo.systemUptime + 2.5
        var previous = 0, stable = 0
        while ProcessInfo.processInfo.systemUptime < end {
            try await Task.sleep(nanoseconds: 50_000_000)
            let result = probeWindow(window, pid: pid, limit: 256, depthLimit: 36)
            stable = result.web && result.count == previous ? stable + 1 : 0
            if stable >= 2 { return }
            previous = result.count
        }
    }

    func observe(_ input: [String: Any]) async throws -> [String: Any] {
        let priorSheets = panelSheets
        let priorElements = elements; let priorFingerprints = fingerprints
        let priorWindow = observedWindow; let priorScope = observedScope
        let rootIndex = integer(input["rootIndex"])
        let oldRevision = integer(input["revision"])
        invalidate()
        try requireAX()
        let pid = try app().processIdentifier
        let appRoot = AXUIElementCreateApplication(pid)
        let scope = input["scope"] as? String ?? "window"
        guard ["window", "application"].contains(scope) else { throw failure("INVALID_INPUT", "Unknown observation scope.") }
        var selected: AXUIElement?
        var bounds: CGRect?
        var root = appRoot
        let id = input["windowId"] as? String
        if scope == "window" {
            guard let id else { throw failure("INVALID_INPUT", "windowId is required.") }
            let window = try self.window(id)
            guard let frame = rect(window) else { throw failure("WINDOW_CHANGED", "Window bounds unavailable.") }
            selected = window; bounds = frame; root = window
            try await ensureAccessibilityAwakeIfNeeded(appRoot: appRoot, window: window, pid: pid)
        } else {
            guard id == nil else { throw failure("INVALID_INPUT", "Application scope does not select a window.") }
            _ = try listWindows()
        }
        if let index = rootIndex {
            guard oldRevision == revision, priorScope == scope, priorElements.indices.contains(index),
                  (scope == "application" || (priorWindow != nil && selected != nil && CFEqual(priorWindow!, selected!))),
                  priorFingerprints[index] == (try? NodeAttributes(priorElements[index]).contentFingerprint) else { throw failure("STALE_SNAPSHOT", "Subtree reference expired.") }
            if let sheet = priorSheets[index] {
                guard let selected, isAttached(sheet, to: selected), isAttached(priorElements[index], to: sheet) else {
                    throw failure("WINDOW_CHANGED", "Panel detached before subtree observation.")
                }
            }
            guard !hasSecureAncestor(priorElements[index]) else { throw failure("UNSUPPORTED", "Secure subtree cannot be expanded.") }
            root = priorElements[index]
        }
        revision += 1
        observedScope = scope; observedWindow = selected; observedBounds = bounds; observedWindowID = id; observedCGWindowID = nil
        var nodes: [[String: Any]] = []
        var truncated = false
        var succeeded = false
        identities.begin(window: selected ?? appRoot, subtree: rootIndex != nil)
        defer { identities.finish(complete: succeeded && !truncated && rootIndex == nil) }
        let start = ProcessInfo.processInfo.systemUptime
        var seen: [CFHashCode: [AXUIElement]] = [:]
        var foreignOwners: [pid_t: Bool] = [:]
        var hasWebArea = false
        func walk(_ element: AXUIElement, _ depth: Int, _ parent: String?, sheet: AXUIElement?) {
            guard depth <= 36, elements.count < 1500, ProcessInfo.processInfo.systemUptime - start < 3 else { truncated = true; return }
            let hash = CFHash(element)
            guard !(seen[hash] ?? []).contains(where: { CFEqual($0, element) }) else { return }
            seen[hash, default: []].append(element)
            var ownerPID: pid_t = 0
            guard AXUIElementGetPid(element, &ownerPID) == .success else { truncated = true; return }
            let hosted = ownerPID != pid
            if hosted {
                guard selected != nil, sheet != nil else { return }
                if foreignOwners[ownerPID] == nil { foreignOwners[ownerPID] = panelService(ownerPID) }
                guard foreignOwners[ownerPID] == true else { return }
            }
            AXUIElementSetMessagingTimeout(element, 0.25)
            guard let attrs = try? NodeAttributes(element) else { truncated = true; return }
            let rawOwner = attrs[kAXWindowAttribute]
            let owner = CFGetTypeID(rawOwner) == AXUIElementGetTypeID() ? unsafeBitCast(rawOwner, to: AXUIElement.self) : nil
            let role = boundedText(attrs.text(kAXRoleAttribute), limit: 50)
            if role == "AXWebArea" { hasWebArea = true }
            let attachedSheet = !hosted && role == "AXSheet" && selected != nil ? element : sheet
            if let selected, let owner, attachedSheet == nil, !CFEqual(selected, owner) { return }
            let index = elements.count
            elements.append(element)
            staticFingerprints.append(attrs.staticFingerprint)
            fingerprints.append(attrs.contentFingerprint)
            panelSheets.append(attachedSheet)
            elementWindows.append(owner)
            elementBounds.append(owner.flatMap { current in
                if let selected, CFEqual(selected, current) { return bounds }
                return rect(current)
            })
            let identity = identities.identify(element, structuralKey: attrs.structuralKey, parent: parent)
            let password = attrs.secure
            let label = password ? "[secure field]" : observationLabel(
                title: attrs.text(kAXTitleAttribute), description: attrs.text(kAXDescriptionAttribute))
            var writable: [String] = []
            if !password && !["AXStaticText", "AXGroup"].contains(role) {
                for name in [kAXValueAttribute, kAXFocusedAttribute, kAXSelectedTextRangeAttribute] {
                    var settable: DarwinBoolean = false
                    if AXUIElementIsAttributeSettable(element, name as CFString, &settable) == .success, settable.boolValue { writable.append(name) }
                }
            }
            var node: [String: Any] = ["index": index, "identity": identity, "depth": depth, "role": role, "label": label,
                "value": password ? "[redacted]" : boundedText(attrs.text(kAXValueAttribute), limit: 200),
                "actions": password ? [] : actionNames(element), "settable": writable.contains(kAXValueAttribute), "writableAttributes": writable,
                "enabled": (attrs[kAXEnabledAttribute] as? Bool) ?? true]
            let value = attrs[kAXSelectedTextRangeAttribute]
            if !password, CFGetTypeID(value) == AXValueGetTypeID() {
                var range = CFRange()
                if AXValueGetValue(unsafeBitCast(value, to: AXValue.self), .cfRange, &range), range.location >= 0, range.length >= 0 {
                    node["selectedTextRange"] = ["start": range.location, "length": range.length]
                }
            }
            if let owner, let handle = windows.first(where: { CFEqual($0.1, owner) })?.0 { node["windowId"] = handle }
            if hosted { node["hostedBy"] = "open_save_panel" }
            if let b = attrs.bounds { node["bounds"] = jsonRect(b) }
            nodes.append(node)
            // Secure descendants stay opaque, including within hosted sheets.
            guard !password else { return }
            var children = attrs[kAXChildrenAttribute] as? [AXUIElement] ?? []
            if CFEqual(element, appRoot) {
                var extras: [AXUIElement] = []
                for name in [kAXFocusedUIElementAttribute, kAXFocusedWindowAttribute, "AXExtrasMenuBar", kAXMenuBarAttribute] {
                    if let extra = attribute(element, name), CFGetTypeID(extra) == AXUIElementGetTypeID() {
                        let child = unsafeBitCast(extra, to: AXUIElement.self)
                        if !hasSecureAncestor(child) { extras.append(child) }
                    }
                }
                children = extras + windows.map { $0.1 } + children
            }
            if rootIndex == nil, children.count > 80, ["AXTable", "AXOutline", "AXList", "AXGrid", "AXBrowser"].contains(role) {
                // AXTable also exposes columns/header controls. Limit actual
                // rows and preserve those siblings in the original AX order.
                let rows = (attribute(element, kAXRowsAttribute) as? [AXUIElement]) ?? children
                if rows.count > 80 {
                    let selectedRows = (attribute(element, "AXSelectedRows") as? [AXUIElement]) ?? []
                    var visible = (attribute(element, "AXVisibleRows") as? [AXUIElement]) ?? []
                    if visible.isEmpty, let viewport = attrs.bounds {
                        for row in rows {
                            if visible.count == 60 || ProcessInfo.processInfo.systemUptime - start >= 3 { break }
                            if let frame = rect(row), viewport.intersects(frame) { visible.append(row) }
                        }
                    }
                    let subset = Set(rows.prefix(5) + (selectedRows + visible).prefix(60) + rows.suffix(5))
                    let allRows = Set(rows)
                    children = children.filter { !allRows.contains($0) || subset.contains($0) }
                    nodes[index]["value"] = "[rows: \(rows.count), subset shown; pass rootRef to inspect more]"
                    truncated = true
                }
            }
            for child in children {
                if elements.count >= 1500 || ProcessInfo.processInfo.systemUptime - start >= 3 { truncated = true; break }
                walk(child, depth + 1, identity, sheet: attachedSheet)
            }
        }
        walk(root, 0, nil, sheet: rootIndex.flatMap { priorSheets[$0] })
        // Tier 1 direct postToPid (without synthetic focus) stays limited to
        // complete non-Web native windows; Web/Electron and complex targets use
        // turn-scoped synthetic focus in ComputerBridge.
        directKeyboardEligible = selected != nil && rootIndex == nil && !truncated && !hasWebArea && !manualAXRequested
        let liveWindows = try listWindows()
        if let selected, let initial = bounds, let id {
            guard let live = windows.first(where: { $0.0 == id })?.1, CFEqual(selected, live),
                  let frame = rect(live), sameRect(initial, frame) || stringAttribute(live, kAXRoleAttribute) == kAXTextFieldRole else { throw failure("WINDOW_CHANGED", "Window changed during AX sampling.") }
            // Top-level editors grow with their content; they authorize keyboard
            // input only. Publish their latest bounds without retaining old ones.
            bounds = frame
            observedBounds = frame
        }
        _ = try app()
        succeeded = true
        var result: [String: Any] = ["revision": revision, "processId": pid, "scope": scope,
            "sampledAt": Date().timeIntervalSince1970 * 1000, "windows": liveWindows, "nodes": nodes, "truncated": truncated]
        if let id, let bounds { result["windowId"] = id; result["bounds"] = jsonRect(bounds) }
        return result
    }

    func observeWithScreenshot(_ input: [String: Any]) async throws -> [String: Any] {
        // Separate public API samples, deliberately not advertised as atomic.
        let shot = try await screenshot(input)
        guard let selected = observedWindow, let bounds = observedBounds, let capturedWindowID = observedCGWindowID else {
            throw failure("WINDOW_CHANGED", "Captured window is unavailable.")
        }
        let observation = try await observe(input)
        guard let current = observedWindow, CFEqual(current, selected), let now = observedBounds, sameRect(bounds, now) else {
            invalidate()
            throw failure("WINDOW_CHANGED", "Window changed between screenshot and AX sampling.")
        }
        observedCGWindowID = capturedWindowID
        return ["screenshot": shot, "observation": observation]
    }
}
