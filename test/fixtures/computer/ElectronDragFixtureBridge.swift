import AppKit

@main struct ElectronDragFixtureBridge {
    @MainActor static func main() {
        let root = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath().deletingLastPathComponent()
        AppResolver.fixtureApplicationRoot = root
        if CommandLine.arguments.dropFirst().first == ElectronDragRelay.argument {
            ElectronDragRelay.run(CommandLine.arguments)
        }
        Main.run { AppSession() }
    }
}
