import AppKit
import ApplicationServices

enum CursorCue {
    case move, click, drag(CGPoint, TimeInterval), scroll(String), typing
}

@MainActor final class VirtualCursorWindow {
    private static let size: CGFloat = 72
    private static let center = CGPoint(x: size / 2, y: size / 2)
    private let panel = CursorPanel(contentRect: CGRect(x: 0, y: 0, width: size, height: size),
                                    styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
    private let artwork = CursorArtwork(center: center)
    private var target: AXUIElement?
    private var windowID: CGWindowID = 0
    private var pid: pid_t = 0
    private var localPoint: CGPoint?
    private var targetBounds = CGRect.zero
    private var observer: AXObserver?
    private var workspaceObservers: [NSObjectProtocol] = []
    private var flight: Timer?
    private var idle: Task<Void, Never>?

    init() {
        panel.title = "Hanekawa 虚拟光标"
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.transient, .ignoresCycle, .fullScreenAuxiliary]
        let view = NSView(frame: panel.contentRect(forFrameRect: panel.frame))
        view.layer = artwork
        view.wantsLayer = true
        panel.contentView = view
    }

    func present(at point: CGPoint, in window: AXUIElement, ownedBy pid: pid_t,
                 windowID: CGWindowID, bounds: CGRect, cue: CursorCue) {
        guard bounds.contains(point) else { return }
        if target.map({ !CFEqual($0, window) }) ?? true || self.windowID != windowID {
            hide()
            target = window
            self.windowID = windowID
            self.pid = pid
            observe(window)
        }
        guard let level = onScreenLevel() else { hide(); return }
        flight?.invalidate()
        idle?.cancel()
        artwork.removeAnimation(forKey: "fade")
        artwork.opacity = 1
        targetBounds = bounds
        func local(_ point: CGPoint) -> CGPoint {
            CGPoint(x: point.x - bounds.minX, y: point.y - bounds.minY)
        }

        let actionPoint = local(point)
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let drag: Bool
        let start: CGPoint
        let destination: CGPoint
        let duration: TimeInterval
        if case .drag(let end, let seconds) = cue {
            drag = true
            start = actionPoint
            destination = local(end)
            duration = seconds
        } else {
            drag = false
            start = localPoint ?? actionPoint
            destination = actionPoint
            let distance = hypot(destination.x - start.x, destination.y - start.y)
            duration = reduceMotion || distance < 12 ? 0 : min(0.22, 0.14 + distance / 2500)
        }
        artwork.press(drag, animated: !reduceMotion)
        place(start)
        order(aboveTargetAt: level)
        if duration > 0 {
            let started = ProcessInfo.processInfo.systemUptime
            let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] timer in
                MainActor.assumeIsolated {
                    guard let self else { timer.invalidate(); return }
                    let fraction = min(1, (ProcessInfo.processInfo.systemUptime - started) / duration)
                    let t = drag ? fraction : 1 - pow(1 - fraction, 3)
                    let arc = drag ? 0 : min(abs(destination.x - start.x) * 0.13, 18) * sin(.pi * t)
                    self.place(CGPoint(x: start.x + (destination.x - start.x) * t,
                                       y: start.y + (destination.y - start.y) * t - arc))
                    if fraction == 1 {
                        timer.invalidate()
                        self.flight = nil
                        self.artwork.press(false, animated: !reduceMotion)
                        self.artwork.feedback(drag ? .click : cue, animated: !reduceMotion)
                    }
                }
            }
            RunLoop.main.add(timer, forMode: .common)
            flight = timer
        } else {
            artwork.feedback(cue, animated: !reduceMotion)
        }
        idle = Task { [weak self] in
            try? await Task.sleep(for: .seconds(duration + 1.5))
            if !Task.isCancelled { self?.fadeOut() }
        }
    }

    func fadeOut() {
        guard panel.isVisible else { hide(); return }
        idle?.cancel()
        flight?.invalidate()
        flight = nil
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion { hide(); return }
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = artwork.presentation()?.opacity ?? artwork.opacity
        fade.toValue = 0
        fade.duration = 0.2
        artwork.opacity = 0
        artwork.add(fade, forKey: "fade")
        idle = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(200))
            if !Task.isCancelled { self?.hide() }
        }
    }

    func hide() {
        idle?.cancel()
        idle = nil
        flight?.invalidate()
        flight = nil
        panel.orderOut(nil)
        if let observer {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
            self.observer = nil
        }
        let center = NSWorkspace.shared.notificationCenter
        workspaceObservers.forEach(center.removeObserver)
        workspaceObservers.removeAll()
        target = nil
        localPoint = nil
    }

    private func observe(_ window: AXUIElement) {
        var created: AXObserver?
        if AXObserverCreate(pid, { _, _, notification, context in
            guard let context else { return }
            MainActor.assumeIsolated {
                let cursor = Unmanaged<VirtualCursorWindow>.fromOpaque(context).takeUnretainedValue()
                switch notification as String {
                case kAXWindowMiniaturizedNotification, kAXUIElementDestroyedNotification: cursor.hide()
                default: cursor.refreshPosition()
                }
            }
        }, &created) == .success, let created {
            observer = created
            let context = Unmanaged.passUnretained(self).toOpaque()
            for name in [kAXWindowMovedNotification, kAXWindowResizedNotification, kAXWindowMiniaturizedNotification,
                         kAXUIElementDestroyedNotification] {
                AXObserverAddNotification(created, window, name as CFString, context)
            }
            CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .commonModes)
        }
        let center = NSWorkspace.shared.notificationCenter
        workspaceObservers = [NSWorkspace.didActivateApplicationNotification, NSWorkspace.activeSpaceDidChangeNotification,
                               NSWorkspace.didHideApplicationNotification].map { name in
            center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.refreshPosition() }
            }
        }
    }

    private func refreshPosition() {
        guard let target, let bounds = rect(target), let point = localPoint, let level = onScreenLevel() else {
            hide()
            return
        }
        targetBounds = bounds
        place(point)
        order(aboveTargetAt: level)
    }

    private func onScreenLevel() -> Int? {
        guard let info = (CGWindowListCopyWindowInfo(.optionIncludingWindow, windowID) as? [[String: Any]])?.first,
              info[kCGWindowOwnerPID as String] as? pid_t == pid,
              info[kCGWindowNumber as String] as? CGWindowID == windowID,
              info[kCGWindowIsOnscreen as String] as? Bool == true else { return nil }
        return info[kCGWindowLayer as String] as? Int
    }

    private func order(aboveTargetAt level: Int) {
        let level = NSWindow.Level(rawValue: level)
        if panel.level != level { panel.level = level }
        panel.order(.above, relativeTo: Int(windowID))
    }

    private func place(_ point: CGPoint) {
        localPoint = point
        guard let screenTop = NSScreen.screens.first?.frame.maxY else { return }
        let origin = CGPoint(x: targetBounds.minX + point.x - Self.center.x,
                             y: screenTop - targetBounds.minY - point.y - Self.center.y)
        panel.setFrameOrigin(origin)
        let clip = CGRect(x: targetBounds.minX - origin.x, y: screenTop - targetBounds.maxY - origin.y,
                          width: targetBounds.width, height: targetBounds.height)
        artwork.clip(to: clip)
    }
}

