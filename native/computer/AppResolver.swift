import AppKit
import CoreServices

struct AppCandidate {
    let bundleID: String
    let name: String
    let bundleName: String?
    let url: URL?
    let names: Set<String>
    let process: NSRunningApplication?

    init(bundleID: String, name: String, bundleName: String? = nil, url: URL? = nil,
         aliases: [String] = [], process: NSRunningApplication? = nil) {
        self.bundleID = bundleID
        self.name = boundedText(name, limit: 200)
        self.bundleName = bundleName
        self.url = url
        self.names = Set((aliases + [name, bundleName ?? ""]).map(AppResolver.nameKey).filter { !$0.isEmpty })
        self.process = process
    }

    func listed() -> [String: Any] {
        var entry: [String: Any] = ["bundleId": bundleID, "name": name, "isRunning": process != nil]
        if let bundleName, bundleName != name { entry["bundleName"] = bundleName }
        if let url { entry["appPath"] = url.path }
        if let process { entry["processId"] = process.processIdentifier }
        return entry
    }

    var launchTarget: [String: Any] {
        ["protocol": protocolVersion, "bundleId": bundleID, "name": name, "appPath": url!.path]
    }

    fileprivate func suggestionRank(for key: String) -> Int? {
        let keys = names.union([AppResolver.nameKey(bundleID)])
        if keys.contains(where: { $0.hasPrefix(key) }) { return 0 }
        if keys.contains(where: { $0.contains(key) }) { return 1 }
        return nil
    }
}

enum AppResolver {
    private static let finder = URL(fileURLWithPath: "/System/Library/CoreServices/Finder.app")
    private static let cryptexRoot = URL(fileURLWithPath: "/System/Volumes/Preboot/Cryptexes/App/System/Applications")
    #if COMPUTER_FIXTURE
    @MainActor static var fixtureApplicationRoot: URL?
    #endif

