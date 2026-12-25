import Photos
import SafariServices
import Security
import Tauri
import UIKit
import ReplayKit
import CoreMedia
import CoreImage

private struct AuthorizationPageArgs: Decodable {
    let url: URL
}

private struct BrowserSaveArgs: Decodable {
    let path: String
    let name: String
}

private struct BrowserArgs: Decodable {
    let dotColor: String
    let dotSize: Int
    let resume: Bool
    let desktopViewport: String?
    let githubArtifacts: String?
    let videoDefaults: String?
    let userAgent: String?
    let url: URL
    let downloads: Channel
}

private struct BaiduAuthArgs: Decodable {
    let value: String?
}

private struct DiscoveryArgs: Decodable {
    let name: String
    let port: Int32
}

final class PermissionsPlugin: Plugin {
    private let discovery = LanBonjour()
    private var castFrame = ""
    private var casting = false
    private var castGeneration = 0
    private let castContext = CIContext()

    private struct ScreenOptions: Decodable { let edge: Int }
    @objc func screenStart(_ invoke: Invoke) {
        let edge = (try? invoke.parseArgs(ScreenOptions.self).edge) ?? 1440
        let quality: CGFloat = edge == 960 ? 0.65 : (edge >= 1920 ? 0.9 : 0.8)
        DispatchQueue.main.async {
            let recorder = RPScreenRecorder.shared()
            guard recorder.isAvailable, !recorder.isRecording else {
                invoke.reject("系统录屏不可用")
                return
            }
            self.castGeneration += 1
            let generation = self.castGeneration
            recorder.isMicrophoneEnabled = false
            var last = 0.0
            recorder.startCapture(handler: { buffer, kind, error in
                if error != nil {
                    DispatchQueue.main.async {
                        if generation == self.castGeneration { self.casting = false }
                    }
                    return
                }
                let now = ProcessInfo.processInfo.systemUptime
                guard kind == .video, now - last > 0.14,
                      let pixels = CMSampleBufferGetImageBuffer(buffer) else { return }
                last = now
                let image = CIImage(cvPixelBuffer: pixels)
                let scale = min(1, CGFloat(edge) / max(image.extent.width, image.extent.height))
                let scaled = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
                guard let cg = self.castContext.createCGImage(scaled, from: scaled.extent),
                      let data = [quality, 0.45, 0.2, 0.09].lazy.compactMap({ level in
                          UIImage(cgImage: cg).jpegData(compressionQuality: level)
                      }).first(where: { $0.count <= 1_125_000 }) else { return }
                DispatchQueue.main.async {
                    if generation == self.castGeneration { self.castFrame = data.base64EncodedString() }
                }
            }, completionHandler: { error in
                DispatchQueue.main.async {
                    guard generation == self.castGeneration, error == nil else {
                        if error == nil { recorder.stopCapture { _ in } }
                        invoke.reject("录屏未授权或已停止")
                        return
                    }
                    self.casting = true
                    invoke.resolve([:])
                }
            })
        }
    }

    @objc func screenFrame(_ invoke: Invoke) {
        DispatchQueue.main.async {
            invoke.resolve(["jpeg": self.castFrame, "ended": !self.casting || !RPScreenRecorder.shared().isRecording])
        }
    }

    @objc func screenStop(_ invoke: Invoke) {
        DispatchQueue.main.async {
            self.castGeneration += 1
            self.casting = false
            self.castFrame = ""
            let recorder = RPScreenRecorder.shared()
            if recorder.isRecording { recorder.stopCapture { _ in } }
            invoke.resolve([:])
        }
    }

