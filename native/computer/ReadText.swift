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

@MainActor extension AppSession {
    // An AXWindow attribute is optional. Require a live, unbroken parent
    // chain to the approved root before and after sampling the field.
    func textAncestors(_ element: AXUIElement, root: AXUIElement, pid: pid_t,
                       cache: inout [AXUIElement: TextAncestors], deadline: TimeInterval? = nil) throws -> TextAncestors {
        var current = element
        var chain: [AXUIElement] = []
        var result = TextAncestors()
        for _ in 0..<40 {
            if let deadline, ProcessInfo.processInfo.systemUptime >= deadline { break }
            var owner: pid_t = 0
            guard AXUIElementGetPid(current, &owner) == .success, owner == pid else { break }
            let cached = chain.isEmpty ? nil : cache[current]
            if CFEqual(current, root) || cached != nil {
                if let cached {
                    // The cached result already includes current itself.
                    result = cached
                    chain.removeLast()
                }
                for parent in chain.reversed() {
                    if let deadline, ProcessInfo.processInfo.systemUptime >= deadline {
                        throw failure("WINDOW_CHANGED", "Text ancestry budget exhausted.")
                    }
                    try result.include(NodeAttributes(textAncestor: parent))
                    cache[parent] = result
                }
                return result
            }
            guard let parent = attribute(current, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
            current = unsafeBitCast(parent, to: AXUIElement.self)
            chain.append(current)
        }
        throw failure("WINDOW_CHANGED", "Cannot verify text ownership and attachment. Refresh the AX snapshot.")
    }

    func checkTextAttachment(_ element: AXUIElement, root: AXUIElement?, index: Int) throws {
        let pid = try app().processIdentifier
        var cache: [AXUIElement: TextAncestors] = [:]
        let context = try textAncestors(element, root: root ?? AXUIElementCreateApplication(pid), pid: pid, cache: &cache)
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
