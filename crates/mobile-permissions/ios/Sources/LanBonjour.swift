import Darwin
import Foundation

final class LanBonjour: NSObject, NetServiceBrowserDelegate, NetServiceDelegate {
    private let kind = "_autobackup._tcp."
    private var advertised: NetService?
    private var browser: NetServiceBrowser?
    private var services: [String: NetService] = [:]
    private var problem: String?

    func start(name: String, port: Int32) {
        stop()
        let service = NetService(domain: "local.", type: kind, name: UUID().uuidString, port: port)
        service.setTXTRecord(NetService.data(fromTXTRecord: ["name": Data(name.utf8)]))
        service.delegate = self
        service.publish()
        advertised = service
        let scanner = NetServiceBrowser()
        scanner.delegate = self
        scanner.searchForServices(ofType: kind, inDomain: "local.")
        browser = scanner
    }

    func stop() {
        advertised?.stop()
        advertised = nil
        browser?.stop()
        browser = nil
        services.values.forEach { $0.stop() }
        services.removeAll()
        problem = nil
    }

    func snapshot() -> [String: Any?] {
        let devices: [[String: Any]] = services.values.compactMap { service in
            guard service.port > 0, let record = service.txtRecordData(),
                let data = NetService.dictionary(fromTXTRecord: record)["name"],
                let name = String(data: data, encoding: .utf8),
                let ip = service.addresses?.compactMap(ipv4).first else { return nil }
            return ["name": name, "ip": ip, "port": service.port]
        }
        var snapshot: [String: Any?] = ["devices": devices]
        if let problem = problem { snapshot["error"] = problem }
        return snapshot
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        guard service.name != advertised?.name else { return }
        services[service.name] = service
        service.delegate = self
        service.resolve(withTimeout: 5)
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didRemove service: NetService, moreComing: Bool) {
        services.removeValue(forKey: service.name)?.stop()
    }

    func netServiceBrowser(_ browser: NetServiceBrowser, didNotSearch errorDict: [String: NSNumber]) {
        problem = "无法扫描附近设备，请检查系统的局域网权限。"
    }

    func netService(_ sender: NetService, didNotPublish errorDict: [String: NSNumber]) {
        problem = "无法发布附近设备，请检查系统的局域网权限。"
    }

    private func ipv4(_ data: Data) -> String? {
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress, raw.count >= MemoryLayout<sockaddr_in>.size else { return nil }
            let addr = base.assumingMemoryBound(to: sockaddr.self)
            guard addr.pointee.sa_family == UInt8(AF_INET) else { return nil }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(addr, socklen_t(raw.count), &host, socklen_t(host.count),
                             nil, 0, NI_NUMERICHOST) == 0 else { return nil }
            return String(cString: host)
        }
    }
}
