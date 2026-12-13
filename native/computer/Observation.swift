import Foundation
import AppKit
import ApplicationServices

func ownerWindow(_ element: AXUIElement) -> AXUIElement? {
    guard let owner = attribute(element, kAXWindowAttribute), CFGetTypeID(owner) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(owner, to: AXUIElement.self)
}

// Both representations occur in accessibility providers. Query only role
// metadata before asking an element for any text, descendants or actions.
private let roleNames = [kAXRoleAttribute, kAXSubroleAttribute]
private let roleAttributes = roleNames as CFArray

private enum RolePrivacy { case ordinary, secure, unknown }

private func rolePrivacy(_ values: [CFTypeRef]) -> RolePrivacy {
    guard values.count >= 2, let role = values[0] as? String, !role.isEmpty else { return .unknown }
    if role == kAXSecureTextFieldSubrole { return .secure }
    if let subrole = values[1] as? String { return subrole == kAXSecureTextFieldSubrole ? .secure : .ordinary }
    return absentAXAttribute(values[1]) ? .ordinary : .unknown
}

// Transient failures are not evidence that an attribute is absent.
func absentAXAttribute(_ value: CFTypeRef) -> Bool {
    if CFGetTypeID(value) == CFNullGetTypeID() { return true }
    var error = AXError.failure
    guard CFGetTypeID(value) == AXValueGetTypeID(),
          AXValueGetValue(unsafeBitCast(value, to: AXValue.self), .axError, &error) else { return false }
    return error == .attributeUnsupported || error == .noValue
}

private func readAttributes(_ element: AXUIElement, _ names: CFArray) throws -> [CFTypeRef] {
    var result: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(element, names, [], &result) == .success,
          let values = result as? [CFTypeRef], values.count == CFArrayGetCount(names) else {
        throw failure("WINDOW_CHANGED", "AX node disappeared during observation.")
    }
    return values
}

