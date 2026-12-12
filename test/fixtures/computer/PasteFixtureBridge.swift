import AppKit

// The real driver with a private pasteboard shared only with this test app.
@main struct PasteFixtureBridge {
    @MainActor static func main() {
        let directory = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent().lastPathComponent
        let name = NSPasteboard.Name("org.hanekawa.fixture." + directory)
        if CommandLine.arguments.count == 1 {
            Main.run { AppSession(pasteboard: { NSPasteboard(name: name) }) }
            return
        }

        // Run outside the serving process to model independent clipboard ownership.
        let board = NSPasteboard(name: name)
        switch Array(CommandLine.arguments.dropFirst()) {
        case ["seed"]:
            let item = NSPasteboardItem()
            precondition(item.setString("fixture original", forType: .string))
            precondition(item.setString("<b>fixture original</b>", forType: .html))
            let second = NSPasteboardItem()
            precondition(second.setString("second item", forType: .string))
            board.clearContents()
            precondition(board.writeObjects([item, second]))
        case ["copy"]:
            board.clearContents()
            precondition(board.setString("fixture concurrent copy", forType: .string))
        case ["inspect"]:
            let items = (board.pasteboardItems ?? []).map { item in
                Dictionary(uniqueKeysWithValues: item.types.map { type in (type.rawValue, item.data(forType: type)?.base64EncodedString()) })
            }
            let data = try! JSONEncoder().encode(items)
            print(String(decoding: data, as: UTF8.self))
        case ["release"]:
            board.releaseGlobally()
        default:
            exit(2)
        }
    }
}
