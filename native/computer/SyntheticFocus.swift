import AppKit
import ApplicationServices

/// Tracks active synthetic focus scopes so SIGTERM can always reset the target
/// process back to its inactive state without colliding with InputHoldLedger's LIFO pops.
final class SyntheticFocusLedger: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [Int: () -> Void] = [:]
    private var nextID = 1
    private var closing = false

    func begin(reset: @escaping () -> Void, activate: () -> Void) throws -> Int {
        lock.lock(); defer { lock.unlock() }
        guard !closing else { throw failure("NATIVE_ERROR", "Driver is closing.") }
        let id = nextID
        nextID += 1
        entries[id] = reset
        activate()
        return id
    }

    func end(_ id: Int) {
        lock.lock(); defer { lock.unlock() }
        entries.removeValue(forKey: id)?()
    }

    func discard(_ id: Int) {
        lock.lock(); defer { lock.unlock() }
        entries.removeValue(forKey: id)
    }

    func close() {
        lock.lock(); defer { lock.unlock() }
        closing = true
        for reset in entries.values { reset() }
        entries.removeAll()
    }
}

let syntheticFocusLedger = SyntheticFocusLedger()

private let appKitWindowFocusEventType = NSEvent.EventType(rawValue: 21)
private let appActivatedSubtype: Int16 = 1
private let appDeactivatedSubtype: Int16 = 2
private let windowKeyFocusReturnedSubtype: Int16 = Int16(bitPattern: 0x8000) // -32768
private let windowKeyFocusLostSubtype: Int16 = 0x4000                        // 16384
private let appActivationNotificationFlags = NSEvent.ModifierFlags(rawValue: 0xc0000)

/// Synthesizes in-process AppKit activation and key-window focus for a target PID
/// without ever changing WindowServer's real `frontmostApplication`.
@MainActor final class TurnSyntheticFocusController {
    private var focus: (pid: pid_t, windowID: CGWindowID, ledgerID: Int)?
    private var activationObserver: NSObjectProtocol?

    func activate(pid: pid_t, windowID: CGWindowID, frame: CGRect, owner: pid_t,
                  prepare: () -> Void, onUserActivation: @escaping () -> Void) async throws {
        let currentFrontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier
        if focus?.pid == pid && focus?.windowID == windowID { return }
        deactivate()
        guard currentFrontmost != pid else { return }
        prepare()
        // AppKit restores first-click handling on app-wide activation. The
        // paired focus event carries the exact window that receives input.
        guard let activateCG = Self.makeAppEvent(subtype: appActivatedSubtype, windowID: 0,
                                                modifiers: appActivationNotificationFlags,
                                                data1: Int(currentFrontmost ?? 0)),
              let focusInCG = Self.makeWindowFocusEvent(subtype: windowKeyFocusReturnedSubtype, windowID: windowID),
              let focusOutCG = Self.makeWindowFocusEvent(subtype: windowKeyFocusLostSubtype, windowID: windowID),
              let deactivateCG = Self.makeAppEvent(subtype: appDeactivatedSubtype, windowID: windowID, modifiers: []) else {
            throw failure("NATIVE_ERROR", "Cannot create synthetic focus events.")
        }
        for event in [activateCG, focusInCG] {
            event.location = CGPoint(x: frame.midX, y: frame.midY)
            DirectedEventSPI.setWindowLocation?(event, CGPoint(x: frame.width / 2, y: frame.height / 2))
            event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
        }
        let targetPID = pid
        let targetWindow = windowID
        let ledgerID = try syntheticFocusLedger.begin(reset: {
            // A real user activation supersedes the synthetic state.
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier != targetPID else { return }
            postDirected(focusOutCG, to: targetPID, windowID: targetWindow)
            postDirected(deactivateCG, to: targetPID, windowID: targetWindow)
        }, activate: {
            postDirected(activateCG, to: targetPID)
            postDirected(focusInCG, to: targetPID, windowID: targetWindow)
        })
        focus = (pid, windowID, ledgerID)
        activationObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] notification in
            guard let live = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
                  live.processIdentifier == owner || live.processIdentifier == pid else { return }
            MainActor.assumeIsolated {
                self?.deactivate(realFrontmost: live.processIdentifier)
                onUserActivation()
            }
        }
        // Allow AppKit and Chromium's renderer to apply the key-window change.
        try await Task.sleep(nanoseconds: 20_000_000)
    }

    func deactivate(realFrontmost: pid_t? = nil, discard: Bool = false) {
        if let activationObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(activationObserver)
            self.activationObserver = nil
        }
        guard let focus else { return }
        self.focus = nil
        if discard || realFrontmost == focus.pid { syntheticFocusLedger.discard(focus.ledgerID) }
        else { syntheticFocusLedger.end(focus.ledgerID) }
    }

    private static func makeAppEvent(subtype: Int16, windowID: CGWindowID,
                                     modifiers: NSEvent.ModifierFlags, data1: Int = 0) -> CGEvent? {
        NSEvent.otherEvent(
            with: .appKitDefined,
            location: .zero,
            modifierFlags: modifiers,
            timestamp: 0,
            windowNumber: Int(windowID),
            context: nil,
            subtype: subtype,
            data1: data1,
            data2: 0
        )?.cgEvent
    }

    private static func makeWindowFocusEvent(subtype: Int16, windowID: CGWindowID) -> CGEvent? {
        guard let eventType = appKitWindowFocusEventType else { return nil }
        return NSEvent.otherEvent(
            with: eventType,
            location: .zero,
            modifierFlags: [],
            timestamp: 0,
            windowNumber: Int(windowID),
            context: nil,
            subtype: subtype,
            data1: 0,
            data2: 0
        )?.cgEvent
    }
}

func testSyntheticFocusHelpers() throws {
    let ledger = SyntheticFocusLedger()
    var log: [Int] = []
    let first = try ledger.begin(reset: { log.append(-1) }, activate: { log.append(1) })
    let second = try ledger.begin(reset: { log.append(-2) }, activate: { log.append(2) })
    ledger.end(first)
    ledger.end(first)
    let takenOver = try ledger.begin(reset: { preconditionFailure("Focus reset after real activation.") }, activate: {})
    ledger.discard(takenOver)
    ledger.close()
    ledger.end(second)
    ledger.close()
    precondition(log == [1, 2, -1, -2])
    do {
        _ = try ledger.begin(reset: {}, activate: { preconditionFailure("Focus activated after termination.") })
        preconditionFailure("Terminating driver accepted a focus scope.")
    } catch let error as BridgeFailure { precondition(error.code == "NATIVE_ERROR") }
}
