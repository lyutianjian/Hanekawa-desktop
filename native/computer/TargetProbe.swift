import Foundation
import ApplicationServices

// A probe can only compare an intermediate sample with a complete AX walk.
// It never advances revision, replaces elements or returns control contents.
struct TargetState: Equatable {
    let value: [UInt16]
    let selection: NSRange?
    let checked: Bool?
    let bounds: CGRect?

    init?(_ node: NodeAttributes) {
        let content = node.observationContent
        guard node.observationKey.allowsLocal, node.exactControlState(content),
              node.text(kAXRoleAttribute) != "AXRadioButton", !node.failedTextRead,
              content.hints["busy"] as? Bool != true else { return nil }
        let raw = node[kAXSelectedTextRangeAttribute]
        if absentAXAttribute(raw) {
            selection = nil
        } else {
            var range = CFRange()
            guard CFGetTypeID(raw) == AXValueGetTypeID(),
                  AXValueGetValue(unsafeBitCast(raw, to: AXValue.self), .cfRange, &range),
                  range.location >= 0, range.length >= 0, range.location <= content.value.utf16.count,
                  range.length <= content.value.utf16.count - range.location else { return nil }
            selection = NSRange(location: range.location, length: range.length)
        }
        value = Array(content.value.utf16)
        checked = content.hints["checked"] as? Bool
        bounds = node.bounds
    }
}

struct TargetProbe {
    let index: Int
    let state: TargetState
    let focus: AXUIElement
    let path: [AXUIElement]
    let children: [AXUIElement]

    static func focusedElement(_ app: AXUIElement, window: AXUIElement,
                               read: (AXUIElement, CFArray) throws -> [CFTypeRef] = readAttributes) -> AXUIElement? {
        guard let info = try? read(app, [kAXFocusedWindowAttribute, kAXFocusedUIElementAttribute] as CFArray),
              CFEqual(info[0], window), CFGetTypeID(info[1]) == AXUIElementGetTypeID() else { return nil }
        return unsafeBitCast(info[1], to: AXUIElement.self)
    }

    init?(index: Int, state: TargetState, app: AXUIElement, window: AXUIElement,
          nodes: [[String: Any]], elements: [AXUIElement],
          read: (AXUIElement, CFArray) throws -> [CFTypeRef] = readAttributes) {
        guard let focus = Self.focusedElement(app, window: window, read: read), elements.contains(focus),
              var depth = nodes[index]["depth"] as? Int, depth > 0 else { return nil }
        var path = [elements[index]]
        for i in (0..<index).reversed() where nodes[i]["depth"] as? Int == depth - 1 {
            path.append(elements[i])
            depth -= 1
        }
        guard path.last == window else { return nil }
        self.path = path
        self.index = index
        self.state = state
        self.focus = focus
        self.children = nodes.indices.compactMap { nodes[$0]["depth"] as? Int == 1 ? elements[$0] : nil }
    }

    // Follow only the observed parent chain. Verify each reverse edge as
    // detached controls may keep returning their former parent and value.
    private func attached(_ probe: ScopeProbe) -> Bool {
        let names = [kAXRoleAttribute, kAXSubroleAttribute, kAXModalAttribute]
        var parent: AXUIElement?
        for i in path.indices.reversed() where i > 0 {
            let handle = path[i]
            guard let metadata = try? probe.readNode(handle, names: names as CFArray, from: parent),
                  rolePrivacy(metadata) == .ordinary else { return false }
            let ancestor = NodeAttributes(attributes: Dictionary(uniqueKeysWithValues: zip(names, metadata)))
            guard ancestor.observationKey.allowsLocal,
                  parent != nil || ancestor.text(kAXRoleAttribute) == kAXWindowRole,
                  let raw = try? probe.readNode(handle, names: [kAXChildrenAttribute] as CFArray, from: parent)
            else { return false }
            var incomplete = false
            guard let live = observationElements(raw.first, incomplete: &incomplete), !incomplete,
                  live.contains(path[i - 1]), parent != nil || live == children else { return false }
            parent = handle
        }
        return true
    }

    func matches(_ probe: ScopeProbe, fingerprint: [String]) -> Bool {
        let target = path[0]
        guard Self.focusedElement(probe.app, window: probe.window, read: probe.read) == focus,
              ObservationPath.checkedLength(focus, deadline: probe.deadline, read: probe.read) != nil,
              attached(probe),
              let live = try? NodeAttributes(target, probe: probe, from: path[1]),
              CFEqual(live[kAXWindowAttribute], probe.window), live.contentFingerprint == fingerprint,
              TargetState(live) == state else { return false }
        return Self.focusedElement(probe.app, window: probe.window, read: probe.read) == focus
    }
}

// The host resolves the locator against a complete window. Preserve those
// relationships through the press, including unpublished intermediate groups.
// Check both directions: detached handles can retain their old AXParent.
func matchesClickTarget(_ evidence: [String: Any], button: Int, elements: [AXUIElement],
                        edges: [Int: (parent: Int, offset: Int)], fingerprints: [[String]],
                        probe: ScopeProbe) -> Bool {
    guard let anchor = integer(evidence["anchorIndex"]), elements.first == probe.window else { return false }
    var children: [Int: [AXUIElement]] = [:]
    func verify(_ index: Int) -> Bool {
        guard elements.indices.contains(index) else { return false }
        if children[index] != nil { return true }
        let handle = elements[index]
        var parent: AXUIElement?
        if index != 0 {
            guard let edge = edges[index], verify(edge.parent), let siblings = children[edge.parent],
                  siblings.indices.contains(edge.offset), siblings[edge.offset] == handle else { return false }
            parent = elements[edge.parent]
        }
        guard let live = try? NodeAttributes(handle, probe: probe, from: parent),
              live.observationKey.allowsLocal, !live.failedTextRead,
              index == 0 || CFEqual(live[kAXWindowAttribute], probe.window),
              (live[kAXEnabledAttribute] as? Bool) != false,
              live.contentFingerprint == fingerprints[index] else { return false }
        var incomplete = false
        children[index] = observationElements(live[kAXChildrenAttribute], incomplete: &incomplete) ?? []
        return !incomplete
    }

    guard verify(anchor) else { return false }
    if evidence["rowIndex"] != nil || evidence["contextIndex"] != nil {
        guard let row = integer(evidence["rowIndex"]), let context = integer(evidence["contextIndex"]),
              verify(row), verify(context) else { return false }
    }
    return verify(button)
}