    private var baiduKeychainQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: (Bundle.main.bundleIdentifier ?? "com.qiphon.autobackup") + ".baidu-auth",
            kSecAttrAccount as String: "local-session"
        ]
    }

    @objc func readBaiduAuth(_ invoke: Invoke) {
        var query = baiduKeychainQuery
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound {
            invoke.resolve([:])
        } else if status == errSecSuccess, let data = item as? Data,
                  let value = String(data: data, encoding: .utf8) {
            invoke.resolve(["value": value])
        } else {
            invoke.reject("无法读取安全凭据")
        }
    }

    @objc func writeBaiduAuth(_ invoke: Invoke) {
        do {
            let args = try invoke.parseArgs(BaiduAuthArgs.self)
            let query = baiduKeychainQuery
            var status: OSStatus
            if let value = args.value {
                let attributes: [String: Any] = [
                    kSecValueData as String: Data(value.utf8),
                    kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
                ]
                status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
                if status == errSecItemNotFound {
                    let entry = query.merging(attributes) { _, new in new }
                    status = SecItemAdd(entry as CFDictionary, nil)
                }
            } else {
                status = SecItemDelete(query as CFDictionary)
                if status == errSecItemNotFound { status = errSecSuccess }
            }
            if status == errSecSuccess { invoke.resolve([:]) }
            else { invoke.reject("无法更新安全凭据") }
        } catch {
            invoke.reject("无法更新安全凭据")
        }
    }

    private struct BookmarkArgs: Decodable { let category: String; let action: String; let address: String; let title: String; let imported: String }
    @objc func browserBookmarks(_ invoke: Invoke) {
        do {
            let args = try invoke.parseArgs(BookmarkArgs.self)
            let imported = try JSONDecoder().decode([[String:String]].self, from: Data(args.imported.utf8))
            DispatchQueue.main.async {
                invoke.resolve(["items": BrowserViewController.bookmarks(args.action, args.address, args.title, imported, args.category)])
            }
        } catch { invoke.reject("无法读取书签") }
    }

    private struct BrowserProgress: Decodable {
        let badge: String
        let summary: String
        let notice: String
    }

    @objc func browserProgress(_ invoke: Invoke) {
        do {
            let args = try invoke.parseArgs(BrowserProgress.self)
            DispatchQueue.main.async {
                let browser = self.manager.viewController?.presentedViewController as? BrowserViewController
                browser?.update(badge: args.badge, summary: args.summary, notice: args.notice)
                invoke.resolve([:])
            }
        } catch { invoke.reject("无法更新下载进度") }
    }

    @objc func scanPair(_ invoke: Invoke) {
        DispatchQueue.main.async {
            guard let host = self.manager.viewController, host.presentedViewController == nil else {
                invoke.reject("无法启动相机")
                return
            }
            let scanner = BrowserQrScanner()
            scanner.modalPresentationStyle = .fullScreen
            scanner.instruction = "扫描对方设备上的 AutoBackup 配对二维码"
            scanner.onCancel = { invoke.resolve(["code": ""]) }
            scanner.onScan = { value in invoke.resolve(["code": value]) }
            host.present(scanner, animated: true)
        }
    }

    private var pausedBrowser: BrowserViewController?
    private var pausedAgent: String?
    private var pausedViewport: String?
    @objc func openBrowser(_ invoke: Invoke) {
        do {
            let args = try invoke.parseArgs(BrowserArgs.self)
            DispatchQueue.main.async {
                guard let host = self.manager.viewController, host.presentedViewController == nil else {
                    invoke.reject("无法显示浏览器")
                    return
                }
                let browser: BrowserViewController
                if args.resume, let paused = self.pausedBrowser, self.pausedAgent == args.userAgent,
                   self.pausedViewport == args.desktopViewport {
                    browser = paused
                } else {
                    self.pausedBrowser?.clearSession()
                    browser = BrowserViewController(address: args.url, downloads: args.downloads,
                                                    userAgent: args.userAgent, desktopViewport: args.desktopViewport,
                                                    githubArtifacts: args.githubArtifacts, videoDefaults: args.videoDefaults)
                }
                self.pausedBrowser = nil
                browser.dotColor = args.dotColor
                browser.dotSize = args.dotSize
                if browser.isViewLoaded { browser.styleDot() }
                browser.onTools = { [weak self] controller in
                    self?.pausedBrowser = controller
                    self?.pausedAgent = args.userAgent
                    self?.pausedViewport = args.desktopViewport
                }
                host.present(browser, animated: true) { invoke.resolve([:]) }
            }
        } catch {
            invoke.reject("无法打开浏览器")
        }
    }

    private let downloadQueue = DispatchQueue(label: "com.qiphon.autobackup.downloads")

    @objc func openDownloadFolder(_ invoke: Invoke) {
        DispatchQueue.main.async {
            do {
                let files = FileManager.default
                let dir = try files.url(for: .documentDirectory, in: .userDomainMask,
                                        appropriateFor: nil, create: true)
                    .appendingPathComponent("Downloads", isDirectory: true)
                try files.createDirectory(at: dir, withIntermediateDirectories: true)
                guard let host = self.manager.viewController, host.presentedViewController == nil else {
                    invoke.reject("请先关闭浏览器")
                    return
                }
                let picker = UIDocumentPickerViewController(documentTypes: ["public.item"], in: .import)
                picker.directoryURL = dir
                host.present(picker, animated: true) { invoke.resolve([:]) }
            } catch {
                invoke.reject("无法打开下载目录")
            }
        }
    }

    @objc func saveBrowserDownload(_ invoke: Invoke) {
        do {
            let args = try invoke.parseArgs(BrowserSaveArgs.self)
            downloadQueue.async {
                do {
                    let files = FileManager.default
                    let directory = try files.url(for: .documentDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: true)
                        .appendingPathComponent("Downloads", isDirectory: true)
                    try files.createDirectory(at: directory, withIntermediateDirectories: true)
                    let source = URL(fileURLWithPath: args.path)
                    for index in 0..<1000 {
                        let name = index == 0 ? args.name : "\(index)-\(args.name)"
                        let destination = directory.appendingPathComponent(name)
                        if files.fileExists(atPath: destination.path) { continue }
                        try files.moveItem(at: source, to: destination)
                        invoke.resolve(["location": "Downloads/\(name)", "name": name])
                        return
                    }
                    invoke.reject("下载目录中有太多同名文件")
                } catch {
                    invoke.reject("无法保存到下载目录")
                }
            }
        } catch {
            invoke.reject("无法读取下载文件")
        }
    }

    @objc func openAuthorizationPage(_ invoke: Invoke) {
        do {
            let args = try invoke.parseArgs(AuthorizationPageArgs.self)
            DispatchQueue.main.async {
                guard let host = self.manager.viewController, host.presentedViewController == nil else {
                    invoke.reject("无法显示百度授权页")
                    return
                }
                let browser = SFSafariViewController(url: args.url)
                browser.dismissButtonStyle = .done
                host.present(browser, animated: true) {
                    let close = BrowserExitButton(frame: CGRect(x: 0, y: 0, width: 116, height: 46))
                    close.browser = browser
                    close.setTitle("关闭浏览器", for: .normal)
                    close.backgroundColor = .systemBlue
                    close.layer.cornerRadius = 23
                    close.addTarget(close, action: #selector(BrowserExitButton.closePage), for: .touchUpInside)
                    close.addGestureRecognizer(UIPanGestureRecognizer(target: close,
                        action: #selector(BrowserExitButton.drag(_:))))
                    browser.view.addSubview(close)
                    let bounds = browser.view.safeAreaLayoutGuide.layoutFrame
                    close.center = CGPoint(x: bounds.maxX - 70, y: bounds.minY + 84)
                    close.autoresizingMask = [.flexibleLeftMargin, .flexibleBottomMargin]
                    invoke.resolve([:])
                }
            }
        } catch {
            invoke.reject("无法打开百度授权页")
        }
    }

    @objc func startDiscovery(_ invoke: Invoke) {
        do {
            let args = try invoke.parseArgs(DiscoveryArgs.self)
            DispatchQueue.main.async {
                self.discovery.start(name: args.name, port: args.port)
                invoke.resolve([:])
            }
        } catch {
            invoke.reject("设备名称或端口无效")
        }
    }

    @objc func discoveryStatus(_ invoke: Invoke) {
        DispatchQueue.main.async { invoke.resolve(self.discovery.snapshot()) }
    }

    @objc func stopDiscovery(_ invoke: Invoke) {
        DispatchQueue.main.async {
            self.discovery.stop()
            invoke.resolve([:])
        }
    }

    private func mediaStatus() -> PHAuthorizationStatus {
        if #available(iOS 14, *) {
            return PHPhotoLibrary.authorizationStatus(for: .readWrite)
        }
        return PHPhotoLibrary.authorizationStatus()
    }

    @objc func status(_ invoke: Invoke) {
        DispatchQueue.main.async {
            let authorization = self.mediaStatus()
            let media: String
            if #available(iOS 14, *), authorization == .limited {
                media = "limited"
            } else if authorization == .authorized {
                media = "granted"
            } else if authorization == .notDetermined {
                media = "prompt"
            } else if authorization == .restricted {
                media = "restricted"
            } else {
                media = "denied"
            }
            let refresh = UIApplication.shared.backgroundRefreshStatus
            let background = refresh == .available ? "available" :
                (refresh == .restricted ? "restricted" : "disabled")
            invoke.resolve(["media": media, "background": background])
        }
    }

    @objc func requestMedia(_ invoke: Invoke) {
        DispatchQueue.main.async {
            let authorization = self.mediaStatus()
            if authorization == .notDetermined {
                let complete: (PHAuthorizationStatus) -> Void = { _ in self.status(invoke) }
                if #available(iOS 14, *) {
                    PHPhotoLibrary.requestAuthorization(for: .readWrite, handler: complete)
                } else {
                    PHPhotoLibrary.requestAuthorization(complete)
                }
            } else if authorization == .denied {
                self.openSettings(invoke)
            } else {
                self.status(invoke)
            }
        }
    }

    @objc func openSettings(_ invoke: Invoke) {
        DispatchQueue.main.async {
            guard let url = URL(string: UIApplication.openSettingsURLString) else {
                invoke.reject("系统无法打开应用设置")
                return
            }
            UIApplication.shared.open(url) { opened in
                if opened { self.status(invoke) }
                else { invoke.reject("系统无法打开应用设置") }
            }
        }
    }
}

@_cdecl("init_plugin_autobackup_permissions")
public func initPlugin() -> Plugin {
    PermissionsPlugin()
}

final class BrowserExitButton: UIButton {
    weak var browser: UIViewController?

    @objc func closePage() {
        browser?.dismiss(animated: true)
    }

    @objc func drag(_ gesture: UIPanGestureRecognizer) {
        guard let container = superview else { return }
        let delta = gesture.translation(in: container)
        let area = container.safeAreaLayoutGuide.layoutFrame.insetBy(dx: bounds.width / 2, dy: bounds.height / 2)
        center = CGPoint(x: min(area.maxX, max(area.minX, center.x + delta.x)),
                         y: min(area.maxY, max(area.minY, center.y + delta.y)))
        gesture.setTranslation(.zero, in: container)
    }
}
