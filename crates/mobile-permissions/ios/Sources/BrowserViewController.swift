import Tauri
import UIKit
import WebKit

final class BrowserViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    var onTools: ((BrowserViewController) -> Void)?
    var dotSize = 58
    var dotColor = "#105442"
    private let positionKey = "browser.dot.position"
    private var draggingDot = false
    private let ring = CAShapeLayer()
    private var loadingObservation: NSKeyValueObservation?

    private var dotArea: CGRect {
        let inset = exit.bounds.width / 2 + 16
        return view.safeAreaLayoutGuide.layoutFrame.insetBy(dx: inset, dy: inset)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let area = dotArea
        guard !draggingDot, !area.isEmpty else { return }
        let saved = UserDefaults.standard.array(forKey: positionKey) as? [Double] ?? []
        let ratios = saved.count == 2 ? saved : [1, 0.72]
        exit.center = CGPoint(x: area.minX + area.width * CGFloat(min(1, max(0, ratios[0]))),
                              y: area.minY + area.height * CGFloat(min(1, max(0, ratios[1]))))
    }

    @objc private func dragDot(_ gesture: UIPanGestureRecognizer) {
        draggingDot = gesture.state == .began || gesture.state == .changed
        exit.drag(gesture)
        let area = dotArea
        guard !area.isEmpty else { return }
        exit.center = CGPoint(x: min(area.maxX, max(area.minX, exit.center.x)),
                              y: min(area.maxY, max(area.minY, exit.center.y)))
        if gesture.state == .ended {
            UserDefaults.standard.set([Double((exit.center.x - area.minX) / area.width),
                                       Double((exit.center.y - area.minY) / area.height)], forKey: positionKey)
        }
        if !draggingDot { view.setNeedsLayout() }
    }

    private func setLoading(_ active: Bool) {
        exit.accessibilityLabel = active ? "浏览器操作，正在加载" : "浏览器操作"
        ring.isHidden = !active
        ring.removeAnimation(forKey: "spin")
        guard active else { return }
        let spin = CABasicAnimation(keyPath: "transform.rotation.z")
        spin.toValue = Double.pi * 2
        spin.duration = 0.9
        spin.repeatCount = .infinity
        ring.add(spin, forKey: "spin")
    }

    private var closed = false
    func clearSession() {
        guard !closed else { return }
        closed = true
        let channel = downloads
        try? channel.send(["tools": "closed"])
        loadingObservation = nil
        web.navigationDelegate = nil
        web.uiDelegate = nil
        web.stopLoading()
        web.configuration.userContentController.removeAllUserScripts()
        let store = web.configuration.websiteDataStore
        let types = WKWebsiteDataStore.allWebsiteDataTypes()
        func report(_ state: String) {
            try? channel.send(["tools": "cleanup", "step": "webkit", "state": state])
        }
        report("start")
        let timeout = DispatchWorkItem { report("timedOut") }
        DispatchQueue.main.asyncAfter(deadline: .now() + 5, execute: timeout)
        store.removeData(ofTypes: types, modifiedSince: Date.distantPast) {
            store.fetchDataRecords(ofTypes: types) { records in
                timeout.cancel()
                report(records.isEmpty ? "verified" : "partial")
            }
        }
    }

    func styleDot() {
        let side = CGFloat(min(max(dotSize, 44), 88))
        exit.bounds.size = CGSize(width: side, height: side)
        exit.layer.cornerRadius = side / 2
        let rgb = UInt32(dotColor.dropFirst(), radix: 16) ?? 0x105442
        let red = CGFloat(rgb >> 16) / 255
        let green = CGFloat((rgb >> 8) & 255) / 255
        let blue = CGFloat(rgb & 255) / 255
        exit.backgroundColor = UIColor(red: red, green: green, blue: blue, alpha: 1)
        exit.setTitleColor(red * 0.299 + green * 0.587 + blue * 0.114 > 0.57 ? .black : .white, for: .normal)
        ring.frame = exit.bounds
        ring.path = UIBezierPath(ovalIn: exit.bounds.insetBy(dx: 4, dy: 4)).cgPath
        ring.fillColor = UIColor.clear.cgColor
        ring.strokeColor = exit.titleColor(for: .normal)?.cgColor
        ring.lineWidth = 2.5
        ring.lineCap = .round
        ring.strokeEnd = 0.73
        viewIfLoaded?.setNeedsLayout()
    }
    private let address: URL
    private let downloads: Channel
    private let web: WKWebView

    init(address: URL, downloads: Channel, userAgent: String?, desktopViewport: String?, githubArtifacts: String?, videoDefaults: String?) {
        self.address = address
        self.downloads = downloads
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.allowsInlineMediaPlayback = true
        if let host = address.host?.lowercased(), host == "yangshipin.cn" || host.hasSuffix(".yangshipin.cn") {
            config.mediaTypesRequiringUserActionForPlayback = []
        }
        if let script = videoDefaults {
            config.userContentController.addUserScript(WKUserScript(
                source: script, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        }
        if let script = githubArtifacts {
            config.userContentController.addUserScript(WKUserScript(
                source: script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
        if let script = desktopViewport {
            config.defaultWebpagePreferences.preferredContentMode = .desktop
            config.ignoresViewportScaleLimits = true
            config.userContentController.addUserScript(WKUserScript(
                source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        web = WKWebView(frame: .zero, configuration: config)
        super.init(nibName: nil, bundle: nil)
        web.customUserAgent = userAgent
        modalPresentationStyle = .fullScreen
    }

    required init?(coder: NSCoder) { return nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        web.scrollView.contentInsetAdjustmentBehavior = .never
        let safe: UIView = view
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: safe.topAnchor),
            web.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            web.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
        ])
        exit.setTitle("•••", for: .normal)
        exit.titleLabel?.font = .boldSystemFont(ofSize: 14)
        exit.accessibilityLabel = "浏览器操作"
        exit.backgroundColor = UIColor(red: 0.06, green: 0.33, blue: 0.26, alpha: 1)
        styleDot()
        exit.addTarget(self, action: #selector(menu), for: .touchUpInside)
        exit.addGestureRecognizer(UIPanGestureRecognizer(target: self, action: #selector(dragDot(_:))))
        exit.layer.addSublayer(ring)
        view.addSubview(exit)
        loadingObservation = web.observe(\.isLoading, options: [.initial, .new]) { [weak self] page, _ in
            self?.setLoading(page.isLoading)
        }
        web.navigationDelegate = self
        web.uiDelegate = self
        web.load(URLRequest(url: address))
    }

    override var prefersStatusBarHidden: Bool { true }

    static func bookmarks(_ action: String = "list", _ address: String = "", _ title: String = "",
                          _ imported: [[String:String]] = [], _ category: String = "") -> [[String:String]] {
        let key = "browser.bookmarks"
        let prefs = UserDefaults.standard
        var items = prefs.array(forKey: key) as? [[String:String]] ??
            (prefs.stringArray(forKey: key) ?? []).map { ["url": $0, "title": ""] }
        if action == "list" { return items }
        if let index = items.firstIndex(where: { $0["url"] == address }) {
            if action == "remove" { items.remove(at: index) }
            else if action == "rename" || (action == "add" && items[index]["title"] == "") {
                items[index]["title"] = title
                if action == "rename" { items[index]["category"] = category }
            }
        } else if action == "add" {
            items.insert(["url":address, "title":title, "category":category], at: 0)
        }
        if action == "merge" {
            var seen = Set(items.compactMap { $0["url"] })
            for item in imported {
                if let url = item["url"], seen.insert(url).inserted { items.append(item) }
            }
        }
        prefs.set(items, forKey: key)
        return items
    }

    private func confirmRemoval(_ url: String, _ label: String) {
        let alert = UIAlertController(title: "删除书签？", message: label, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "取消", style: .cancel))
        alert.addAction(UIAlertAction(title: "删除", style: .destructive) { _ in
            _ = Self.bookmarks("remove", url)
        })
        present(alert, animated: true)
    }

    private func editBookmark(_ url: URL, _ existing: String?) {
        let editor = UIAlertController(title: existing == nil ? "添加书签" : "编辑书签", message: url.host, preferredStyle: .alert)
        editor.addTextField { field in
            field.text = existing?.isEmpty == false ? existing : (existing == nil ? self.web.title ?? url.host : url.host)
            field.clearButtonMode = .always
        }
        editor.addTextField { field in
            field.placeholder = "自定义分类（留空为未分类）"
            field.text = Self.bookmarks().first { $0["url"] == url.absoluteString }?["category"]
        }
        editor.addAction(UIAlertAction(title: "保存", style: .default) { [weak editor] _ in
            let text = editor?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let group = editor?.textFields?.last?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            _ = Self.bookmarks(existing == nil ? "add" : "rename", url.absoluteString,
                               String((text.isEmpty ? (url.host ?? "") : text).prefix(120)), [], String(group.unicodeScalars.prefix(32)))
        })
        if existing != nil {
            editor.addAction(UIAlertAction(title: "删除书签", style: .destructive) { _ in
                self.confirmRemoval(url.absoluteString, existing ?? url.absoluteString)
            })
        }
        editor.addAction(UIAlertAction(title: "取消", style: .cancel))
        present(editor, animated: true)
    }

    private let exit = BrowserExitButton(frame: CGRect(x: 0, y: 0, width: 58, height: 58))
    private weak var activeMenu: UIAlertController?
    private var progress = ""

    func update(badge: String, summary: String, notice: String) {
        exit.setTitle(badge.isEmpty ? "•••" : badge, for: .normal)
        progress = [summary, notice].filter { !$0.isEmpty }.joined(separator: "\n")
        activeMenu?.message = progress
    }

    private func navigate(_ value: String, scanned: Bool) {
        let raw = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let address = scanned || raw.contains("://") ? raw : "https://" + raw
        guard !address.contains("\\"), address.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              let url = URL(string: address), let host = url.host?.lowercased()
                .trimmingCharacters(in: CharacterSet(charactersIn: ".")), !host.isEmpty,
              ["https", "http"].contains(url.scheme?.lowercased() ?? ""),
              url.user == nil, url.password == nil, (url.port ?? 0) <= 65535,
              !["tauri.localhost", "asset.localhost", "ipc.localhost"].contains(host),
              !(["localhost", "127.0.0.1", "[::1]", "::1"].contains(host) && url.port == 1420)
        else {
            progress = scanned ? "二维码中没有有效的 HTTP 或 HTTPS 网址" : "请输入有效的 HTTP 或 HTTPS 网址"
            menu()
            return
        }
        web.load(URLRequest(url: url))
    }

    @objc private func menu() {
        web.evaluateJavaScript("window.__autoBackupVideo && window.__autoBackupVideo.state()") { [weak self] state, _ in
            guard let self = self, self.viewIfLoaded?.window != nil, self.presentedViewController == nil else { return }
            self.showMenu(videoState: state as? String)
        }
    }

    private func showMenu(videoState: String?) {
        let panel = UIAlertController(title: "浏览器操作", message: progress, preferredStyle: .alert)
        activeMenu = panel
        panel.addTextField { field in
            field.text = self.web.url?.absoluteString
            field.keyboardType = .URL
            field.autocapitalizationType = .none
            field.clearButtonMode = .always
        }
        panel.addAction(UIAlertAction(title: "前往", style: .default) { [weak self, weak panel] _ in
            let raw = panel?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            self?.navigate(raw, scanned: false)
        })
        if videoState == "video" || videoState == "fullscreen" {
            let full = videoState == "fullscreen"
            panel.addAction(UIAlertAction(title: full ? "退出全屏" : "视频全屏", style: .default) { [weak self] _ in
                self?.web.evaluateJavaScript(full ? "window.__autoBackupVideo.exit()" : "window.__autoBackupVideo.enter()",
                                             completionHandler: nil)
            })
        }
        panel.addAction(UIAlertAction(title: "扫一扫", style: .default) { [weak self] _ in
            let scanner = BrowserQrScanner()
            scanner.modalPresentationStyle = .fullScreen
            scanner.onScan = { [weak self] value in self?.navigate(value, scanned: true) }
            self?.present(scanner, animated: true)
        })
        if let url = web.url, let scheme = url.scheme, ["http","https"].contains(scheme), url.user == nil, url.password == nil {
            let saved = Self.bookmarks().first { $0["url"] == url.absoluteString }?["title"]
            panel.addAction(UIAlertAction(title: saved == nil ? "收藏当前页" : "编辑书签", style: .default) { _ in
                self.editBookmark(url, saved)
            })
        }
        panel.addAction(UIAlertAction(title: "我的书签", style: .default) { _ in
            let list = UIAlertController(title: "我的书签", message: nil, preferredStyle: .alert)
            for item in Self.bookmarks() {
                guard let value = item["url"], let url = URL(string:value) else { continue }
                let name = item["title"] ?? ""
                let group = item["category"] ?? ""
                let label = (group.isEmpty ? "" : "[\(group)] ") + (name.isEmpty ? value : name)
                list.addAction(UIAlertAction(title: label, style: .default) { _ in
                    let menu = UIAlertController(title: label, message: value, preferredStyle: .alert)
                    menu.addAction(UIAlertAction(title: "打开", style: .default) { _ in self.web.load(URLRequest(url: url)) })
                    menu.addAction(UIAlertAction(title: "编辑书签", style: .default) { _ in self.editBookmark(url, name) })
                    menu.addAction(UIAlertAction(title: "删除书签", style: .destructive) { _ in self.confirmRemoval(value, label) })
                    menu.addAction(UIAlertAction(title: "取消", style: .cancel))
                    self.present(menu, animated: true)
                })
            }
            list.addAction(UIAlertAction(title: "关闭", style: .cancel))
            self.present(list, animated: true)
        })
        if web.canGoBack { panel.addAction(UIAlertAction(title: "后退", style: .default) { _ in self.web.goBack() }) }
        if web.canGoForward { panel.addAction(UIAlertAction(title: "前进", style: .default) { _ in self.web.goForward() }) }
        panel.addAction(UIAlertAction(title: "刷新", style: .default) { _ in self.web.reload() })
        panel.addAction(UIAlertAction(title: "全部功能与设置", style: .default) { [weak self] _ in
            guard let self = self else { return }
            let current = self.web.url ?? self.address
            let url = ["http", "https"].contains(current.scheme ?? "") ? current : self.address
            self.onTools?(self)
            self.dismiss(animated: true) {
                try? self.downloads.send(["tools": "open", "url": url.absoluteString])
            }
        })
        panel.addAction(UIAlertAction(title: "退出浏览器", style: .destructive) { _ in
            self.clearSession()
            self.dismiss(animated: true)
        })
        panel.addAction(UIAlertAction(title: "收起", style: .cancel))
        present(panel, animated: true)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let scheme = action.request.url?.scheme
        if scheme?.lowercased() == "magnet", action.targetFrame?.isMainFrame != false,
           let link = action.request.url?.absoluteString {
            decisionHandler(.cancel)
            clearSession()
            dismiss(animated: true) {
                try? self.downloads.send(["tools": "open", "url": link])
            }
            return
        }
        guard scheme == "http" || scheme == "https" else {
            decisionHandler(.cancel)
            return
        }
        if scheme == "https", action.targetFrame?.isMainFrame == true,
           action.navigationType == .linkActivated, action.request.httpMethod == "GET",
           let url = action.request.url, url.host == "github.com" || url.host == "nightly.link",
           url.fragment?.hasPrefix("ab-sha256=") == true {
            enqueue(url, name: nil)
            decisionHandler(.cancel)
            return
        }
        if #available(iOS 14.5, *), action.shouldPerformDownload,
           action.request.httpMethod == "GET", let url = action.request.url {
            enqueue(url, name: nil)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigation: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard let response = navigation.response as? HTTPURLResponse,
              let url = response.url, navigation.isForMainFrame else {
            decisionHandler(.allow)
            return
        }
        let disposition = response.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        if !navigation.canShowMIMEType || disposition.lowercased().hasPrefix("attachment") {
            enqueue(url, name: response.suggestedFilename)
            decisionHandler(.cancel)
        } else {
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if action.targetFrame == nil { webView.load(action.request) }
        return nil
    }

    private func enqueue(_ url: URL, name: String?) {
        guard let host = url.host?.lowercased() else { return }
        web.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self, downloads, agent = web.customUserAgent] cookies in
            guard self?.closed == false else { return }
            let path = url.path.isEmpty ? "/" : url.path
            let matching = cookies.filter { cookie in
                let domain = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
                let domainMatches = host == domain || (cookie.domain.hasPrefix(".") && host.hasSuffix("." + domain))
                let pathMatches = path == cookie.path || path.hasPrefix(cookie.path.hasSuffix("/") ? cookie.path : cookie.path + "/")
                return domainMatches && pathMatches && (!cookie.isSecure || url.scheme == "https")
                    && (cookie.expiresDate.map { $0 > Date() } ?? true)
            }
            let headers = HTTPCookie.requestHeaderFields(with: matching)
            var payload: [String: String] = ["url": url.absoluteString]
            payload["user_agent"] = agent
            payload["name"] = name
            payload["cookie"] = headers["Cookie"]
            try? downloads.send(payload)
        }
    }
}