func testTargetProbe() {
    func sample(_ role: String, _ value: Any, _ extras: [String: Any] = [:]) -> TargetState? {
        var fields = extras.mapValues { $0 as CFTypeRef }
        fields[kAXRoleAttribute] = role as CFString
        fields[kAXValueAttribute] = value as CFTypeRef
        fields[kAXEnabledAttribute] = kCFBooleanTrue
        return TargetState(NodeAttributes(fixture: fields))
    }
    var range = CFRange(location: 1, length: 2)
    let emoji = [kAXSelectedTextRangeAttribute: AXValueCreate(.cfRange, &range)!]
    let text = sample("AXTextField", "a😀", emoji)
    precondition(text?.selection == NSRange(location: 1, length: 2))
    precondition(text != sample("AXTextField", "a😀"))
    precondition(sample("AXTextField", "a", emoji) == nil)
    precondition(sample("AXTextField", "é") != sample("AXTextField", "e\u{301}"))
    precondition(sample("AXTextField", "secret", [kAXSubroleAttribute: kAXSecureTextFieldSubrole]) == nil)
    precondition(sample("AXCheckBox", true)?.checked == true)
    precondition(sample("AXCheckBox", false)?.checked == false)
    precondition(sample("AXCheckBox", true, ["AXChecked": false]) == nil)
    precondition(sample("AXCheckBox", true, [kAXModalAttribute: true]) == nil)

    let app = AXUIElementCreateApplication(1), window = AXUIElementCreateApplication(2)
    let pane = AXUIElementCreateApplication(3), field = AXUIElementCreateApplication(4)
    let cell = AXUIElementCreateApplication(5), button = AXUIElementCreateApplication(6)
    var tree: [AXUIElement: [String: CFTypeRef]] = [
        app: ["AXRole": "AXApplication" as CFString, "AXFocusedWindow": window, "AXFocusedUIElement": field],
        window: ["AXRole": "AXWindow" as CFString, "AXParent": app, "AXChildren": [pane] as CFArray],
        pane: ["AXRole": "AXRow" as CFString, "AXWindow": window, "AXParent": window,
               "AXChildren": [field, cell, button] as CFArray],
        cell: ["AXRole": "AXCell" as CFString, "AXWindow": window, "AXParent": pane, "AXValue": "Lyon" as CFString],
        button: ["AXRole": "AXButton" as CFString, "AXWindow": window, "AXParent": pane, "AXTitle": "Choose" as CFString],
        field: ["AXRole": "AXTextField" as CFString, "AXWindow": window, "AXParent": pane,
                "AXEnabled": kCFBooleanTrue, "AXValue": "a😀" as CFString]
    ]
    var reads = 0
    let scope = ScopeProbe(app: app, window: window, deadline: .infinity, owns: { _ in true }, read: { handle, keys in
        let names = keys as! [String]
        if names.contains("AXValue") {
            precondition(handle == field)
            reads += 1
        }
        return names.map { tree[handle]?[$0] ?? NSNull() }
    })
    let node = NodeAttributes(fixture: tree[field]!)
    let target = TargetProbe(index: 2, state: TargetState(node)!, app: app, window: window,
                             nodes: [["depth": 0], ["depth": 1], ["depth": 2]],
                             elements: [window, pane, field], read: scope.read)!
    func matches() -> Bool { target.matches(scope, fingerprint: node.contentFingerprint) }
    precondition(matches() && reads == 1)
    tree[app]?["AXFocusedUIElement"] = pane
    precondition(!matches())
    tree[app]?["AXFocusedUIElement"] = field
    tree[pane]?["AXSubrole"] = "AXDialog" as CFString
    precondition(!matches())
    tree[pane]?["AXSubrole"] = nil
    let handles = [window, pane, field, cell, button]
    let fingerprints = handles.map { NodeAttributes(fixture: tree[$0]!).contentFingerprint }
    let clickScope = ScopeProbe(app: app, window: window, deadline: .infinity, owns: scope.owns, read: { handle, keys in
        (keys as! [String]).map { tree[handle]?[$0] ?? NSNull() }
    })
    func clickMatches() -> Bool {
        matchesClickTarget(["anchorIndex": 1, "rowIndex": 1, "contextIndex": 3], button: 4, elements: handles,
                           edges: [1: (0, 0), 2: (1, 0), 3: (1, 1), 4: (1, 2)], fingerprints: fingerprints, probe: clickScope)
    }
    precondition(clickMatches())
    tree[pane]?["AXChildren"] = [] as CFArray
    precondition(!matches() && !clickMatches())
    tree[pane]?["AXChildren"] = [field, cell, button] as CFArray
    tree[cell]?["AXValue"] = "Lima" as CFString
    precondition(!clickMatches())
    tree[field]?["AXSubrole"] = "AXSecureTextField" as CFString
    precondition(!matches() && reads == 1)
}
