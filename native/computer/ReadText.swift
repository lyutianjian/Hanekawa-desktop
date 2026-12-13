import ApplicationServices
import Foundation

// Bound both the disclosure per call and the work of screening an entire
// field for mirrored addresses. AXValue itself is supplied by the provider.
let maxTextSource = 1_048_576
private let maxTextPage = 4096

struct ObservationContent {
    var label = ""
    var value = ""
    var hints: [String: Any] = [:]
    private(set) var clipped: [String: [String: Any]] = [:]
    private(set) var sources: [String: String] = [:]

    mutating func clip(_ field: String, shown: Int, total: Int, source: String? = nil) {
        clipped[field] = ["shown": shown, "total": total, "readable": source != nil]
        sources[field] = source
    }
}

// Swift String equality is canonically equivalent, not byte exact. A change
// between composed and decomposed spellings can invalidate UTF-16 offsets.
func sameTextSample(_ prior: [String], _ current: [String]) -> Bool {
    prior.count == current.count && zip(prior, current).allSatisfy { $0.utf8.elementsEqual($1.utf8) }
}

private func textPage(_ text: String, offset: Int, length: Int) throws -> String {
    let units = text.utf16
    guard (1...maxTextPage).contains(length), units.count <= maxTextSource, (0..<units.count).contains(offset),
          let start = String.Index(units.index(units.startIndex, offsetBy: offset), within: text) else {
        throw failure("INVALID_INPUT", "Use the shown UTF-16 offset or nextOffset at a character boundary, and length 1–4096.")
    }
    var end = start
    var remaining = length
    while end < text.endIndex {
        let next = text.index(after: end)
        let size = units.distance(from: end, to: next)
        if size > remaining { break }
        remaining -= size
        end = next
    }
    guard end > start else {
        if length == maxTextPage { throw failure("UNSUPPORTED", "A single character exceeds the 4096 UTF-16 unit page limit.") }
        throw failure("INVALID_INPUT", "The next character does not fit. Use a larger length, at most 4096.")
    }
    return String(text[start..<end])
}

// Per-capture only. URL fingerprints are sparse: they cannot tell us
// how far a cached parent is from the window. Count all handles, and
// reject joins that would introduce a cycle across the cache boundary.
struct TextAncestorCache {
    private var entries: [AXUIElement: (path: Set<AXUIElement>, context: TextAncestors)] = [:]

    mutating func resolve(_ element: AXUIElement, root: AXUIElement, window: Bool,
                          deadline: TimeInterval = .infinity, owns: (AXUIElement) -> Bool,
                          parent: (AXUIElement) -> AXUIElement?,
                          inspect: (AXUIElement) throws -> NodeAttributes) throws -> TextAncestors {
        let limit = window ? ObservationPath.windowLimit : ObservationPath.limit
        var current = element
        var chain: [AXUIElement] = []
        var seen = Set<AXUIElement>()
        for _ in 0..<limit {
            guard ProcessInfo.processInfo.systemUptime < deadline, owns(current), !seen.contains(current) else { break }
            let cached = chain.isEmpty ? nil : entries[current]
            if current == root || cached != nil {
                var context = TextAncestors()
                var path = Set<AXUIElement>()
                if let cached {
                    guard chain.count + cached.path.count <= limit, cached.path.isDisjoint(with: seen),
                          cached.path.contains(root) else { break }
                    path = cached.path
                    context = cached.context
                    chain.removeLast() // already inspected the cached parent
                }
                for ancestor in chain.reversed() {
                    guard ProcessInfo.processInfo.systemUptime < deadline else {
                        throw failure("WINDOW_CHANGED", "Text ancestry budget exhausted.")
                    }
                    try context.include(inspect(ancestor))
                    path.insert(ancestor)
                    entries[ancestor] = (path, context)
                }
                return context
            }
            seen.insert(current)
            guard let next = parent(current) else { break }
            current = next
            chain.append(current)
        }
        throw failure("WINDOW_CHANGED", "Cannot verify text ownership and attachment. Refresh the AX snapshot.")
    }
}

@MainActor extension AppSession {
    func textAncestors(_ element: AXUIElement, root: AXUIElement, window: Bool, pid: pid_t,
                       cache: inout TextAncestorCache, deadline: TimeInterval = .infinity) throws -> TextAncestors {
        try cache.resolve(element, root: root, window: window,
                          deadline: deadline, owns: { handle in
            var owner: pid_t = 0
            return AXUIElementGetPid(handle, &owner) == .success && owner == pid
        }, parent: { handle in
            guard let value = attribute(handle, kAXParentAttribute), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
            return unsafeBitCast(value, to: AXUIElement.self)
        }, inspect: { try NodeAttributes(textAncestor: $0) })
    }

    func checkTextAttachment(_ element: AXUIElement, root: AXUIElement?, index: Int) throws {
        let pid = try app().processIdentifier
        var cache = TextAncestorCache()
        let context = try textAncestors(element, root: root ?? AXUIElementCreateApplication(pid), window: root != nil, pid: pid, cache: &cache)
        guard context.fingerprints == readableText[index]?.ancestors else {
            throw failure("STALE_SNAPSHOT", "The text ancestor targets changed. Refresh the AX snapshot.")
        }
    }

