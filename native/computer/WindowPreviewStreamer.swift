import AppKit
import ApplicationServices
import CoreMedia
import CoreVideo
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

struct WindowStillCapture {
    static let argument = "--capture-window-still"

    // Preflight only; neither the parent nor this worker requests consent.
    static func requireAccess() throws {
        guard CGPreflightScreenCaptureAccess() else {
            throw failure("PERMISSION_REQUIRED", "Grant Screen Recording to Hanekawa in System Settings > Privacy & Security > Screen Recording.")
        }
    }

    struct Frame: Decodable {
        let windowNumber: CGWindowID
        let sampledAt: Double
        let width: Int
        let height: Int
        let png: String
    }

    private struct Reply: Decodable {
        struct Failure: Decodable { let code: String; let message: String }
        let frame: Frame?
        let error: Failure?
    }

    static func capture(pid: pid_t, bounds: CGRect, number: CGWindowID) async throws -> Frame {
        // Reap the process holding ScreenCaptureKit's still-capture connection
        // before the host restarts live capture. AX and input stay bound.
        guard let executable = Bundle.main.executableURL, let launched = processLaunchTimeMs(pid) else {
            throw failure("PROCESS_CHANGED", "Cannot verify the screenshot target process.")
        }
        let child = Process()
        child.executableURL = executable
        let geometry = [bounds.minX, bounds.minY, bounds.width, bounds.height].map { String(Double($0)) }
        child.arguments = [argument, String(pid), String(launched), String(number)] + geometry
        let lease = Pipe()
        let output = Pipe()
        child.standardInput = lease
        child.standardOutput = output
        try child.run()
        defer { try? lease.fileHandleForWriting.close() }
        let data = try await Task.detached {
            let data = try output.fileHandleForReading.readToEnd() ?? Data()
            child.waitUntilExit()
            return data
        }.value
        guard let reply = try? JSONDecoder().decode(Reply.self, from: data) else {
            throw failure("NATIVE_ERROR", "Window screenshot worker exited without a frame.")
        }
        if let frame = reply.frame { return frame }
        throw failure(reply.error?.code ?? "NATIVE_ERROR", reply.error?.message ?? "Cannot capture a window screenshot.")
    }

    @MainActor static func run(_ arguments: [String]) -> Never {
        guard #available(macOS 14.4, *), arguments.count == 9,
              let pid = pid_t(arguments[2]), pid > 0, let launched = Double(arguments[3]),
              let number = CGWindowID(arguments[4]), number != 0,
              let x = Double(arguments[5]), let y = Double(arguments[6]),
              let width = Double(arguments[7]), let height = Double(arguments[8]),
              [launched, x, y, width, height].allSatisfy(\.isFinite), width > 0, height > 0 else { _exit(1) }
        // Creating a desktop-independent filter needs an AppKit connection to WindowServer.
        let application = NSApplication.shared
        application.setActivationPolicy(.accessory)
        let watchdog = DispatchQueue.global(qos: .utility)
        watchdog.async {
            _ = FileHandle.standardInput.readDataToEndOfFile()
            _exit(1)
        }
        watchdog.asyncAfter(deadline: .now() + 4) { _exit(1) }
        Task { @MainActor in
            do {
                let bounds = CGRect(x: x, y: y, width: width, height: height)
                writeJSONLine(["frame": try await frame(pid: pid, launched: launched, bounds: bounds, number: number)])
            } catch {
                let problem = error as? BridgeFailure ?? failure("NATIVE_ERROR", boundedText(error.localizedDescription, limit: 500))
                writeJSONLine(["error": ["code": problem.code, "message": problem.message]])
            }
            _exit(0)
        }
        application.run()
        _exit(1)
    }

    @available(macOS 14.4, *)
    @MainActor private static func frame(pid: pid_t, launched: Double, bounds: CGRect, number: CGWindowID) async throws -> [String: Any] {
        guard processLaunchTimeMs(pid) == launched else { throw failure("PROCESS_CHANGED", "Screenshot target process changed.") }
        try requireAccess()
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        let matches = content.windows.filter { $0.owningApplication?.processID == pid && $0.windowLayer == 0 && sameRect($0.frame, bounds) }
        guard matches.count == 1, let window = matches.first, window.windowID == number else {
            throw failure("UNSUPPORTED", "Cannot uniquely match this AX window to a capture window. No screenshot was taken.")
        }
        let config = SCStreamConfiguration()
        let scale = min(2, 2048 / max(bounds.width, bounds.height))
        config.width = max(1, Int(bounds.width * scale))
        config.height = max(1, Int(bounds.height * scale))
        config.showsCursor = false
        // Shadows add pixels outside AX bounds and would shift click_at.
        config.ignoreShadowsSingleWindow = true
        config.ignoreGlobalClipSingleWindow = true
        config.includeChildWindows = false
        try requireAccess()
        let image = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: window), configuration: config)
        try requireAccess()
        guard image.width == config.width, image.height == config.height,
              processLaunchTimeMs(pid) == launched, publicCGWindowID(pid: pid, bounds: bounds) == number else {
            throw failure("WINDOW_CHANGED", "Capture identity or frame changed during sampling.")
        }
        guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]), png.count < 16_000_000 else {
            throw failure("NATIVE_ERROR", "Cannot encode bounded window PNG.")
        }
        return ["windowNumber": window.windowID, "sampledAt": Date().timeIntervalSince1970 * 1000,
                "width": image.width, "height": image.height, "png": png.base64EncodedString()]
    }
}

