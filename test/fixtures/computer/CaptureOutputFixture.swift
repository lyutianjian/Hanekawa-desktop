import Foundation

// No WindowServer, Accessibility or live capture. Both halves separately
// fit; the combined JSON frame must not disappear into the stdio reader.
@main
struct CaptureOutputFixture {
    static func main() throws {
        let url = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
        let png = try Data(contentsOf: url.appendingPathComponent("noise.png"))
        let title = String(repeating: "\u{1}", count: 240)
        let nodes: [[String: Any]] = (0..<1500).map { i in
            ["index": i, "identity": "n\(i + 1)", "depth": i == 0 ? 0 : 1, "role": "AXTextArea",
             "label": title + " " + title, "value": title + title, "enabled": true, "settable": false,
             "actions": [String](), "writableAttributes": [String](), "windowId": "w1"]
        }
        let frame = ["x": -20, "y": 10, "width": 1024, "height": 1024]
        let window: [String: Any] = ["id": "w1", "title": "Fixture", "role": "AXWindow", "bounds": frame]
        let screenshot: [String: Any] = ["revision": 1, "processId": 123, "windowId": "w1", "windowNumber": 9,
            "bounds": frame, "sampledAt": 1, "width": 2048, "height": 2048, "png": png.base64EncodedString()]
        let observation: [String: Any] = ["revision": 2, "processId": 123, "windowId": "w1", "scope": "window",
            "windows": [window], "bounds": frame, "sampledAt": 2, "nodes": nodes, "truncated": true, "nativeReasons": ["node_limit"]]
        var discarded = 0
        while let line = readLine() {
            let input = try JSONSerialization.jsonObject(with: Data(line.utf8)) as! [String: Any]
            let id = input["id"] as! Int
            let method = input["method"] as! String
            let result: [String: Any] = method == "observe_with_screenshot"
                ? ["screenshot": screenshot, "observation": observation] : ["discarded": discarded]
            if !writeReply(["id": id, "result": result], id: id, method: method, discard: { discarded += 1 }) { return }
        }
    }
}
