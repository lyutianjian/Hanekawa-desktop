import Foundation
import ApplicationServices

// These scopes are projections of one pinned window, not other ways of
// selecting a window. Never ask the system-wide AX element for focus.
enum NarrowScope: String {
    case web, focused, selection
}

struct SelectedText: Equatable {
    let text: String
    let start: Int

    var json: [String: Any] { ["text": text, "start": start, "length": text.utf16.count] }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.start == rhs.start && lhs.text.utf8.elementsEqual(rhs.text.utf8)
    }
}

struct ScopedRoots: Equatable {
    let scope: NarrowScope
    var focusPath: [AXUIElement] = []
    // Each chain runs from the original scoped root to the pinned window.
    var paths: [AXUIElement: [AXUIElement]] = [:]
    var roots: [AXUIElement] = []
    var text: SelectedText?
    var issue: String?
    var limit: ObservationLimit?
}

private func element(_ value: CFTypeRef) -> AXUIElement? {
    CFGetTypeID(value) == AXUIElementGetTypeID() ? unsafeBitCast(value, to: AXUIElement.self) : nil
}

private func rangeValue(_ value: CFTypeRef) -> CFRange? {
    var range = CFRange()
    guard CFGetTypeID(value) == AXValueGetTypeID(),
          AXValueGetValue(unsafeBitCast(value, to: AXValue.self), .cfRange, &range),
          range.location >= 0, range.length >= 0 else { return nil }
    return range
}

private let metadata = [kAXRoleAttribute, kAXSubroleAttribute, kAXParentAttribute, kAXWindowAttribute,
                        "AXHidden", kAXMinimizedAttribute]
private let containers = ["AXTable", "AXList", "AXOutline", "AXGrid", "AXBrowser"]
private let rowRoles = ["AXRow", "AXListItem"]
private let textRoles = ["AXTextField", "AXTextArea", "AXStaticText", "AXComboBox", "AXSearchField"]
private let broadRoles = ["AXWindow", "AXApplication", "AXMenuBar", "AXSystemWide"]

private struct ScopeNode {
    let role: String
    let parent: AXUIElement?
}

// Keep handle navigation separate from rendering. Synthetic fixtures use
// the same resolver and inject only process ownership and AX attribute reads.
struct ScopeProbe {
    let app: AXUIElement
    let window: AXUIElement
    let deadline: TimeInterval
    let owns: (AXUIElement) -> Bool
    let read: (AXUIElement, CFArray) throws -> [CFTypeRef]

    static func live(pid: pid_t, window: AXUIElement, deadline: TimeInterval) -> Self {
        Self(app: AXUIElementCreateApplication(pid), window: window, deadline: deadline, owns: {
            var owner: pid_t = 0
            return AXUIElementGetPid($0, &owner) == .success && owner == pid
        }, read: { handle, names in
            AXUIElementSetMessagingTimeout(handle, 0.25)
            return try readAttributes(handle, names)
        })
    }

    private var expired: Bool { ProcessInfo.processInfo.systemUptime >= deadline }

    private func sample(_ handle: AXUIElement, _ names: [String]) -> [CFTypeRef]? {
        guard !expired, owns(handle), let values = try? read(handle, names as CFArray),
              values.count == names.count, !expired else { return nil }
        return values
    }

    // Check role, subrole, owner and visibility before asking for content.
    // Missing optional metadata is different from a failed AX read.
    private func node(_ handle: AXUIElement) -> ScopeNode? {
        guard let values = sample(handle, metadata) else { return nil }
        return node(handle, metadata: values)
    }

    private func node(_ handle: AXUIElement, metadata values: [CFTypeRef]) -> ScopeNode? {
        guard rolePrivacy(values) == .ordinary,
              let role = values[0] as? String, handle != app,
              handle == window || !broadRoles.contains(role),
              absentAXAttribute(values[3]) || element(values[3]) == window,
              values[4...5].allSatisfy({ absentAXAttribute($0) || ($0 as? NSNumber)?.doubleValue == 0 })
        else { return nil }
        return ScopeNode(role: role, parent: element(values[2]))
    }

