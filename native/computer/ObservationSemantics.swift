import Foundation
import ApplicationServices

// Only a destination *hint*, never an address to open. Do not decode escapes,
// resolve relative URLs, consult the file system or retain arbitrary path IDs.
private let destinationRoles: Set<String> = ["AXLink", "AXWebArea", "AXDocument"]
private let publicRoutes: Set<String> = [
    "about", "blog", "contact", "docs", "faq", "help", "home", "login",
    "news", "pricing", "privacy", "search", "settings", "support", "terms",
]
private let domainPattern = try! NSRegularExpression(pattern: #"^(?:[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?\.){1,3}[a-z]{2,16}$"#)
private let privateSuffixes: Set<String> = ["localhost", "local", "internal", "lan", "onion", "home", "arpa"]

private func destinationHint(_ source: String) -> String? {
    guard source.utf8.count <= 2048,
          source.utf8.allSatisfy({ (33...126).contains($0) && $0 != 92 }),
          let delimiter = source.range(of: "://"),
          ["http", "https"].contains(source[..<delimiter.lowerBound].lowercased()) else { return nil }
    let destination = source[delimiter.upperBound...].prefix { $0 != "?" && $0 != "#" }
    let domain = destination.prefix { $0 != "/" }.lowercased()
    // Reject userinfo, IPs, port overrides, private names and escaped authorities.
    guard domain.utf8.count <= 80, domainPattern.firstMatch(in: domain, range: NSRange(domain.startIndex..., in: domain)) != nil,
          let suffix = domain.split(separator: ".").last, !privateSuffixes.contains(String(suffix)) else { return nil }
    let path = destination.dropFirst(domain.utf8.count)
    if path.isEmpty || path == "/" { return domain }
    return domain + (publicRoutes.contains(String(path.dropFirst())) ? String(path) : "/…")
}

// Optional hints are not a second channel for raw AXValue, file paths, URLs,
// credentials or invisible direction/line controls. Omit rather than partially
// quoting opaque, very long or malformed fields.
private let unsafeHint = try! NSRegularExpression(pattern:
    #"[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff/\\:@%=?#]|(?i)(?:bearer|password|secret|token|api[-_]?key)|[A-Za-z0-9_-]{32}"#)
private let mirroredAddress = try! NSRegularExpression(pattern:
    #"(?i)(?:://|(?:^|\s)(?:(?:mailto|file|javascript|data|tel|blob):|/(?:Users|private|Volumes|home|var|tmp)/|~/|[a-z]:\\|\\\\)\S|[a-z0-9]\.[a-z]{2,63}(?::\d{1,5})?[/#?]\S|[?&#][^\s=]{1,96}=|(?:bearer\s+|(?:token|password|secret|api[_-]?key)=)\S)"#)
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
        guard destinationRoles.contains(text(kAXRoleAttribute)) else { return nil }
        let target = self[kAXURLAttribute]
        if let url = target as? NSURL { return url.relativeString }
        return target as? String
    }

    // Include the base of relative CFURLs in the local stale-ref check, but
    // never resolve those relative targets into a new display hint.
    var targetFingerprint: String? {
        guard let target = observationTarget else { return nil }
        let absolute = (self[kAXURLAttribute] as? NSURL)?.absoluteString ?? target
        return String(absolute.hashValue)
    }

    private func flag(_ name: String) -> Bool? {
        guard let value = self[name] as? NSNumber else { return nil }
        switch value.doubleValue {
        case 0: return false
        case 1: return true
        default: return nil
        }
    }

    private func mirrorsTarget(_ text: String) -> Bool {
        guard let target = observationTarget, !target.isEmpty else { return false }
        // A one-character relative destination (e.g. "#") is not evidence
        // against an ordinary label such as "Issue #42".
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == target { return true }
        // A provider may strip the origin while keeping an entire signed
        // path, query or fragment. Ordinary slash labels remain intact.
        if trimmed.contains("?") || trimmed.contains("#") {
            if trimmed.hasPrefix("/") || (trimmed.utf8.count > 1 && target.hasSuffix(trimmed)) { return true }
        }
        let prefix = String(decoding: target.utf8.prefix(1024), as: UTF8.self)
        return prefix.utf8.count >= 12 && text.contains(prefix)
    }

    // Some accessibility providers also copy the URL into AXTitle, AXValue
    // or AXDescription. Never reintroduce it through one of those fields.
    private func visibleText(_ name: String, destination: Bool) -> String {
        let raw = text(name)
        guard destination, !raw.isEmpty else { return raw }
        // Inspect at most the prefix that could reach the model, plus room
        // for a scheme crossing the display boundary.
        let prefix = String(decoding: raw.utf8.prefix(1024), as: UTF8.self)
        if mirrorsTarget(prefix) { return "" }
        if needsAddressScan(prefix), mirroredAddress.firstMatch(in: prefix, range: NSRange(prefix.startIndex..., in: prefix)) != nil { return "" }
        return raw
    }

    var observationContent: (label: String, value: String, hints: [String: Any]) {
        guard !secure else { return ("[secure field]", "[redacted]", [:]) }
        let role = text(kAXRoleAttribute)
        let destination = destinationRoles.contains(role)
        let label = observationLabel(title: visibleText(kAXTitleAttribute, destination: destination),
                                     description: visibleText(kAXDescriptionAttribute, destination: destination))
        let value = boundedText(visibleText(kAXValueAttribute, destination: destination), limit: 200)
        var hints: [String: Any] = [:]
        if let raw = observationTarget, let hint = destinationHint(raw) { hints["url"] = hint }
        if flag(kAXSelectedAttribute) == true { hints["selected"] = true }
        if flag(kAXElementBusyAttribute) == true || flag("AXBusy") == true { hints["busy"] = true }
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
           kind.replacingOccurrences(of: " ", with: "").lowercased() != role.dropFirst(2).lowercased(),
           kind != hints["help"] as? String, kind != hints["placeholder"] as? String {
            hints["kind"] = kind
        }
        return (label, value, hints)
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
    let raw = "https://Docs.example.org/about?session=private&other=unknown#access_token=secret"
    let link = sample("AXLink", ["AXURL": NSURL(string: raw)!, "AXTitle": "关于本站", "AXDescription": raw, "AXValue": raw])
    let content = link.observationContent
    precondition(content.label == "关于本站" && content.value.isEmpty && content.hints["url"] as? String == "docs.example.org/about")
    let sameRelative = "docs"
    let baseA = NSURL(string: sameRelative, relativeTo: URL(string: "https://a.example.org/"))!
    let baseB = NSURL(string: sameRelative, relativeTo: URL(string: "https://b.example.org/"))!
    precondition(sample("AXLink", ["AXURL": baseA]).staticFingerprint != sample("AXLink", ["AXURL": baseB]).staticFingerprint)
    precondition(sample("AXLink", ["AXURL": baseA]).observationContent.hints.isEmpty)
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
    let plain = sample("AXGroup", [:])
    precondition(!plain.preserveAXBoundary(actionsKnown: true) && plain.preserveAXBoundary(actionsKnown: false))
    let prefix = String(repeating: "x", count: 99)
    let boundaries = [
        plain, sample("AXGroup", ["AXSubrole": "AXListItem", "AXRoleDescription": "group"]),
        sample("AXGroup", ["AXIdentifier": "privateRow"]), sample("AXGroup", ["AXDOMIdentifier": "privateForm"]),
        sample("AXGroup", ["AXRoleDescription": "privateRegion"]),
        sample("AXImage", ["AXTitle": "Save", "AXIdentifier": "privateIcon"]),
        sample("AXStaticText", ["AXValue": "Save", "AXIdentifier": "privateCell"]),
        sample("AXStaticText", ["AXTitle": prefix + "😀"]), sample("AXButton", ["AXTitle": prefix + "👋"]),
    ]
    let examples = [link, sample("AXLink", ["AXTitle": "PR:123", "AXValue": "/r/swift"]),
                    sample("AXWebArea", ["AXTitle": "Title:播报", "AXBusy": true]), sample("AXTextField", field),
                    sample("AXSecureTextField", ["AXTitle": "secret", "AXValue": "private"]),
                    sample("AXStaticText", ["AXTitle": "[secure field]", "AXValue": "[redacted]"]),
                    sample("AXTextField", ["AXSubrole": "AXSecureTextField", "AXValue": "private"])] + echoes + boundaries
    return examples.enumerated().map { index, attrs in
        let projection = attrs.observationContent
        var node: [String: Any] = ["index": index, "identity": "n\(index + 1)", "depth": 0, "role": attrs.text(kAXRoleAttribute),
            "label": projection.label, "value": projection.value, "actions": [], "settable": false, "enabled": true, "writableAttributes": []]
        if attrs.secure { node["secure"] = true }
        if attrs.preserveAXBoundary(actionsKnown: true) { node["preserve"] = true }
        if !projection.hints.isEmpty { node["hints"] = projection.hints }
        return node
    }
}