private func capturedPixels(_ sample: CMSampleBuffer) -> CVPixelBuffer? {
    guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
          let raw = attachments.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw),
          status == .complete || status == .started else { return nil }
    return CMSampleBufferGetImageBuffer(sample)
}

@MainActor final class WindowPreviewStreamer: NSObject, SCStreamOutput, SCStreamDelegate {
    private let target: AXUIElement
    private let pid: pid_t
    private let streamID: Int
    private let onClose: (String) -> Void
    private var sourceSize: CGSize
    private var stream: SCStream?
    private let windowID: CGWindowID
    private var captureSettings: CaptureSettings?
    private var fingerprint: UInt64?
    private var previousPixels = Data()
    private var timer: Timer?
    private var refreshTask: Task<Void, Never>?
    private var closed = false
    private var minimized = false
    private var executing: Bool
    private var boostUntil = ProcessInfo.processInfo.systemUptime + 2.5

    private struct CaptureSettings: Equatable {
        let width: Int
        let height: Int
        let fps: Int32

        func configuration() -> SCStreamConfiguration {
            let config = SCStreamConfiguration()
            config.width = width
            config.height = height
            config.minimumFrameInterval = CMTime(value: 1, timescale: fps)
            config.pixelFormat = kCVPixelFormatType_32BGRA
            config.queueDepth = 3
            config.showsCursor = false
            config.capturesAudio = false
            if #available(macOS 14.0, *) {
                config.ignoreShadowsSingleWindow = true
                config.ignoreGlobalClipSingleWindow = true
            }
            if #available(macOS 14.2, *) { config.includeChildWindows = false }
            return config
        }
    }

    init(target: AXUIElement, bounds: CGRect, pid: pid_t, windowID: CGWindowID, streamID: Int,
         executing: Bool, onClose: @escaping (String) -> Void) {
        self.target = target
        self.pid = pid
        self.windowID = windowID
        self.streamID = streamID
        self.sourceSize = bounds.size
        self.executing = executing
        self.onClose = onClose
    }

    func open() async {
        refresh()
        await refreshTask?.value
        guard !closed else { return }
        let timer = Timer(timeInterval: 0.4, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.refresh() }
        }
        timer.tolerance = 0.05
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    func close() -> Task<Void, Never> {
        closed = true
        timer?.invalidate()
        timer = nil
        let pending = refreshTask
        return Task {
            await pending?.value
            await stopCapture()
        }
    }

    func setExecuting(_ value: Bool) {
        executing = value
        if !value { boostUntil = ProcessInfo.processInfo.systemUptime + 2.5 }
        refresh()
    }

    private func emit(_ name: String, _ fields: [String: Any]) {
        guard !closed else { return }
        var event = fields
        event["event"] = name
        event["streamId"] = streamID
        writeJSONLine(event)
    }

    private func settings() -> CaptureSettings {
        let scale = min(1, 560 / max(sourceSize.width, sourceSize.height))
        let fast = executing || ProcessInfo.processInfo.systemUptime < boostUntil
        return CaptureSettings(width: max(2, Int((sourceSize.width * scale).rounded())),
                               height: max(2, Int((sourceSize.height * scale).rounded())), fps: fast ? 12 : 1)
    }

    private func startCapture(_ settings: CaptureSettings) async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        guard !closed else { return }
        if (attribute(target, kAXMinimizedAttribute) as? Bool) == true {
            setMinimized(true)
            return
        }
        let matches = content.windows.filter { window in
            window.owningApplication?.processID == pid && window.windowLayer == 0 &&
                window.windowID == windowID
        }
        guard matches.count == 1, let window = matches.first else {
            throw failure("UNSUPPORTED", "无法唯一识别要预览的窗口")
        }
        let stream = SCStream(filter: SCContentFilter(desktopIndependentWindow: window), configuration: settings.configuration(), delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: .main)
        self.stream = stream
        fingerprint = nil
        previousPixels.removeAll()
        do { try await stream.startCapture() }
        catch {
            self.stream = nil
            throw error
        }
        captureSettings = settings
    }

    private func refresh() {
        guard !closed, refreshTask == nil else { return }
        refreshTask = Task {
            defer { refreshTask = nil }
            do { try await updateCapture() }
            catch {
                guard !closed else { return }
                onClose((error as? BridgeFailure)?.message ?? "无法采集窗口画面：\(error.localizedDescription.prefix(400))")
            }
        }
    }

    private func setMinimized(_ value: Bool) {
        guard minimized != value else { return }
        minimized = value
        emit("preview_status", ["minimized": value])
    }

    private func updateCapture() async throws {
        var value: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(target, kAXMinimizedAttribute as CFString, &value)
        if status == .invalidUIElement || NSRunningApplication(processIdentifier: pid)?.isTerminated != false {
            throw failure("WINDOW_CHANGED", "预览窗口已关闭")
        }
        if (value as? Bool) == true {
            setMinimized(true)
            await stopCapture()
            return
        }
        guard let bounds = rect(target), !closed else { return }
        setMinimized(false)
        sourceSize = bounds.size
        let settings = settings()
        if let stream {
            guard captureSettings != settings else { return }
            do {
                try await stream.updateConfiguration(settings.configuration())
                captureSettings = settings
            } catch {
                // The delegate owns stream loss. A transient update failure leaves the working stream in place.
                if self.stream === stream { NSLog("Hanekawa preview configuration update failed: %@", error.localizedDescription) }
            }
        } else {
            try await startCapture(settings)
        }
    }

    private func stopCapture() async {
        guard let stream else { return }
        self.stream = nil
        captureSettings = nil
        _ = try? await stream.stopCapture()
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: Error) {
        Task { @MainActor in
            guard !closed, self.stream === stream else { return }
            if (attribute(target, kAXMinimizedAttribute) as? Bool) == true {
                self.stream = nil
                captureSettings = nil
                setMinimized(true)
            } else {
                onClose("窗口画面采集已停止：\(error.localizedDescription.prefix(400))")
            }
        }
    }

    nonisolated func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        MainActor.assumeIsolated {
            guard !closed, !minimized, self.stream === stream, type == .screen,
                  let pixels = capturedPixels(sample) else { return }
            encode(pixels)
        }
    }

    private func encode(_ pixels: CVPixelBuffer) {
        let width = CVPixelBufferGetWidth(pixels)
        let height = CVPixelBufferGetHeight(pixels)
        guard CVPixelBufferLockBaseAddress(pixels, .readOnly) == kCVReturnSuccess else { return }
        defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pixels) else { return }
        let stride = CVPixelBufferGetBytesPerRow(pixels)
        var hash = UInt64(width * 1024 + height)
        for row in 0..<8 {
            let y = (row * 2 + 1) * height / 16
            for column in 0..<8 {
                let x = (column * 2 + 1) * width / 16
                let color = base.load(fromByteOffset: y * stride + x * 4, as: UInt32.self) & 0x00ff_ffff
                hash = (hash ^ UInt64(color)) &* 1099511628211
            }
        }
        let byteCount = stride * height
        // Compare visible RGB pixels on a grid match so a small text edit still
        // sends a frame. Row padding and alpha do not contribute to the JPEG.
        if hash == fingerprint && previousPixels.count == byteCount &&
            previousPixels.withUnsafeBytes({ previous in
                for y in 0..<height {
                    let old = previous.baseAddress!.advanced(by: y * stride)
                    let new = base.advanced(by: y * stride)
                    if memcmp(old, new, width * 4) == 0 { continue }
                    for x in 0..<width {
                        let offset = x * 4
                        let changed = old.loadUnaligned(fromByteOffset: offset, as: UInt32.self) ^ new.load(fromByteOffset: offset, as: UInt32.self)
                        if changed & 0x00ff_ffff != 0 { return false }
                    }
                }
                return true
            }) { return }
        guard let context = CGContext(data: base, width: width, height: height, bitsPerComponent: 8,
                                      bytesPerRow: stride, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                      bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue),
              let image = context.makeImage() else { return }
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.72] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return }
        fingerprint = hash
        previousPixels = Data(bytes: base, count: byteCount)
        emit("preview_frame", ["width": width, "height": height, "jpeg": data.base64EncodedString()])
    }
}

func emitWindowCursor(windowID: String, bounds: CGRect, point: CGPoint, cue: CursorCue) {
    guard bounds.contains(point) else { return }
    func x(_ point: CGPoint) -> Double { (point.x - bounds.minX) / bounds.width }
    func y(_ point: CGPoint) -> Double { (point.y - bounds.minY) / bounds.height }
    var event: [String: Any] = ["event": "preview_cursor", "windowId": windowID, "x": x(point), "y": y(point)]
    switch cue {
    case .move: event["cue"] = "move"
    case .click: event["cue"] = "click"
    case .typing: event["cue"] = "typing"
    case .scroll(let direction):
        event["cue"] = ["↑": "scroll_up", "↓": "scroll_down", "←": "scroll_left", "→": "scroll_right"][direction] ?? "move"
    case .drag(let destination, let duration):
        event["cue"] = "drag"
        event["toX"] = x(destination)
        event["toY"] = y(destination)
        event["durationMs"] = Int((duration * 1000).rounded())
    }
    writeJSONLine(event)
}
