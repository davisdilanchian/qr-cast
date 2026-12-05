import Foundation

/// Minimal MQTT 3.1.1 over WebSocket client (QoS 0, clean session), matching src/mqtt-ws.js.
/// Only ever carries AES-GCM ciphertext.
final class MQTTClient: @unchecked Sendable {
    let url: URL
    private let topic: String
    private let queue: DispatchQueue
    private let onMessage: (String) -> Void
    private let onConnected: () -> Void
    private var task: URLSessionWebSocketTask?
    private var session: URLSession?
    private var pingTimer: DispatchSourceTimer?
    private var buffer = Data()
    private var closed = false
    private var retry = 0
    private(set) var connected = false

    init(url: URL, topic: String, queue: DispatchQueue,
         onConnected: @escaping () -> Void, onMessage: @escaping (String) -> Void) {
        self.url = url
        self.topic = topic
        self.queue = queue
        self.onConnected = onConnected
        self.onMessage = onMessage
    }

    func connect() {
        queue.async { [self] in
            guard !closed else { return }
            buffer.removeAll()
            let s = URLSession(configuration: .default)
            var req = URLRequest(url: url)
            req.setValue("mqtt", forHTTPHeaderField: "Sec-WebSocket-Protocol")
            let t = s.webSocketTask(with: req)
            session = s
            task = t
            t.resume()
            let id = "qrc_ios_" + UUID().uuidString.prefix(12).lowercased()
            send(Self.connectPacket(clientId: id))
            receive(t)
        }
    }

    func publish(_ text: String) -> Bool {
        guard connected else { return false }
        send(Self.publishPacket(topic: topic, payload: Data(text.utf8)))
        return true
    }

    func close() {
        queue.async { [self] in
            closed = true
            connected = false
            pingTimer?.cancel()
            send(Data([0xE0, 0x00]))
            task?.cancel(with: .goingAway, reason: nil)
            session?.invalidateAndCancel()
        }
    }

    private func send(_ d: Data) {
        task?.send(.data(d)) { _ in }
    }

    private func receive(_ t: URLSessionWebSocketTask) {
        t.receive { [weak self] result in
            guard let self else { return }
            self.queue.async {
                guard t === self.task else { return }
                switch result {
                case .success(.data(let d)):
                    self.buffer.append(d)
                    self.drainPackets()
                    self.receive(t)
                case .success:
                    self.receive(t)
                case .failure:
                    self.dropAndReconnect()
                }
            }
        }
    }

    private func drainPackets() {
        while buffer.count >= 2 {
            let bytes = [UInt8](buffer)
            var mult = 1, len = 0, pos = 1, complete = false
            while pos < bytes.count && pos <= 4 {
                let b = Int(bytes[pos]); pos += 1
                len += (b & 0x7F) * mult
                if b & 0x80 == 0 { complete = true; break }
                mult *= 128
            }
            guard complete, bytes.count >= pos + len else { return }
            let type = bytes[0] >> 4
            let qos = (bytes[0] >> 1) & 0x03
            let body = Array(bytes[pos..<(pos + len)])
            buffer.removeFirst(pos + len)
            switch type {
            case 2: // CONNACK
                if body.count >= 2 && body[1] == 0 {
                    connected = true
                    retry = 0
                    send(Self.subscribePacket(topic: topic))
                    startPing()
                    onConnected()
                }
            case 3: // PUBLISH
                guard body.count >= 2 else { continue }
                let tl = Int(body[0]) << 8 | Int(body[1])
                var off = 2 + tl
                if qos > 0 { off += 2 }
                guard body.count >= off else { continue }
                onMessage(String(decoding: body[off...], as: UTF8.self))
            default:
                break
            }
        }
    }

    private func startPing() {
        pingTimer?.cancel()
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 25, repeating: 25)
        t.setEventHandler { [weak self] in self?.send(Data([0xC0, 0x00])) }
        t.resume()
        pingTimer = t
    }

    private func dropAndReconnect() {
        connected = false
        pingTimer?.cancel()
        task?.cancel()
        session?.invalidateAndCancel()
        task = nil
        guard !closed else { return }
        retry += 1
        let delay = min(15.0, 0.8 * pow(1.7, Double(retry)))
        queue.asyncAfter(deadline: .now() + delay) { [weak self] in self?.connect() }
    }

    // MARK: Packet builders (see mqtt-ws.js)

    static func remainingLength(_ n: Int) -> [UInt8] {
        var out: [UInt8] = []
        var x = n
        repeat {
            var b = UInt8(x % 128)
            x /= 128
            if x > 0 { b |= 0x80 }
            out.append(b)
        } while x > 0
        return out
    }

    static func mqttString(_ s: String) -> [UInt8] {
        let b = Array(s.utf8)
        return [UInt8(b.count >> 8), UInt8(b.count & 0xFF)] + b
    }

    static func connectPacket(clientId: String, keepAlive: Int = 45) -> Data {
        let body = mqttString("MQTT") + [0x04, 0x02, UInt8(keepAlive >> 8), UInt8(keepAlive & 0xFF)] + mqttString(clientId)
        return Data([0x10] + remainingLength(body.count) + body)
    }

    static func subscribePacket(topic: String, packetId: UInt16 = 1) -> Data {
        let body = [UInt8(packetId >> 8), UInt8(packetId & 0xFF)] + mqttString(topic) + [0x00]
        return Data([0x82] + remainingLength(body.count) + body)
    }

    static func publishPacket(topic: String, payload: Data) -> Data {
        let body = mqttString(topic) + [UInt8](payload)
        return Data([0x30] + remainingLength(body.count) + body)
    }
}
