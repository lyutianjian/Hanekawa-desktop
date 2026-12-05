import AppKit

// The real driver with a private pasteboard shared only with this test app.
@main struct PasteFixtureBridge {
    @MainActor static func main() async {
        let directory = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent().lastPathComponent
        let board = NSPasteboard(name: NSPasteboard.Name("org.hanekawa.fixture." + directory))
        await Main.serve(AppSession(pasteboard: { board }))
    }
}
