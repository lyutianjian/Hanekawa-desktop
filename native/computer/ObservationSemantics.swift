import AppKit
import Foundation
import ApplicationServices

// Only a destination *hint*, never an address to open. Do not decode escapes,
// resolve relative URLs, consult the file system or retain arbitrary path IDs.
private let destinationRoles: Set<String> = ["AXLink", "AXWebArea", "AXDocument"]
// Keep this grammar in sync with nativeSchema.ts. Only numbered content
// routes may carry a short numeric reply anchor. Never copy arbitrary slugs.
private let publicRoute = try! NSRegularExpression(pattern: #"^/(?:about|blog|contact|docs|faq|help|home|login|news|pricing|privacy|search|settings|support|terms|termsofservice|providers|friends|award|ruling|sitemap[.]xml|categor(?:y|ies)/(?:daily|general|help|news|tech|market|feedback|discussion|info|review|trade|carpool|promotion|life|dev|photo-share|expose|inside|sandbox)|space/[1-9][0-9]{0,8}|page/[1-9][0-9]{0,4})$"#)
private let numberedContent = try! NSRegularExpression(pattern: #"^/(?:post-[1-9][0-9]{0,8}(?:-[1-9][0-9]{0,4})?|(?:posts|topics|articles)/[1-9][0-9]{0,8})$"#)
private let replyAnchor = try! NSRegularExpression(pattern: #"^#(?:0|[1-9][0-9]{0,4})$"#)
private let domainPattern = try! NSRegularExpression(pattern: #"^(?:[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?\.){1,3}[a-z]{2,16}$"#)
private let privateSuffixes: Set<String> = ["localhost", "local", "internal", "lan", "onion", "home", "arpa"]

private func destinationHint(_ source: String) -> String? {
    guard source.utf8.count <= 2048,
          source.utf8.allSatisfy({ (33...126).contains($0) && $0 != 92 }),
          let delimiter = source.range(of: "://"),
          ["http", "https"].contains(source[..<delimiter.lowerBound].lowercased()) else { return nil }
    let target = source[delimiter.upperBound...]
    let destination = target.prefix { $0 != "?" && $0 != "#" }
    let domain = destination.prefix { $0 != "/" }.lowercased()
    // Reject userinfo, IPs, port overrides, private names and escaped authorities.
    guard domain.utf8.count <= 80, domainPattern.firstMatch(in: domain, range: NSRange(domain.startIndex..., in: domain)) != nil,
          let suffix = domain.split(separator: ".").last, !privateSuffixes.contains(String(suffix)) else { return nil }
    let path = String(destination.dropFirst(domain.utf8.count))
    if path.isEmpty || path == "/" { return domain }
    let range = NSRange(path.startIndex..., in: path)
    if publicRoute.firstMatch(in: path, range: range) != nil { return domain + path }
    guard numberedContent.firstMatch(in: path, range: range) != nil else { return domain + "/…" }
    if let hash = target.firstIndex(of: "#") {
        let fragment = String(target[hash...])
        if replyAnchor.firstMatch(in: fragment, range: NSRange(fragment.startIndex..., in: fragment)) != nil {
            return domain + path + fragment
        }
    }
    return domain + path
}

// Optional hints are not a second channel for raw AXValue, file paths, URLs,
// credentials or invisible direction/line controls. Omit rather than partially
// quoting opaque, very long or malformed fields.
private let unsafeHint = try! NSRegularExpression(pattern:
    #"[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff/\\:@%=?#]|(?i)(?:bearer|password|secret|token|api[-_]?key)|[A-Za-z0-9_-]{32}"#)
// Match local paths even in quotes, markdown links and punctuation-delimited
// records. A field may contain credential assignments with optional whitespace
// or quoted keys; scan the source, not a page starting after the assignment.
private let mirroredAddress = try! NSRegularExpression(pattern:
    #"(?i)(?:://|(?:(?:^|[^\p{L}\p{N}_])(?:mailto|file|javascript|data|tel|blob):|/(?:Users|private|Volumes|home|var|tmp|etc|opt|root|Library|System|Applications|usr)/|~/|[a-z]:\\|\\\\)\S|[a-z0-9]\.[a-z]{2,63}(?::\d{1,5})?[/#?]\S|[?&#][^\s=]{1,96}=|(?:bearer\s+|(?:token|password|secret|api[_ -]?key)["']?\s*[:=]\s*)\S)"#)
// Ordinary strings with no punctuation or whitespace cannot match the URL
// patterns. The schemeless check above starts at just the last host label;
// avoid restarting a multi-label DNS expression at every character.
private func needsAddressScan(_ text: String) -> Bool {
    text.utf8.contains { byte in
        switch byte {
        case 48...57, 65...90, 97...122, 45, 95: return false // ASCII words
        default: return true
        }
    }
}

private let controlIdentifier = try! NSRegularExpression(pattern:
    #"^[A-Za-z]{2,22}[._-]?(?:Button|Field|Menu|Item|Toggle|Control|Slider|Tab|Picker|Search|Action)$"#,
    options: .caseInsensitive)

private func hintText(_ raw: String, limit: Int) -> String? {
    guard !raw.isEmpty, raw.utf16.count <= limit, unsafeHint.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)) == nil else { return nil }
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return text.rangeOfCharacter(from: .letters) == nil ? nil : text
}

private let inputRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
private let controlRoles: Set<String> = inputRoles.union([
    "AXButton", "AXCheckBox", "AXRadioButton", "AXSwitch", "AXLink", "AXMenuItem", "AXPopUpButton",
    "AXMenuButton", "AXDisclosureTriangle", "AXSlider", "AXIncrementor", "AXTab", "AXUnknown",
])
private let toggleRoles: Set<String> = ["AXCheckBox", "AXRadioButton", "AXSwitch", "AXCheckBoxMenuItem", "AXRadioButtonMenuItem"]

extension NodeAttributes {
    var observationTarget: String? {
        destinationRoles.contains(text(kAXRoleAttribute)) ? rawTarget : nil
    }

    private var rawTarget: String? {
        let target = self[kAXURLAttribute]
        if let url = target as? NSURL { return url.relativeString }
        return target as? String
    }

    // Only for screening: a relative NSURL may be echoed as a resolved
    // path. Never use the resolved spelling for the display hint.
    fileprivate var screeningTargets: [String] {
        guard let raw = rawTarget else { return [] }
        guard let absolute = (self[kAXURLAttribute] as? NSURL)?.absoluteString,
              !raw.utf8.elementsEqual(absolute.utf8) else { return [raw] }
        return [raw, absolute]
    }

    // A known absence allows ordinary text. A transient AX failure, invalid
    // wire type or malformed URL cannot establish that an opaque string is
    // not a mirrored target. In that case never exceed the original preview.
    fileprivate var textTargetKnown: Bool {
        if absentAXAttribute(self[kAXURLAttribute]) { return true }
        let targets = screeningTargets
        return !targets.isEmpty && targets.allSatisfy { target in
            guard !target.isEmpty, target.utf8.count <= 2048,
                  let parsed = URLComponents(string: target), parsed.string == target else { return false }
            if let scheme = parsed.scheme?.lowercased(), scheme == "http" || scheme == "https" {
                return parsed.host?.isEmpty == false
            }
            return true
        }
    }

    // Screening uses the relative spelling, while the base may independently
    // change the destination. Include both, even on non-link roles. Hash exact
    // bytes locally; neither raw URLs nor their digests cross the wire.
    var targetFingerprint: String? {
        if absentAXAttribute(self[kAXURLAttribute]) { return nil }
        guard var relative = rawTarget else { return "unknown-target" }
        var hash = Hasher()
        hash.combine(relative.utf8.count)
        relative.withUTF8 { hash.combine(bytes: UnsafeRawBufferPointer($0)) }
        if var absolute = (self[kAXURLAttribute] as? NSURL)?.absoluteString {
            absolute.withUTF8 { hash.combine(bytes: UnsafeRawBufferPointer($0)) }
        }
        return String(hash.finalize())
    }

    // Local post-action evidence needs more than a sanitized URL hint.
    // Bind document identity (and therefore its descendants) to the exact
    // private destination, without publishing the digest or reading it again.
    // Missing/invalid evidence disables the optimization, never the AX read.
    var observationKey: (key: [String], allowsLocal: Bool) {
        let key = structuralKey
        guard !secure else { return (key, false) }
        let subrole = text(kAXSubroleAttribute).lowercased()
        let role = text(kAXRoleAttribute)
        let ordinary = (absentAXAttribute(self[kAXModalAttribute]) || flag(kAXModalAttribute) == false)
            && !["dialog", "sheet", "alert", "popover"].contains(where: { subrole.contains($0) })
            && !["AXDialog", "AXSheet", "AXAlert", "AXPopover", "AXMenu", "AXSystemDialog"].contains(role)
        guard role == "AXWebArea" || role == "AXDocument" else { return (key, ordinary) }
        guard textTargetKnown, let raw = observationTarget, destinationHint(raw) != nil,
              let fingerprint = targetFingerprint else { return (key, false) }
        return (key + [fingerprint], ordinary)
    }

    // Display strings alone cannot distinguish empty text from a missing,
    // redacted or numeric AXValue. Use only the attributes already read.
    // No raw value, hidden state or digest is added to the receipt.
    func exactControlState(_ content: ObservationContent) -> Bool {
        guard !secure, content.clipped.isEmpty, flag(kAXEnabledAttribute) == true else { return false }
        let role = text(kAXRoleAttribute)
        let value = self[kAXValueAttribute]
        if inputRoles.contains(role) {
            guard absentAXAttribute(self[kAXURLAttribute]), let raw = value as? NSString,
                  raw.length == content.value.utf16.count else { return false }
            return content.value.utf16.enumerated().allSatisfy { raw.character(at: $0.offset) == $0.element }
        }
        guard ["AXSwitch", "AXCheckBox", "AXRadioButton"].contains(role),
              let checked = content.hints["checked"] as? Bool,
              content.value.isEmpty || content.value == (checked ? "1" : "0") else { return false }
        // Reject conflicts (including CFBoolean AXValue, invisible in
        // the ordinary value string), mixed states and malformed flags.
        for name in ["AXChecked", kAXValueAttribute] where !absentAXAttribute(self[name]) {
            if flag(name) != checked { return false }
        }
        return absentAXAttribute(self[kAXSelectedAttribute]) || flag(kAXSelectedAttribute) == checked
    }

    private func flag(_ name: String) -> Bool? {
        guard let value = self[name] as? NSNumber else { return nil }
        switch value.doubleValue {
        case 0: return false
        case 1: return true
        default: return nil
        }
    }

    static func mirrors(_ text: String, target: String) -> Bool {
        guard !target.isEmpty else { return false }
        // A one-character relative destination (e.g. "#") is not evidence
        // against an ordinary label such as "Issue #42".
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == target { return true }
        // A provider may strip the origin while keeping an entire signed
        // path, query or fragment. Ordinary slash labels remain intact.
        if trimmed.contains("?") || trimmed.contains("#") {
            if trimmed.hasPrefix("/") || (trimmed.utf8.count > 1 && target.hasSuffix(trimmed)) { return true }
        }
        if target.utf8.count > 1 && target.utf8.count <= 2048 {
            // Long text can embed a short custom scheme, or just the
            // path/fragment of an absolute URL after unrelated prose.
            if target.contains(where: { ":/?#".contains($0) }) && text.contains(target) { return true }
            if target.contains("://"), let parts = URLComponents(string: target) {
                let path = parts.percentEncodedPath
                if path.count > 1 || parts.query != nil || parts.fragment != nil {
                    let suffix = path + (parts.percentEncodedQuery.map { "?" + $0 } ?? "")
                        + (parts.percentEncodedFragment.map { "#" + $0 } ?? "")
                    if suffix.utf8.count > 1 && text.contains(suffix) { return true }
                }
            }
        }
        let prefix = String(decoding: target.utf8.prefix(1024), as: UTF8.self)
        return prefix.utf8.count >= 12 && text.contains(prefix)
    }

    private func mirrorsTarget(_ text: String) -> Bool {
        screeningTargets.contains { Self.mirrors(text, target: $0) }
    }

    // Inspect the entire field before offering a continuation, never just a
    // page (a signed URL or credential can straddle any page boundary).
    private func unsafeAddress(_ raw: String) -> Bool {
        mirrorsTarget(raw) || (needsAddressScan(raw) &&
            mirroredAddress.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)) != nil)
    }

    // A selected suffix must not sidestep the complete-field screening
    // used by read_text, even when the selection itself is very short.
    func permitsSelection(_ selected: String, in source: String, ancestors: TextAncestors) -> Bool {
        !secure && textReadEnabled && textTargetKnown && source.utf16.count <= maxTextSource &&
            [source, selected].allSatisfy { !unsafeAddress($0) && ancestors.permits($0) }
    }

    var observationContent: ObservationContent { projectContent(ancestors: TextAncestors()) }

    func projectContent(ancestors: TextAncestors?) -> ObservationContent {
        guard !secure else { return ObservationContent(label: "[secure field]", value: "[redacted]") }
        let role = text(kAXRoleAttribute)
        let destination = destinationRoles.contains(role)
        let body = ["AXStaticText", "AXTextArea", "AXTextField", "AXDocument", "AXParagraph"].contains(role)
        var content = ObservationContent()
        func project(_ field: String, _ raw: String) -> String {
            let limit = field == "value" ? 200 : 100
            let bodyLimit = field == "value" ? 480 : 240
            guard !raw.isEmpty else { return "" }
            let total = raw.utf16.count
            let long = total > limit
            var readable = false
            if destination || long {
                // No additional text from uninspectable sources. Keep at most
                // the old preview and check across its boundary as before.
                let prefix = String(decoding: raw.utf8.prefix(1024), as: UTF8.self)
                if unsafeAddress(prefix) {
                    if long { content.clip(field, shown: 0, total: total) }
                    return ""
                }
                readable = long && textReadEnabled && textTargetKnown && total <= maxTextSource
                    && !unsafeAddress(raw) && ancestors?.permits(raw) == true
            }
            let preview = boundedText(raw, limit: readable && body ? bodyLimit : limit)
            let shown = preview.utf16.count
            if shown < total {
                content.clip(field, shown: shown, total: total, source: readable ? raw : nil)
            }
            return preview
        }
        let rawTitle = text(kAXTitleAttribute), rawDescription = text(kAXDescriptionAttribute)
        // Distinct strings can share the entire visible prefix.
        let title = project("title", rawTitle)
        let description = rawTitle.utf8.elementsEqual(rawDescription.utf8) ? "" : project("description", rawDescription)
        let label = [title, description].filter { !$0.isEmpty }.joined(separator: " ")
        let value = project("value", text(kAXValueAttribute))
        var hints: [String: Any] = [:]
        if let raw = observationTarget, let hint = destinationHint(raw) { hints["url"] = hint }
        if flag(kAXSelectedAttribute) == true { hints["selected"] = true }
        if webLoading || flag(kAXElementBusyAttribute) == true || flag("AXBusy") == true { hints["busy"] = true }
        if controlRoles.contains(role) || ["AXGroup", "AXRow", "AXCell", "AXOutline", "AXTreeItem"].contains(role),
           let expanded = flag(kAXExpandedAttribute) ?? (role == "AXRow" ? flag(kAXDisclosingAttribute) : nil) {
            hints["expanded"] = expanded
        }
        if toggleRoles.contains(role) || role == "AXMenuItem" || role == "AXButton" {
            let attribute = self["AXChecked"] is NSNumber ? "AXChecked" : kAXValueAttribute
            if attribute == "AXChecked" || toggleRoles.contains(role) {
                if let checked = flag(attribute) { hints["checked"] = checked }
                else if let number = self[attribute] as? NSNumber, [-1, 2].contains(number.doubleValue) {
                    hints["checked"] = "mixed"
                }
            }
        }
        func distinct(_ key: String, limit: Int) -> String? {
            guard let raw = self[key] as? String, let hint = hintText(raw, limit: limit),
                  hint != label, hint != value, !mirrorsTarget(hint) else { return nil }
            return hint
        }
        if inputRoles.contains(role), value.isEmpty, let placeholder = distinct(kAXPlaceholderValueAttribute, limit: 80) {
            hints["placeholder"] = placeholder
        } else if role == "AXGroup", label.isEmpty, let help = distinct(kAXHelpAttribute, limit: 96) {
            hints["help"] = help
        } else if controlRoles.contains(role), label.isEmpty {
            if let help = distinct(kAXHelpAttribute, limit: 96) { hints["help"] = help }
            else if let id = distinct(kAXIdentifierAttribute, limit: 32), id.utf8.allSatisfy({ $0 < 128 }),
                    controlIdentifier.firstMatch(in: id, range: NSRange(id.startIndex..., in: id)) != nil {
                hints["identifier"] = id
            }
        }
        // Most role descriptions repeat the standard role verbatim. Prefer
        // specialized roles such as “search field”, “switch” or “tab”.
        if (controlRoles.contains(role) || role == "AXGroup") &&
            (role == "AXUnknown" || !text(kAXSubroleAttribute).isEmpty || (role != "AXGroup" && label.isEmpty && hints.isEmpty)),
           let kind = distinct(kAXRoleDescriptionAttribute, limit: 40),
           !isDefaultRoleDescription(kind),
           kind != hints["help"] as? String, kind != hints["placeholder"] as? String {
            hints["kind"] = kind
        }
        content.label = label
        content.value = value
        content.hints = hints
        return content
    }
}

// An ordinary document URL does not block its entire subtree. Screen
// only for actual echoes, keeping raw targets local to one AX sample.
struct TextAncestors {
    private var targets: [String] = []
    private(set) var fingerprints: [String] = []

    mutating func include(_ node: NodeAttributes) throws {
        guard !node.secure, node.textReadEnabled, node.textTargetKnown else {
            throw failure("UNSUPPORTED", "Cannot verify text ancestor state.")
        }
        if let hash = node.targetFingerprint {
            // At most two spellings per parent (bounded ancestry); avoid repeated
            // full-text scans for a URL repeated on nested AX wrappers.
            for target in node.screeningTargets where !targets.contains(where: { $0.utf8.elementsEqual(target.utf8) }) {
                targets.append(target)
            }
            fingerprints.append(hash)
        }
    }
    func permits(_ text: String) -> Bool {
        !targets.contains { NodeAttributes.mirrors(text, target: $0) }
    }
}

// Production projection, with synthetic CF values only. No GUI or network access.
func testObservationSemantics() -> [[String: Any]] {
    func sample(_ role: String, _ fields: [String: Any]) -> NodeAttributes {
        var values = fields.mapValues { $0 as CFTypeRef }
        values[kAXRoleAttribute] = role as CFTypeRef
        return NodeAttributes(fixture: values)
    }
    for pair: [CFTypeRef] in [["AXSecureTextField" as CFString, NSNull()], ["AXTextField" as CFString, "AXSecureTextField" as CFString]] {
        var reads = 0
        let field = NodeAttributes(read: { names in
            reads += 1
            precondition(names as? [String] == ["AXRole", "AXSubrole"])
            return pair
        })
        precondition(reads == 1 && field.secure && field.observationContent.hints.isEmpty)
    }
    for status in [AXError.attributeUnsupported, .noValue, .cannotComplete] {
        var error = status
        let sentinel = AXValueCreate(.axError, &error)!
        var reads = 0
        let field = NodeAttributes(read: { names in
            reads += 1
            return (names as! [String]).map { name -> CFTypeRef in
                if name == "AXRole" { return "AXTextField" as CFString }
                if name == "AXSubrole" { return sentinel }
                return NSNull()
            }
        })
        precondition(field.privacyUnknown == (status == .cannotComplete))
        let group = sample("AXGroup", ["AXIdentifier": sentinel])
        precondition(group.preserveAXBoundary(actionsKnown: true) == (status == .cannotComplete))
        precondition(reads == (field.privacyUnknown ? 1 : 2))
    }
    var calls = 0
    let replaced = NodeAttributes(read: { names in
        calls += 1
        return (names as! [String]).map { name -> CFTypeRef in
            if name == "AXRole" { return "AXTextField" as CFString }
            if name == "AXSubrole" { return calls == 2 ? "AXSecureTextField" as CFString : NSNull() }
            return "never expose" as CFString
        }
    })
    precondition(calls == 2 && replaced.secure && replaced.text(kAXValueAttribute).isEmpty)
    for (path, expected) in [
        ("/categories/info", "/categories/info"), ("/categories/photo-share", "/categories/photo-share"),
        ("/space/12345?session=test#private", "/space/12345"), ("/space/1234567890", "/…"),
        ("/space/me", "/…"), ("/post-1128887-1#0", "/post-1128887-1#0"),
        ("/post-1128887-1#01", "/post-1128887-1"),
        ("/categories/daily", "/categories/daily"), ("/post-1128887-2", "/post-1128887-2"),
        ("/post-1128887-1?token=private#7", "/post-1128887-1#7"), ("/topics/42#3", "/topics/42#3"),
        ("/posts/42#7&secret", "/posts/42"), ("/posts/42#123456", "/posts/42"),
        ("/categories/private", "/…"), ("/post-1234567890-2#7", "/…"), ("/posts/42%2Fkey", "/…"),
        ("/posts/42/reset#7", "/…"), ("/docs#7", "/docs"),
    ] {
        precondition(destinationHint("https://example.org" + path) == "example.org" + expected)
    }
    let raw = "https://Docs.example.org/about?session=private&other=unknown#access_token=secret"
    let link = sample("AXLink", ["AXURL": NSURL(string: raw)!, "AXTitle": "关于本站", "AXDescription": raw, "AXValue": raw])
    let content = link.observationContent
    precondition(content.label == "关于本站" && content.value.isEmpty && content.hints["url"] as? String == "docs.example.org/about")
    for role in ["AXWebArea", "AXDocument"] {
        let page = sample(role, ["AXURL": raw])
        let next = sample(role, ["AXURL": raw + "x"])
        precondition(page.observationContent.hints["url"] as? String == next.observationContent.hints["url"] as? String)
        precondition(page.observationKey.allowsLocal && page.observationKey.key != next.observationKey.key)
        precondition(page.observationKey.key == sample(role, ["AXURL": raw]).observationKey.key)
        precondition(!sample(role, [:]).observationKey.allowsLocal)
        precondition(!sample(role, ["AXURL": "file:///tmp/private"]).observationKey.allowsLocal)
    }
    func exact(_ role: String, _ fields: [String: Any]) -> Bool {
        let node = sample(role, fields.merging(["AXEnabled": true]) { existing, _ in existing })
        return node.exactControlState(node.observationContent)
    }
    precondition(exact("AXTextField", ["AXValue": ""]))
    precondition(exact("AXTextArea", ["AXValue": "A😀e\u{301}"]))
    precondition(!exact("AXTextField", [:]))
    precondition(!exact("AXTextField", ["AXValue": 23]))
    precondition(!exact("AXTextField", ["AXValue": "abc", "AXEnabled": false]))
    precondition(!exact("AXTextField", ["AXValue": raw, "AXURL": raw]))
    precondition(!exact("AXTextField", ["AXValue": String(repeating: "a", count: 481)]))
    precondition(!exact("AXSecureTextField", ["AXValue": ""]))
    precondition(exact("AXSwitch", ["AXValue": true]))
    precondition(exact("AXRadioButton", ["AXValue": 0, "AXSelected": false]))
    precondition(exact("AXRadioButton", ["AXValue": 1, "AXSelected": true]))
    precondition(!exact("AXRadioButton", ["AXValue": 1, "AXSelected": false]))
    precondition(!exact("AXCheckBox", ["AXChecked": 1, "AXValue": false]))
    precondition(!exact("AXCheckBox", ["AXChecked": 2]))
    precondition(!exact("AXButton", ["AXChecked": 1]))
    precondition(sample("AXTextField", [:]).observationKey.allowsLocal)
    precondition(!sample("AXGroup", ["AXModal": true]).observationKey.allowsLocal)
    precondition(!sample("AXWindow", ["AXSubrole": "AXSystemDialog"]).observationKey.allowsLocal)
    let sameRelative = "docs"
    let baseA = NSURL(string: sameRelative, relativeTo: URL(string: "https://a.example.org/"))!
    let baseB = NSURL(string: sameRelative, relativeTo: URL(string: "https://b.example.org/"))!
    precondition(sample("AXLink", ["AXURL": baseA]).staticFingerprint != sample("AXLink", ["AXURL": baseB]).staticFingerprint)
    precondition(sample("AXLink", ["AXURL": baseA]).observationContent.hints.isEmpty)
    precondition(sample("AXLink", ["AXURL": baseA]).screeningTargets.count == 2)
    let changed = sample("AXLink", ["AXURL": raw + "x", "AXTitle": "关于本站", "AXDescription": raw, "AXValue": raw])
    precondition(link.staticFingerprint != changed.staticFingerprint && link.structuralKey == changed.structuralKey)
    precondition(sample("AXWebArea", ["AXURL": "https://example.org/reset/secret"]).observationContent.hints["url"] as? String == "example.org/…")
    precondition(sample("AXDocument", ["AXURL": "http://example.org/"]).observationContent.hints["url"] as? String == "example.org")
    for target in ["file:///Users/name/Private", "mailto:user@example.org", "data:text/plain,test", "javascript:go()",
                   "custom:private", "/Users/name/key", String(repeating: "ABC", count: 512), "https://user:pass@example.org/", "https://@example.org",
                   "https://evil%40example.org/", "https://localhost/", "https://123.0.0.1", "https://host.local/",
                   "https://x.test\\@example.org", "https://example.org\u{202e}/x", "https://example.org/" + String(repeating: "a", count: 2100)] {
        let hidden = sample("AXLink", ["AXURL": target, "AXTitle": target, "AXValue": target, "AXHelp": target]).observationContent
        precondition(hidden.hints.isEmpty && hidden.label.isEmpty && hidden.value.isEmpty)
    }
    for hint in ["file:///Users/me", "https://example.org/?key=secret", "C:\\private", "s3:private", "token=123",
                 "Bearer credential", "x\u{0085}y", "x\u{2028}y", "x\u{2029}y", "x\u{202e}y", String(repeating: "😀", count: 49)] {
        precondition(sample("AXButton", ["AXHelp": hint]).observationContent.hints.isEmpty)
    }
    precondition(sample("AXLink", ["AXTitle": "Help / Support", "AXURL": raw]).observationContent.label == "Help / Support")
    let longLabel = String(repeating: "a", count: 1024)
    precondition(!needsAddressScan(longLabel))
    precondition(sample("AXLink", ["AXTitle": longLabel]).observationContent.label == String(longLabel.prefix(100)))
    let mixed = String(repeating: "文", count: 99) + "https://example.org?secret=x" + longLabel
    precondition(sample("AXLink", ["AXTitle": mixed]).observationContent.label.isEmpty)
    for label in ["PR:123", "Title:播报", "/r/swift", "Help / Support"] {
        let plain = sample("AXLink", ["AXTitle": label, "AXValue": label]).observationContent
        precondition(plain.label == label && plain.value == label)
        precondition(sample("AXWebArea", ["AXDescription": label, "AXURL": raw]).observationContent.label == label)
    }
    for target in ["https://user:pass@host.org/path", "file:///Users/alice", "/Users/alice/key", "Bearer credential", "x?token=secret"] {
        precondition(sample("AXLink", ["AXDescription": target]).observationContent.label.isEmpty)
    }
    let echoes = ["example.org/auth#session123", "example.org/docs?private", "ABC123456789DEF", "/reset#secret"].map { echo in
        let target = echo.hasPrefix("/") ? "https://example.org/reset#secret" : echo.contains(".") ? "https://example.org/auth#session123" : echo
        let node = sample("AXLink", ["AXURL": target, "AXTitle": echo, "AXHelp": echo, "AXDescription": echo, "AXValue": echo])
        let projected = node.observationContent
        precondition(projected.label.isEmpty && projected.value.isEmpty && projected.hints["help"] == nil)
        return node
    }
    precondition(sample("AXLink", ["AXURL": "#", "AXTitle": "Issue #42"]).observationContent.label == "Issue #42")
    let button = sample("AXButton", ["AXHelp": "重新加载此页面", "AXIdentifier": "reloadButton", "AXURL": raw]).observationContent
    precondition(button.label.isEmpty && button.hints.count == 1 && button.hints["help"] as? String == "重新加载此页面")
    precondition(sample("AXButton", ["AXIdentifier": "saveButton"]).observationContent.hints["identifier"] as? String == "saveButton")
    precondition(sample("AXButton", ["AXIdentifier": "550e8400-e29b-41d4-a716-446655440000"]).observationContent.hints.isEmpty)
    for name in ["AXHelp", "AXPlaceholderValue", "AXRoleDescription"] {
        let role = name == "AXPlaceholderValue" ? "AXTextField" : "AXButton"
        let save = sample(role, [name: "Save"]), delete = sample(role, [name: "Delete"])
        precondition(save.structuralKey == delete.structuralKey)
        precondition(save.staticFingerprint != delete.staticFingerprint && save.contentFingerprint != delete.contentFingerprint)
    }
    for name in ["AXBusy", "AXElementBusy", "AXChecked", "AXSelected", "AXExpanded", "AXDisclosing"] {
        let off = sample("AXButton", [name: false]), on = sample("AXButton", [name: true])
        precondition(off.staticFingerprint == on.staticFingerprint && off.contentFingerprint != on.contentFingerprint)
    }
    for (unchecked, checked) in [(NSNumber(value: false), NSNumber(value: true)), (NSNumber(value: 0), NSNumber(value: 1))] {
        let off = sample("AXCheckBox", ["AXValue": unchecked]), on = sample("AXCheckBox", ["AXValue": checked])
        precondition(off.observationContent.hints["checked"] as? Bool == false && on.observationContent.hints["checked"] as? Bool == true)
        precondition(off.staticFingerprint == on.staticFingerprint && off.contentFingerprint != on.contentFingerprint)
    }
    let field: [String: Any] = ["AXRoleDescription": "搜索栏", "AXPlaceholderValue": "搜文档 🔍", "AXSubrole": "AXSearchField"]
    let search = sample("AXTextField", field).observationContent
    let filled = sample("AXTextField", field.merging(["AXValue": "search"]) { _, new in new })
    precondition(filled.staticFingerprint == sample("AXTextField", field).staticFingerprint)
    precondition(search.hints["kind"] as? String == "搜索栏" && search.hints["placeholder"] as? String == "搜文档 🔍")
    let password = sample("AXTextField", ["AXSubrole": "AXSecureTextField", "AXValue": "secret", "AXTitle": "secret",
        "AXHelp": "secret", "AXIdentifier": "saveButton", "AXPlaceholderValue": "secret", "AXBusy": true]).observationContent
    precondition(password.label == "[secure field]" && password.value == "[redacted]" && password.hints.isEmpty)
    let row = sample("AXRow", ["AXSelected": true, "AXDisclosing": false, "AXElementBusy": true]).observationContent
    precondition(row.hints["selected"] as? Bool == true && row.hints["expanded"] as? Bool == false && row.hints["busy"] as? Bool == true)
    precondition(sample("AXCheckBox", ["AXValue": -1]).observationContent.hints["checked"] as? String == "mixed")
    precondition(sample("AXRadioButton", ["AXValue": 0]).observationContent.hints["checked"] as? Bool == false)
    precondition(sample("AXCheckBox", ["AXChecked": 2, "AXValue": 0]).observationContent.hints["checked"] as? String == "mixed")
    precondition(sample("AXButton", ["AXChecked": true]).observationContent.hints["checked"] as? Bool == true)
    precondition(sample("AXButton", ["AXRoleDescription": "toggle button"]).observationContent.hints["kind"] as? String == "toggle button")
    precondition(sample("AXStaticText", ["AXExpanded": false, "AXIdentifier": "saveButton", "AXURL": raw]).observationContent.hints.isEmpty)
    precondition(sample("AXSlider", ["AXValue": 1, "AXSelected": false, "AXExpanded": "false", "AXBusy": false]).observationContent.hints.isEmpty)
    let icon = sample("AXImage", ["AXURL": NSURL(string: "https://example.org/icon.png")!])
    precondition(icon.preserveAXBoundary(actionsKnown: true))
    precondition(!icon.preserveAXBoundary(actionsKnown: true, inWeb: true))
    precondition(icon.preserveAXBoundary(actionsKnown: false, inWeb: true))
    let echoIcon = sample("AXImage", ["AXDescription": "Save", "AXHelp": "Save"])
    precondition(!echoIcon.preserveAXBoundary(actionsKnown: true, inWeb: true))
    precondition(sample("AXImage", ["AXDescription": "Save", "AXHelp": "Other"]).preserveAXBoundary(actionsKnown: true, inWeb: true))
    precondition(sample("AXGroup", ["AXHelp": "Like"]).observationContent.hints["help"] as? String == "Like")
    let plain = sample("AXGroup", [:])
    precondition(!plain.preserveAXBoundary(actionsKnown: true) && plain.preserveAXBoundary(actionsKnown: false))
    // Reduced Safari forum sample: AXExpanded and AXDisclosing read as
    // zero on the layout wrapper, link and matching text, but are absent
    // from the supported attribute list.
    let defaults: [String: Any] = ["AXExpanded": false, "AXDisclosing": false]
    for role in ["AXGroup", "AXLink", "AXStaticText", "AXImage"] {
        var fields = defaults
        if role == "AXGroup" { fields["AXSubrole"] = "AXEmptyGroup" }
        fields["AXRoleDescription"] = NSAccessibility.Role(rawValue: role).description(with: nil)
        let raw = sample(role, fields)
        let display = raw.presentation { ["AXRole", "AXRoleDescription"] }
        precondition(!display.preserveAXBoundary(actionsKnown: true) && display.observationContent.hints.isEmpty)
        precondition(!absentAXAttribute(raw[kAXExpandedAttribute]))
        fields["AXRoleDescription"] = role == "AXStaticText" ? "text" : role.dropFirst(2).lowercased()
        let english = sample(role, fields).presentation { ["AXRole", "AXRoleDescription"] }
        precondition(!english.preserveAXBoundary(actionsKnown: true))
    }
    let disclosure = sample("AXGroup", defaults)
    for names: [String]? in [nil, ["AXExpanded"]] {
        let display = disclosure.presentation { names }
        precondition(display.preserveAXBoundary(actionsKnown: true))
        precondition(display.observationContent.hints["expanded"] as? Bool == false)
    }
    let open = sample("AXGroup", ["AXExpanded": true]).presentation { [] }
    precondition(open.observationContent.hints["expanded"] as? Bool == true)
    let collapsed = sample("AXRow", defaults).presentation { ["AXDisclosing"] }
    precondition(collapsed.observationContent.hints["expanded"] as? Bool == false)
    let prefix = String(repeating: "x", count: 99)
    let oversized = String(repeating: "\u{301}", count: 150)
    let boundaries = [
        plain, sample("AXGroup", ["AXSubrole": "AXListItem", "AXRoleDescription": "group"]),
        sample("AXGroup", ["AXIdentifier": "privateRow"]), sample("AXGroup", ["AXDOMIdentifier": "privateForm"]),
        sample("AXGroup", ["AXRoleDescription": "privateRegion"]),
        sample("AXImage", ["AXTitle": "Save", "AXIdentifier": "privateIcon"]),
        sample("AXStaticText", ["AXValue": "Save", "AXIdentifier": "privateCell"]),
        sample("AXStaticText", ["AXTitle": prefix + "😀" + oversized]), sample("AXButton", ["AXTitle": prefix + "👋"]),
    ]
    let examples = [link, sample("AXLink", ["AXTitle": "PR:123", "AXValue": "/r/swift"]),
                    sample("AXWebArea", ["AXTitle": "Title:播报", "AXBusy": true]), sample("AXTextField", field.merging(["AXEnabled": true, "AXValue": ""]) { v, _ in v }),
                    sample("AXSecureTextField", ["AXTitle": "secret", "AXValue": "private"]),
                    sample("AXStaticText", ["AXTitle": "[secure field]", "AXValue": "[redacted]"]),
                    sample("AXTextField", ["AXSubrole": "AXSecureTextField", "AXValue": "private"])] + echoes + boundaries
    let document = sample("AXDocument", ["AXURL": raw, "AXValue": "正文 " + raw + String(repeating: "文", count: 600)])
    let toggles = [sample("AXSwitch", ["AXEnabled": true, "AXValue": true]),
                   sample("AXCheckBox", ["AXEnabled": true, "AXChecked": true, "AXValue": false])]
    return (examples + [document] + toggles).enumerated().map { index, attrs in
        let projection = attrs.observationContent
        var node: [String: Any] = ["index": index, "identity": "n\(index + 1)", "depth": 0, "role": attrs.text(kAXRoleAttribute),
            "label": projection.label, "value": projection.value, "actions": [], "settable": false, "enabled": true, "writableAttributes": []]
        if attrs.secure { node["secure"] = true }
        if attrs.exactControlState(projection) { node["exactState"] = true }
        if !projection.clipped.isEmpty { node["clipped"] = projection.clipped }
        if attrs.preserveAXBoundary(actionsKnown: true) { node["preserve"] = true }
        if !projection.hints.isEmpty { node["hints"] = projection.hints }
        return node
    }
}
