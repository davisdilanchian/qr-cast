import CoreMedia
import QuartzCore
import Foundation
import ReplayKit
import WebRTC

/// WebRTC sender that mirrors ReplayKit frames to the web receiver.
/// Follows the sender role in src/webrtc.js: hello -> ready -> offer, impolite peer,
/// 'qrcast-control' DataChannel, VP8 video (Opus audio is WebRTC's default).
final class MirrorPeer: NSObject, @unchecked Sendable {
    private let queue = DispatchQueue(label: "qrcast.peer")
    private let signaling: Signaling
    private var settings: StreamSettings
    private var transceiver: RTCRtpTransceiver?
    private var state = "Starting…"
    private var statsTimer: DispatchSourceTimer?
    private var prevBytes: UInt64 = 0
    private var prevStatsTime: CFTimeInterval = 0
    private let factory: RTCPeerConnectionFactory
    private let videoSource: RTCVideoSource
    private let capturer: RTCVideoCapturer
    private var pc: RTCPeerConnection?
    private var dc: RTCDataChannel?
    /// Binary media channel for displays that can't show WebRTC video (see AvCodecSender).
    private var avDc: RTCDataChannel?
    private var codec: AvCodecSender?
    private var remotePeerId: String?
    private var helloTimer: DispatchSourceTimer?
    private var pendingCandidates: [RTCIceCandidate] = []
    private var closed = false
    /// TURN relay servers from the app's Relay setting, also sent to the display in 'hello'.
    private var relayServers: [IceServerSpec] = []
    private var linkTimer: DispatchSourceTimer?
    private var connected = false
    private var forceVp8 = false
    var onStatus: (LiveStatus) -> Void = { _ in }
    var onFatal: (String) -> Void = { _ in }

    init(context: SessionContext, settings: StreamSettings) {
        self.settings = settings
        signaling = Signaling(context: context, queue: queue)
        RTCAudioSession.sharedInstance().useManualAudio = true
        RTCAudioSession.sharedInstance().isAudioEnabled = false
        factory = RTCPeerConnectionFactory(
            encoderFactory: RTCDefaultVideoEncoderFactory(),
            decoderFactory: RTCDefaultVideoDecoderFactory())
        videoSource = factory.videoSource(forScreenCast: true)
        capturer = RTCVideoCapturer(delegate: videoSource)
        super.init()
        applyToSource()
    }

    /// Applies new options mid-broadcast: no renegotiation needed.
    func update(_ newSettings: StreamSettings) {
        queue.async { [self] in
            settings = newSettings
            applyToSource()
            applyToSender()
            codec?.update(newSettings)
        }
    }

    // The source adapter scales and drops frames on the way to the hardware encoder.
    private func applyToSource() {
        let size = settings.outputSize
        videoSource.adaptOutputFormat(toWidth: size.long, height: size.short, fps: Int32(settings.fps))
    }

    private func applyToSender() {
        guard let sender = transceiver?.sender else { return }
        let params = sender.parameters
        params.encodings.first?.maxBitrateBps = NSNumber(value: settings.maxKbps * 1000)
        params.encodings.first?.maxFramerate = NSNumber(value: settings.fps)
        let pref: RTCDegradationPreference = switch settings.priority {
        case .motion: .maintainFramerate
        case .detail: .maintainResolution
        case .balanced: .balanced
        }
        params.degradationPreference = NSNumber(value: pref.rawValue)
        sender.parameters = params
    }

    private func setState(_ s: String) {
        state = s
        onStatus(LiveStatus(state: s))
    }

    func start() {
        signaling.onMessage = { [weak self] type, from, data in self?.handle(type, from, data) }
        signaling.onRelayChange = { [weak self] n in
            guard let self, self.remotePeerId == nil, n > 0 else { return }
            self.setState("Looking for the display…")
        }
        queue.async { [self] in setState("Preparing relay…") }
        PairingStore.relay.resolve { [weak self] servers in
            guard let self else { return }
            self.queue.async {
                guard !self.closed else { return }
                self.relayServers = servers
                self.makePeerConnection()
                self.signaling.start()
                self.setState("Connecting to relay…")
                self.startStats()
                let t = DispatchSource.makeTimerSource(queue: self.queue)
                t.schedule(deadline: .now(), repeating: 1.8)
                t.setEventHandler { [weak self] in
                    guard let self, self.remotePeerId == nil else { return }
                    var hello: [String: Any] = ["role": "sender", "device": "iPhone (app)"]
                    if !self.relayServers.isEmpty { hello["iceServers"] = self.relayServers.map(\.json) }
                    self.signaling.send("hello", hello)
                }
                t.resume()
                self.helloTimer = t
            }
        }
    }

