import AppKit
import WebKit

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

class Delegate: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    var window: NSWindow?
    var rootURL: URL?

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let raw = Bundle.main.object(forInfoDictionaryKey: "ReteCustomerURL") as? String,
              let url = URL(string: raw), allowedCustomerURL(url) else {
            FileHandle.standardError.write(Data("Invalid ReteCustomerURL in Info.plist\n".utf8))
            NSApp.terminate(nil)
            return
        }
        rootURL = url
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let frame = NSRect(x: 0, y: 0, width: 500, height: 650)
        let webView = WKWebView(frame: frame, configuration: config)
        webView.navigationDelegate = self
        let win = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        win.title = "Rete Customer"
        win.contentView = webView
        win.contentMinSize = NSSize(width: 400, height: 550)
        win.center()
        window = win
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        webView.load(URLRequest(url: url))
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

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
