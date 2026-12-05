import Foundation

/// TURN relay used when the phone and display can't connect directly
/// (cellular data, guest/office/school Wi-Fi, car or TV networks).
/// Saved by the app, read by the broadcast extension when mirroring starts.
struct RelaySettings: Codable, Equatable, Sendable {
    /// A TURN credentials endpoint that returns an RTCIceServer JSON array,
    /// e.g. https://yourapp.metered.live/api/v1/turn/credentials?apiKey=…
    var credentialsURL = ""
    /// Or a fixed TURN server: turn:host:3478 (comma-separate several URLs).
    var server = ""
    var username = ""
    var password = ""

    var isEmpty: Bool { credentialsURL.trimmed.isEmpty && server.trimmed.isEmpty }
}

/// One ICE server in the same JSON shape the web app uses (RTCIceServer).
struct IceServerSpec: Sendable {
    var urls: [String]
    var username: String?
    var credential: String?

    var json: [String: Any] {
        var d: [String: Any] = ["urls": urls]
        if let username { d["username"] = username }
        if let credential { d["credential"] = credential }
        return d
    }

    /// Parses RTCIceServer JSON (`urls` may be a string or an array); skips anything malformed.
    static func parse(_ any: Any?) -> [IceServerSpec] {
        guard let list = any as? [[String: Any]] else { return [] }
        return list.compactMap { d in
            let urls: [String]
            if let s = d["urls"] as? String { urls = [s] }
            else if let a = d["urls"] as? [String] { urls = a }
            else if let s = d["url"] as? String { urls = [s] }
            else { return nil }
            let valid = urls.filter { $0.hasPrefix("stun:") || $0.hasPrefix("turn:") || $0.hasPrefix("turns:") }
            guard !valid.isEmpty else { return nil }
            return IceServerSpec(urls: valid, username: d["username"] as? String, credential: d["credential"] as? String)
        }
    }
}

extension RelaySettings {
    /// Resolves the configured relay to ICE servers. Calls back on an arbitrary queue; [] if none or on error.
    func resolve(timeout: TimeInterval = 6, completion: @escaping @Sendable ([IceServerSpec]) -> Void) {
        var fixed: [IceServerSpec] = []
        let urls = server.split(separator: ",").map { String($0).trimmed }.filter { !$0.isEmpty }
        if !urls.isEmpty {
            fixed = IceServerSpec.parse([["urls": urls, "username": username.trimmed, "credential": password]])
        }
        guard let url = URL(string: credentialsURL.trimmed), url.scheme == "https" else {
            completion(fixed)
            return
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        URLSession.shared.dataTask(with: req) { data, _, _ in
            let fetched = data.flatMap { try? JSONSerialization.jsonObject(with: $0) }
            completion(IceServerSpec.parse(fetched) + fixed)
        }.resume()
    }
}

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}
