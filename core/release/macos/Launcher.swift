// Studio Hub.app's launcher: a menu bar item that runs the bundled hub (Contents/MacOS/studio-agent) in the working
// folder ~/Library/Application Support/Studio Hub, opens the app in the browser once the hub answers, and stops the
// hub (SIGTERM: it stops its extensions first) when the app quits. Opening the app again opens the browser again.
//
// The release tool (core/release/src/macos.rs) compiles it with swiftc into the bundle; there is no Xcode project.
//
// Environment, for the smoke test and power users (the hub reads its own variables too, e.g. ZENOH_PORT):
//   PORT                   the HTTP port (default 8080)
//   STUDIO_APP_HOME        the working folder (data/, files/ and the log; default as above, log in ~/Library/Logs)
//   STUDIO_APP_HEADLESS=1  no browser and no dialogs
//   STUDIO_NODE            the node executable for JavaScript extensions (default: looked up, see findNode)
import AppKit

let environment = ProcessInfo.processInfo.environment
let fm = FileManager.default
let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
let port = Int(environment["PORT"] ?? "") ?? 8080
let appURL = URL(string: "http://localhost:\(port)/")!
let infoURL = URL(string: "http://127.0.0.1:\(port)/api/info")!
let headless = environment["STUDIO_APP_HEADLESS"] == "1"
let customHome = environment["STUDIO_APP_HOME"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0, isDirectory: true) }
let home = customHome ?? fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Studio Hub", isDirectory: true)
let logDir = customHome ?? fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Studio Hub", isDirectory: true)
let logFile = logDir.appendingPathComponent("studio-agent.log")

/// Whether a hub answers on the port.
func probe(_ done: @escaping (Bool) -> Void) {
    var req = URLRequest(url: infoURL)
    req.timeoutInterval = 1
    URLSession.shared.dataTask(with: req) { _, res, _ in
        let ok = (res as? HTTPURLResponse)?.statusCode == 200
        DispatchQueue.main.async { done(ok) }
    }.resume()
}

/// The output of a short command, or nil when it fails or takes longer than `timeout` seconds.
func output(_ path: String, _ args: [String], timeout: Double = 3) -> String? {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: path)
    p.arguments = args
    let pipe = Pipe()
    p.standardOutput = pipe
    p.standardError = FileHandle.nullDevice
    p.standardInput = FileHandle.nullDevice
    let done = DispatchSemaphore(value: 0)
    p.terminationHandler = { _ in done.signal() }
    guard (try? p.run()) != nil else { return nil }
    if done.wait(timeout: .now() + timeout) == .timedOut {
        p.terminate()
        return nil
    }
    let text = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
    return p.terminationStatus == 0 ? text : nil
}

/// Node.js for the JavaScript extensions. An app started from Finder gets PATH=/usr/bin:/bin:/usr/sbin:/sbin, so
/// besides STUDIO_NODE and this PATH: the login shell's PATH (Homebrew's shellenv lives in .zprofile), the usual
/// install folders, and the newest nvm version.
func findNode() -> String? {
    if let node = environment["STUDIO_NODE"], !node.isEmpty { return node }
    var dirs = (environment["PATH"] ?? "").split(separator: ":").map(String.init)
    let shell = environment["SHELL"].flatMap { $0.isEmpty ? nil : $0 } ?? "/bin/zsh"
    if let path = output(shell, ["-l", "-c", "printf %s \"$PATH\""]) { dirs += path.split(separator: ":").map(String.init) }
    let user = fm.homeDirectoryForCurrentUser.path
    dirs += ["/opt/homebrew/bin", "/usr/local/bin", "\(user)/.volta/bin", "\(user)/.local/bin", "\(user)/.asdf/shims", "\(user)/.local/share/mise/shims"]
    let nvm = "\(user)/.nvm/versions/node"
    let versions = ((try? fm.contentsOfDirectory(atPath: nvm)) ?? []).sorted { $0.compare($1, options: .numeric) == .orderedDescending }
    dirs += versions.map { "\(nvm)/\($0)/bin" }
    return dirs.map { "\($0)/node" }.first { fm.isExecutableFile(atPath: $0) }
}