    func push(_ sampleBuffer: CMSampleBuffer) {
        guard !closed, let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        var rotation = RTCVideoRotation._0
        if let raw = CMGetAttachment(sampleBuffer, key: RPVideoSampleOrientationKey as CFString, attachmentModeOut: nil) as? NSNumber,
           let o = CGImagePropertyOrientation(rawValue: raw.uint32Value) {
            switch o {
            case .left: rotation = ._90
            case .down: rotation = ._180
            case .right: rotation = ._270
            default: rotation = ._0
            }
        }
        if codec != nil {
            let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
            let degrees = rotation == ._90 ? 90 : rotation == ._180 ? 180 : rotation == ._270 ? 270 : 0
            queue.async { [self] in codec?.encode(pixelBuffer, pts: pts, rotation: degrees) }
            return
        }
        let ns = Int64(CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sampleBuffer)) * 1_000_000_000)
        let frame = RTCVideoFrame(buffer: RTCCVPixelBuffer(pixelBuffer: pixelBuffer), rotation: rotation, timeStampNs: ns)
        videoSource.capturer(capturer, didCapture: frame)
    }

    /// App audio (what's playing on the phone); only the codec path carries it.
    func pushAudio(_ sampleBuffer: CMSampleBuffer) {
        guard !closed else { return }
        queue.async { [self] in codec?.encodeAudio(sampleBuffer) }
    }

    /// The display can't show WebRTC video but decodes H.264 itself: send packets on 'qrcast-av' instead.
    private func startCodecPath() {
        guard codec == nil, avDc != nil else { return }
        transceiver?.sender.track?.isEnabled = false
        codec = AvCodecSender(
            queue: queue, settings: settings,
            send: { [weak self] d in _ = self?.avDc?.sendData(RTCDataBuffer(data: d, isBinary: true)) },
            backlog: { [weak self] in self?.avDc?.bufferedAmount ?? 0 },
            control: { [weak self] o in self?.sendControl(o) })
        setState("Mirroring")
    }

    func setAway(_ away: Bool) {
        queue.async { [self] in sendControl(["kind": "sender-away", "away": away]) }
    }

    func stop() {
        queue.sync {
            guard !closed else { return }
            closed = true
            helloTimer?.cancel()
            statsTimer?.cancel()
            linkTimer?.cancel()
            codec?.stop()
            sendControl(["kind": "stop-cast"])
            sendControl(["kind": "bye"])
            signaling.send("bye")
        }
        // Let the goodbye leave before tearing down.
        Thread.sleep(forTimeInterval: 0.3)
        queue.sync {
            dc?.close()
            avDc?.close()
            pc?.close()
            signaling.close()
        }
    }

    // MARK: Signaling

    private func handle(_ type: String, _ from: String, _ data: [String: Any]) {
        guard !closed else { return }
        switch type {
        case "ready":
            if let target = data["target"] as? String, target != signaling.peerId { return }
            guard remotePeerId == nil else { return }
            remotePeerId = from
            helloTimer?.cancel()
            // The display may share its own TURN relay (Settings on the display).
            addIceServers(IceServerSpec.parse(data["iceServers"]))
            setState("Display found, connecting…")
            armLinkTimer()
            negotiate()
        case "busy":
            if let target = data["target"] as? String, target != signaling.peerId { return }
            onFatal("This display is already paired with another phone. Refresh the QR code on the display and scan again.")
        case "bye":
            if from == remotePeerId { onFatal("The display disconnected.") }
        case "description":
            guard from == remotePeerId || remotePeerId == nil,
                  let d = data["description"] as? [String: Any],
                  let typeStr = d["type"] as? String, let sdp = d["sdp"] as? String else { return }
            applyRemote(type: typeStr, sdp: sdp)
        case "candidate":
            guard let c = data["candidate"] as? [String: Any], let cand = c["candidate"] as? String, !cand.isEmpty else { return }
            let ice = RTCIceCandidate(sdp: cand, sdpMLineIndex: Int32(c["sdpMLineIndex"] as? Int ?? 0), sdpMid: c["sdpMid"] as? String)
            if pc?.remoteDescription == nil {
                pendingCandidates.append(ice)
            } else {
                pc?.add(ice) { _ in }
            }
        default:
            break
        }
    }

    private func negotiate() {
        guard let pc else { return }
        pc.offer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { [weak self] sdp, _ in
            guard let self, let sdp else { return }
            self.queue.async {
                pc.setLocalDescription(sdp) { _ in
                    self.queue.async {
                        self.signaling.send("description", ["description": ["type": "offer", "sdp": sdp.sdp]])
                    }
                }
            }
        }
    }

    private func applyRemote(type: String, sdp: String) {
        guard let pc else { return }
        let sdpType: RTCSdpType
        switch type {
        case "answer": sdpType = .answer
        case "offer": sdpType = .offer
        default: return
        }
        // Impolite peer: ignore a colliding offer from the display.
        if sdpType == .offer && pc.signalingState != .stable { return }
        pc.setRemoteDescription(RTCSessionDescription(type: sdpType, sdp: sdp)) { [weak self] err in
            guard let self, err == nil else { return }
            self.queue.async {
                for c in self.pendingCandidates { pc.add(c) { _ in } }
                self.pendingCandidates.removeAll()
                guard sdpType == .offer else { return }
                pc.answer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { answer, _ in
                    guard let answer else { return }
                    pc.setLocalDescription(answer) { _ in
                        self.signaling.send("description", ["description": ["type": "answer", "sdp": answer.sdp]])
                    }
                }
            }
        }
    }

    // MARK: Peer connection

    private func makePeerConnection() {
        let config = RTCConfiguration()
        config.iceServers = relayServers.map(Self.rtcServer) + [
            RTCIceServer(urlStrings: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"]),
            RTCIceServer(urlStrings: ["stun:stun.cloudflare.com:3478"]),
        ]
        config.sdpSemantics = .unifiedPlan
        config.bundlePolicy = .maxBundle
        config.continualGatheringPolicy = .gatherContinually
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let pc = factory.peerConnection(with: config, constraints: constraints, delegate: self) else {
            onFatal("Could not start WebRTC.")
            return
        }
        self.pc = pc

        let dcConfig = RTCDataChannelConfiguration()
        dcConfig.isOrdered = true
        dc = pc.dataChannel(forLabel: "qrcast-control", configuration: dcConfig)
        dc?.delegate = self
        let avConfig = RTCDataChannelConfiguration()
        avConfig.isOrdered = true
        avDc = pc.dataChannel(forLabel: "qrcast-av", configuration: avConfig)

        let track = factory.videoTrack(with: videoSource, trackId: "qrcast-screen")
        track.isEnabled = true
        let initTx = RTCRtpTransceiverInit()
        initTx.direction = .sendOnly
        initTx.streamIds = ["qrcast-screen"]
        guard let tx = pc.addTransceiver(with: track, init: initTx) else { return }
        transceiver = tx

        // VP8 only (as in webrtc.js _preferVp8): every Chromium display can decode it.
        let codecs = factory.rtpSenderCapabilities(forKind: kRTCMediaStreamTrackKindVideo).codecs
        let vp8 = codecs.filter { $0.name.lowercased() == "vp8" }
        if !vp8.isEmpty {
            let rest = codecs.filter { !["vp8", "h264"].contains($0.name.lowercased()) }
            try? tx.setCodecPreferences(vp8 + rest, error: ())
            forceVp8 = true
        }
        applyToSender()
    }

    private static func rtcServer(_ s: IceServerSpec) -> RTCIceServer {
        RTCIceServer(urlStrings: s.urls, username: s.username, credential: s.credential)
    }

    /// Adds relay servers to the live connection (before the offer, so they're gathered).
    private func addIceServers(_ extra: [IceServerSpec]) {
        guard let pc, !extra.isEmpty else { return }
        let config = pc.configuration
        config.iceServers = extra.map(Self.rtcServer) + config.iceServers
        _ = pc.setConfiguration(config)
    }

    /// If no route forms soon after pairing, say why instead of "connecting…" forever.
    private func armLinkTimer() {
        linkTimer?.cancel()
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 15)
        t.setEventHandler { [weak self] in
            guard let self, !self.closed, !self.connected else { return }
            let hasRelay = self.pc?.configuration.iceServers.contains { $0.urlStrings.contains { $0.hasPrefix("turn") } } ?? false
            self.setState(!hasRelay
                ? "Can't reach the display directly. Add a TURN relay under Relay below, or put both on the same Wi-Fi (e.g. your Personal Hotspot)."
                : "Can't reach the display, even through the relay. Check the Relay settings below.")
        }
        t.resume()
        linkTimer = t
    }

    /// The display can't show H.264 (some TV/car browsers): renegotiate with VP8 only.
    private func fallbackToVp8() {
        guard !forceVp8, let tx = transceiver else { return }
        forceVp8 = true
        let codecs = factory.rtpSenderCapabilities(forKind: kRTCMediaStreamTrackKindVideo).codecs
        let vp8 = codecs.filter { $0.name.lowercased() == "vp8" }
        guard !vp8.isEmpty else { return }
        let rest = codecs.filter { !["vp8", "h264"].contains($0.name.lowercased()) }
        try? tx.setCodecPreferences(vp8 + rest, error: ())
        negotiate()
    }

    /// Writes state plus outbound video stats about once a second (also the app's heartbeat).
    private func startStats() {
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 1, repeating: 1)
        t.setEventHandler { [weak self] in
            guard let self, let pc = self.pc else { return }
            pc.statistics { report in
                var live = LiveStatus(state: self.state)
                var bytes: UInt64 = 0
                for stat in report.statistics.values {
                    let v = stat.values
                    if stat.type == "outbound-rtp", (v["kind"] as? String) == "video" {
                        live.width = (v["frameWidth"] as? NSNumber)?.intValue ?? 0
                        live.height = (v["frameHeight"] as? NSNumber)?.intValue ?? 0
                        live.fps = (v["framesPerSecond"] as? NSNumber)?.intValue ?? 0
                        bytes = (v["bytesSent"] as? NSNumber)?.uint64Value ?? 0
                    } else if stat.type == "candidate-pair", (v["state"] as? String) == "succeeded",
                              let rtt = v["currentRoundTripTime"] as? NSNumber {
                        live.rttMs = Int(rtt.doubleValue * 1000)
                    }
                }
                self.queue.async {
                    if let c = self.codec {
                        live.width = c.stats.width
                        live.height = c.stats.height
                        live.fps = c.stats.fps
                        live.kbps = c.stats.kbps
                        self.onStatus(live)
                        return
                    }
                    let now = CACurrentMediaTime()
                    if self.prevStatsTime > 0, bytes >= self.prevBytes, now > self.prevStatsTime {
                        live.kbps = Int(Double(bytes - self.prevBytes) * 8 / (now - self.prevStatsTime) / 1000)
                    }
                    self.prevBytes = bytes
                    self.prevStatsTime = now
                    self.onStatus(live)
                }
            }
        }
        t.resume()
        statsTimer = t
    }

    private func sendControl(_ obj: [String: Any]) {
        guard let dc, dc.readyState == .open, let d = try? JSONSerialization.data(withJSONObject: obj) else { return }
        dc.sendData(RTCDataBuffer(data: d, isBinary: false))
    }
}

