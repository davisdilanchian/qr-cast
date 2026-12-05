import Foundation

/// Swift port of EncryptedSignaling (src/signaling.js) without the BroadcastChannel path.
final class Signaling: @unchecked Sendable {
    static let brokers = [
        "wss://broker.emqx.io:8084/mqtt",
        "wss://broker.hivemq.com:8884/mqtt",
    ]

    let context: SessionContext
    let peerId: String
    private let queue: DispatchQueue
    private var clients: [MQTTClient] = []
    private var seen: [String] = []
    private var pending: [String] = []
    var onMessage: (_ type: String, _ from: String, _ data: [String: Any]) -> Void = { _, _, _ in }
    var onRelayChange: (_ connected: Int) -> Void = { _ in }

    init(context: SessionContext, queue: DispatchQueue) {
        self.context = context
        self.queue = queue
        peerId = "tx_" + (0..<6).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
    }

    func start() {
        for s in Self.brokers {
            guard let url = URL(string: s) else { continue }
            let c = MQTTClient(url: url, topic: context.roomTopic, queue: queue,
                onConnected: { [weak self] in self?.flush() },
                onMessage: { [weak self] raw in self?.handle(raw) })
            clients.append(c)
            c.connect()
        }
    }

    func send(_ type: String, _ data: [String: Any] = [:]) {
        queue.async { [self] in
            let env: [String: Any] = [
                "id": (0..<8).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined(),
                "from": peerId,
                "ts": Int(Date().timeIntervalSince1970 * 1000),
                "type": type,
                "data": data,
            ]
            guard let sealed = try? context.seal(env) else { return }
            let delivered = clients.reduce(0) { $0 + ($1.publish(sealed) ? 1 : 0) }
            if delivered == 0 {
                pending.append(sealed)
                if pending.count > 40 { pending.removeFirst() }
            }
        }
    }

    func close() {
        clients.forEach { $0.close() }
        clients.removeAll()
    }

    private func flush() {
        onRelayChange(clients.filter(\.connected).count)
        let batch = pending
        pending.removeAll()
        for m in batch { clients.forEach { _ = $0.publish(m) } }
    }

    private func handle(_ raw: String) {
        guard let msg = context.open(raw),
              let id = msg["id"] as? String, let from = msg["from"] as? String,
              let type = msg["type"] as? String, from != peerId, !seen.contains(id)
        else { return }
        seen.append(id)
        if seen.count > 400 { seen.removeFirst() }
        onMessage(type, from, msg["data"] as? [String: Any] ?? [:])
    }
}
