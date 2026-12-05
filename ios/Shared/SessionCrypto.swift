import CryptoKit
import Foundation

/// Swift port of src/crypto.js. Must stay byte-compatible with the web receiver.
struct SessionContext: Sendable {
    let secret: String
    let roomTopic: String
    let key: SymmetricKey
    let verifyCode: String

    private static let verifyAlphabet = Array("23456789ABCDEFGHJKMNPQRSTUVWXYZ")

    static func isValidSecret(_ s: String) -> Bool {
        s.range(of: "^[A-Za-z0-9_-]{16,64}$", options: .regularExpression) != nil
    }

    init(secret: String) throws {
        guard Self.isValidSecret(secret) else { throw SessionError.invalidSecret }
        self.secret = secret
        let topic = Array(SHA256.hash(data: Data("qrcast:topic:v1:\(secret)".utf8)))
        let keyBytes = Data(SHA256.hash(data: Data("qrcast:aes256:v1:\(secret)".utf8)))
        let sas = Array(SHA256.hash(data: Data("qrcast:sas:v1:\(secret)".utf8)))
        roomTopic = "qrcast/v1/" + topic.prefix(16).map { String(format: "%02x", $0) }.joined()
        key = SymmetricKey(data: keyBytes)
        let a = Self.verifyAlphabet
        let c = (0..<4).map { a[Int(sas[$0]) % a.count] }
        verifyCode = "\(c[0])\(c[1])-\(c[2])\(c[3])"
    }

    /// AES-256-GCM envelope identical to encryptEnvelope() in crypto.js (ciphertext || tag).
    func seal(_ payload: [String: Any]) throws -> String {
        let plain = try JSONSerialization.data(withJSONObject: payload)
        let box = try AES.GCM.seal(plain, using: key, authenticating: Data(roomTopic.utf8))
        let env: [String: Any] = [
            "v": 1,
            "iv": Base64URL.encode(Data(box.nonce)),
            "ct": Base64URL.encode(box.ciphertext + box.tag),
        ]
        return String(decoding: try JSONSerialization.data(withJSONObject: env), as: UTF8.self)
    }

    /// Returns nil for anything malformed, tampered or keyed differently.
    func open(_ envelope: String) -> [String: Any]? {
        guard
            let obj = try? JSONSerialization.jsonObject(with: Data(envelope.utf8)) as? [String: Any],
            (obj["v"] as? Int) == 1,
            let ivStr = obj["iv"] as? String, let ctStr = obj["ct"] as? String,
            let iv = Base64URL.decode(ivStr), let ct = Base64URL.decode(ctStr), ct.count >= 16,
            let nonce = try? AES.GCM.Nonce(data: iv),
            let box = try? AES.GCM.SealedBox(nonce: nonce, ciphertext: ct.dropLast(16), tag: ct.suffix(16)),
            let plain = try? AES.GCM.open(box, using: key, authenticating: Data(roomTopic.utf8))
        else { return nil }
        return (try? JSONSerialization.jsonObject(with: plain)) as? [String: Any]
    }
}

enum SessionError: Error { case invalidSecret }

enum Base64URL {
    static func encode(_ d: Data) -> String {
        d.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func decode(_ s: String) -> Data? {
        var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        b += String(repeating: "=", count: (4 - b.count % 4) % 4)
        return Data(base64Encoded: b)
    }
}

/// Pairing data shared between the app and the broadcast extension through the App Group.
enum PairingStore {
    static let appGroup = "group.com.davisdilanchian.qrcast"
    static var defaults: UserDefaults { UserDefaults(suiteName: appGroup) ?? .standard }

    static var secret: String? {
        get { defaults.string(forKey: "secret").flatMap { SessionContext.isValidSecret($0) ? $0 : nil } }
        set { defaults.set(newValue, forKey: "secret") }
    }

    static var settings: StreamSettings {
        get {
            defaults.data(forKey: "streamSettings")
                .flatMap { try? JSONDecoder().decode(StreamSettings.self, from: $0) } ?? .preset(.smooth)
        }
        set {
            defaults.set(try? JSONEncoder().encode(newValue), forKey: "streamSettings")
            BroadcastSignal.post(.settingsChanged)
        }
    }

    /// TURN relay for networks that block direct links. Read when mirroring starts.
    static var relay: RelaySettings {
        get {
            defaults.data(forKey: "relaySettings")
                .flatMap { try? JSONDecoder().decode(RelaySettings.self, from: $0) } ?? RelaySettings()
        }
        set { defaults.set(try? JSONEncoder().encode(newValue), forKey: "relaySettings") }
    }

    /// Live broadcast state the extension writes about once a second and the app shows.
    /// A stale heartbeat means the extension is gone (stopped, or killed by iOS).
    static var live: LiveStatus? {
        get {
            guard let d = defaults.data(forKey: "live"),
                  let s = try? JSONDecoder().decode(LiveStatus.self, from: d),
                  Date().timeIntervalSince(s.updated) < 4 else { return nil }
            return s
        }
        set { defaults.set(newValue.flatMap { try? JSONEncoder().encode($0) }, forKey: "live") }
    }

    /// Accepts the QR link (https://…/#c=SECRET), the app link (qrcast://pair?c=SECRET) or a bare secret.
    static func secret(fromScanned text: String) -> String? {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if SessionContext.isValidSecret(t) { return t }
        guard let comps = URLComponents(string: t) else { return nil }
        let fromQuery = comps.queryItems?.first { $0.name == "c" }?.value
        let fromFragment = comps.fragment.flatMap { frag in
            URLComponents(string: "?" + frag)?.queryItems?.first { $0.name == "c" }?.value
        }
        return [fromQuery, fromFragment].compactMap { $0 }.first(where: SessionContext.isValidSecret)
    }
}
