import AVFoundation
import CoreMedia
import QuartzCore
import VideoToolbox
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
            self.queue.async { [self] in
                guard !closed else { return }
                relayServers = servers
                makePeerConnection()
                signaling.start()
                setState("Connecting to relay…")
                startStats()
                let t = DispatchSource.makeTimerSource(queue: queue)
                t.schedule(deadline: .now(), repeating: 1.8)
                t.setEventHandler { [weak self] in
                    guard let self, self.remotePeerId == nil else { return }
                    var hello: [String: Any] = ["role": "sender", "device": "iPhone (app)"]
                    if !self.relayServers.isEmpty { hello["iceServers"] = self.relayServers.map(\.json) }
                    self.signaling.send("hello", hello)
                }
                t.resume()
                helloTimer = t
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

// MARK: - Codec path (displays that block WebRTC video, e.g. car browsers)

/// Screen + app audio as binary packets on the 'qrcast-av' DataChannel, in the format of
/// src/av-cast.js: 18-byte header (kind, flags, fragment index/count, sequence, timestamp µs) + payload.
/// Video: the hardware H.264 encoder (Annex B). Apple has no VP8 encoder and WebRTC's VP8 encoder can't
/// be driven directly, so this path uses H.264, which the display decodes the same way.
/// Audio: Opus through AVAudioConverter, or 24 kHz PCM if Opus isn't available.
final class AvCodecSender {
    private let queue: DispatchQueue
    private let send: (Data) -> Void
    private let backlog: () -> UInt64
    private let control: ([String: Any]) -> Void
    private var settings: StreamSettings
    private var session: VTCompressionSession?
    private var width: Int32 = 0
    private var height: Int32 = 0
    private var rotation = 0
    private var bitrate: Int
    private var forceKey = true
    private var lastFrame: CFTimeInterval = 0
    private var t0: Double?
    private var seq: [UInt8: UInt32] = [1: 0, 2: 0]
    private var history: [UInt32: [Data]] = [:]
    private var congested = 0
    private var calm = 0
    private var frames = 0
    private var bytes = 0
    private(set) var stats = (width: 0, height: 0, fps: 0, kbps: 0)
    private let audio = AudioPacketizer()
    private var timer: DispatchSourceTimer?
    private static let frag = 15000

    init(queue: DispatchQueue, settings: StreamSettings, send: @escaping (Data) -> Void,
         backlog: @escaping () -> UInt64, control: @escaping ([String: Any]) -> Void) {
        self.queue = queue
        self.settings = settings
        self.send = send
        self.backlog = backlog
        self.control = control
        bitrate = min(settings.maxKbps, 2500) * 1000
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 1, repeating: 1)
        t.setEventHandler { [weak self] in self?.tick() }
        t.resume()
        timer = t
        // The display drops whatever it held from an earlier stream.
        sendFrame(kind: 3, key: true, ts: 0, data: Data("{}".utf8))
    }

    func update(_ s: StreamSettings) {
        settings = s
        bitrate = min(bitrate, s.maxKbps * 1000)
        teardownEncoder()
    }

    func stop() {
        timer?.cancel()
        teardownEncoder()
    }

    func requestKey() { forceKey = true }

    func resend(_ seqs: [UInt32]) {
        for s in seqs.prefix(60) { history[s]?.forEach(send) }
    }

    // MARK: video

    /// Called on `queue` with each ReplayKit screen buffer.
    func encode(_ pixelBuffer: CVPixelBuffer, pts: CMTime, rotation rot: Int) {
        let now = CACurrentMediaTime()
        let fps = Double(max(1, settings.fps))
        if now - lastFrame < 0.9 / fps { return }
        // Skip frames while the link is backed up (about 250 ms of video queued).
        if backlog() > UInt64(max(64_000, bitrate / 8 / 4)) {
            congested += 1
            return
        }
        lastFrame = now
        let srcW = Double(CVPixelBufferGetWidth(pixelBuffer))
        let srcH = Double(CVPixelBufferGetHeight(pixelBuffer))
        let short = Double(settings.shortEdge > 0 ? settings.shortEdge : 1080)
        let scale = min(1, short / min(srcW, srcH))
        let w = Int32((srcW * scale / 2).rounded()) * 2
        let h = Int32((srcH * scale / 2).rounded()) * 2
        if session == nil || w != width || h != height || rot != rotation {
            teardownEncoder()
            width = w
            height = h
            rotation = rot
            guard makeEncoder() else { return }
            announce()
        }
        guard let session else { return }
        var props: CFDictionary?
        if forceKey {
            forceKey = false
            props = [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue] as CFDictionary
        }
        let t = CMTimeGetSeconds(pts)
        if t0 == nil { t0 = t }
        let tsUs = (t - (t0 ?? t)) * 1_000_000
        VTCompressionSessionEncodeFrame(session, imageBuffer: pixelBuffer, presentationTimeStamp: pts,
                                        duration: .invalid, frameProperties: props, infoFlagsOut: nil) { [weak self] status, _, sbuf in
            guard status == noErr, let sbuf, let data = Self.annexB(sbuf) else { return }
            self?.queue.async { self?.sendFrame(kind: 1, key: data.key, ts: tsUs, data: data.bytes) }
        }
    }

    private func makeEncoder() -> Bool {
        var s: VTCompressionSession?
        let st = VTCompressionSessionCreate(allocator: nil, width: width, height: height, codecType: kCMVideoCodecType_H264,
                                            encoderSpecification: nil, imageBufferAttributes: nil, compressedDataAllocator: nil,
                                            outputCallback: nil, refcon: nil, compressionSessionOut: &s)
        guard st == noErr, let s else { return false }
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: settings.fps as CFNumber)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: 3 as CFNumber)
        session = s
        applyBitrate()
        VTCompressionSessionPrepareToEncodeFrames(s)
        forceKey = true
        return true
    }

    private func applyBitrate() {
        guard let session else { return }
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: bitrate as CFNumber)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits,
                             value: [bitrate * 3 / 2 / 8, 1] as CFArray)
    }

    private func teardownEncoder() {
        if let session {
            VTCompressionSessionInvalidate(session)
        }
        session = nil
    }

    /// Length-prefixed H.264 -> Annex B, with SPS/PPS in front of keyframes (what the display decodes).
    private static func annexB(_ sbuf: CMSampleBuffer) -> (key: Bool, bytes: Data)? {
        let start: [UInt8] = [0, 0, 0, 1]
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sbuf, createIfNecessary: false) as? [[CFString: Any]]
        let key = !((attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool) ?? false)
        var out = Data()
        if key, let fmt = CMSampleBufferGetFormatDescription(sbuf) {
            var count = 0
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 0, parameterSetPointerOut: nil,
                                                               parameterSetSizeOut: nil, parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil)
            for i in 0..<count {
                var p: UnsafePointer<UInt8>?
                var n = 0
                CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: i, parameterSetPointerOut: &p,
                                                                   parameterSetSizeOut: &n, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
                if let p {
                    out.append(contentsOf: start)
                    out.append(p, count: n)
                }
            }
        }
        guard let bb = CMSampleBufferGetDataBuffer(sbuf) else { return nil }
        let len = CMBlockBufferGetDataLength(bb)
        var raw = [UInt8](repeating: 0, count: len)
        guard CMBlockBufferCopyDataBytes(bb, atOffset: 0, dataLength: len, destination: &raw) == noErr else { return nil }
        var o = 0
        while o + 4 <= len {
            let n = Int(raw[o]) << 24 | Int(raw[o + 1]) << 16 | Int(raw[o + 2]) << 8 | Int(raw[o + 3])
            o += 4
            guard n > 0, o + n <= len else { break }
            out.append(contentsOf: start)
            out.append(contentsOf: raw[o..<(o + n)])
            o += n
        }
        return (key, out)
    }

    // MARK: audio

    /// Called on `queue` with each ReplayKit app-audio buffer.
    func encodeAudio(_ sbuf: CMSampleBuffer) {
        let t = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sbuf))
        if t0 == nil { t0 = t }
        let wasConfigured = audio.configured
        for p in audio.push(sbuf, startUs: (t - (t0 ?? t)) * 1_000_000) {
            sendFrame(kind: 2, key: true, ts: p.ts, data: p.data)
        }
        if audio.configured && !wasConfigured { announce() }
    }

    // MARK: packets

    private func announce() {
        let cfg = config()
        var msg = cfg
        msg["kind"] = "av-config"
        control(msg)
    }

    private func config() -> [String: Any] {
        var cfg: [String: Any] = ["buffer": 800]
        if width > 0 {
            cfg["video"] = ["codec": "avc1.42E01F", "name": "h264", "width": Int(width), "height": Int(height), "rotation": rotation]
        }
        if audio.configured {
            cfg["audio"] = audio.opus
                ? ["codec": "opus", "sampleRate": 48000, "channels": 2]
                : ["codec": "pcm", "sampleRate": 24000, "channels": 1]
        }
        return cfg
    }

    private func sendFrame(kind: UInt8, key: Bool, ts: Double, data: Data) {
        let s = seq[kind] ?? 0
        if kind != 3 { seq[kind] = s &+ 1 }
        let count = max(1, (data.count + Self.frag - 1) / Self.frag)
        var packets: [Data] = []
        for i in 0..<count {
            let lo = data.startIndex + i * Self.frag
            let part = data[lo..<min(data.endIndex, lo + Self.frag)]
            var p = Data(capacity: 18 + part.count)
            p.append(kind)
            p.append(key ? 1 : 0)
            p.append(UInt8(i >> 8)); p.append(UInt8(i & 0xff))
            p.append(UInt8(count >> 8)); p.append(UInt8(count & 0xff))
            let seqNum = kind == 3 ? UInt32.random(in: 1...UInt32.max) : s
            withUnsafeBytes(of: seqNum.bigEndian) { p.append(contentsOf: $0) }
            withUnsafeBytes(of: ts.bitPattern.bigEndian) { p.append(contentsOf: $0) }
            p.append(part)
            packets.append(p)
        }
        if kind == 1 {
            history[s] = packets
            history[s &- 300] = nil
            frames += 1
        }
        for p in packets {
            send(p)
            bytes += p.count
        }
    }

    private func tick() {
        // Back off fast when frames had to be skipped, creep back up while the link keeps up.
        let maxRate = settings.maxKbps * 1000
        if congested >= 3 {
            bitrate = max(300_000, bitrate * 7 / 10)
            calm = 0
            applyBitrate()
        } else {
            calm += 1
            if calm >= 3 && bitrate < maxRate {
                bitrate = min(maxRate, bitrate * 115 / 100)
                calm = 0
                applyBitrate()
            }
        }
        congested = 0
        stats = (Int(width), Int(height), frames, bytes * 8 / 1000)
        frames = 0
        bytes = 0
    }
}

