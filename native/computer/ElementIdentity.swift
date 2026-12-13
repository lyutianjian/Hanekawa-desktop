import ApplicationServices

/// Identities are observation bookkeeping, never action handles.
final class ElementIdentityRegistry {
    private struct Entry {
        let element: AXUIElement
        let structuralKey: [String]
        let parent: String?
        let identity: String
    }
    private var window: AXUIElement?
    private var scope = "window"
    private var committed: [CFHashCode: [Entry]] = [:]
    private var current: [CFHashCode: [Entry]] = [:]
    private var nextIdentity = 1

    func begin(window: AXUIElement, subtree: Bool = false, scope: String = "window") {
        if subtree || self.scope != scope || self.window == nil || !CFEqual(self.window!, window) { committed.removeAll() }
        self.window = window
        self.scope = scope
        current.removeAll()
    }

    func identify(_ element: AXUIElement, structuralKey: [String], parent: String?) -> String {
        let hash = CFHash(element)
        let matches = (committed[hash] ?? []).filter {
            CFEqual($0.element, element) && $0.structuralKey == structuralKey && $0.parent == parent
        }
        let identity: String
        if matches.count == 1 { identity = matches[0].identity }
        else { identity = "n\(nextIdentity)"; nextIdentity += 1 }
        current[hash, default: []].append(Entry(element: element, structuralKey: structuralKey, parent: parent, identity: identity))
        return identity
    }

    func finish(complete: Bool) {
        committed = complete ? current : [:]
        current.removeAll()
        if !complete { window = nil }
    }
}

func testElementIdentities() {
    // Construct opaque handles only: no AX attribute reads, actions or GUI access.
    let a = AXUIElementCreateApplication(1)
    let sameA = AXUIElementCreateApplication(1)
    let b = AXUIElementCreateApplication(2)
    let window = AXUIElementCreateApplication(3)
    let registry = ElementIdentityRegistry()
    registry.begin(window: window)
    let first = registry.identify(a, structuralKey: ["same label"], parent: nil)
    let second = registry.identify(b, structuralKey: ["same label"], parent: nil)
    precondition(first != second)
    registry.finish(complete: true)
    registry.begin(window: window)
    precondition(registry.identify(b, structuralKey: ["same label"], parent: nil) == second)
    precondition(registry.identify(sameA, structuralKey: ["same label"], parent: nil) == first)
    registry.finish(complete: true)
    registry.begin(window: window)
    let reused = registry.identify(a, structuralKey: ["new identifier"], parent: nil)
    precondition(reused != first)
    registry.finish(complete: true)
    registry.begin(window: window)
    precondition(registry.identify(a, structuralKey: ["new identifier"], parent: second) != reused)
    registry.finish(complete: false)
    registry.begin(window: window)
    let afterIncomplete = registry.identify(a, structuralKey: ["new identifier"], parent: nil)
    precondition(afterIncomplete != reused)
    registry.finish(complete: true)
    registry.begin(window: b)
    let afterWindow = registry.identify(a, structuralKey: ["new identifier"], parent: nil)
    precondition(afterWindow != afterIncomplete)
    registry.finish(complete: true)
    registry.begin(window: b, subtree: true)
    precondition(registry.identify(a, structuralKey: ["new identifier"], parent: nil) != afterWindow)
    registry.finish(complete: false)
}
