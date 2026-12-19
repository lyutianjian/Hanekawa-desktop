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

enum RolePrivacy { case ordinary, secure, unknown }

func rolePrivacy(_ values: [CFTypeRef]) -> RolePrivacy {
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

// Swift's NSArray -> [AXUIElement] bridge does not check the CF type
// of each object. Never pass an unchecked entry to AX, including row
// geometry probes. Keep validation bounded even for enormous providers.
func observationElements(_ raw: CFTypeRef?, incomplete: inout Bool) -> [AXUIElement]? {
    guard let raw, !absentAXAttribute(raw) else { return nil }
    guard let array = raw as? NSArray else { incomplete = true; return nil }
    // Allow large lists to retain header, visible and trailing rows for
    // sampling. Beyond this bound preserve a traversal-sized prefix only.
    let count = array.count > 16_384 ? 1500 : array.count
    if count < array.count { incomplete = true }
    var elements: [AXUIElement] = []
    elements.reserveCapacity(count)
    for i in 0..<count {
        let object = array[i] as AnyObject
        guard CFGetTypeID(object) == AXUIElementGetTypeID() else { incomplete = true; return nil }
        elements.append(unsafeBitCast(object, to: AXUIElement.self))
    }
    return elements
}

func readAttributes(_ element: AXUIElement, _ names: CFArray) throws -> [CFTypeRef] {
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

// Count handles, including the requested element and the application.
// A window-relative path must reserve the last handle for the application.
// Re-rooting changes displayed depth, never this absolute safety boundary.
enum ObservationPath {
    static let limit = 64
    static let windowLimit = limit - 1
    private static let metadata = (roleNames + [kAXParentAttribute]) as CFArray

    static func checkedLength(_ element: AXUIElement, deadline: TimeInterval = .infinity,
                              read: (AXUIElement, CFArray) throws -> [CFTypeRef] = readAttributes) -> Int? {
        var current = element
        var visited = Set<AXUIElement>()
        for length in 1...limit {
            guard visited.insert(current).inserted, ProcessInfo.processInfo.systemUptime < deadline,
                  let values = try? read(current, metadata), values.count == 3, rolePrivacy(values) == .ordinary else { return nil }
            if absentAXAttribute(values[2]) { return length }
            guard CFGetTypeID(values[2]) == AXUIElementGetTypeID() else { return nil }
            current = unsafeBitCast(values[2], to: AXUIElement.self)
        }
        return nil
    }
}

func hasSecureAncestor(_ element: AXUIElement) -> Bool {
    ObservationPath.checkedLength(element) == nil
}

private let coreNames = roleNames + [kAXIdentifierAttribute, "AXDOMIdentifier",
    kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXEnabledAttribute, kAXWindowAttribute,
    kAXPositionAttribute, kAXSizeAttribute, kAXSelectedTextRangeAttribute, kAXChildrenAttribute,
    kAXURLAttribute, kAXRoleDescriptionAttribute, kAXHelpAttribute, kAXPlaceholderValueAttribute,
    kAXSelectedAttribute, kAXExpandedAttribute, kAXDisclosingAttribute, "AXChecked", kAXElementBusyAttribute, "AXBusy", kAXModalAttribute]
private let attributeIndex = Dictionary(uniqueKeysWithValues: coreNames.enumerated().map { ($1, $0) })
private let coreAttributes = coreNames as CFArray
private let webAttributes = (coreNames + ["AXLoaded"]) as CFArray
// A collapsed outline and a multi-column browser need not expose every
// row as a direct child. Never infer virtualization from those layouts.
private let flatLists: Set<String> = ["AXTable", "AXGrid", "AXList"]
private let listAttributes = (coreNames + [kAXRowCountAttribute, "AXARIARowCount", kAXRowsAttribute, kAXVisibleRowsAttribute]) as CFArray

struct NodeAttributes {
    private var values: [CFTypeRef]
    init(_ element: AXUIElement, deadline: TimeInterval? = nil, probe: ScopeProbe? = nil, from parent: AXUIElement? = nil) throws {
        try self.init(inspectRows: deadline != nil, read: { names in
            if let deadline, ProcessInfo.processInfo.systemUptime >= deadline {
                throw failure("WINDOW_CHANGED", "AX observation budget exhausted.")
            }
            if let probe { return try probe.readNode(element, names: names, from: parent) }
            return try readAttributes(element, names)
        })
    }
    init(inspectRows: Bool = false, read: (CFArray) throws -> [CFTypeRef]) rethrows {
        let pair = try read(roleAttributes)
        if rolePrivacy(pair) != .ordinary {
            values = pair + Array(repeating: NSNull(), count: coreNames.count - pair.count)
        } else {
            // Recheck role/subrole in the same sample as the content in case
            // the provider replaced this element during the preflight.
            let role = pair[0] as? String ?? ""
            let names = inspectRows && flatLists.contains(role) ? listAttributes : coreAttributes
            let sample = try read(role == "AXWebArea" ? webAttributes : names)
            values = rolePrivacy(sample) != .ordinary ? Array(sample.prefix(2)) + Array(repeating: NSNull(), count: coreNames.count - 2) : sample
        }
    }
    // Only WebAreas request this attribute. Unknown/unsupported is NOT false.
    var webLoading: Bool {
        guard !secure, values.count == coreNames.count + 1, text(kAXRoleAttribute) == "AXWebArea",
              let loaded = values.last as? NSNumber else { return false }
        return loaded.doubleValue == 0
    }
    // Use the same sample as AXChildren, before any of our own pruning.
    // No extra provider round trips on the hot path or during polling.
    fileprivate func listSample(incomplete: inout Bool) -> ListSample<AXUIElement>? {
        guard !secure, values.count == CFArrayGetCount(listAttributes), flatLists.contains(text(kAXRoleAttribute)) else { return nil }
        let i = coreNames.count
        return ListSample(count: integer(values[i]), ariaCount: integer(values[i + 1]),
                          rows: observationElements(values[i + 2], incomplete: &incomplete),
                          visible: observationElements(values[i + 3], incomplete: &incomplete))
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
    init(fixture: [String: CFTypeRef]) { self.init(attributes: fixture) }
    init(attributes: [String: CFTypeRef]) {
        values = coreNames.map { attributes[$0] ?? NSNull() }
    }
    subscript(_ name: String) -> CFTypeRef { values[attributeIndex[name]!] }
    // WebKit returns false for disclosure attributes even on plain text.
    // Only discard undeclared defaults in the display copy. Identity and
    // action validation must still compare the original AX sample.
    func presentation(attributeNames: () -> [String]?) -> Self {
        guard !secure else { return self }
        var result = self
        if text(kAXRoleAttribute) == "AXGroup", text(kAXSubroleAttribute) == "AXEmptyGroup" {
            result.values[attributeIndex[kAXSubroleAttribute]!] = NSNull()
        }
        let defaults = [kAXExpandedAttribute, kAXDisclosingAttribute].filter {
            (self[$0] as? NSNumber)?.doubleValue == 0
        }
        if !defaults.isEmpty, let names = attributeNames() {
            for name in defaults where !names.contains(name) {
                result.values[attributeIndex[name]!] = NSNull()
            }
        }
        return result
    }
    // Web content processes can report the English role even when AppKit
    // uses the user's localized description. Keep custom descriptions.
    func isDefaultRoleDescription(_ kind: String) -> Bool {
        let role = text(kAXRoleAttribute)
        if kind == NSAccessibility.Role(rawValue: role).description(with: nil) { return true }
        if role == "AXStaticText" && kind == "text" { return true }
        return kind.replacingOccurrences(of: " ", with: "").lowercased() == role.dropFirst(2).lowercased()
    }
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
    // A transient AX error on a field used by element matching must not
    // turn an unknown value into proof that the requested text is absent.
    var failedTextRead: Bool {
        [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute].contains { name in
            let raw = self[name]
            return CFGetTypeID(raw) == AXValueGetTypeID()
                && AXValueGetType(unsafeBitCast(raw, to: AXValue.self)) == .axError && !absentAXAttribute(raw)
        }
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
    func preserveAXBoundary(actionsKnown: Bool, inWeb: Bool = false) -> Bool {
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
            // WebKit reports the image source as AXURL even for a passive
            // icon. It is not the enclosing link's destination.
            if inWeb, role == "AXImage" {
                if name == kAXURLAttribute, raw is NSURL { continue }
                if name == kAXHelpAttribute, let help = raw as? String,
                   help == text(kAXDescriptionAttribute) || help == text(kAXTitleAttribute) { continue }
            }
            if !absentAXAttribute(raw) && (raw as? String) != "" { return true }
        }
        let description = self[kAXRoleDescriptionAttribute]
        if absentAXAttribute(description) { return false }
        guard let kind = description as? String else { return true }
        return !kind.isEmpty && !isDefaultRoleDescription(kind)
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
        return staticFingerprint + [text(kAXValueAttribute), webLoading ? "loading" : ""] + states.map { (self[$0] as? NSNumber)?.stringValue ?? "" }
    }
    var bounds: CGRect? {
        axRect(position: self[kAXPositionAttribute], size: self[kAXSizeAttribute])
    }
}

func panelService(_ pid: pid_t) -> Bool {
    NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.appkit.xpc.openAndSavePanelService"
}

func isAttached(_ element: AXUIElement, to ancestor: AXUIElement) -> Bool {
    var current = element
    for _ in 0..<ObservationPath.limit {
        if CFEqual(current, ancestor) { return true }
        guard let parent = attribute(current, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
        current = unsafeBitCast(parent, to: AXUIElement.self)
    }
    return false
}

// Request Chromium accessibility once per approved helper, never because
// a WebArea happens to have few (or no) children. Other windows cannot
// inherit a pending wake; seeing real web content retires the hint.
struct WebAccessibilityWake {
    private(set) var attempted = false
    private var pendingWindow: (id: String, until: TimeInterval)?
    private var warm = false

    mutating func markWarm() {
        warm = true
        pendingWindow = nil
    }

    mutating func pending(window: String, smallShell: Bool, now: TimeInterval,
                          supported: () -> Bool, request: () -> Bool) -> Bool {
        guard !warm, smallShell else { return false }
        if !attempted && supported() {
            attempted = true
            if request() { pendingWindow = (window, now + 1.5) }
        }
        return pendingWindow.map { $0.id == window && now < $0.until } ?? false
    }
}

private func supportsChromiumAccessibility(_ app: AXUIElement) -> Bool {
    var names: CFArray?
    return AXUIElementCopyAttributeNames(app, &names) == .success &&
        (names as? [String])?.contains("AXManualAccessibility") == true &&
        (attribute(app, "AXManualAccessibility") as? Bool) != true
}

// A native progress bar alone says nothing about web content. Never send
// the document address, window title or bundle-based guesses as evidence.
private struct WebEvidence {
    private(set) var hasWebArea = false
    private var hasWebView = false
    private var loading = false

    mutating func include(_ node: NodeAttributes, role: String, busy: Bool) {
        if role == "AXWebArea" { hasWebArea = true }
        if hasWebArea || node.secure { return }
        if role == "AXWebView" || node.text(kAXSubroleAttribute) == "AXWebView" { hasWebView = true }
        if role == "AXWindow" && busy { loading = true }
        guard role == "AXBusyIndicator" || role == "AXProgressIndicator",
              (node[kAXEnabledAttribute] as? Bool) != false,
              let value = node[kAXValueAttribute] as? NSNumber else { return }
        let active = role == "AXBusyIndicator" ? value.doubleValue == 1 : (0..<1).contains(value.doubleValue)
        if active { loading = true }
    }

    func shell(document: () -> CFTypeRef?) -> Bool {
        guard !hasWebArea else { return false }
        if hasWebView { return true }
        guard loading, let value = document(),
              let address = (value as? String) ?? (value as? NSURL)?.absoluteString else { return false }
        let prefix = String(decoding: address.utf8.prefix(8), as: UTF8.self).lowercased()
        return prefix.hasPrefix("http://") || prefix == "https://"
    }
}

func testWebAccessibility() {
    var state = WebAccessibilityWake(), requests = 0
    func sample(_ window: String, supported: Bool = true, web: Bool = false, shell: Bool = true, now: TimeInterval = 0) -> Bool {
        if web { state.markWarm() }
        return state.pending(window: window, smallShell: shell, now: now, supported: { supported },
                      request: { requests += 1; return true })
    }
    // Synthetic native, auto-enabled/warm Electron and explicit cold wake.
    precondition(!sample("native", supported: false) && !sample("w1", web: true))
    precondition(!sample("w2-dialog") && requests == 0)
    state = WebAccessibilityWake()
    precondition(!sample("large", shell: false) && sample("cold") && sample("cold"))
    precondition(!sample("dialog") && !sample("cold", now: 2) && !sample("cold", web: true) && !sample("cold") && requests == 1)
    func window(_ value: Double) -> WebEvidence {
        var evidence = WebEvidence()
        let progress = NodeAttributes(fixture: [kAXRoleAttribute: "AXProgressIndicator" as CFString, kAXValueAttribute: NSNumber(value: value)])
        evidence.include(progress, role: "AXProgressIndicator", busy: false)
        return evidence
    }
    precondition(window(0.3).shell { "https://example.org" as CFString })
    precondition(!window(0.3).shell { "file:///tmp" as CFString })
    precondition(!window(1).shell { preconditionFailure("Read a document without a loading indicator.") })
    for flag: CFTypeRef in [NSNumber(value: false), NSNumber(value: true), NSNull(), "false" as CFString] {
        let web = NodeAttributes(read: { names in
            (names as! [String]).map { name -> CFTypeRef in
                if name == kAXRoleAttribute { return "AXWebArea" as CFString }
                return name == "AXLoaded" ? flag : NSNull()
            }
        })
        let loading = (flag as? NSNumber)?.doubleValue == 0
        precondition(web.webLoading == loading && ((web.observationContent.hints["busy"] as? Bool) == true) == loading)
        var evidence = window(0.3)
        evidence.include(web, role: "AXWebArea", busy: loading)
        precondition(!evidence.shell { preconditionFailure("A live WebArea is not a shell.") })
    }
}

enum ObservationLimit: String, CaseIterable {
    case node = "node_limit", depth = "depth_limit", time = "time_limit"
    case unknown = "native_unknown", unsafeRead = "unsafe_read"
    case rows = "row_limit", virtualized
    case payload = "payload_limit"
}

// Local to a single walk. No per-app history, hidden follow-up request or
// change to the scope resolver. The host opts in only for fresh AX reads
// with room in its own deadline, never for polling or combined images.
private struct CollectionBudget {
    let deadline: TimeInterval
    private let expandUntil: TimeInterval
    private let ceiling: Int
    private var nodeLimit = 1500
    private var depthLimit = 36
    private var reservedBytes = 0
    private var busy = false
    var expanded: Bool { nodeLimit > 1500 || depthLimit > 36 }

    init(adaptive: Bool, targeted: Bool, start: TimeInterval, deadline: TimeInterval) {
        self.deadline = deadline
        // Leave 40% of the same budget for at most 40% more nodes,
        // variable provider latency and scope validation.
        expandUntil = adaptive ? start + (deadline - start) * 0.6 : -.infinity
        ceiling = targeted ? 2100 : 1800
    }

    mutating func record(label: String, value: String, actions: [String], busy: Bool) {
        // Reserve keys, numbers, geometry, bounded hints, role, clipping
        // markers, etc. Charge variable strings at worst-case JSON escaping
        // without serializing twice. Leave room under 24 MiB for the last
        // node (<21 KiB), windows, envelope and adjacent pipe reads.
        let units = actions.reduce(label.utf16.count + value.utf16.count) { $0 + $1.utf16.count }
        reservedBytes += 4096 + units * 6
        self.busy = self.busy || busy
    }

    // Called only on a genuinely new edge: an exact final leaf (including
    // a duplicate root or an AX cycle after it) is not truncation evidence.
    mutating func stop(depth: Int, count: Int, length: Int, now: TimeInterval, clean: Bool) -> ObservationLimit? {
        if now >= deadline { return .time }
        if length > ObservationPath.limit { return .unsafeRead }
        if reservedBytes >= 21 * 1024 * 1024 { return .payload }
        if count >= nodeLimit || depth > depthLimit {
            if clean && !busy && now < expandUntil {
                if count >= nodeLimit { nodeLimit = ceiling }
                if depth > depthLimit { depthLimit = 48 }
            }
            if count >= nodeLimit { return .node }
            if depth > depthLimit { return .depth }
        }
        return nil
    }
}

private enum ListCoverage: Equatable { case complete, unknown, virtualized(Int) }

private struct ListSample<T: Hashable> {
    let count: Int?
    let ariaCount: Int?
    let rows: [T]?
    let visible: [T]?

    // Compare identities against the emitted descendants, not the number of
    // children: headers can mask a missing row and groups can wrap real rows.
    // Never iterate more provider rows than the bounded AX traversal saw.
    func coverage(children: [T], observed: ArraySlice<T>, directRows: Int, busy: Bool) -> ListCoverage {
        if rows != nil || visible != nil {
            let seen = Set(observed)
            for supplied in [rows, visible].compactMap({ $0 }) {
                guard supplied.count <= seen.count, supplied.allSatisfy(seen.contains),
                      Set(supplied).count == supplied.count else { return .unknown }
            }
        }
        // Without AXRows, only identifiable row children can corroborate
        // a declared total. An ambiguous nested layout stays partial.
        let exposed = rows?.count ?? directRows
        guard let total = [count, ariaCount].compactMap({ $0 }).max(), total > exposed else { return .complete }
        // Some web providers report materialized AXRowCount and a larger
        // logical ARIA total. Require a nonempty, flat, all-visible subset.
        guard !busy, !children.isEmpty, children.count <= 80, directRows == children.count,
              total <= 9_007_199_254_740_991, ariaCount == nil || ariaCount == total,
              count == nil || count == children.count || count == total,
              let rows, let visible, children == rows, rows == visible else { return .unknown }
        return .virtualized(total)
    }
}

private func testCollectionBudget() {
    // Synthetic pressures in provider order, with a deterministic clock.
    // Exercise the production policy without contacting an AX application.
    func sample(_ requested: Int, depth: (Int) -> Int = { _ in 1 }, adaptive: Bool = true,
                targeted: Bool = false, seconds: Double = 0.0005, partialAt: Int? = nil,
                busyAt: Int? = nil, heavy: Bool = false) -> (Int, ObservationLimit?, Bool) {
        var budget = CollectionBudget(adaptive: adaptive, targeted: targeted, start: 0, deadline: 3)
        let names = heavy ? Array(repeating: String(repeating: "x", count: 50), count: 32) : []
        for i in 0..<requested {
            let level = i == 0 ? 0 : depth(i)
            if let reason = budget.stop(depth: level, count: i, length: 2 + level, now: Double(i) * seconds,
                                        clean: i < (partialAt ?? Int.max)) {
                return (i, reason, budget.expanded)
            }
            budget.record(label: "row", value: "", actions: names, busy: i == busyAt)
        }
        return (requested, nil, budget.expanded)
    }
    // No extra work on a dialog, a final leaf at a boundary, or a poll.
    precondition(sample(12) == (12, nil, false))
    precondition(sample(1500) == (1500, nil, false))
    precondition(sample(1501, adaptive: false) == (1500, .node, false))
    precondition(sample(37, depth: { $0 }) == (37, nil, false))
    precondition(sample(38, depth: { $0 }, adaptive: false) == (37, .depth, false))
    // Wide editor, explicit Finder subtree and deep nested controls.
    precondition(sample(1800) == (1800, nil, true))
    precondition(sample(1801) == (1800, .node, true))
    precondition(sample(2100, targeted: true) == (2100, nil, true))
    precondition(sample(2101, targeted: true) == (2100, .node, true))
    precondition(sample(49, depth: { $0 }) == (49, nil, true))
    precondition(sample(50, depth: { $0 }) == (49, .depth, true))
    precondition(sample(1600, depth: { min(40, $0) }, partialAt: 50) == (1500, .node, true))
    precondition(sample(1600, partialAt: 1499) == (1500, .node, false))
    precondition(sample(1600, busyAt: 45) == (1500, .node, false))
    precondition(sample(1600, seconds: 0.0015) == (1500, .node, false))
    precondition(sample(1600, seconds: 0.002) == (1500, .time, false))
    precondition(sample(1800, heavy: true) == (1606, .payload, true))
    // A deep rootRef resets only the displayed depth. Another re-root
    // cannot authorize the 65th handle at local depth one.
    for rootLength in [48, 63, 64] {
        var nested = CollectionBudget(adaptive: true, targeted: true, start: 0, deadline: 3)
        for depth in 0...(65 - rootLength) {
            let reason = nested.stop(depth: depth, count: depth, length: rootLength + depth, now: 0.1, clean: true)
            precondition(reason == (rootLength + depth <= 64 ? nil : .unsafeRead))
        }
    }
    var delayed = CollectionBudget(adaptive: true, targeted: true, start: 5, deadline: 6.5)
    precondition(delayed.stop(depth: 1, count: 1500, length: 3, now: 5.5, clean: true) == nil)
    precondition(delayed.stop(depth: 1, count: 1501, length: 3, now: 6.5, clean: true) == .time)
}

// A WebArea can be moved under a sheet without changing its own AX
// subtree or URL. Do not inspect outside a requested scope to prove this:
// only an actual window-root walk can rule out surrounding modal changes.
private func canGuardLocalAction(scope: String, subtree: Bool) -> Bool {
    scope == "window" && !subtree
}

func testObservationLimits() {
    var origin = CGPoint(x: -120, y: 50), size = CGSize(width: 360, height: 180)
    let position = AXValueCreate(.cgPoint, &origin)!, dimensions = AXValueCreate(.cgSize, &size)!
    precondition(axRect(position: position, size: dimensions) == CGRect(origin: origin, size: size))
    precondition(axRect(position: dimensions, size: position) == nil)
    size.width = .infinity
    precondition(axRect(position: position, size: AXValueCreate(.cgSize, &size)!) == nil)

    testCollectionBudget()
    precondition(canGuardLocalAction(scope: "window", subtree: false))
    precondition(!canGuardLocalAction(scope: "window", subtree: true))
    for scope in ["web", "focused", "selection", "application"] {
        precondition(!canGuardLocalAction(scope: scope, subtree: false))
    }
    func sample(_ count: Int?, aria: Int? = nil, children: [Int] = [1, 2], rows: [Int]? = [1, 2],
                visible: [Int]? = [1, 2], observed: [Int]? = nil, directRows: Int = 2, busy: Bool = false) -> ListCoverage {
        ListSample(count: count, ariaCount: aria, rows: rows, visible: visible)
            .coverage(children: children, observed: (observed ?? children)[...], directRows: directRows, busy: busy)
    }
    precondition(sample(200) == .virtualized(200) && sample(2, aria: 200) == .virtualized(200))
    precondition(sample(nil) == .complete && sample(2, visible: [1]) == .complete)
    precondition(sample(200, children: [], rows: [], visible: []) == .unknown)
    precondition(sample(200, rows: nil) == .unknown && sample(200, visible: [1]) == .unknown)
    precondition(sample(200, aria: 300) == .unknown && sample(200, busy: true) == .unknown)
    precondition(sample(200, aria: 1) == .unknown && sample(3, children: [1, 2, 3]) == .unknown)
    precondition(sample(200, children: [1, 1], rows: [1, 1], visible: [1, 1]) == .unknown)
    // Header 9 does not stand in for row 3. Missing totals are not proof
    // of completeness; actual nested rows, on the other hand, count.
    precondition(sample(3, children: [1, 2, 9], rows: [1, 2, 3]) == .unknown)
    precondition(sample(nil, children: [1, 2, 9], rows: [1, 2, 3]) == .unknown)
    precondition(sample(3, children: [1, 2, 9], rows: nil) == .unknown)
    precondition(sample(nil, children: [], visible: nil, directRows: 0) == .unknown)
    precondition(sample(nil, rows: nil, visible: [3]) == .unknown)
    precondition(sample(2, children: [1, 2, 9]) == .complete)
    precondition(sample(2, children: [9], observed: [9, 1, 2], directRows: 0) == .complete)
    precondition(sample(2, children: [9], observed: [9, 1], directRows: 0) == .unknown)
    precondition(sample(5, children: [9], observed: [9, 1, 2], directRows: 0) == .unknown)
    precondition(sample(2, observed: [1], directRows: 1) == .unknown)
    for role in ["AXTable", "AXGrid", "AXList", "AXOutline", "AXTextArea", "AXWebArea"] {
        let attrs = NodeAttributes(inspectRows: true, read: { names in
            (names as! [String]).map { name -> CFTypeRef in
                if name == kAXRoleAttribute { return role as CFString }
                if name == kAXRowCountAttribute { return NSNumber(value: 2) }
                if name == "AXARIARowCount" { return NSNumber(value: 100) }
                return NSNull()
            }
        })
        var incomplete = false
        let list = attrs.listSample(incomplete: &incomplete)
        if flatLists.contains(role) { precondition(list?.count == 2 && list?.ariaCount == 100) }
        else { precondition(list == nil) }
        precondition(!incomplete && !attrs.webLoading)
    }
    // Create an inert handle for this helper; never query it or the GUI.
    let handle = AXUIElementCreateApplication(getpid())
    var incomplete = false
    precondition(observationElements([handle] as NSArray, incomplete: &incomplete) == [handle] && !incomplete)
    for invalid: AnyObject in [NSNull(), NSNumber(value: 1)] {
        incomplete = false
        let mixed = NSArray(objects: handle, invalid)
        precondition(observationElements(mixed, incomplete: &incomplete) == nil && incomplete)
    }
    incomplete = false
    let oversized = Array(repeating: handle, count: 16_385) as NSArray
    precondition(observationElements(oversized, incomplete: &incomplete)?.count == 1500 && incomplete)
    for status in [AXError.attributeUnsupported, .noValue, .cannotComplete] {
        var error = status
        let sentinel = AXValueCreate(.axError, &error)!
        for name in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute] {
            let attrs = NodeAttributes(fixture: [kAXRoleAttribute: "AXTextArea" as CFString, name: sentinel])
            precondition(attrs.failedTextRead == (status == .cannotComplete))
        }
    }
}

@MainActor extension AppSession {
    func observe(_ input: [String: Any], screenshotMs: Double? = nil) async throws -> [String: Any] {
        let resample = integer(input["resampleMs"])
        if input["resampleMs"] != nil {
            guard let resample, (1...1500).contains(resample), input["rootIndex"] == nil,
                  ["window", "web"].contains(input["scope"] as? String ?? "") else { throw failure("INVALID_INPUT", "Invalid AX resample budget.") }
        }
        let adaptive = input["adaptive"] != nil
        if adaptive {
            guard let flag = input["adaptive"] as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID(), flag.boolValue
            else { throw failure("INVALID_INPUT", "Invalid AX budget option.") }
        }
        let start = ProcessInfo.processInfo.systemUptime
        let resampleDeadline = resample.map { start + Double($0) / 1000 }
        let priorSheets = panelSheets, priorLengths = ancestryLengths
        let priorElements = elements; let priorFingerprints = fingerprints
        let priorRoots = scopedRoots, priorPaths = scopedPaths
        let priorWindow = observedWindow; let priorScope = observedScope
        let rootIndex = integer(input["rootIndex"])
        let oldRevision = integer(input["revision"])
        invalidate()
        try requireAX()
        let pid = try app().processIdentifier
        let appRoot = AXUIElementCreateApplication(pid)
        let scope = input["scope"] as? String ?? "window"
        let narrow = NarrowScope(rawValue: scope)
        guard input["scope"] == nil || input["scope"] is String,
              narrow != nil || ["window", "application"].contains(scope),
              input["rootIndex"] == nil || rootIndex != nil else {
            throw failure("INVALID_INPUT", "Unknown observation scope or invalid subtree.")
        }
        var selected: AXUIElement?
        var bounds: CGRect?
        var root = appRoot
        let id = input["windowId"] as? String
        let initialWindowsStart = ProcessInfo.processInfo.systemUptime
        if scope != "application" {
            guard let id else { throw failure("INVALID_INPUT", "windowId is required.") }
            let window = try self.window(id)
            guard let frame = rect(window) else { throw failure("WINDOW_CHANGED", "Window bounds unavailable.") }
            selected = window; bounds = frame; root = window
        } else {
            guard id == nil else { throw failure("INVALID_INPUT", "Application scope does not select a window.") }
            _ = try listWindows()
        }
        let initialWindowsMs = (ProcessInfo.processInfo.systemUptime - initialWindowsStart) * 1000
        let end = resampleDeadline ?? (ProcessInfo.processInfo.systemUptime + 3)
        let probe = narrow == nil ? nil : selected.map { ScopeProbe.live(pid: pid, window: $0, deadline: end) }
        // Leave a small part of this same budget for final scope validation.
        let deadline = probe == nil ? end : end - 0.1
        var budget = CollectionBudget(adaptive: adaptive, targeted: narrow != nil || rootIndex != nil,
                                      start: start, deadline: deadline)
        var rootLength = selected == nil ? 1 : 2
        if let index = rootIndex {
            if let probe {
                guard let priorRoots, priorRoots.scope == narrow, priorElements.indices.contains(index),
                      let path = priorPaths[priorElements[index]],
                      probe.contains(priorElements[index], in: priorRoots, expected: path)
                else { throw failure("STALE_SNAPSHOT", "Subtree left the requested AX scope.") }
            }
            guard oldRevision == revision, priorScope == scope, priorElements.indices.contains(index),
                  (scope == "application" || (priorWindow != nil && selected != nil && CFEqual(priorWindow!, selected!))),
                  priorLengths.indices.contains(index),
                  let liveLength = ObservationPath.checkedLength(priorElements[index], deadline: deadline),
                  priorFingerprints[index] == (try? NodeAttributes(priorElements[index], probe: probe,
                      from: priorPaths[priorElements[index]]?.dropFirst().first).contentFingerprint) else { throw failure("STALE_SNAPSHOT", "Subtree reference expired.") }
            if let sheet = priorSheets[index] {
                guard let selected, isAttached(sheet, to: selected), isAttached(priorElements[index], to: sheet) else {
                    throw failure("WINDOW_CHANGED", "Panel detached before subtree observation.")
                }
            }
            root = priorElements[index]
            rootLength = max(liveLength, priorLengths[index])
        }
        if let narrow, let probe {
            scopedRoots = rootIndex == nil ? probe.resolve(narrow) : priorRoots
        }
        revision += 1
        observedScope = scope; observedWindow = selected; observedBounds = bounds; observedWindowID = id; observedCGWindowID = nil
        var nodes: [[String: Any]] = []
        var limits = Set<ObservationLimit>()
        if rootIndex == nil, let reason = scopedRoots?.limit { limits.insert(reason) }
        var succeeded = false
        identities.begin(window: selected ?? appRoot, subtree: rootIndex != nil, scope: scope)
        defer {
            identities.finish(complete: succeeded && limits.isEmpty && !nodes.isEmpty && rootIndex == nil)
            if !succeeded { invalidate() }
        }
        var seen = Set<AXUIElement>()
        var foreignOwners: [pid_t: Bool] = [:]
        var web = WebEvidence()
        let probeIndex = integer(input["probeIndex"])
        let retainClickPath = input["retainClickPath"] as? Bool == true
        var targetState: TargetState?
        var localGuard = canGuardLocalAction(scope: scope, subtree: rootIndex != nil)
        var textParents = TextAncestorCache()
        var expired: Bool { ProcessInfo.processInfo.systemUptime >= deadline }
        func visit(_ element: AXUIElement, _ depth: Int, _ parent: String?, length: Int, sheet: AXUIElement?, from: AXUIElement? = nil, inWeb: Bool = false) -> Bool {
            guard !seen.contains(element) else { return true }
            if let reason = budget.stop(depth: depth, count: elements.count, length: length,
                                        now: ProcessInfo.processInfo.systemUptime, clean: limits.isEmpty) {
                limits.insert(reason)
                return false
            }
            seen.insert(element)
            walk(element, depth, parent, length: length, sheet: sheet, from: from, inWeb: inWeb)
            return true
        }
        func walk(_ element: AXUIElement, _ depth: Int, _ parent: String?, length: Int, sheet: AXUIElement?, from: AXUIElement?, inWeb: Bool) {
            var ownerPID: pid_t = 0
            guard AXUIElementGetPid(element, &ownerPID) == .success else { limits.insert(.unknown); return }
            var path: [AXUIElement]?
            if let probe {
                // A same-process child can belong to another window. Check
                // the actual AX parent edge before reading any content.
                if let from {
                    guard let parentPath = scopedPaths[from], parentPath.count < ObservationPath.windowLimit,
                          let role = probe.childRole(element, of: from),
                          narrow != .selection || !["AXRow", "AXListItem"].contains(role)
                    else { limits.insert(expired ? .time : .unsafeRead); return }
                    path = [element] + parentPath
                } else {
                    guard let roots = scopedRoots, let expected = rootIndex == nil ? roots.paths[element] : priorPaths[element],
                          probe.contains(element, in: roots, expected: expected, revalidate: false)
                    else { limits.insert(expired ? .time : .unsafeRead); return }
                    path = expected
                }
            }
            let hosted = ownerPID != pid
            if hosted {
                guard selected != nil, sheet != nil else { return }
                if foreignOwners[ownerPID] == nil { foreignOwners[ownerPID] = panelService(ownerPID) }
                guard foreignOwners[ownerPID] == true else { return }
            }
            AXUIElementSetMessagingTimeout(element, 0.25)
            // Unknown privacy suppresses the entire branch, not just a
            // field. A partial sample must never establish absence.
            guard let attrs = try? NodeAttributes(element, deadline: deadline, probe: probe, from: path?.dropFirst().first) else {
                limits.insert(expired ? .time : .unknown)
                return
            }
            guard !attrs.privacyUnknown else { limits.insert(.unsafeRead); return }
            guard !expired else { limits.insert(.time); return }
            let rawOwner = attrs[kAXWindowAttribute]
            let owner = CFGetTypeID(rawOwner) == AXUIElementGetTypeID() ? unsafeBitCast(rawOwner, to: AXUIElement.self) : nil
            let role = boundedText(attrs.text(kAXRoleAttribute), limit: 50)
            if let narrow {
                guard !attrs.secure, owner == nil || owner == selected,
                      !["AXWindow", "AXApplication", "AXMenuBar", "AXSystemWide"].contains(role),
                      depth != 0 || rootIndex != nil || narrow != .web || role == "AXWebArea",
                      depth != 0 || rootIndex != nil || narrow != .selection || ["AXRow", "AXListItem"].contains(role)
                else { limits.insert(.unsafeRead); return }
            }
            let attachedSheet = narrow == nil && !hosted && role == "AXSheet" && selected != nil ? element : sheet
            if let selected, let owner, attachedSheet == nil, !CFEqual(selected, owner) { return }
            let password = attrs.secure
            // Check the real AX parents (including for rootRef and focused
            // extras), not just the branch we happened to walk. Avoid extra
            // AX traffic for short fields and share parents within this read.
            let ancestors = !hosted && !password && attrs.hasLongText
                ? try? textAncestors(element, root: selected ?? appRoot, window: selected != nil, pid: pid, cache: &textParents, deadline: deadline)
                : nil
            let display = attrs.presentation {
                var names: CFArray?
                guard !expired, AXUIElementCopyAttributeNames(element, &names) == .success else { return nil }
                return names as? [String]
            }
            let content = display.projectContent(ancestors: ancestors)
            if !hosted && (attachedSheet == nil || role == "AXWebArea") {
                web.include(attrs, role: role, busy: content.hints["busy"] as? Bool == true)
            }
            var writable: [String] = []
            if !password && !["AXStaticText", "AXGroup"].contains(role) {
                for name in [kAXValueAttribute, kAXFocusedAttribute, kAXSelectedTextRangeAttribute] {
                    guard !expired else { limits.insert(.time); return }
                    var settable: DarwinBoolean = false
                    if AXUIElementIsAttributeSettable(element, name as CFString, &settable) == .success, settable.boolValue { writable.append(name) }
                }
            }
            guard !expired else { limits.insert(.time); return }
            let actions = password ? [] : actionNames(element)
            guard !expired else { limits.insert(.time); return }
            let index = elements.count
            elements.append(element)
            ancestryLengths.append(length)
            if let path { scopedPaths[element] = path }
            staticFingerprints.append(attrs.staticFingerprint)
            fingerprints.append(attrs.contentFingerprint)
            panelSheets.append(attachedSheet)
            elementWindows.append(owner)
            elementBounds.append(owner.flatMap { current in
                if let selected, CFEqual(selected, current) { return bounds }
                return rect(current)
            })
            let observationKey = attrs.observationKey
            if !observationKey.allowsLocal || hosted { localGuard = false }
            let identity = identities.identify(element, structuralKey: observationKey.key, parent: parent)
            var node: [String: Any] = ["index": index, "identity": identity, "depth": depth, "role": role, "label": content.label,
                "value": content.value,
                "actions": actions ?? [], "settable": writable.contains(kAXValueAttribute), "writableAttributes": writable,
                "enabled": (attrs[kAXEnabledAttribute] as? Bool) ?? true]
            if password { node["secure"] = true }
            if localGuard, attrs.exactControlState(content) {
                node["exactState"] = true
                if probeIndex == index { targetState = TargetState(attrs) }
            }
            if !content.clipped.isEmpty {
                node["clipped"] = content.clipped
                if let ancestors, !content.sources.isEmpty {
                    readableText[index] = (Set(content.sources.keys), ancestors.fingerprints)
                }
            }
            if display.preserveAXBoundary(actionsKnown: actions != nil, inWeb: inWeb) { node["preserve"] = true }
            if !content.hints.isEmpty { node["hints"] = content.hints }
            let value = attrs[kAXSelectedTextRangeAttribute]
            if narrow != .selection, !password, CFGetTypeID(value) == AXValueGetTypeID() {
                var range = CFRange()
                if AXValueGetValue(unsafeBitCast(value, to: AXValue.self), .cfRange, &range), range.location >= 0, range.length >= 0 {
                    node["selectedTextRange"] = ["start": range.location, "length": range.length]
                }
            }
            if let owner, let handle = windows.first(where: { CFEqual($0.1, owner) })?.0 { node["windowId"] = handle }
            if narrow != nil { node["windowId"] = id }
            if hosted { node["hostedBy"] = "open_save_panel" }
            if let b = attrs.bounds { node["bounds"] = jsonRect(b) }
            nodes.append(node)
            let activeIndicator = node["enabled"] as? Bool == true && (
                (role == "AXBusyIndicator" && content.value != "0" && content.value != "false") ||
                (role == "AXProgressIndicator" && (content.value.isEmpty || (Double(content.value) ?? 1) < 1)))
            budget.record(label: content.label, value: content.value, actions: actions ?? [],
                          busy: content.hints["busy"] as? Bool == true || activeIndicator)
            // Secure descendants stay opaque, including within hosted sheets.
            guard !password else { return }
            var incomplete = false
            var children = observationElements(attrs[kAXChildrenAttribute], incomplete: &incomplete) ?? []
            let list = attrs.listSample(incomplete: &incomplete)
            if attrs.failedTextRead || incomplete { limits.insert(.unknown) }
            var extraLengths: [AXUIElement: Int] = [:]
            if CFEqual(element, appRoot) {
                var extras: [AXUIElement] = []
                for name in [kAXFocusedUIElementAttribute, kAXFocusedWindowAttribute, "AXExtrasMenuBar", kAXMenuBarAttribute] {
                    guard !expired else { limits.insert(.time); return }
                    if let extra = attribute(element, name), CFGetTypeID(extra) == AXUIElementGetTypeID() {
                        let child = unsafeBitCast(extra, to: AXUIElement.self)
                        if let absolute = ObservationPath.checkedLength(child, deadline: deadline) {
                            extras.append(child)
                            extraLengths[child] = max(absolute, length + 1)
                        }
                    }
                }
                children = extras + windows.map { $0.1 } + children
            }
            if !incomplete, rootIndex == nil, children.count > 80, ["AXTable", "AXOutline", "AXList", "AXGrid", "AXBrowser"].contains(role) {
                // AXTable also exposes columns/header controls. Limit actual
                // rows and preserve those siblings in the original AX order.
                guard !expired else { limits.insert(.time); return }
                func readRows(_ name: String) -> [AXUIElement]? {
                    observationElements(attribute(element, name), incomplete: &incomplete)
                }
                let rows = (list == nil ? readRows(kAXRowsAttribute) : list?.rows) ?? children
                if incomplete { limits.insert(.unknown) }
                if !incomplete, rows.count > 80 {
                    guard !expired else { limits.insert(.time); return }
                    let selectedRows = readRows(kAXSelectedRowsAttribute) ?? []
                    guard !expired else { limits.insert(.time); return }
                    var visible = (list == nil ? readRows(kAXVisibleRowsAttribute) : list?.visible) ?? []
                    if incomplete { limits.insert(.unknown) }
                    if narrow == nil, visible.isEmpty, let viewport = attrs.bounds {
                        for row in rows {
                            if visible.count == 60 || ProcessInfo.processInfo.systemUptime >= deadline { break }
                            if let frame = rect(row), viewport.intersects(frame) { visible.append(row) }
                        }
                    }
                    let subset = Set(rows.prefix(5) + (selectedRows + visible).prefix(60) + rows.suffix(5))
                    let allRows = Set(rows)
                    let kept = children.filter { !allRows.contains($0) || subset.contains($0) }
                    if kept.count < children.count {
                        children = kept
                        nodes[index]["rowCount"] = rows.count
                        limits.insert(.rows)
                    } else { limits.insert(.unknown) }
                }
            }
            var directRows = 0
            for (offset, child) in children.enumerated() {
                let start = nodes.count
                if !visit(child, depth + 1, identity, length: extraLengths[child] ?? length + 1, sheet: attachedSheet, from: element,
                          inWeb: inWeb || role == "AXWebArea") { break }
                if retainClickPath, localGuard, start < nodes.count { observedEdges[start] = (index, offset) }
                if list != nil, start < nodes.count, nodes[start]["secure"] == nil, nodes[start]["hostedBy"] == nil,
                   let role = nodes[start]["role"] as? String, role == "AXRow" || role == "AXListItem" { directRows += 1 }
            }
            // Deliberate sampling already has a precise reason; it cannot
            // supply evidence about what the provider itself omitted.
            if !incomplete, let list, nodes[index]["rowCount"] == nil {
                switch list.coverage(children: children, observed: elements[(index + 1)...], directRows: directRows,
                                     busy: hosted || content.hints["busy"] as? Bool == true) {
                case .complete: break
                case .unknown: limits.insert(.unknown)
                case .virtualized(let total):
                    nodes[index]["virtualRows"] = ["exposed": directRows, "total": total]
                    limits.insert(.virtualized)
                }
            }
        }
        let traversalStart = ProcessInfo.processInfo.systemUptime
        if expired { limits.insert(.time) }
        else if rootIndex == nil, let roots = scopedRoots {
            for handle in roots.roots {
                guard let path = roots.paths[handle] else { limits.insert(.unsafeRead); continue }
                if !visit(handle, 0, nil, length: path.count + 1, sheet: nil) { break }
            }
        } else { _ = visit(root, 0, nil, length: rootLength, sheet: rootIndex.flatMap { priorSheets[$0] }) }
        let traversalMs = (ProcessInfo.processInfo.systemUptime - traversalStart) * 1000
        if let roots = scopedRoots, roots.issue == nil, nodes.isEmpty, roots.text == nil {
            scopedRoots?.issue = "unavailable"
        }
        // An explicitly unavailable scope or a scalar selection is not a tree.
        if nodes.isEmpty && limits.isEmpty && narrow == nil { limits.insert(.unknown) }
        let truncated = !limits.isEmpty
        var webShell: String?
        if web.hasWebArea { webWake.markWarm() }
        if scope == "window", let selected, let id, rootIndex == nil, !truncated, nodes.first?["role"] as? String == "AXWindow",
           nodes.first?["secure"] == nil {
            AXUIElementSetMessagingTimeout(appRoot, 0.25)
            let waking = webWake.pending(window: id, smallShell: nodes.count <= 24,
                now: ProcessInfo.processInfo.systemUptime,
                supported: { resample == nil && supportsChromiumAccessibility(appRoot) },
                request: { AXUIElementSetAttributeValue(appRoot, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success })
            if waking { webShell = "ax_wake" }
            else if web.shell(document: { attribute(selected, kAXDocumentAttribute) }) {
                webShell = "web_shell"
            }
        }
        // Tier 1 direct postToPid (without synthetic focus) stays limited to
        // complete non-Web native windows; Web/Electron and complex targets use
        // turn-scoped synthetic focus in ComputerBridge.
        directKeyboardEligible = scope == "window" && selected != nil && rootIndex == nil && !truncated && !budget.expanded && !web.hasWebArea && webShell == nil && !webWake.attempted
        let finalWindowsStart = ProcessInfo.processInfo.systemUptime
        let liveWindows = try listWindows()
        let finalWindowsMs = (ProcessInfo.processInfo.systemUptime - finalWindowsStart) * 1000
        if let selected, let initial = bounds, let id {
            guard let live = windows.first(where: { $0.0 == id })?.1, CFEqual(selected, live),
                  let frame = rect(live), sameRect(initial, frame) || stringAttribute(live, kAXRoleAttribute) == kAXTextFieldRole else { throw failure("WINDOW_CHANGED", "Window changed during AX sampling.") }
            // Top-level editors grow with their content; they authorize keyboard
            // input only. Publish their latest bounds without retaining old ones.
            bounds = frame
            observedBounds = frame
        }
        if let roots = scopedRoots, let probe, roots.issue == nil {
            guard probe.stillCurrent(roots),
                  rootIndex == nil || probe.contains(root, in: roots, expected: priorPaths[root], revalidate: false)
            else { throw failure("STALE_SNAPSHOT", "AX scope changed during observation.") }
        }
        _ = try app()
        succeeded = true
        var result: [String: Any] = ["revision": revision, "processId": pid, "scope": scope,
            "sampledAt": Date().timeIntervalSince1970 * 1000, "windows": liveWindows, "nodes": nodes, "truncated": truncated]
        if truncated { result["nativeReasons"] = ObservationLimit.allCases.filter(limits.contains).map(\.rawValue) }
        if let webShell { result["webShell"] = webShell }
        if localGuard, !truncated, webShell == nil, !nodes.isEmpty {
            result["localGuard"] = true
            if let probeIndex, let targetState, let selected, !web.hasWebArea {
                targetProbe = TargetProbe(index: probeIndex, state: targetState, app: appRoot, window: selected,
                                          nodes: nodes, elements: elements)
                if targetProbe != nil { result["probeReady"] = true }
            }
        }
        if let roots = scopedRoots {
            if let issue = roots.issue { result["scopeIssue"] = issue }
            if let text = roots.text { result["selectedText"] = text.json }
            if rootIndex != nil { result["scopeSubtree"] = true }
        }
        if let id, let bounds { result["windowId"] = id; result["bounds"] = jsonRect(bounds) }
        // elapsedMs covers AX sampling only. A combined capture precedes this read.
        var metrics: [String: Any] = [
            "elapsedMs": (ProcessInfo.processInfo.systemUptime - start) * 1000,
            "initialWindowsMs": initialWindowsMs, "finalWindowsMs": finalWindowsMs,
            "traversalMs": traversalMs, "visitedNodes": seen.count,
        ]
        if let screenshotMs { metrics["screenshotMs"] = screenshotMs }
        result["metrics"] = metrics
        return result
    }

    func observeWithScreenshot(_ input: [String: Any]) async throws -> [String: Any] {
        guard input["scope"] == nil || input["scope"] as? String == "window", input["rootIndex"] == nil, input["adaptive"] == nil else {
            throw failure("INVALID_INPUT", "Combined screenshots require a complete window read.")
        }
        // Separate public API samples, deliberately not advertised as atomic.
        var published = false
        defer { if !published { invalidate() } }
        let screenshotStart = ProcessInfo.processInfo.systemUptime
        let shot = try await screenshot(input)
        let screenshotMs = (ProcessInfo.processInfo.systemUptime - screenshotStart) * 1000
        guard let selected = observedWindow, let bounds = observedBounds, let capturedWindowID = observedCGWindowID else {
            throw failure("WINDOW_CHANGED", "Captured window is unavailable.")
        }
        let observation = try await observe(input, screenshotMs: screenshotMs)
        guard let current = observedWindow, CFEqual(current, selected), let id = observedWindowID, observedBounds == bounds else {
            throw failure("WINDOW_CHANGED", "Window changed between screenshot and AX sampling.")
        }
        try checkCaptureWindow(current, id: id, bounds: bounds, number: capturedWindowID)
        observedCGWindowID = capturedWindowID
        published = true
        return ["screenshot": shot, "observation": observation]
    }
}
