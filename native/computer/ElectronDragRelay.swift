import AppKit
import ApplicationServices
import Darwin

/// Electron quits when its debugging pipe closes. Keep Electron's two pipe
/// ends alive after Hanekawa disconnects so the user's application stays open.
enum ElectronDragRelay {
    static let argument = "--electron-drag-relay"

    // Exit 2 is reserved for definite refusal before an application was spawned.
    @MainActor static func run(_ args: [String]) -> Never {
        guard args.count == 4, AXIsProcessTrusted(),
              args[2].hasPrefix("/"),
              let bundle = AppResolver.launchableBundle(URL(fileURLWithPath: args[2])), bundle.bundleIdentifier == args[3],
              !NSWorkspace.shared.runningApplications.contains(where: { !$0.isTerminated && $0.bundleIdentifier == args[3] }),
              let executable = bundle.executableURL,
              FileManager.default.fileExists(atPath: bundle.bundleURL.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path)
        else { exit(2) }

        var input: [Int32] = [0, 0]
        var output: [Int32] = [0, 0]
        guard pipe(&input) == 0, pipe(&output) == 0 else { exit(2) }
        let childRead = fcntl(input[0], F_DUPFD_CLOEXEC, 5)
        let childWrite = fcntl(output[1], F_DUPFD_CLOEXEC, 5)
        guard childRead >= 0, childWrite >= 0 else { exit(2) }
        close(input[0]); close(output[1])
        guard fcntl(input[1], F_SETFD, FD_CLOEXEC) == 0, fcntl(output[0], F_SETFD, FD_CLOEXEC) == 0 else { exit(2) }

        var actions: posix_spawn_file_actions_t?
        guard posix_spawn_file_actions_init(&actions) == 0,
              posix_spawn_file_actions_adddup2(&actions, childRead, 3) == 0,
              posix_spawn_file_actions_adddup2(&actions, childWrite, 4) == 0 else { exit(2) }
        for fd in [STDIN_FILENO, STDOUT_FILENO, STDERR_FILENO] {
            guard posix_spawn_file_actions_addopen(&actions, fd, "/dev/null", O_RDWR, 0) == 0 else { exit(2) }
        }
        var pid: pid_t = 0
        var argv = [strdup(executable.path), strdup("--remote-debugging-pipe"), nil]
        var environment = ProcessInfo.processInfo.environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
        let result = posix_spawn(&pid, executable.path, &actions, nil, &argv, &environment)
        for entry in argv + environment { free(entry) }
        posix_spawn_file_actions_destroy(&actions)
        close(childRead); close(childWrite)
        guard result == 0 else { exit(2) }

        // Losing the Hanekawa end should stop forwarding, not kill the relay.
        signal(SIGPIPE, SIG_IGN)
        let toElectron = input[1], fromElectron = output[0]
        let identity = Data("{\"processId\":\(pid)}\n".utf8)
        let connected = identity.withUnsafeBytes { bytes in
            writeAll(STDOUT_FILENO, bytes.baseAddress!, bytes.count)
        }
        if connected {
            DispatchQueue.global().async { copy(STDIN_FILENO, toElectron) }
        }
        DispatchQueue.global().async { copy(fromElectron, connected ? STDOUT_FILENO : nil) }
        var status: Int32 = 0
        while waitpid(pid, &status, 0) == -1 && errno == EINTR {}
        exit(0)
    }

    private static func copy(_ source: Int32, _ destination: Int32?) {
        let bytes = UnsafeMutableRawPointer.allocate(byteCount: 64 * 1024, alignment: 1)
        defer { bytes.deallocate() }
        var output = destination
        while true {
            let size = read(source, bytes, 64 * 1024)
            if size < 0 && errno == EINTR { continue }
            guard size > 0 else { return }
            if let fd = output, !writeAll(fd, bytes, size) { output = nil }
        }
    }

    private static func writeAll(_ fd: Int32, _ bytes: UnsafeRawPointer, _ size: Int) -> Bool {
        var offset = 0
        while offset < size {
            let count = write(fd, bytes.advanced(by: offset), size - offset)
            if count < 0 && errno == EINTR { continue }
            guard count > 0 else { return false }
            offset += count
        }
        return true
    }
}
