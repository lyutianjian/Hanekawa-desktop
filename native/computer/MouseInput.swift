import Foundation
import ApplicationServices

// Both pointer routes must use the same hold ledger, identity checkpoints and
// partial-delivery accounting. Only construction and posting are route-specific.
@MainActor func dispatchMousePairs(count: Int, checkTarget: () throws -> Void,
                                   makePair: (Int) throws -> (CGEvent, CGEvent),
                                   post: @escaping (CGEvent) -> Void,
                                   whileHeld: (CGEvent) async throws -> Void,
                                   betweenClicks: () async throws -> Void = {}) async throws {
    guard (1...3).contains(count) else { throw failure("INVALID_INPUT", "Invalid click count.") }
    var started = 0
    do {
        for index in 1...count {
            if index > 1 { try await betweenClicks() }
            let (down, up) = try makePair(index)
            try checkTarget()
            try holdLedger.hold(down: { post(down) }, release: { post(up) })
            // A hold can suspend, fail validation, or be released by takeover.
            // Count the down immediately; releaseLast is safe after ledger drain.
            defer { holdLedger.releaseLast() }
            started = index
            try await whileHeld(up)
        }
    } catch let error as BridgeFailure {
        guard started > 0 else { throw error }
        throw failure(error.code, "Pointer input stopped after starting \(started) mouse pairs (not readback verification). \(error.message)", "unknown")
    }
}

@MainActor func foregroundMousePair(point: CGPoint, button: CGMouseButton, flags: CGEventFlags,
                                    index: Int) throws -> (CGEvent, CGEvent) {
    let downType: CGEventType = button == .right ? .rightMouseDown : button == .center ? .otherMouseDown : .leftMouseDown
    let upType: CGEventType = button == .right ? .rightMouseUp : button == .center ? .otherMouseUp : .leftMouseUp
    guard let down = CGEvent(mouseEventSource: inputSource, mouseType: downType, mouseCursorPosition: point, mouseButton: button),
          let up = CGEvent(mouseEventSource: inputSource, mouseType: upType, mouseCursorPosition: point, mouseButton: button) else {
        throw failure("NATIVE_ERROR", "Cannot create mouse events.")
    }
    for event in [down, up] {
        event.flags = flags
        event.setIntegerValueField(.mouseEventClickState, value: Int64(index))
    }
    return (down, up)
}

@MainActor func testMouseInput() async throws -> Int {
    let point = CGPoint(x: 17, y: 23)
    var passed = 0
    func pair(_ index: Int) throws -> (CGEvent, CGEvent) {
        try foregroundMousePair(point: point, button: .left, flags: [], index: index)
    }
    for failAt in [0, 1, 2] {
        var checks = 0
        var events: [CGEventType] = []
        do {
            try await dispatchMousePairs(count: 3, checkTarget: {
                precondition(events.count == checks * 2)
                defer { checks += 1 }
                if checks == failAt { throw failure("PROCESS_CHANGED", "Injected exact identity failure.") }
            }, makePair: pair, post: { event in
                precondition(event.getIntegerValueField(.mouseEventClickState) == Int64(events.count / 2 + 1))
                events.append(event.type)
            }, whileHeld: { _ in })
            preconditionFailure("Identity failure must stop the production click loop")
        } catch let error as BridgeFailure {
            precondition(error.code == "PROCESS_CHANGED")
            precondition(error.delivery == (failAt == 0 ? "not_delivered" : "unknown"))
            precondition(checks == failAt + 1)
            precondition(events == (0..<failAt).flatMap { _ in [CGEventType.leftMouseDown, .leftMouseUp] })
            passed += 1
        }
    }
    for (button, down, up) in [(CGMouseButton.left, CGEventType.leftMouseDown, CGEventType.leftMouseUp),
                               (.right, .rightMouseDown, .rightMouseUp), (.center, .otherMouseDown, .otherMouseUp)] {
        var checks = 0
        var events: [CGEventType] = []
        try await dispatchMousePairs(count: 3, checkTarget: {
            precondition(events.count == checks * 2)
            checks += 1
        }, makePair: { try foregroundMousePair(point: point, button: button, flags: .maskShift, index: $0) },
        post: { event in
            precondition(event.location == point && event.flags.contains(.maskShift))
            precondition(event.getIntegerValueField(.mouseEventClickState) == Int64(events.count / 2 + 1))
            events.append(event.type)
        }, whileHeld: { _ in })
        precondition(checks == 3)
        precondition(events == (0..<3).flatMap { _ in [down, up] })
        passed += 1
    }
    for duringHold in [true, false] {
        var events: [CGEventType] = []
        do {
            try await dispatchMousePairs(count: 2, checkTarget: {}, makePair: pair,
                post: { events.append($0.type) }, whileHeld: { _ in
                    if duringHold { throw failure("PROCESS_CHANGED", "Target lost during a hold.") }
                }, betweenClicks: { throw failure("PROCESS_CHANGED", "Target lost between clicks.") })
            preconditionFailure("Validation failure must stop further input")
        } catch let error as BridgeFailure {
            precondition(error.code == "PROCESS_CHANGED" && error.delivery == "unknown")
            holdLedger.releaseAllSynchronously()
            precondition(events == [.leftMouseDown, .leftMouseUp])
            passed += 1
        }
    }
    return passed
}