    func readText(_ input: [String: Any]) throws -> [String: Any] {
        guard let index = integer(input["index"]), let field = input["field"] as? String,
              let offset = integer(input["offset"]), let length = integer(input["length"]),
              (1...maxTextPage).contains(length), offset < maxTextSource else { throw failure("INVALID_INPUT", "Invalid text range.") }
        guard readableText[index]?.fields.contains(field) == true else { throw failure("UNSUPPORTED", "No readable continuation for this field.") }
        let node = try validateSnapshot(input, forText: true).sample
        guard let text = node?.observationContent.sources[field] else {
            throw failure("STALE_SNAPSHOT", "Text continuation is no longer available.")
        }
        let page = try textPage(text, offset: offset, length: length)
        return ["revision": revision, "processId": try app().processIdentifier, "index": index,
                "field": field, "offset": offset, "total": text.utf16.count, "text": page]
    }
}

func testReadText() throws {
    let family = "👨‍👩‍👧‍👦"
    let sample = "甲" + family + "e\u{301}\r\n乙"
    for offset in [2, 3, 6, 13, 15, 17, Int.max] {
        precondition((try? textPage(sample, offset: offset, length: 20)) == nil)
    }
    precondition((try? textPage(sample, offset: 1, length: 10)) == nil)
    precondition((try? textPage(sample, offset: 0, length: 4097)) == nil)
    precondition((try? textPage(sample, offset: 0, length: 11)) == "甲")
    precondition((try? textPage(sample, offset: 1, length: 12)) == family)
    precondition((try? textPage(sample, offset: 12, length: 3)) == "e\u{301}")
    precondition((try? textPage(sample, offset: 14, length: 20)) == "\r\n乙")
    precondition(!sameTextSample(["é"], ["e\u{301}"]))
    func field(_ role: String, _ value: String) -> NodeAttributes {
        NodeAttributes(fixture: ["AXRole": role as CFString, "AXValue": value as CFString])
    }
    // Cold and shared-parent paths have exactly the same authorization
    // even when NONE of the ancestors has an AXURL fingerprint.
    for window in [true, false] {
        for total in [63, 64, 65] {
            let path = (0..<(total - (window ? 1 : 0))).map { AXUIElementCreateApplication(pid_t(100 + $0)) }
            var parents = Dictionary(uniqueKeysWithValues: zip(path.dropFirst(), path))
            var cache = TextAncestorCache()
            func resolve(_ element: AXUIElement) -> Bool {
                (try? cache.resolve(element, root: path[0], window: window, owns: { _ in true },
                                    parent: { parents[$0] }, inspect: { _ in field("AXGroup", "") })) != nil
            }
            precondition(resolve(path.last!) == (total <= 64))
            cache = TextAncestorCache()
            precondition(resolve(path[45]))
            precondition(resolve(path.last!) == (total <= 64))
            parents[path[5]] = path[41] // a cycle into the cached path
            precondition(!resolve(path[5]))
        }
    }
    let prefix = String(repeating: "文", count: 479)
    let source = prefix + String(repeating: sample, count: 600)
    let original = field("AXTextArea", source)
    let content = original.observationContent
    precondition(content.value.utf16.count == 480 && content.sources["value"] == source)
    var rebuilt = content.value
    while rebuilt.utf16.count < source.utf16.count {
        rebuilt += try textPage(source, offset: rebuilt.utf16.count, length: 1024)
    }
    precondition(rebuilt.utf8.elementsEqual(source.utf8))
    let changed = field("AXTextArea", String(source.dropLast()) + "丙")
    precondition(changed.observationContent.value == content.value && !sameTextSample(original.contentFingerprint, changed.contentFingerprint))
    let title = String(repeating: "x", count: 100)
    for description in [title + "1", title + "2"] {
        let attrs = NodeAttributes(fixture: ["AXRole": "AXButton" as CFString, "AXTitle": (title + "1") as CFString,
                                           "AXDescription": description as CFString])
        let result = attrs.observationContent
        precondition(result.label == (description == title + "1" ? title : title + " " + title))
        precondition(result.sources["title"] == title + "1")
        precondition(result.sources["description"] == (description == title + "1" ? nil : description))
    }
    let disabled = NodeAttributes(fixture: ["AXRole": "AXTextField" as CFString, "AXEnabled": kCFBooleanFalse,
                                            "AXValue": source as CFString])
    precondition(disabled.observationContent.sources.isEmpty)
    let mirrored = NodeAttributes(fixture: ["AXRole": "AXStaticText" as CFString, "AXURL": "custom:private" as CFString,
                                            "AXValue": (source + "custom:private") as CFString])
    precondition(mirrored.observationContent.sources.isEmpty)
    // A transient/malformed AXURL must not be treated as a confirmed
    // absence. Preserve the old prefix without authorizing any expansion.
    func targetField(_ target: CFTypeRef, _ text: String = "") -> NodeAttributes {
        NodeAttributes(fixture: ["AXRole": "AXTextArea" as CFString, "AXURL": target,
                                "AXValue": (text.isEmpty ? source : text) as CFString])
    }
    for status in [AXError.noValue, .attributeUnsupported, .cannotComplete, .failure] {
        var error = status
        let sentinel = AXValueCreate(.axError, &error)!
        let attrs = targetField(sentinel)
        let projection = attrs.observationContent
        let absent = status == .noValue || status == .attributeUnsupported
        precondition(projection.value.utf16.count == (absent ? 480 : 200))
        precondition((projection.sources["value"] != nil) == absent)
        precondition(sameTextSample(original.contentFingerprint, attrs.contentFingerprint) == absent)
    }
    let malformed: [CFTypeRef] = [NSNumber(value: 12), "" as CFString, "https://" as CFString, "bad url" as CFString]
    for target in malformed {
        let projection = targetField(target).observationContent
        precondition(projection.value.utf16.count == 200 && projection.sources.isEmpty)
        precondition(targetField(target, "正文 / Reports").observationContent.value == "正文 / Reports")
    }
    let live = targetField("https://example.org/" as CFString)
    precondition(live.observationContent.sources["value"] == source)
    precondition(!sameTextSample(original.contentFingerprint, live.contentFingerprint))
    let relative = NSURL(string: "report", relativeTo: URL(string: "https://example.org/")!)!
    precondition(!sameTextSample(targetField(relative).contentFingerprint,
                                 targetField(NSURL(string: "https://example.org/report")!).contentFingerprint))
    let echoes = [("s3:private", " s3:private"), ("https://example.net/reset#private", " /reset#private")]
    for (target, echo) in echoes {
        let text = String(repeating: "x", count: 1111) + echo
        let link = NodeAttributes(fixture: ["AXRole": "AXLink" as CFString, "AXURL": target as CFString,
                                          "AXValue": text as CFString])
        precondition(link.observationContent.sources.isEmpty)
        var context = TextAncestors()
        try context.include(link)
        precondition(!context.permits(text) && context.permits(source))
        precondition(field("AXStaticText", text).projectContent(ancestors: context).sources.isEmpty)
        precondition(original.projectContent(ancestors: context).sources["value"] == source)
    }
    let relativeTarget = NSURL(string: "../reset#private", relativeTo: URL(string: "https://example.net/a/")!)!
    let resolvedEcho = String(repeating: "x", count: 1111) + " /reset#private"
    let relativeLink = NodeAttributes(fixture: ["AXRole": "AXLink" as CFString, "AXURL": relativeTarget,
                                                "AXValue": resolvedEcho as CFString])
    let projection = relativeLink.observationContent
    precondition(projection.clipped["value"]?["readable"] as? Bool == false && projection.sources.isEmpty)
    precondition(projection.hints["url"] == nil)
    var nested = TextAncestors()
    try nested.include(relativeLink)
    try nested.include(relativeLink)
    precondition(!nested.permits(resolvedEcho) && nested.permits(source))
    for parent in [disabled, field("AXSecureTextField", source), targetField(NSNumber(value: 42))] {
        var context = TextAncestors()
        precondition((try? context.include(parent)) == nil)
    }
    for secret in ["\nAPI_KEY = letmein", " password: letmein", " {\"token\":\"letmein\"}", " \"/Users/xx/private.txt\""] {
        let result = field("AXTextArea", String(repeating: "x", count: 251) + secret).observationContent
        precondition(result.sources.isEmpty && result.value.utf16.count <= 200 && result.clipped["value"]?["readable"] as? Bool == false)
    }
    let oversizedGrapheme = "x" + String(repeating: "\u{301}", count: 4096)
    do {
        _ = try textPage(oversizedGrapheme, offset: 0, length: maxTextPage)
        preconditionFailure("An oversized grapheme cannot be split")
    } catch let failure as BridgeFailure { precondition(failure.code == "UNSUPPORTED") }
    let secure = field("AXSecureTextField", source).observationContent
    precondition(secure.clipped.isEmpty && secure.sources.isEmpty)
    for role in ["AXLink", "AXDocument", "AXWebArea", "AXStaticText", "AXTextArea", "AXRow"] {
        for tail in [" https://a.example.net/?token=private", " file:///Users/user", " Bearer private",
                     " password: xyz", " \"Password\" : \"xyz\"", "token = xyz", " api-key:xyz",
                     "（/Users/name/key）", "='~/key'", "(/private/tmp/key)", "\"C:\\private\"", "，/tmp/file"] {
            let hidden = field(role, String(repeating: "x", count: 210) + tail + source).observationContent
            precondition(hidden.sources.isEmpty && hidden.clipped["value"]?["readable"] as? Bool == false)
            precondition(!hidden.value.contains("xyz") && !hidden.value.contains("key"))
            let blocked = field(role, source + tail).observationContent
            precondition(blocked.sources.isEmpty && blocked.clipped["value"]?["readable"] as? Bool == false)
        }
    }
    let oversized = field("AXTextArea", String(repeating: "a", count: maxTextSource + 1)).observationContent
    precondition(oversized.sources.isEmpty && oversized.value.utf16.count == 200)
}
