import Foundation

private let stdoutLock = NSLock()

// One physical line including its delimiter must fit the client's frame
// limit. The individual PNG and AX limits do NOT imply a bounded pair.
@discardableResult func writeJSONLine(_ body: [String: Any]) -> Bool {
    guard let data = try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys, .withoutEscapingSlashes]),
          data.count < 24 * 1024 * 1024, let text = String(data: data, encoding: .utf8) else { return false }
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    print(text)
    fflush(stdout)
    return true
}

// The reader can be blocked on its next readLine. Never just return false
// on a serialization/size failure: settle this request *before* waiting.
func writeReply(_ body: [String: Any], id: Int, method: String, discard: () -> Void) -> Bool {
    if writeJSONLine(body) { return true }
    discard()
    let capture = method == "observe_with_screenshot" || method == "screenshot"
    let error = capture
        ? ["code": "OUTPUT_BUDGET", "delivery": "not_delivered",
           "message": "Window capture exceeded the reply budget. No snapshot or image published."]
        : ["code": "NATIVE_ERROR", "delivery": "unknown",
           "message": "Cannot encode a bounded native response. Observe before any further input."]
    return writeJSONLine(["id": id, "error": error])
}