    // Recheck metadata *in the same sample* as projected content. Do not
    // rely on visibility or ancestry remaining unchanged since preflight.
    func readNode(_ handle: AXUIElement, names: CFArray, from parent: AXUIElement?) throws -> [CFTypeRef] {
        guard let requested = names as? [String] else { throw failure("INVALID_INPUT", "Invalid AX attributes.") }
        let keys = requested + metadata.filter { !requested.contains($0) }
        if let values = sample(handle, keys) {
            let info = metadata.compactMap { name in keys.firstIndex(of: name).map { values[$0] } }
            if info.count == metadata.count, let live = node(handle, metadata: info),
               handle == window ? parent == nil : parent != nil && live.parent == parent {
                return Array(values.prefix(requested.count))
            }
        }
        throw failure("WINDOW_CHANGED", "AX scope membership changed.")
    }

    private typealias Path = [(handle: AXUIElement, role: String)]

    private func path(_ handle: AXUIElement, limit: Int = 40) -> Path? {
        var chain: Path = []
        var cursor = handle
        for _ in 0..<limit {
            guard let info = node(cursor) else { break }
            if let child = chain.last {
                // Detached AX objects can keep their old parent. Verify the
                // reverse edge only after screening the parent for privacy.
                var incomplete = false
                guard let raw = sample(cursor, [kAXChildrenAttribute])?.first,
                      let children = observationElements(raw, incomplete: &incomplete), !incomplete,
                      children.contains(child.handle) else { break }
            }
            chain.append((cursor, info.role))
            if cursor == window { return chain }
            guard let parent = info.parent else { break }
            cursor = parent
        }
        return nil
    }

    func childRole(_ handle: AXUIElement, of parent: AXUIElement) -> String? {
        guard handle != window, let info = node(handle), info.parent == parent else { return nil }
        return info.role
    }

    // Re-check before a subtree read, action or text continuation, not just
    // at observation time. A detached object with a matching label is stale.
    func contains(_ handle: AXUIElement, in prior: ScopedRoots, expected: [AXUIElement]? = nil, revalidate: Bool = true) -> Bool {
        // Discovery keeps its original bounds. Only validation of a child
        // beneath an already verified root can need the longer path.
        guard let chain = path(handle, limit: ObservationPath.windowLimit), let index = chain.firstIndex(where: { prior.paths[$0.handle] != nil }) else { return false }
        let root = chain[index]
        let handles = chain.map(\.handle)
        guard prior.paths[root.handle] == Array(handles[index...]),
              expected == nil || expected == handles else { return false }
        if prior.scope == .web {
            // The exact checked path is the evidence; no need to discover
            // unrelated panes before each action or text continuation.
            return root.role == "AXWebArea" && !chain.dropFirst(index + 1).contains { $0.role == "AXWebArea" }
        }
        if prior.scope == .selection,
           chain.first(where: { rowRoles.contains($0.role) })?.handle != root.handle { return false }
        // A multi-row observation resolves the selection once before
        // traversal and once after, never once per selected row.
        return !revalidate || resolve(prior.scope) == prior
    }

    func stillCurrent(_ prior: ScopedRoots) -> Bool {
        if prior.scope == .web {
            return !prior.roots.isEmpty && prior.roots.allSatisfy { contains($0, in: prior, expected: prior.paths[$0]) }
        }
        return resolve(prior.scope) == prior
    }

    func resolve(_ scope: NarrowScope) -> ScopedRoots {
        if scope == .web { return webAreas() }
        var result = ScopedRoots(scope: scope, issue: "unavailable")
        guard let focusInfo = sample(app, [kAXFocusedUIElementAttribute, kAXFocusedWindowAttribute]),
              absentAXAttribute(focusInfo[1]) || element(focusInfo[1]) == window,
              let focus = element(focusInfo[0]), let chain = path(focus), let first = chain.first,
              !broadRoles.contains(first.role) else { return result }
        result.focusPath = chain.map(\.handle)
        if scope == .focused {
            result.paths[focus] = result.focusPath
            result.roots = [focus]
            result.issue = nil
        } else if textRoles.contains(first.role) {
            readSelection(chain, into: &result)
        } else if let container = chain.first(where: { containers.contains($0.role) }) {
            readRows(container.handle, into: &result)
        }
        return result
    }