func withoutAnimations(_ body: () -> Void) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    body()
    CATransaction.commit()
}

private final class CursorPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

@MainActor private final class CursorArtwork: CALayer {
    private let shape = CAShapeLayer()
    private let clipping = CAShapeLayer()
    private let center: CGPoint
    private let accent = NSColor.systemIndigo

    init(center: CGPoint) {
        self.center = center
        super.init()
        clipping.fillColor = NSColor.black.cgColor
        mask = clipping

        let arrow = CGMutablePath()
        arrow.move(to: .zero)
        arrow.addLines(between: [CGPoint(x: 2, y: -19), CGPoint(x: 6.5, y: -14.5),
                                 CGPoint(x: 10, y: -21), CGPoint(x: 13, y: -19.5),
                                 CGPoint(x: 9.5, y: -13), CGPoint(x: 17, y: -12)])
        arrow.closeSubpath()
        shape.path = arrow
        shape.position = center
        shape.fillColor = NSColor(srgbRed: 0.10, green: 0.11, blue: 0.16, alpha: 1).cgColor
        shape.strokeColor = NSColor.white.cgColor
        shape.lineWidth = 1.5
        shape.lineJoin = .round
        shape.shadowColor = NSColor.black.cgColor
        shape.shadowOpacity = 0.5
        shape.shadowRadius = 2
        shape.shadowOffset = CGSize(width: 0, height: -1)
        let dot = CALayer()
        dot.frame = CGRect(x: 14, y: -22, width: 5, height: 5)
        dot.cornerRadius = 2.5
        dot.backgroundColor = accent.cgColor
        dot.borderWidth = 0.8
        dot.borderColor = NSColor.white.cgColor
        shape.addSublayer(dot)
        addSublayer(shape)
    }