    @MainActor private static var roots: [URL] {
        #if COMPUTER_FIXTURE
        if let fixtureApplicationRoot { return [fixtureApplicationRoot] }
        #endif
        return [URL(fileURLWithPath: "/Applications"), URL(fileURLWithPath: "/System/Applications"),
                FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications"), cryptexRoot]
    }

    static func canonical(_ url: URL) -> URL {
        url.resolvingSymlinksInPath().standardizedFileURL
    }

    static func nameKey(_ name: String) -> String {
        let trimmed = name.folding(options: [.caseInsensitive, .widthInsensitive], locale: Locale(identifier: "en_US_POSIX"))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.hasSuffix(".app") ? String(trimmed.dropLast(4)).trimmingCharacters(in: .whitespacesAndNewlines) : trimmed
    }

    private static func checkedQuery(_ raw: String) throws -> String {
        let query = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !nameKey(query).isEmpty, query.utf16.count <= 1024, !query.contains("\0"),
              !query.contains("://"), !query.split(separator: "/").contains("..") else {
            throw failure("INVALID_INPUT", "Expected an application name, bundle identifier or .app path.")
        }
        return query
    }

    private static func allowsPath(_ original: URL, _ resolved: URL, bundleID: String, roots: [URL]) -> Bool {
        guard original.pathExtension.lowercased() == "app", resolved.pathExtension.lowercased() == "app" else { return false }
        return (resolved.path == finder.path && bundleID == "com.apple.finder")
            || roots.contains { original.path.hasPrefix($0.path + "/") || resolved.path.hasPrefix($0.path + "/") }
    }

    @MainActor static func launchableBundle(_ url: URL) -> Bundle? {
        let original = url.standardizedFileURL
        let resolved = canonical(original)
        guard let bundle = Bundle(url: resolved), let id = bundle.bundleIdentifier, !id.isEmpty,
              allowsPath(original, resolved, bundleID: id, roots: roots),
              let executable = bundle.executableURL, canonical(executable).path.hasPrefix(resolved.path + "/") else { return nil }
        return bundle
    }

    private static func candidate(bundleID: String, url: URL?, bundle: Bundle?, process: NSRunningApplication? = nil) -> AppCandidate {
        let bundleName = url?.deletingPathExtension().lastPathComponent
        let keys = ["CFBundleDisplayName", "CFBundleName", "CFBundleExecutable"]
        let info = bundle?.infoDictionary
        let localized = bundle?.localizedInfoDictionary
        let spellings = [url, bundle?.bundleURL].compactMap { $0 }
        var displayNames: [String] = []
        var alternates: [String] = []
        for spelling in Set(spellings).sorted(by: { $0.path < $1.path }) {
            guard let item = MDItemCreateWithURL(nil, spelling as CFURL) else { continue }
            if let name = MDItemCopyAttribute(item, kMDItemDisplayName) as? String {
                displayNames.append((name as NSString).pathExtension.lowercased() == "app" ? (name as NSString).deletingPathExtension : name)
            }
            alternates += MDItemCopyAttribute(item, "kMDItemAlternateNames" as CFString) as? [String] ?? []
        }
        if let bundle {
            // Keep English and Chinese names available even when Spotlight has
            // no index for this volume or only returns the current language.
            let localizations = bundle.localizations.filter { $0.hasPrefix("zh") || $0.hasPrefix("en") }
            for language in localizations {
                if let path = bundle.path(forResource: "InfoPlist", ofType: "strings", inDirectory: nil, forLocalization: language),
                   let strings = NSDictionary(contentsOfFile: path) {
                    alternates += keys.compactMap { strings[$0] as? String }
                }
            }
            if let resource = bundle.resourceURL,
               let table = NSDictionary(contentsOf: resource.appendingPathComponent("InfoPlist.loctable")) as? [String: [String: String]] {
                alternates += table.filter { $0.key.hasPrefix("zh") || $0.key.hasPrefix("en") }.values.flatMap { row in
                    keys.compactMap { row[$0] }
                }
            }
        }
        let name = ([process?.localizedName] + displayNames.map(Optional.some) + keys.prefix(2).map { localized?[$0] as? String } + [bundleName])
            .compactMap { $0 }.first(where: { !nameKey($0).isEmpty }) ?? bundleID
        let aliases = displayNames + alternates + keys.compactMap { info?[$0] as? String } + keys.compactMap { localized?[$0] as? String }
        return AppCandidate(bundleID: bundleID, name: name, bundleName: bundleName, url: url, aliases: aliases, process: process)
    }

    @MainActor private static func installed(_ url: URL) -> AppCandidate? {
        guard let bundle = launchableBundle(url), let id = bundle.bundleIdentifier else { return nil }
        return candidate(bundleID: id, url: url, bundle: bundle)
    }

    @MainActor private static func installedApps() -> [AppCandidate] {
        var seen = Set<URL>()
        var urls = roots.flatMap { root -> [URL] in
            guard let entries = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [],
                                                               options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { return [] }
            var apps: [URL] = []
            for case let url as URL in entries where url.pathExtension.lowercased() == "app" {
                apps.append(url)
            }
            return apps.sorted { $0.path < $1.path }
        }
        #if COMPUTER_FIXTURE
        if fixtureApplicationRoot == nil { urls.append(finder) }
        #else
        urls.append(finder)
        #endif
        return urls.filter { seen.insert(canonical($0)).inserted }.compactMap(installed)
    }

    @MainActor private static func runningApps() -> [AppCandidate] {
        NSWorkspace.shared.runningApplications.compactMap { app in
            guard !app.isTerminated, let id = app.bundleIdentifier, !id.isEmpty else { return nil }
            let url = app.bundleURL
            return candidate(bundleID: id, url: url, bundle: url.flatMap(Bundle.init(url:)), process: app)
        }
    }

    private static func ordered(_ a: AppCandidate, _ b: AppCandidate) -> Bool {
        if (a.process != nil) != (b.process != nil) { return a.process != nil }
        return (nameKey(a.name), a.bundleID, a.url?.path ?? "", a.process?.processIdentifier ?? 0)
             < (nameKey(b.name), b.bundleID, b.url?.path ?? "", b.process?.processIdentifier ?? 0)
    }

    private static func suggestions(_ key: String, in apps: [AppCandidate]) -> [AppCandidate] {
        let ranked = apps.compactMap { app in app.suggestionRank(for: key).map { (rank: $0, app: app) } }
        return Array(ranked.sorted { a, b in a.rank == b.rank ? ordered(a.app, b.app) : a.rank < b.rank }.prefix(5).map(\.app))
    }

    @MainActor private static func unique(_ apps: [AppCandidate]) throws -> AppCandidate? {
        guard apps.count <= 1 else {
            throw BridgeFailure(code: "AMBIGUOUS_APP", message: "More than one application matches the query.",
                                candidates: Array(apps.sorted(by: ordered).prefix(5)))
        }
        return apps.first
    }

    @MainActor static func resolve(_ raw: String, launchOnly: Bool = false) throws -> AppCandidate {
        let query = try checkedQuery(raw)
        let running = launchOnly ? [] : runningApps()
        if query.hasPrefix("/") || query.hasPrefix("~/") {
            let url = URL(fileURLWithPath: (query as NSString).expandingTildeInPath).standardizedFileURL
            let path = canonical(url).path
            let matches = running.filter { $0.url.map { canonical($0).path == path } == true }
            if let result = try unique(matches) ?? installed(url) { return result }
            throw failure("APP_NOT_FOUND", "No running or launchable application matches this path.")
        }
        let key = nameKey(query)
        let regular = running.filter { $0.process?.activationPolicy == .regular }
        let ids = running.filter { $0.bundleID.caseInsensitiveCompare(query) == .orderedSame }
        let regularIDs = ids.filter { $0.process?.activationPolicy == .regular }
        if let result = try unique(regularIDs.isEmpty ? ids : regularIDs) { return result }
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: query),
           let result = installed(url), result.bundleID.caseInsensitiveCompare(query) == .orderedSame { return result }

        let runningMatches = regular.filter { $0.names.contains(key) }
        if !query.contains("."), let result = try unique(runningMatches) { return result }
        let installed = installedApps()
        if let result = try unique(installed.filter { $0.bundleID.caseInsensitiveCompare(query) == .orderedSame }) { return result }
        if let result = try unique(runningMatches) { return result }
        // Preserve name binding for agents with an application window, such as menu bar apps.
        if let result = try unique(running.filter { $0.names.contains(key) }) { return result }
        if let result = try unique(installed.filter { $0.names.contains(key) }) { return result }

        let paths = Set(running.compactMap { $0.url.map { canonical($0).path } })
        let candidates = suggestions(key, in: regular + installed.filter { $0.url.map { !paths.contains(canonical($0).path) } == true })
        throw BridgeFailure(code: "APP_NOT_FOUND", message: "No application matches the query exactly.", candidates: candidates)
    }