    // Discover every outermost WebArea in provider order, not just the first
    // or the largest one. Nested frames are visited by the usual tree walk.
    private func webAreas() -> ScopedRoots {
        var result = ScopedRoots(scope: .web)
        var seen = Set<AXUIElement>()
        func discover(_ current: AXUIElement, ancestors: [AXUIElement]) {
            guard seen.insert(current).inserted else { return }
            guard ancestors.count <= 36, seen.count <= 1500 else { result.limit = .unknown; return }
            guard let raw = sample(current, [kAXChildrenAttribute])?.first else {
                result.limit = expired ? .time : .unknown
                return
            }
            var incomplete = false
            let children = observationElements(raw, incomplete: &incomplete) ?? []
            if incomplete { result.limit = .unknown }
            for child in children {
                guard !expired, seen.count < 1500 else { result.limit = expired ? .time : .unknown; break }
                guard let role = childRole(child, of: current) else {
                    // Never use skipped branches as evidence of absence.
                    result.limit = .unsafeRead
                    continue
                }
                if role == "AXWebArea" {
                    if seen.insert(child).inserted {
                        result.roots.append(child)
                        result.paths[child] = [child, current] + ancestors
                    }
                } else { discover(child, ancestors: [current] + ancestors) }
            }
        }
        if node(window) != nil { discover(window, ancestors: []) }
        else { result.limit = .unsafeRead }
        if result.roots.isEmpty { result.issue = result.limit == nil ? "no_web_area" : "unavailable" }
        return result
    }

    private func readRows(_ container: AXUIElement, into result: inout ScopedRoots) {
        guard let values = sample(container, [kAXSelectedRowsAttribute, kAXSelectedChildrenAttribute]) else { return }
        var incomplete = false
        let rows = observationElements(values[0], incomplete: &incomplete)
        let items = observationElements(values[1], incomplete: &incomplete)
        guard !incomplete, let selected = rows ?? items, selected.count <= 1500,
              Set(selected).count == selected.count else { return }
        if let rows, let items {
            // Some providers report cells or columns as selected children.
            // Corroborate row identities only if that attribute names rows.
            guard items.count <= 1500, Set(items).count == items.count else { return }
            var childRows = Set<AXUIElement>()
            for item in items {
                guard let info = node(item) else { return }
                if rowRoles.contains(info.role) { childRows.insert(item) }
            }
            if !childRows.isEmpty && childRows != Set(rows) { return }
        }
        if selected.isEmpty { result.issue = "no_selection"; return }
        // Only verified rows of this focused collection. Never publish the
        // collection itself, unselected siblings or an arbitrary AX child.
        for row in selected {
            guard let chain = path(row), let first = chain.first, rowRoles.contains(first.role),
                  chain.dropFirst().first(where: { containers.contains($0.role) })?.handle == container,
                  let selectedFlag = sample(row, [kAXSelectedAttribute])?.first,
                  absentAXAttribute(selectedFlag) || (selectedFlag as? NSNumber)?.doubleValue == 1 else { return }
            result.paths[row] = chain.map(\.handle)
        }
        result.roots = selected
        result.issue = nil
    }

