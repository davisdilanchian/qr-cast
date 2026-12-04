import CoreMedia
import Foundation
import ReplayKit
import WebRTC

/// WebRTC sender that mirrors ReplayKit frames to the web receiver.
/// Follows the sender role in src/webrtc.js: hello -> ready -> offer, impolite peer,
/// 'qrcast-control' DataChannel, H.264 preferred.
final class MirrorPeer: NSObject, @unchecked Sendable {
    struct Preset {
        let longEdge: Int32, shortEdge: Int32, fps: Int32, maxBitrate: Int
        static let smooth = Preset(longEdge: 1280, shortEdge: 720, fps: 30, maxBitrate: 3_000_000)
        static let balanced = Preset(longEdge: 1920, shortEdge: 1080, fps: 30, maxBitrate: 6_000_000)
        static func named(_ n: String) -> Preset { n == "balanced" ? .balanced : .smooth }
    }

    private let queue = DispatchQueue(label: "qrcast.peer")
    private let signaling: Signaling
    private let preset: Preset
    private let factory: RTCPeerConnectionFactory
    private let videoSource: RTCVideoSource
    private let capturer: RTCVideoCapturer
    private var pc: RTCPeerConnection?
    private var dc: RTCDataChannel?
    private var remotePeerId: String?
    private var helloTimer: DispatchSourceTimer?
    private var pendingCandidates: [RTCIceCandidate] = []
    private var closed = false
    var onStatus: (String) -> Void = { _ in }
    var onFatal: (String) -> Void = { _ in }

    init(context: SessionContext, preset: Preset) {
        self.preset = preset
        signaling = Signaling(context: context, queue: queue)
        RTCAudioSession.sharedInstance().useManualAudio = true
        RTCAudioSession.sharedInstance().isAudioEnabled = false
        factory = RTCPeerConnectionFactory(
            encoderFactory: RTCDefaultVideoEncoderFactory(),
            decoderFactory: RTCDefaultVideoDecoderFactory())
        videoSource = factory.videoSource(forScreenCast: true)
        capturer = RTCVideoCapturer(delegate: videoSource)
        super.init()
        // The source adapter scales and drops frames on the way to the hardware encoder.
        videoSource.adaptOutputFormat(toWidth: preset.longEdge, height: preset.shortEdge, fps: preset.fps)
    }

    func start() {
        signaling.onMessage = { [weak self] type, from, data in self?.handle(type, from, data) }
        signaling.onRelayChange = { [weak self] n in
            guard let self, self.remotePeerId == nil, n > 0 else { return }
            self.onStatus("Looking for the display…")
        }
        queue.async { [self] in
            makePeerConnection()
            signaling.start()
            onStatus("Connecting to relay…")
            let t = DispatchSource.makeTimerSource(queue: queue)
            t.schedule(deadline: .now(), repeating: 1.8)
            t.setEventHandler { [weak self] in
                guard let self, self.remotePeerId == nil else { return }
                self.signaling.send("hello", ["role": "sender", "device": "iPhone (app)"])
            }
            t.resume()
            helloTimer = t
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
        let ns = Int64(CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sampleBuffer)) * 1_000_000_000)
        let frame = RTCVideoFrame(buffer: RTCCVPixelBuffer(pixelBuffer: pixelBuffer), rotation: rotation, timeStampNs: ns)
        videoSource.capturer(capturer, didCapture: frame)
    }

    func setAway(_ away: Bool) {
        queue.async { [self] in sendControl(["kind": "sender-away", "away": away]) }
    }

    func stop() {
        queue.sync {
            guard !closed else { return }
            closed = true
            helloTimer?.cancel()
            sendControl(["kind": "stop-cast"])
            sendControl(["kind": "bye"])
            signaling.send("bye")
        }
        // Let the goodbye leave before tearing down.
        Thread.sleep(forTimeInterval: 0.3)
        queue.sync {
            dc?.close()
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
            onStatus("Display found, connecting…")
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
        config.iceServers = [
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

        let track = factory.videoTrack(with: videoSource, trackId: "qrcast-screen")
        track.isEnabled = true
        let initTx = RTCRtpTransceiverInit()
        initTx.direction = .sendOnly
        initTx.streamIds = ["qrcast-screen"]
        guard let tx = pc.addTransceiver(with: track, init: initTx) else { return }

        // Prefer hardware H.264, constrained baseline first (as in webrtc.js _preferH264).
        let codecs = factory.rtpSenderCapabilities(forKind: kRTCMediaStreamTrackKindVideo).codecs
        let h264 = codecs.filter { $0.name.lowercased() == "h264" }
            .sorted { a, _ in (a.parameters["profile-level-id"] ?? "").hasPrefix("42e0") }
        if !h264.isEmpty {
            try? tx.setCodecPreferences(h264 + codecs.filter { $0.name.lowercased() != "h264" }, error: ())
        }

        let params = tx.sender.parameters
        params.encodings.first?.maxBitrateBps = NSNumber(value: preset.maxBitrate)
        params.encodings.first?.maxFramerate = NSNumber(value: preset.fps)
        params.degradationPreference = NSNumber(value: RTCDegradationPreference.maintainFramerate.rawValue)
        tx.sender.parameters = params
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
        case .connected: onStatus("Mirroring")
        case .disconnected: onStatus("Connection unstable, retrying…")
        case .failed:
            onStatus("Connection lost, retrying…")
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