    @MainActor static func listApps(includeLaunchable: Bool) -> [[String: Any]] {
        let running = runningApps().filter { $0.process?.activationPolicy == .regular }
        let paths = Set(running.compactMap { $0.url.map { canonical($0).path } })
        let installed = includeLaunchable ? installedApps().filter { $0.url.map { !paths.contains(canonical($0).path) } == true } : []
        return Array((running + installed).sorted(by: ordered).prefix(500).map { $0.listed() })
    }

    @MainActor static func selfTest() {
        let safari = AppCandidate(bundleID: "com.apple.Safari", name: "Safari浏览器", bundleName: "Safari", aliases: ["浏览器", "browser"])
        let notes = AppCandidate(bundleID: "com.apple.Notes", name: "备忘录", bundleName: "Notes")
        precondition(safari.names.contains(nameKey("　ＳＡＦＡＲＩ.App　")) && safari.names.contains(nameKey("浏览器")))
        precondition(notes.names.contains(nameKey("备忘录")) && notes.names.contains(nameKey("notes")))
        precondition(suggestions("brow", in: [notes, safari]).map(\.bundleID) == ["com.apple.Safari"])
        let otherNotes = AppCandidate(bundleID: "other.notes", name: "备忘录", bundleName: "Notes")
        do {
            _ = try unique([notes, otherNotes].filter { $0.names.contains(nameKey("Notes")) })
            preconditionFailure("Expected ambiguous application names")
        } catch let error as BridgeFailure {
            precondition(error.code == "AMBIGUOUS_APP" && error.candidates.count == 2)
        } catch { preconditionFailure("Unexpected application resolution error") }
        let systemSafari = cryptexRoot.appendingPathComponent("Safari.app")
        precondition(allowsPath(systemSafari, systemSafari, bundleID: safari.bundleID, roots: [cryptexRoot]))
        precondition(allowsPath(finder, finder, bundleID: "com.apple.finder", roots: []))
        precondition(!allowsPath(finder, finder, bundleID: "other.finder", roots: []))
        let core = finder.deletingLastPathComponent().appendingPathComponent("Other.app")
        precondition(!allowsPath(core, core, bundleID: "other.app", roots: []))
        let escaped = URL(fileURLWithPath: "/ApplicationsOther/Example.app")
        precondition(!allowsPath(escaped, escaped, bundleID: "example.app", roots: [URL(fileURLWithPath: "/Applications")]))
    }
}