    private func readSelection(_ chain: Path, into result: inout ScopedRoots) {
        let names = [kAXRoleAttribute, kAXSubroleAttribute, kAXEnabledAttribute, kAXURLAttribute]
        var ancestors = TextAncestors()
        for (parent, _) in chain.dropFirst() {
            guard let values = sample(parent, names) else { return }
            do { try ancestors.include(NodeAttributes(attributes: Dictionary(uniqueKeysWithValues: zip(names, values)))) }
            catch { return }
        }
        let fields = names + [kAXSelectedTextRangeAttribute, kAXSelectedTextRangesAttribute, kAXSelectedTextAttribute, kAXValueAttribute]
        guard let first = chain.first,
              let values = try? readNode(first.handle, names: fields as CFArray, from: chain.dropFirst().first?.handle),
              values[0] as? String == first.role, let range = rangeValue(values[4]) else { return }
        if !absentAXAttribute(values[5]) {
            guard let ranges = values[5] as? NSArray, ranges.count == 1,
                  let only = rangeValue(ranges[0] as AnyObject),
                  only.location == range.location, only.length == range.length else { return }
        }
        if range.length == 0 {
            if absentAXAttribute(values[6]) || values[6] as? String == "" { result.issue = "no_selection" }
            return
        }
        // Verify a single exact, whole-character selection against AXValue.
        // Do not use the clipped observation prefix or reveal its neighbours.
        guard range.length <= 4096, let raw = values[7] as? NSString, raw.length <= maxTextSource,
              range.location <= raw.length - range.length,
              let selected = values[6] as? String, selected.utf16.count == range.length else { return }
        let source = raw as String
        let units = source.utf16
        guard let start = String.Index(units.index(units.startIndex, offsetBy: range.location), within: source),
              let end = String.Index(units.index(units.startIndex, offsetBy: range.location + range.length), within: source),
              source[start..<end].utf8.elementsEqual(selected.utf8),
              NodeAttributes(attributes: Dictionary(uniqueKeysWithValues: zip(names, values)))
                .permitsSelection(selected, in: source, ancestors: ancestors) else { return }
        result.text = SelectedText(text: selected, start: range.location)
        result.issue = nil
    }
}