/// App audio -> 48 kHz stereo -> Opus packets (20 ms), or 24 kHz mono PCM when Opus encoding isn't available.
final class AudioPacketizer {
    private(set) var configured = false
    private(set) var opus = true
    private var inFormat: AVAudioFormat?
    private var toPcm: AVAudioConverter?
    private var pcmFormat: AVAudioFormat
    private var encoder: AVAudioConverter?
    private var opusFormat: AVAudioFormat?
    private var fifo: [[Float]] = [[], []]
    private var nextTs: Double?
    private let frameCount: Int

    init() {
        var asbd = AudioStreamBasicDescription(mSampleRate: 48000, mFormatID: kAudioFormatOpus, mFormatFlags: 0,
                                               mBytesPerPacket: 0, mFramesPerPacket: 960, mBytesPerFrame: 0,
                                               mChannelsPerFrame: 2, mBitsPerChannel: 0, mReserved: 0)
        let stereo = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48000, channels: 2, interleaved: false)!
        if let f = AVAudioFormat(streamDescription: &asbd), let c = AVAudioConverter(from: stereo, to: f) {
            c.bitRate = 96_000
            opusFormat = f
            encoder = c
            pcmFormat = stereo
            frameCount = 960
        } else {
            opus = false
            pcmFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24000, channels: 1, interleaved: false)!
            frameCount = 480
        }
    }

    func push(_ sbuf: CMSampleBuffer, startUs: Double) -> [(ts: Double, data: Data)] {
        guard let fd = CMSampleBufferGetFormatDescription(sbuf),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(fd) else { return [] }
        var asbd = asbdPtr.pointee
        if inFormat == nil || inFormat?.streamDescription.pointee.mSampleRate != asbd.mSampleRate
            || inFormat?.streamDescription.pointee.mFormatFlags != asbd.mFormatFlags
            || inFormat?.channelCount != asbd.mChannelsPerFrame {
            guard let f = AVAudioFormat(streamDescription: &asbd) else { return [] }
            inFormat = f
            toPcm = AVAudioConverter(from: f, to: pcmFormat)
        }
        guard let inFormat, let toPcm else { return [] }
        let n = AVAudioFrameCount(CMSampleBufferGetNumSamples(sbuf))
        guard n > 0, let inBuf = AVAudioPCMBuffer(pcmFormat: inFormat, frameCapacity: n) else { return [] }
        inBuf.frameLength = n
        guard CMSampleBufferCopyPCMDataIntoAudioBufferList(sbuf, at: 0, frameCount: Int32(n), into: inBuf.mutableAudioBufferList) == noErr else { return [] }
        let cap = AVAudioFrameCount(Double(n) * pcmFormat.sampleRate / inFormat.sampleRate) + 64
        guard let pcm = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: cap) else { return [] }
        var fed = false
        var err: NSError?
        toPcm.convert(to: pcm, error: &err) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return inBuf
        }
        guard err == nil, pcm.frameLength > 0, let ch = pcm.floatChannelData else { return [] }
        configured = true
        if nextTs == nil { nextTs = startUs }
        let len = Int(pcm.frameLength)
        for c in 0..<Int(pcmFormat.channelCount) {
            fifo[c].append(contentsOf: UnsafeBufferPointer(start: ch[c], count: len))
        }
        var out: [(ts: Double, data: Data)] = []
        let stepUs = Double(frameCount) / pcmFormat.sampleRate * 1_000_000
        while fifo[0].count >= frameCount {
            let packet = opus ? encodeOpus() : encodePcm()
            if let packet, let ts = nextTs {
                out.append((ts, packet))
                nextTs = ts + stepUs
            }
        }
        return out
    }

    private func takeFrame() -> AVAudioPCMBuffer? {
        guard let buf = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: AVAudioFrameCount(frameCount)),
              let ch = buf.floatChannelData else { return nil }
        buf.frameLength = AVAudioFrameCount(frameCount)
        for c in 0..<Int(pcmFormat.channelCount) {
            fifo[c].withUnsafeBufferPointer { ch[c].update(from: $0.baseAddress!, count: frameCount) }
            fifo[c].removeFirst(frameCount)
        }
        return buf
    }

    private func encodeOpus() -> Data? {
        guard let encoder, let opusFormat, let frame = takeFrame() else { return nil }
        let cb = AVAudioCompressedBuffer(format: opusFormat, packetCapacity: 1, maximumPacketSize: 1500)
        var given = false
        var err: NSError?
        encoder.convert(to: cb, error: &err) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true
            status.pointee = .haveData
            return frame
        }
        guard err == nil, cb.byteLength > 0 else { return nil }
        return Data(bytes: cb.data, count: Int(cb.byteLength))
    }

    private func encodePcm() -> Data? {
        guard let frame = takeFrame(), let ch = frame.floatChannelData else { return nil }
        var d = Data(capacity: frameCount * 2)
        for i in 0..<frameCount {
            let v = Int16(max(-1, min(1, ch[0][i])) * 32767)
            withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) }
        }
        return d
    }
}
