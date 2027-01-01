import AppKit
import WebKit

let windowSizeDefaultsKey = "ReteCustomerWindowSize"
let defaultWindowSize = NSSize(width: 500, height: 650)
let minWindowSize = NSSize(width: 400, height: 550)

func allowedCustomerURL(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(), !host.isEmpty else { return false }
    guard url.user == nil, url.password == nil else { return false }
    guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false), parts.percentEncodedPath == "/customer/", parts.query == nil, parts.fragment == nil else { return false }
    if scheme == "https" { return true }
    if scheme == "http" { return host == "127.0.0.1" && url.port != nil }
    return false
}

func sameOrigin(_ a: URL, _ b: URL) -> Bool {
    func port(_ u: URL) -> Int? {
        if let p = u.port { return p }
        switch u.scheme?.lowercased() {
        case "https": return 443
        case "http": return 80
        default: return nil
        }
    }
    return a.scheme?.lowercased() == b.scheme?.lowercased() && a.host?.lowercased() == b.host?.lowercased() && port(a) == port(b)
}

func savedWindowSize() -> NSSize? {
    guard let raw = UserDefaults.standard.string(forKey: windowSizeDefaultsKey) else { return nil }
    let parts = raw.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    guard parts.count == 2 else { return nil }
    let size = NSSize(width: parts[0], height: parts[1])
    guard size.width.isFinite, size.height.isFinite,
          size.width >= minWindowSize.width, size.height >= minWindowSize.height,
          size.width <= 10000, size.height <= 10000 else { return nil }
    return size
}

class Delegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate {
    var window: NSWindow?
    var rootURL: URL?

    func saveWindowSize() {
        guard let size = window?.frame.size,
              size.width >= minWindowSize.width, size.height >= minWindowSize.height,
              size.width <= 10000, size.height <= 10000 else { return }
        UserDefaults.standard.set("\(size.width),\(size.height)", forKey: windowSizeDefaultsKey)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let raw = Bundle.main.object(forInfoDictionaryKey: "ReteCustomerURL") as? String,
              let url = URL(string: raw), allowedCustomerURL(url) else {
            FileHandle.standardError.write(Data("Invalid ReteCustomerURL in Info.plist\n".utf8))
            NSApp.terminate(nil)
            return
        }
        rootURL = url
        if let iconPath = Bundle.main.path(forResource: "AppIcon", ofType: "icns"),
           let icon = NSImage(contentsOfFile: iconPath) {
            NSApp.applicationIconImage = icon
        }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let frame = NSRect(origin: .zero, size: defaultWindowSize)
        let webView = WKWebView(frame: frame, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        let win = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        win.title = "Rete Customer"
        win.contentView = webView
        win.contentMinSize = minWindowSize
        win.delegate = self
        if let restored = savedWindowSize() {
            var restoredFrame = win.frame
            restoredFrame.size = restored
            win.setFrame(restoredFrame, display: false)
        }
        win.center()
        window = win
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        webView.load(URLRequest(url: url))
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ notification: Notification) {
        saveWindowSize()
    }

    func windowDidResize(_ notification: Notification) {
        saveWindowSize()
    }

    func windowWillClose(_ notification: Notification) {
        saveWindowSize()
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, let root = rootURL,
              allowedCustomerURL(url), sameOrigin(url, root) else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