    override init(layer: Any) {
        center = (layer as? CursorArtwork)?.center ?? .zero
        super.init(layer: layer)
    }
    required init?(coder: NSCoder) { fatalError("CursorArtwork is programmatic") }

    func clip(to rect: CGRect) {
        withoutAnimations { clipping.path = CGPath(rect: rect, transform: nil) }
    }

    func press(_ down: Bool, animated: Bool) {
        let transform = down ? CATransform3DScale(CATransform3DMakeRotation(-.pi / 18, 0, 0, 1), 0.88, 0.88, 1) : CATransform3DIdentity
        let previous = shape.presentation()?.transform ?? shape.transform
        withoutAnimations { shape.transform = transform }
        if animated {
            let press = CASpringAnimation(keyPath: "transform")
            press.fromValue = NSValue(caTransform3D: previous)
            press.toValue = NSValue(caTransform3D: transform)
            press.damping = 22
            press.stiffness = 300
            press.duration = 0.22
            shape.add(press, forKey: "press")
        }
    }

    func feedback(_ cue: CursorCue, animated: Bool) {
        let color = accent.withAlphaComponent(0.8).cgColor
        let ring = CATextLayer()
        ring.position = center
        ring.bounds = CGRect(x: 0, y: 0, width: 20, height: 20)
        ring.cornerRadius = 10
        ring.opacity = 0
        switch cue {
        case .click:
            ring.borderWidth = 1.5
            ring.borderColor = color
            if animated {
                press(true, animated: false)
                press(false, animated: true)
            }
        case .scroll(let direction):
            ring.position = CGPoint(x: center.x - 13, y: center.y - 13)
            ring.string = direction
            ring.alignmentMode = .center
            ring.fontSize = 15
            ring.contentsScale = NSScreen.main?.backingScaleFactor ?? 2
            ring.backgroundColor = color
            ring.foregroundColor = NSColor.white.cgColor
        case .typing:
            ring.backgroundColor = accent.withAlphaComponent(0.30).cgColor
        case .drag, .move: return
        }
        insertSublayer(ring, below: shape)
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 1
        fade.toValue = 0
        let expand = CABasicAnimation(keyPath: "transform.scale")
        expand.fromValue = 0.7
        expand.toValue = 1.5
        let group = CAAnimationGroup()
        group.animations = animated ? [fade, expand] : [fade]
        group.duration = 0.22
        CATransaction.begin()
        CATransaction.setCompletionBlock { ring.removeFromSuperlayer() }
        ring.add(group, forKey: "feedback")
        CATransaction.commit()
    }
}