func secure(_ element: AXUIElement) -> Bool {
    guard let pair = try? readAttributes(element, roleAttributes) else { return true }
    return rolePrivacy(pair) != .ordinary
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

private let coreNames = roleNames + [kAXIdentifierAttribute, "AXDOMIdentifier",
    kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXEnabledAttribute, kAXWindowAttribute,
    kAXPositionAttribute, kAXSizeAttribute, kAXSelectedTextRangeAttribute, kAXChildrenAttribute,
    kAXURLAttribute, kAXRoleDescriptionAttribute, kAXHelpAttribute, kAXPlaceholderValueAttribute,
    kAXSelectedAttribute, kAXExpandedAttribute, kAXDisclosingAttribute, "AXChecked", kAXElementBusyAttribute, "AXBusy"]
private let attributeIndex = Dictionary(uniqueKeysWithValues: coreNames.enumerated().map { ($1, $0) })
private let coreAttributes = coreNames as CFArray

struct NodeAttributes {
    private let values: [CFTypeRef]
    init(_ element: AXUIElement, deadline: TimeInterval? = nil) throws {
        try self.init(read: { names in
            if let deadline, ProcessInfo.processInfo.systemUptime >= deadline {
                throw failure("WINDOW_CHANGED", "AX observation budget exhausted.")
            }
            return try readAttributes(element, names)
        })
    }
    init(read: (CFArray) throws -> [CFTypeRef]) rethrows {
        let pair = try read(roleAttributes)
        if rolePrivacy(pair) != .ordinary {
            values = pair + Array(repeating: NSNull(), count: coreNames.count - pair.count)
        } else {
            // Recheck role/subrole in the same sample as the content in case
            // the provider replaced this element during the preflight.
            let sample = try read(coreAttributes)
            values = rolePrivacy(sample) != .ordinary ? Array(sample.prefix(2)) + Array(repeating: NSNull(), count: coreNames.count - 2) : sample
        }
    }
    // Ancestry checks need privacy metadata, never ancestor values,
    // titles or children. Check roles first, then again in the same sample.
    init(textAncestor element: AXUIElement) throws {
        guard rolePrivacy(try readAttributes(element, roleAttributes)) == .ordinary else { throw failure("WINDOW_CHANGED", "Unverified text ancestor.") }
        let names = roleNames + [kAXEnabledAttribute, kAXURLAttribute]
        let sample = try readAttributes(element, names as CFArray)
        let map = Dictionary(uniqueKeysWithValues: zip(names, sample))
        values = coreNames.map { map[$0] ?? NSNull() }
    }
    init(fixture: [String: CFTypeRef]) {
        values = coreNames.map { fixture[$0] ?? NSNull() }
    }
    subscript(_ name: String) -> CFTypeRef { values[attributeIndex[name]!] }
    func text(_ name: String) -> String {
        let value = self[name]
        guard CFGetTypeID(value) == CFStringGetTypeID() || CFGetTypeID(value) == CFNumberGetTypeID() else { return "" }
        return String(describing: value)
    }
    // A missing enabled attribute is normal for static text. An AX error
    // or malformed state must not grant a continuation for a disabled node.
    var textReadEnabled: Bool {
        let enabled = self[kAXEnabledAttribute]
        return absentAXAttribute(enabled) || (enabled as? Bool) == true
    }
    var privacyUnknown: Bool { rolePrivacy(values) == .unknown }
    var secure: Bool { rolePrivacy(values) != .ordinary }
    var hasLongText: Bool {
        [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute].contains {
            (self[$0] as? NSString)?.length ?? 0 > ($0 == kAXValueAttribute ? 200 : 100)
        }
    }
    // Only a boolean crosses the wire. A sanitized or absent display hint
    // is not proof that a wrapper or caption has no semantic identity.
    func preserveAXBoundary(actionsKnown: Bool) -> Bool {
        guard !secure else { return false }
        let role = text(kAXRoleAttribute)
        let candidate = role == "AXGroup" || role == "AXStaticText" || role == "AXImage"
        guard candidate || ["AXButton", "AXLink", "AXHeading", "AXRadioButton", "AXCheckBox", "AXPopUpButton"].contains(role) else { return false }
        if !actionsKnown { return true }
        // Check raw UTF-16 lengths, not the projected prefix: a grapheme
        // crossing the cap may leave fewer than 100 units on the wire.
        for name in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute] {
            let raw = self[name]
            if let string = raw as? NSString {
                if string.length > (name == kAXValueAttribute ? 200 : 100) { return true }
            } else if CFGetTypeID(raw) != CFNumberGetTypeID() && !absentAXAttribute(raw) { return true }
        }
        guard candidate else { return false }
        for name in [kAXEnabledAttribute, kAXSelectedAttribute, kAXElementBusyAttribute, "AXBusy"] {
            let raw = self[name]
            if !(raw is NSNumber) && !absentAXAttribute(raw) { return true }
        }
        for name in [kAXSubroleAttribute, kAXIdentifierAttribute, "AXDOMIdentifier", kAXHelpAttribute,
                     kAXPlaceholderValueAttribute, kAXURLAttribute, kAXSelectedTextRangeAttribute,
                     kAXExpandedAttribute, kAXDisclosingAttribute, "AXChecked"] {
            let raw = self[name]
            if !absentAXAttribute(raw) && (raw as? String) != "" { return true }
        }
        let description = self[kAXRoleDescriptionAttribute]
        if absentAXAttribute(description) { return false }
        guard let kind = description as? String else { return true }
        return !kind.isEmpty && kind != NSAccessibility.Role(rawValue: role).description(with: nil)
    }
    var structuralKey: [String] {
        if secure { return roleNames.map(text) }
        let key = [kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, "AXDOMIdentifier"].map(text)
        return key[0] == "AXButton" && key[2].isEmpty && key[3].isEmpty ? key + [text(kAXTitleAttribute)] : key
    }
    var staticFingerprint: [String] {
        guard !secure else { return structuralKey }
        var fields = structuralKey + [kAXTitleAttribute, kAXDescriptionAttribute].map(text)
        // A nameless control's purpose may exist only in these attributes.
        // Compare the stable sources, not the current projection (a placeholder
        // disappears on input, even while the underlying hint stays unchanged).
        fields += [kAXRoleDescriptionAttribute, kAXHelpAttribute, kAXPlaceholderValueAttribute].map { name in
            (self[name] as? String).map { String($0.hashValue) } ?? ""
        }
        // A target can also change the disclosure decision for an ordinary
        // text field. Compare it locally for all roles; never publish it.
        if let targetFingerprint { fields.append(targetFingerprint) }
        return fields
    }
    var contentFingerprint: [String] {
        guard !secure else { return staticFingerprint }
        // AXValue can be CFBoolean, which intentionally has no text() output
        // but contributes to the checked state of native switches.
        let states = [kAXValueAttribute, kAXSelectedAttribute, kAXExpandedAttribute, kAXDisclosingAttribute, "AXChecked", kAXElementBusyAttribute, "AXBusy"]
        return staticFingerprint + [text(kAXValueAttribute)] + states.map { (self[$0] as? NSNumber)?.stringValue ?? "" }
    }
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
    var visited = 0
    while visited < limit, let (element, depth) = stack.popLast() {
        visited += 1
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
                  !hasSecureAncestor(priorElements[index]),
                  priorFingerprints[index] == (try? NodeAttributes(priorElements[index]).contentFingerprint) else { throw failure("STALE_SNAPSHOT", "Subtree reference expired.") }
            if let sheet = priorSheets[index] {
                guard let selected, isAttached(sheet, to: selected), isAttached(priorElements[index], to: sheet) else {
                    throw failure("WINDOW_CHANGED", "Panel detached before subtree observation.")
                }
            }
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
        var textParents: [AXUIElement: TextAncestors] = [:]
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
            // Unknown privacy suppresses the entire branch, not just a
            // field. A partial sample must never establish absence.
            guard let attrs = try? NodeAttributes(element, deadline: start + 3), !attrs.privacyUnknown,
                  ProcessInfo.processInfo.systemUptime - start < 3 else { truncated = true; return }
            let rawOwner = attrs[kAXWindowAttribute]
            let owner = CFGetTypeID(rawOwner) == AXUIElementGetTypeID() ? unsafeBitCast(rawOwner, to: AXUIElement.self) : nil
            let role = boundedText(attrs.text(kAXRoleAttribute), limit: 50)
            if role == "AXWebArea" { hasWebArea = true }
            let attachedSheet = !hosted && role == "AXSheet" && selected != nil ? element : sheet
            if let selected, let owner, attachedSheet == nil, !CFEqual(selected, owner) { return }
            let password = attrs.secure
            // Check the real AX parents (including for rootRef and focused
            // extras), not just the branch we happened to walk. Avoid extra
            // AX traffic for short fields and share parents within this read.
            let ancestors = !hosted && !password && attrs.hasLongText
                ? try? textAncestors(element, root: selected ?? appRoot, pid: pid, cache: &textParents, deadline: start + 3)
                : nil
            let content = attrs.projectContent(ancestors: ancestors)
            var writable: [String] = []
            if !password && !["AXStaticText", "AXGroup"].contains(role) {
                for name in [kAXValueAttribute, kAXFocusedAttribute, kAXSelectedTextRangeAttribute] {
                    guard ProcessInfo.processInfo.systemUptime - start < 3 else { truncated = true; return }
                    var settable: DarwinBoolean = false
                    if AXUIElementIsAttributeSettable(element, name as CFString, &settable) == .success, settable.boolValue { writable.append(name) }
                }
            }
            guard ProcessInfo.processInfo.systemUptime - start < 3 else { truncated = true; return }
            let actions = password ? [] : actionNames(element)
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
            var node: [String: Any] = ["index": index, "identity": identity, "depth": depth, "role": role, "label": content.label,
                "value": content.value,
                "actions": actions ?? [], "settable": writable.contains(kAXValueAttribute), "writableAttributes": writable,
                "enabled": (attrs[kAXEnabledAttribute] as? Bool) ?? true]
            if password { node["secure"] = true }
            if !content.clipped.isEmpty {
                node["clipped"] = content.clipped
                if let ancestors, !content.sources.isEmpty {
                    readableText[index] = (Set(content.sources.keys), ancestors.fingerprints)
                }
            }
            if attrs.preserveAXBoundary(actionsKnown: actions != nil) { node["preserve"] = true }
            if !content.hints.isEmpty { node["hints"] = content.hints }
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
                    nodes[index]["rowCount"] = rows.count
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
