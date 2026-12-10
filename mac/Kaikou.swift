// Echo · Mac shell app
// Starts `.venv/bin/python app.py` from the project in the background (unless it is already running), shows the UI in a WKWebView, and stops the server it started on quit.
// Checks the server every 4 s; after two missed checks it restarts it in the background without reloading the page (3 stops in 2 minutes shows an error).
// The project folder is written into Info.plist (KaikouProjectDir) at build time. Build: mac/build.sh
import Cocoa
import WebKit

let port = 8765
let base = URL(string: "http://127.0.0.1:\(port)/")!

// Page errors and media capabilities are appended to server.log as "[app …] page …" lines.
let pageProbe = """
(() => {
  const send = (kind, msg) => { try { webkit.messageHandlers.kaikou.postMessage(kind + ': ' + String(msg).slice(0, 800)); } catch {} };
  addEventListener('error', e => send('error', e.message + ' @' + e.filename + ':' + e.lineno));
  addEventListener('unhandledrejection', e => send('rejection', e.reason && (e.reason.stack || e.reason.message || e.reason)));
  const md = navigator.mediaDevices, gum = md && md.getUserMedia && md.getUserMedia.bind(md);
  if (gum) md.getUserMedia = c => gum(c).catch(e => { send('mic', 'failed ' + e.name + ' ' + e.message); throw e; });
  const err = console.error.bind(console);
  console.error = (...a) => { send('console', a.join(' ')); err(...a); };
  addEventListener('load', () => send('probe', JSON.stringify({
    href: location.href, mediaDevices: !!navigator.mediaDevices, getUserMedia: !!navigator.mediaDevices?.getUserMedia,
    MediaRecorder: typeof MediaRecorder, webm: window.MediaRecorder?.isTypeSupported?.('audio/webm;codecs=opus'),
    mp4: window.MediaRecorder?.isTypeSupported?.('audio/mp4'), speech: 'speechSynthesis' in window, secure: isSecureContext })));
})();
"""

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
  var window: NSWindow!
  var web: WKWebView!
  var server: Process?
  var quitting = false
  var launching = false     // a server process was started and has not answered yet
  var misses = 0            // watchdog pings in a row that got no answer
  var restarts: [Date] = [] // quiet restarts, to stop a crash loop
  var gaveUp = false

  let projectDir: URL = {
    let p = Bundle.main.object(forInfoDictionaryKey: "KaikouProjectDir") as? String ?? "~/projects/kaikou"
    return URL(fileURLWithPath: (p as NSString).expandingTildeInPath)
  }()

  // ------------------------------------------------------------ window
  func applicationDidFinishLaunching(_ note: Notification) {
    buildMenu()
    let cfg = WKWebViewConfiguration()
    cfg.mediaTypesRequiringUserActionForPlayback = []  // the app plays lesson audio and TTS from code
    cfg.userContentController.addUserScript(WKUserScript(source: pageProbe, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    cfg.userContentController.add(self, name: "kaikou")
    web = WKWebView(frame: .zero, configuration: cfg)
    if #available(macOS 13.3, *) { web.isInspectable = true }  // Safari › 开发 menu can attach
    web.uiDelegate = self
    web.navigationDelegate = self
    web.setValue(false, forKey: "drawsBackground")  // no white flash before the page paints

    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1240, height: 840),
                      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "Echo"
    window.titlebarAppearsTransparent = true
    window.titleVisibility = .hidden  // the rail already shows the name
    window.backgroundColor = NSColor(name: nil) { ap in  // same as --bg in style.css
      ap.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        ? NSColor(srgbRed: 0x12 / 255, green: 0x12 / 255, blue: 0x11 / 255, alpha: 1)
        : NSColor(srgbRed: 0xF6 / 255, green: 0xF5 / 255, blue: 0xF1 / 255, alpha: 1)
    }
    window.minSize = NSSize(width: 720, height: 560)
    window.contentView = web
    window.center()
    window.setFrameAutosaveName("KaikouMain")
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)

    showMessage("Starting…", detail: "The first start loads Whisper on this Mac and can take 10–20 seconds.")
    startServerIfNeeded()
    startWatchdog()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

  func applicationWillTerminate(_ note: Notification) {
    quitting = true
    guard let p = server, p.isRunning else { return }
    // background subtitle jobs run as children of the server
    let k = Process()
    k.executableURL = URL(fileURLWithPath: "/usr/bin/pkill")
    k.arguments = ["-TERM", "-P", String(p.processIdentifier)]
    try? k.run()
    k.waitUntilExit()
    p.terminate()
    let deadline = Date().addingTimeInterval(3)
    while p.isRunning && Date() < deadline { usleep(50_000) }
    if p.isRunning { kill(p.processIdentifier, SIGKILL) }
  }

  func showMessage(_ title: String, detail: String, error: Bool = false) {
    let esc = { (s: String) in s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;") }
    let html = """
    <!doctype html><meta charset="utf-8"><style>
    :root { color-scheme: light dark; --bg: #f6f5f1; --ink: #1c1b18; --muted: #7a776f; --accent: #df4a2f; }
    @media (prefers-color-scheme: dark) { :root { --bg: #121211; --ink: #eceae4; --muted: #8e8b83; --accent: #f2603f; } }
    html, body { height: 100%; margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.6 -apple-system, "PingFang SC", sans-serif; }
    body { display: grid; place-content: center; text-align: center; gap: 10px; padding: 24px; }
    h1 { font-size: 20px; font-weight: 600; margin: 0; }
    p { margin: 0; color: var(--muted); max-width: 46ch; overflow-wrap: anywhere; }
    i { width: 10px; height: 10px; border-radius: 50%; background: var(--accent); justify-self: center; animation: p 1s infinite; }
    i.err { animation: none; }
    @keyframes p { 50% { opacity: .25; } }
    </style><i class="\(error ? "err" : "")"></i><h1>\(esc(title))</h1><p>\(esc(detail))</p>
    """
    web.loadHTMLString(html, baseURL: nil)
  }

  // ------------------------------------------------------------ backend
  func ping(_ done: @escaping (Bool) -> Void) {
    var req = URLRequest(url: base.appendingPathComponent("api/status"))
    req.timeoutInterval = 1.5
    URLSession.shared.dataTask(with: req) { _, resp, _ in
      done((resp as? HTTPURLResponse)?.statusCode == 200)
    }.resume()
  }

  func startServerIfNeeded() {
    gaveUp = false
    restarts = []
    ping { up in
      DispatchQueue.main.async {
        if up { self.loadApp(); return }  // started from start.command or another copy: just use it
        self.launchServer()
      }
    }
  }

  /// The server can stop while the window is open (it was started elsewhere and closed, or it crashed).
  /// Pages then fail with a "the local server just stopped" error; this brings it back without reloading the page.
  func startWatchdog() {
    Timer.scheduledTimer(withTimeInterval: 4, repeats: true) { [weak self] _ in self?.checkServer() }
  }

  func checkServer() {
    guard !quitting, !launching, !gaveUp else { return }
    // our own process still running means it is busy (local Whisper), not gone
    if let p = server, p.isRunning { misses = 0; return }
    ping { up in
      DispatchQueue.main.async {
        guard !self.quitting, !self.launching, !self.gaveUp else { return }
        if up { self.misses = 0; return }
        self.misses += 1
        guard self.misses >= 2 else { return }
        self.misses = 0
        self.restarts = self.restarts.filter { $0.timeIntervalSinceNow > -120 } + [Date()]
        if self.restarts.count > 3 {
          self.gaveUp = true
          self.showMessage("The local server keeps stopping", detail: "It stopped 3 times in 2 minutes. Details are in server.log in the project folder. Press ⌘R to try again.", error: true)
          return
        }
        self.appLog("server not answering, restarting it")
        self.launchServer(quiet: true)
      }
    }
  }

  /// quiet: restart behind an open page, which keeps showing; the page is only replaced if the start fails.
  func launchServer(quiet: Bool = false) {
    let py = projectDir.appendingPathComponent(".venv/bin/python")
    guard FileManager.default.isExecutableFile(atPath: py.path) else {
      showMessage("Project not found", detail: "Could not find \(py.path). If the project folder moved, run mac/build.sh again.", error: true)
      return
    }
    let logURL = projectDir.appendingPathComponent("server.log")
    trimLogIfNeeded(logURL)
    if !FileManager.default.fileExists(atPath: logURL.path) { FileManager.default.createFile(atPath: logURL.path, contents: nil) }
    let log = try? FileHandle(forWritingTo: logURL)
    log?.seekToEndOfFile()

    let p = Process()
    p.executableURL = py
    p.arguments = ["app.py"]
    p.currentDirectoryURL = projectDir
    p.standardOutput = log ?? FileHandle.nullDevice
    p.standardError = log ?? FileHandle.nullDevice
    p.terminationHandler = { proc in
      DispatchQueue.main.async {
        guard !self.quitting, self.server === proc else { return }
        self.server = nil
        self.appLog("server exited with code \(proc.terminationStatus)")
        // while the app page is open the watchdog restarts it; a server that dies while starting is reported
        if self.launching {
          self.launching = false
          self.showMessage("The local server stopped", detail: "Exit code \(proc.terminationStatus). Details are in server.log in the project folder. Press ⌘R to try again.", error: true)
        }
      }
    }
    do { try p.run() } catch {
      showMessage("Could not start", detail: error.localizedDescription, error: true)
      return
    }
    server = p
    launching = true
    waitForServer(until: Date().addingTimeInterval(90), quiet: quiet)
  }

  func waitForServer(until deadline: Date, quiet: Bool) {
    ping { up in
      DispatchQueue.main.async {
        guard self.launching else { return }  // the process exited; its handler already reported it
        if up {
          self.launching = false
          if !quiet || self.web.url?.host != "127.0.0.1" { self.loadApp() }
        } else if Date() > deadline {
          self.launching = false
          self.showMessage("Start timed out", detail: "The local server did not answer within 90 seconds. Details are in server.log. Press ⌘R to try again.", error: true)
        } else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.waitForServer(until: deadline, quiet: quiet) } }
      }
    }
  }

  func loadApp() { web.load(URLRequest(url: URL(string: "#today", relativeTo: base)!)) }

  @objc func reloadApp(_ sender: Any?) {
    if web.url?.host == "127.0.0.1" { web.reload() } else { startServerIfNeeded() }
  }

  // ------------------------------------------------------------ web view delegates
  func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
    appLog("page " + String(describing: message.body))
  }

  /// Keeps server.log bounded across months of use: when it exceeds 2 MB on launch, keep the newest ~256 KB from a line boundary.
  func trimLogIfNeeded(_ url: URL) {
    let limit: UInt64 = 2 * 1024 * 1024
    let keep = 256 * 1024
    guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
          let size = attrs[.size] as? UInt64, size > limit,
          let fh = try? FileHandle(forReadingFrom: url) else { return }
    defer { try? fh.close() }
    fh.seek(toFileOffset: size - UInt64(keep))
    var tail = fh.readDataToEndOfFile()
    if let nl = tail.firstIndex(of: 0x0A), nl + 1 < tail.endIndex {
      tail = tail[(nl + 1)...]
    }
    try? tail.write(to: url, options: .atomic)
  }

  /// Appends a line to server.log so page problems inside the app window can be read later.
  func appLog(_ line: String) {
    let url = projectDir.appendingPathComponent("server.log")
    guard let h = try? FileHandle(forWritingTo: url) else { return }
    h.seekToEndOfFile()
    h.write(("[app " + ISO8601DateFormatter().string(from: Date()) + "] " + line + "\n").data(using: .utf8)!)
    try? h.close()
  }

  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
               type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    decisionHandler(origin.host == "127.0.0.1" ? .grant : .deny)
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if let u = action.request.url, ["http", "https"].contains(u.scheme ?? ""), u.host != "127.0.0.1" {
      NSWorkspace.shared.open(u)  // outside links go to the default browser
      decisionHandler(.cancel)
      return
    }
    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
               windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let u = action.request.url { NSWorkspace.shared.open(u) }
    return nil
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping () -> Void) {
    let a = NSAlert()
    a.messageText = message
    a.beginSheetModal(for: window) { _ in completionHandler() }
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping (Bool) -> Void) {
    let a = NSAlert()
    a.messageText = message
    a.addButton(withTitle: "OK")
    a.addButton(withTitle: "Cancel")
    a.beginSheetModal(for: window) { r in completionHandler(r == .alertFirstButtonReturn) }
  }

  // <input type="file"> (importing audio, picking a photo): WKWebView shows no file panel without this
  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping ([URL]?) -> Void) {
    let p = NSOpenPanel()
    p.canChooseFiles = true
    p.canChooseDirectories = false
    p.allowsMultipleSelection = parameters.allowsMultipleSelection
    p.beginSheetModal(for: window) { r in completionHandler(r == .OK ? p.urls : nil) }
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }

  // ------------------------------------------------------------ menu
  @objc func zoomIn(_ sender: Any?) { web.pageZoom = min(2, web.pageZoom + 0.1) }
  @objc func zoomOut(_ sender: Any?) { web.pageZoom = max(0.6, web.pageZoom - 0.1) }
  @objc func zoomReset(_ sender: Any?) { web.pageZoom = 1 }
  @objc func revealProject(_ sender: Any?) { NSWorkspace.shared.activateFileViewerSelecting([projectDir.appendingPathComponent("data")]) }

  func buildMenu() {
    let bar = NSMenu()
    func menu(_ title: String, _ items: [NSMenuItem]) -> NSMenu {
      let m = NSMenu(title: title)
      items.forEach(m.addItem)
      let holder = NSMenuItem()
      holder.submenu = m
      bar.addItem(holder)
      return m
    }
    func item(_ t: String, _ sel: Selector?, _ key: String = "", _ mods: NSEvent.ModifierFlags = .command, target: AnyObject? = nil) -> NSMenuItem {
      let i = NSMenuItem(title: t, action: sel, keyEquivalent: key)
      i.keyEquivalentModifierMask = mods
      i.target = target
      return i
    }
    _ = menu("Echo", [
      item("About Echo", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
      .separator(),
      item("Hide Echo", #selector(NSApplication.hide(_:)), "h"),
      item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
      .separator(),
      item("Quit Echo", #selector(NSApplication.terminate(_:)), "q"),
    ])
    // without an Edit menu, ⌘C / ⌘V / ⌘A do nothing inside the web view
    _ = menu("Edit", [
      item("Undo", Selector(("undo:")), "z"),
      item("Redo", Selector(("redo:")), "z", [.command, .shift]),
      .separator(),
      item("Cut", #selector(NSText.cut(_:)), "x"),
      item("Copy", #selector(NSText.copy(_:)), "c"),
      item("Paste", #selector(NSText.paste(_:)), "v"),
      item("Select All", #selector(NSText.selectAll(_:)), "a"),
    ])
    _ = menu("View", [
      item("Reload", #selector(reloadApp(_:)), "r", target: self),
      .separator(),
      item("Zoom In", #selector(zoomIn(_:)), "=", target: self),
      item("Zoom Out", #selector(zoomOut(_:)), "-", target: self),
      item("Actual Size", #selector(zoomReset(_:)), "0", target: self),
      .separator(),
      item("Show Data Folder in Finder", #selector(revealProject(_:)), "", target: self),
      .separator(),
      item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]),
    ])
    let win = menu("Window", [
      item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
      item("Zoom", #selector(NSWindow.performZoom(_:))),
    ])
    NSApp.mainMenu = bar
    NSApp.windowsMenu = win
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