/// The menu bar icon: the app's ring and dot, as a template image (it follows the menu bar's appearance).
func statusIcon() -> NSImage {
    let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { rect in
        NSColor.black.set()
        let ring = NSBezierPath(ovalIn: rect.insetBy(dx: 2.2, dy: 2.2))
        ring.lineWidth = 1.6
        ring.stroke()
        NSBezierPath(ovalIn: rect.insetBy(dx: 5.6, dy: 5.6)).fill()
        return true
    }
    image.isTemplate = true
    return image
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var item: NSStatusItem?
    private let state = NSMenuItem(title: "Starting…", action: nil, keyEquivalent: "")
    private var hub: Process?
    private var stopping = false
    private var signalSources: [DispatchSourceSignal] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        // SIGTERM / SIGINT (logout, `kill`, Ctrl+C in a terminal) quit like the menu: the hub is stopped first.
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { NSApp.terminate(nil) }
            source.resume()
            signalSources.append(source)
        }
        buildMenu()
        probe { running in
            if running {
                // Another hub already serves this port (this app started twice, or a hub from a terminal): use it.
                self.openBrowser()
                NSApp.terminate(nil)
            } else {
                self.start()
            }
        }
    }

    private func buildMenu() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = statusIcon()
        item.button?.toolTip = "Studio Hub"
        item.button?.appearsDisabled = true
        let menu = NSMenu()
        let title = NSMenuItem(title: "Studio Hub \(appVersion)", action: nil, keyEquivalent: "")
        title.isEnabled = false
        state.isEnabled = false
        menu.addItem(title)
        menu.addItem(state)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Open Studio Hub", action: #selector(openApp), keyEquivalent: "o"))
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Show Working Folder", action: #selector(showHome), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: "Show Log", action: #selector(showLog), keyEquivalent: ""))
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit Studio Hub", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        for entry in menu.items where entry.action != nil && entry.action != #selector(NSApplication.terminate(_:)) { entry.target = self }
        item.menu = menu
        self.item = item
    }

    private func start() {
        try? fm.createDirectory(at: home, withIntermediateDirectories: true)
        try? fm.createDirectory(at: logDir, withIntermediateDirectories: true)
        // The previous run's log is kept beside this one's.
        let previous = logDir.appendingPathComponent("studio-agent.previous.log")
        try? fm.removeItem(at: previous)
        try? fm.moveItem(at: logFile, to: previous)
        fm.createFile(atPath: logFile.path, contents: nil)
        let log = try? FileHandle(forWritingTo: logFile)

        var env = environment
        env["STUDIO_HOME"] = home.path
        let node = findNode()
        if let node { env["STUDIO_NODE"] = node }

        let p = Process()
        p.executableURL = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/studio-agent")
        p.arguments = ["--port", String(port), "--data", home.appendingPathComponent("data").path, "--files", home.appendingPathComponent("files").path]
        p.currentDirectoryURL = home
        p.environment = env
        p.standardInput = FileHandle.nullDevice
        p.standardOutput = log ?? FileHandle.nullDevice
        p.standardError = log ?? FileHandle.nullDevice
        // Not DispatchQueue.main: while a quit waits for the hub (terminateLater) the run loop is in the modal panel
        // mode, which the main queue is not drained in.
        p.terminationHandler = { proc in
            RunLoop.main.perform(inModes: [.common, .modalPanel]) { self.hubExited(proc) }
            CFRunLoopWakeUp(CFRunLoopGetMain())
        }
        do {
            try p.run()
        } catch {
            fail("Studio Hub could not start: \(error.localizedDescription)")
            return
        }
        hub = p
        state.title = "Starting on port \(port)…"
        waitUntilUp(since: Date())
        if node == nil && !headless {
            let alert = NSAlert()
            alert.messageText = "Node.js was not found"
            alert.informativeText = "Studio Hub runs, but its bundled extensions need Node.js 22 or newer. Install it, then quit and open Studio Hub again."
            alert.addButton(withTitle: "Download Node.js")
            alert.addButton(withTitle: "Continue")
            NSApp.activate(ignoringOtherApps: true)
            if alert.runModal() == .alertFirstButtonReturn { NSWorkspace.shared.open(URL(string: "https://nodejs.org/")!) }
        }
    }

    private func waitUntilUp(since: Date) {
        guard let hub, hub.isRunning, !stopping else { return }
        probe { up in
            if up {
                self.state.title = "Running on port \(port)"
                self.item?.button?.appearsDisabled = false
                self.openBrowser()
            } else if Date().timeIntervalSince(since) > 120 {
                self.state.title = "Not answering on port \(port): see the log"
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.waitUntilUp(since: since) }
            }
        }
    }

    private func hubExited(_ proc: Process) {
        hub = nil
        if stopping {
            NSApp.reply(toApplicationShouldTerminate: true)
            return
        }
        fail("Studio Hub stopped (exit status \(proc.terminationStatus)). The log says why; a common cause is another program on port \(port).")
    }

    private func fail(_ message: String) {
        if !headless {
            let alert = NSAlert()
            alert.alertStyle = .critical
            alert.messageText = "Studio Hub stopped"
            alert.informativeText = message
            alert.addButton(withTitle: "Show Log")
            alert.addButton(withTitle: "Quit")
            NSApp.activate(ignoringOtherApps: true)
            if alert.runModal() == .alertFirstButtonReturn { showLog() }
        } else {
            FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
        }
        exit(1)
    }

    private func openBrowser() {
        if !headless { NSWorkspace.shared.open(appURL) }
    }

    @objc private func openApp() { openBrowser() }
    @objc private func showHome() { NSWorkspace.shared.activateFileViewerSelecting([home]) }
    @objc private func showLog() { NSWorkspace.shared.activateFileViewerSelecting([logFile]) }

    // Opening the app while it runs (Finder, Launchpad, Spotlight) opens the browser.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openBrowser()
        return false
    }

    // Quit stops the hub first: SIGTERM (it stops its extensions), SIGKILL if it is still running after 12 s.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let hub, hub.isRunning else { return .terminateNow }
        if stopping { return .terminateLater }
        stopping = true
        state.title = "Stopping…"
        hub.terminate()
        DispatchQueue.global().asyncAfter(deadline: .now() + 12) {
            if hub.isRunning { kill(hub.processIdentifier, SIGKILL) }
        }
        return .terminateLater
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory) // a menu bar item, no Dock icon (Info.plist LSUIElement says the same)
app.run()