extension MirrorPeer: RTCPeerConnectionDelegate {
    func peerConnection(_ pc: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        queue.async { [self] in
            guard remotePeerId != nil else { return }
            var c: [String: Any] = ["candidate": candidate.sdp, "sdpMLineIndex": candidate.sdpMLineIndex]
            if let mid = candidate.sdpMid { c["sdpMid"] = mid }
            signaling.send("candidate", ["candidate": c])
        }
    }

    func peerConnection(_ pc: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        switch newState {
        case .connected:
            queue.async {
                self.connected = true
                self.linkTimer?.cancel()
                self.setState("Mirroring")
            }
        case .disconnected: queue.async { self.setState("Connection unstable, retrying…") }
        case .failed:
            queue.async { self.setState("Connection lost, retrying…") }
            pc.restartIce()
        default: break
        }
    }

    func peerConnectionShouldNegotiate(_ pc: RTCPeerConnection) {
        queue.async { [self] in if remotePeerId != nil && pc.signalingState == .stable && pc.localDescription != nil { negotiate() } }
    }

    func peerConnection(_ pc: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    func peerConnection(_ pc: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    func peerConnection(_ pc: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    func peerConnection(_ pc: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
    func peerConnection(_ pc: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    func peerConnection(_ pc: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    func peerConnection(_ pc: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}
}

extension MirrorPeer: RTCDataChannelDelegate {
    func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        // Ask the display what it can decode (it answers with 'av-caps').
        if dataChannel.label == "qrcast-control", dataChannel.readyState == .open {
            queue.async { [self] in sendControl(["kind": "av-want-caps"]) }
        }
    }

    func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        guard !buffer.isBinary,
              let obj = try? JSONSerialization.jsonObject(with: buffer.data) as? [String: Any],
              let kind = obj["kind"] as? String else { return }
        queue.async { [self] in
            switch kind {
            case "codec-fallback": fallbackToVp8()
            case "av-caps":
                let video = (obj["caps"] as? [String: Any])?["video"] as? [String] ?? []
                if video.contains("h264") { startCodecPath() }
            case "av-nack":
                let seqs = (obj["seqs"] as? [NSNumber] ?? []).map { $0.uint32Value }
                codec?.resend(seqs)
            case "av-key": codec?.requestKey()
            default: break
            }
        }
    }
}
