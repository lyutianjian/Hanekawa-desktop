import AppKit

// Holds the foreground while the separate Electron fixture is driven over AX.
@main struct ForegroundFixture {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let window = NSWindow(contentRect: NSRect(x: 60, y: 60, width: 250, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "Hanekawa focus fixture"
        window.makeKeyAndOrderFront(nil)
        app.activate(ignoringOtherApps: true)
        let status = URL(fileURLWithPath: CommandLine.arguments[1])
        let timer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
            try? Data((NSRunningApplication.current.isActive ? "active" : "inactive").utf8).write(to: status, options: .atomic)
        }
        withExtendedLifetime((window, timer)) { app.run() }
    }
}
