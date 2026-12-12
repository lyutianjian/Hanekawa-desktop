import AppKit
import ApplicationServices

let agentEventNonce = Int64.random(in: 1...Int64.max)
let inputSource = CGEventSource(stateID: .privateState)

func postInput(_ event: CGEvent, to pid: pid_t? = nil) {
    event.setIntegerValueField(.eventSourceUserData, value: agentEventNonce)
    if let pid { event.postToPid(pid) } else { event.post(tap: .cghidEventTap) }
}

/// Register the matching release and dispatch down under the same lock. SIGTERM
/// cannot arrive between the two and leave an untracked held key or button.
final class InputHoldLedger: @unchecked Sendable {
    private let lock = NSLock()
    private var releases: [() -> Void] = []
    private var closing = false
    func hold(down: () -> Void, release: @escaping () -> Void) throws {
        lock.lock(); defer { lock.unlock() }
        guard !closing else { throw failure("NATIVE_ERROR", "Driver is closing.") }
        releases.append(release)
        down()
    }
    func dragWhileHeld(_ move: () -> Void) throws {
        lock.lock(); defer { lock.unlock() }
        guard !closing, !releases.isEmpty else { throw failure("USER_TAKEOVER", "Drag was interrupted.", "delivered_unverified") }
        move()
    }
    func releaseLast() {
        lock.lock(); defer { lock.unlock() }
        releases.popLast()?()
    }
    func releaseAllSynchronously(closing: Bool = false) {
        lock.lock(); defer { lock.unlock() }
        if closing { self.closing = true }
        while let release = releases.popLast() { release() }
    }
}
let holdLedger = InputHoldLedger()

func installTerminationHandler() -> DispatchSourceSignal {
    signal(SIGTERM, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    source.setEventHandler {
        holdLedger.releaseAllSynchronously(closing: true)
        syntheticFocusLedger.close()
        pasteLifetime.waitForRestoration()
        _exit(0)
    }
    source.resume()
    return source
}

// A later identity check may fail before its next event, but cannot certify
// that an earlier key down or scroll chunk never reached the application.
func recheckAfterDispatch(_ check: () throws -> Void) throws {
    do { try check() }
    catch var error as BridgeFailure {
        if error.delivery == "not_delivered" { error.delivery = "unknown" }
        throw error
    }
}

func testHoldLedger() throws {
    for receipt in ["not_delivered", "unknown", "delivered_unverified"] {
        do {
            try recheckAfterDispatch { throw failure("PROCESS_CHANGED", "Identity lost after dispatch.", receipt) }
            preconditionFailure("Target must be revalidated.")
        } catch let error as BridgeFailure {
            precondition(error.code == "PROCESS_CHANGED")
            precondition(error.delivery == (receipt == "not_delivered" ? "unknown" : receipt))
        }
    }
    let ledger = InputHoldLedger()
    var log: [Int] = []
    for i in 1...3 { try ledger.hold(down: { log.append(i) }, release: { log.append(-i) }) }
    ledger.releaseAllSynchronously()
    ledger.releaseAllSynchronously()
    ledger.releaseAllSynchronously(closing: true)
    do {
        try ledger.hold(down: { log.append(4) }, release: {})
        preconditionFailure("Terminating driver accepted a key down")
    } catch let error as BridgeFailure { precondition(error.code == "NATIVE_ERROR") }
    precondition(log == [1, 2, 3, -3, -2, -1])
}

/// Observe intent only during a bounded action. No key codes, characters or
/// application content are retained by either monitoring path.
final class TakeoverMonitor {
    let pid: pid_t
    private let initiallyBackground: Bool
    private var foreground = false
    private var distance: Double = 0
    private var reason: String?
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    private var fallback: Any?
    private var activation: NSObjectProtocol?
    private let onTakeover: (() -> Void)?

    init(pid: pid_t, onTakeover: (() -> Void)? = nil) {
        self.pid = pid
        initiallyBackground = NSWorkspace.shared.frontmostApplication?.processIdentifier != pid
        self.onTakeover = onTakeover
        let types: [CGEventType] = [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged]
        let mask = types.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
        let location: CGEventTapLocation = CGPreflightListenEventAccess() ? .cghidEventTap : .cgSessionEventTap
        tap = CGEvent.tapCreate(tap: location, place: .tailAppendEventTap, options: .listenOnly, eventsOfInterest: mask, callback: { _, type, event, pointer in
            if let pointer {
                let monitor = Unmanaged<TakeoverMonitor>.fromOpaque(pointer).takeUnretainedValue()
                if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                    if let tap = monitor.tap { CGEvent.tapEnable(tap: tap, enable: true) }
                } else { monitor.input(event) }
            }
            return Unmanaged.passUnretained(event)
        }, userInfo: Unmanaged.passUnretained(self).toOpaque())
        if let tap {
            source = CFMachPortCreateRunLoopSource(nil, tap, 0)
            CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        } else {
            fallback = NSEvent.addGlobalMonitorForEvents(matching: [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged]) { [weak self] in
                if let event = $0.cgEvent { self?.input(event) }
            }
        }
        activation = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            guard let self, let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            if (self.foreground && app.processIdentifier != self.pid) ||
               (!self.foreground && self.initiallyBackground && app.processIdentifier == self.pid) {
                self.trip("foreground application changed")
            }
        }
    }

    private func input(_ event: CGEvent) {
        guard event.getIntegerValueField(.eventSourceUserData) != agentEventNonce else { return }
        switch event.type {
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
            guard foreground else { return }
            distance += hypot(event.getDoubleValueField(.mouseEventDeltaX), event.getDoubleValueField(.mouseEventDeltaY))
            if distance >= 12 { trip("pointer moved during foreground control") }
        default:
            if foreground || NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
                trip(event.type == .keyDown ? "keyboard input" : "mouse button input")
            }
        }
    }
    func beginForeground() { foreground = true }
    private func trip(_ message: String) {
        guard reason == nil else { return }
        reason = message
        holdLedger.releaseAllSynchronously()
        onTakeover?()
    }
    func check() throws {
        if !foreground, initiallyBackground, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
            trip("the user activated the target application")
        }
        if let reason { throw failure("USER_TAKEOVER", "Desktop control stopped: " + reason + ".", "delivered_unverified") }
    }
    var hasTakenOver: Bool { reason != nil }
    func stop() {
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        if let tap { CFMachPortInvalidate(tap) }
        if let fallback { NSEvent.removeMonitor(fallback) }
        if let activation { NSWorkspace.shared.notificationCenter.removeObserver(activation) }
    }
}
