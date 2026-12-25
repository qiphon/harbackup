import AVFoundation
import UIKit

final class BrowserQrScanner: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var instruction = "将相机对准网址二维码"
    var onCancel: (() -> Void)?
    var onScan: ((String) -> Void)?
    private let session = AVCaptureSession()
    private let cameraQueue = DispatchQueue(label: "autobackup.browser.qr")
    private lazy var preview = AVCaptureVideoPreviewLayer(session: session)
    private let prompt = UILabel()
    private var finished = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        preview.videoGravity = .resizeAspectFill
        view.layer.addSublayer(preview)
        prompt.text = instruction
        prompt.textColor = .white
        prompt.backgroundColor = .black.withAlphaComponent(0.7)
        prompt.numberOfLines = 0
        prompt.textAlignment = .center
        let cancel = UIButton(type: .system)
        cancel.setTitle("取消", for: .normal)
        cancel.setTitleColor(.white, for: .normal)
        cancel.backgroundColor = .black.withAlphaComponent(0.7)
        cancel.addTarget(self, action: #selector(closeScanner), for: .touchUpInside)
        let controls = UIStackView(arrangedSubviews: [prompt, cancel])
        controls.axis = .vertical
        controls.spacing = 12
        controls.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(controls)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            controls.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 20),
            controls.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -20),
            controls.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -16),
            prompt.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            cancel.heightAnchor.constraint(equalToConstant: 48)
        ])
        AVCaptureDevice.requestAccess(for: .video) { [weak self] allowed in
            DispatchQueue.main.async {
                guard let self = self, !self.finished else { return }
                if allowed { self.start() }
                else { self.prompt.text = "扫码需要相机权限，请在系统设置中允许访问相机。" }
            }
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview.frame = view.bounds
        if let orientation = view.window?.windowScene?.interfaceOrientation,
           let video = AVCaptureVideoOrientation(rawValue: orientation.rawValue),
           let connection = preview.connection, connection.isVideoOrientationSupported {
            connection.videoOrientation = video
        }
    }

    private func start() {
        let output = AVCaptureMetadataOutput()
        guard let camera = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: camera), session.canAddInput(input)
        else { prompt.text = "无法打开相机"; return }
        session.addInput(input)
        guard session.canAddOutput(output) else { prompt.text = "无法启动扫码"; return }
        session.addOutput(output)
        guard output.availableMetadataObjectTypes.contains(.qr) else { prompt.text = "设备不支持扫码"; return }
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = [.qr]
        view.setNeedsLayout()
        cameraQueue.async { [session] in session.startRunning() }
    }

    @objc private func closeScanner() {
        finish(nil)
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject],
                        from connection: AVCaptureConnection) {
        guard let code = objects.first as? AVMetadataMachineReadableCodeObject else { return }
        finish(code.stringValue ?? "")
    }

    private func finish(_ value: String?) {
        guard !finished else { return }
        finished = true
        cameraQueue.async { [session] in session.stopRunning() }
        dismiss(animated: true) { [onScan, onCancel] in
            if let value = value { onScan?(value) } else { onCancel?() }
        }
    }
}