// Synthetic opaque identities only. No real app, focus, window or network.
func testObservationScopes() {
    let app = AXUIElementCreateApplication(1), window = AXUIElementCreateApplication(2)
    let other = AXUIElementCreateApplication(3), foreign = AXUIElementCreateApplication(4)
    let toolbar = AXUIElementCreateApplication(5), pane = AXUIElementCreateApplication(6)
    let left = AXUIElementCreateApplication(7), right = AXUIElementCreateApplication(8)
    let frame = AXUIElementCreateApplication(9), button = AXUIElementCreateApplication(10)
    let editor = AXUIElementCreateApplication(11), table = AXUIElementCreateApplication(12)
    let first = AXUIElementCreateApplication(13), last = AXUIElementCreateApplication(14)
    let sibling = AXUIElementCreateApplication(15), cell = AXUIElementCreateApplication(16)
    var fields: [AXUIElement: [String: CFTypeRef]] = [:]
    func put(_ handle: AXUIElement, _ parent: AXUIElement, _ role: String, _ children: [AXUIElement] = []) {
        fields[handle] = ["AXRole": role as CFString, "AXParent": parent, "AXChildren": children as CFArray,
                          "AXTitle": "same label" as CFString]
    }
    put(window, app, "AXWindow", [toolbar, pane])
    put(other, app, "AXWindow", [sibling])
    put(sibling, other, "AXButton")
    put(toolbar, window, "AXToolbar")
    put(pane, window, "AXGroup", [left, right])
    put(left, pane, "AXWebArea", [frame])
    put(frame, left, "AXWebArea", [button])
    put(button, frame, "AXButton")
    put(right, pane, "AXWebArea")
    fields[app] = ["AXFocusedWindow": window, "AXFocusedUIElement": button]
    var contentReads = 0
    let probe = ScopeProbe(app: app, window: window, deadline: .infinity, owns: { $0 != foreign }, read: { handle, names in
        precondition(handle != foreign)
        let keys = names as! [String]
        precondition(!keys.contains("AXTitle"))
        if keys.contains("AXValue") { contentReads += 1 }
        return keys.map { fields[handle]?[$0] ?? NSNull() }
    })
    let web = probe.resolve(.web)
    precondition(web.roots == [left, right] && web.limit == nil)
    precondition(probe.contains(button, in: web) && !probe.contains(toolbar, in: web))
    fields[pane]?["AXChildren"] = [right] as CFArray
    precondition(!probe.contains(left, in: web) && !probe.contains(button, in: web) && !probe.stillCurrent(web))
    fields[pane]?["AXChildren"] = [left, right] as CFArray
    fields[left]?["AXParent"] = other // Same PID and no AXWindow attribute.
    precondition(!probe.stillCurrent(web))
    precondition((try? probe.readNode(left, names: ["AXRole"] as CFArray, from: pane)) == nil)
    precondition((try? probe.readNode(left, names: ["AXRole"] as CFArray, from: nil)) == nil)
    fields[left]?["AXParent"] = pane
    precondition(probe.stillCurrent(web))
    let focus = probe.resolve(.focused)
    precondition(focus.roots == [button])
    fields[app]?["AXFocusedUIElement"] = sibling
    precondition(probe.resolve(.focused).issue != nil && !probe.contains(button, in: focus))
    fields[app]?["AXFocusedUIElement"] = foreign
    precondition(probe.resolve(.focused).roots.isEmpty)
    fields[app]?["AXFocusedUIElement"] = window
    precondition(probe.resolve(.focused).roots.isEmpty)
    fields[app]?["AXFocusedUIElement"] = button
    fields[app]?["AXFocusedWindow"] = other
    precondition(probe.resolve(.focused).roots.isEmpty)
    fields[app]?["AXFocusedWindow"] = window
    fields[pane]?["AXChildren"] = [sibling, foreign, left, right] as CFArray
    fields[left]?["AXHidden"] = kCFBooleanTrue
    precondition(probe.resolve(.web).roots == [right] && !probe.contains(button, in: web))
    fields[right]?["AXWindow"] = other
    precondition(probe.resolve(.web).roots.isEmpty)
    put(window, app, "AXWindow", [pane])
    put(pane, window, "AXGroup", [editor, table])
    put(table, pane, "AXTable")
    put(editor, pane, "AXTextArea")
    fields[app]?["AXFocusedUIElement"] = editor
    precondition(probe.resolve(.web).issue == "no_web_area")
    func range(_ start: Int, _ length: Int) -> AXValue {
        var r = CFRange(location: start, length: length)
        return AXValueCreate(.cfRange, &r)!
    }
    let before = String(repeating: "a", count: 510)
    fields[editor]?["AXValue"] = (before + "文😀b") as CFString
    fields[editor]?["AXSelectedText"] = "文😀" as CFString
    fields[editor]?["AXSelectedTextRange"] = range(510, 3)
    fields[pane]?["AXSubrole"] = "AXSecureTextField" as CFString
    precondition(probe.resolve(.selection).text == nil && contentReads == 0)
    fields[pane]?["AXSubrole"] = nil
    fields[editor]?["AXHidden"] = kCFBooleanTrue
    precondition(probe.resolve(.selection).text == nil && contentReads == 0)
    precondition((try? probe.readNode(editor, names: ["AXRole", "AXValue"] as CFArray, from: pane)) == nil)
    fields[editor]?["AXHidden"] = nil
    let selection = probe.resolve(.selection)
    precondition(selection.text == SelectedText(text: "文😀", start: 510) && selection.roots.isEmpty)
    fields[editor]?["AXSelectedTextRanges"] = [range(510, 3), range(514, 1)] as CFArray
    precondition(probe.resolve(.selection).text == nil)
    fields[editor]?["AXSelectedTextRanges"] = nil
    fields[editor]?["AXSelectedText"] = "not selected" as CFString
    precondition(probe.resolve(.selection).text == nil)
    fields[editor]?["AXSelectedText"] = "" as CFString
    fields[editor]?["AXSelectedTextRange"] = range(0, 0)
    precondition(probe.resolve(.selection).issue == "no_selection")
    fields[editor]?["AXSelectedTextRange"] = range(0, 4097)
    let tooLarge = String(repeating: "x", count: 4097) as CFString
    fields[editor]?["AXValue"] = tooLarge
    fields[editor]?["AXSelectedText"] = tooLarge
    precondition(probe.resolve(.selection).text == nil)
    fields[editor]?["AXSelectedTextRange"] = range(6, 3)
    fields[editor]?["AXValue"] = "token=abc" as CFString
    fields[editor]?["AXSelectedText"] = "abc" as CFString
    precondition(probe.resolve(.selection).text == nil)
    for (source, chosen, offset) in [("e\u{301}!", "e", 0), ("e\u{301}!", "\u{301}", 1),
                                      ("a\r\nb", "\r", 1), ("👩‍💻!", "👩", 0), ("👩‍💻!", "💻", 3)] {
        fields[editor]?["AXValue"] = source as CFString
        fields[editor]?["AXSelectedText"] = chosen as CFString
        fields[editor]?["AXSelectedTextRange"] = range(offset, chosen.utf16.count)
        precondition(probe.resolve(.selection).text == nil)
    }
    put(table, pane, "AXTable", [first, last])
    put(first, table, "AXRow", [cell])
    put(cell, first, "AXCell")
    put(last, table, "AXRow")
    fields[app]?["AXFocusedUIElement"] = cell
    fields[table]?["AXSelectedRows"] = [first] as CFArray
    let rows = probe.resolve(.selection)
    precondition(rows.roots == [first] && probe.contains(cell, in: rows) && !probe.contains(last, in: rows))
    fields[table]?["AXSelectedChildren"] = [last] as CFArray
    precondition(probe.resolve(.selection).roots.isEmpty)
    fields[table]?["AXSelectedChildren"] = [cell] as CFArray
    precondition(probe.resolve(.selection).roots == [first])
    fields[table]?["AXSelectedChildren"] = nil
    fields[table]?["AXSelectedRows"] = [first, last] as CFArray
    precondition(!probe.contains(cell, in: rows) && probe.resolve(.selection).roots == [first, last])
    fields[table]?["AXSelectedRows"] = [first, sibling] as CFArray
    precondition(probe.resolve(.selection).roots.isEmpty)
    fields[table]?["AXSelectedRows"] = [first, foreign] as CFArray
    precondition(probe.resolve(.selection).roots.isEmpty)
    fields[table]?["AXSelectedRows"] = ["not a row"] as CFArray
    precondition(probe.resolve(.selection).roots.isEmpty)
    fields[table]?["AXSelectedRows"] = [] as CFArray
    precondition(probe.resolve(.selection).issue == "no_selection")

    // Count the target, window AND application for both scope validation
    // and action preflight. Keep the original focused-root discovery cap.
    put(window, app, "AXWindow", [left])
    fields[app]?["AXFocusedUIElement"] = button
    fields[app]?["AXRole"] = "AXApplication" as CFString
    for length in [63, 64, 65] {
        let chain = (0..<(length - 4)).map { AXUIElementCreateApplication(pid_t(100 + $0)) }
        put(left, window, "AXWebArea", [chain[0]])
        for (i, handle) in chain.enumerated() {
            put(handle, i == 0 ? left : chain[i - 1], "AXGroup", [i + 1 == chain.count ? button : chain[i + 1]])
        }
        put(button, chain.last!, "AXButton")
        let deep = probe.resolve(.web)
        precondition(probe.contains(button, in: deep) == (length <= 64))
        precondition(ObservationPath.checkedLength(button, read: probe.read) == (length <= 64 ? length : nil))
        precondition(probe.resolve(.focused).issue == "unavailable")
        fields[chain[2]]?["AXChildren"] = [] as CFArray
        precondition(!probe.contains(button, in: deep))
        fields[chain[2]]?["AXChildren"] = [chain[3]] as CFArray
        fields[chain[2]]?["AXSubrole"] = kAXSecureTextFieldSubrole as CFString
        precondition(!probe.contains(button, in: deep) && ObservationPath.checkedLength(button, read: probe.read) == nil)
        fields[chain[2]]?["AXSubrole"] = nil
        fields[chain[2]]?["AXParent"] = chain[3]
        precondition(!probe.contains(button, in: deep) && ObservationPath.checkedLength(button, read: probe.read) == nil)
    }
}
