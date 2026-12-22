import AVFoundation
import CoreMedia
import Foundation
import VideoToolbox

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
    private var nextDue: CFTimeInterval = 0
    /// Frames handed to the hardware encoder, and frames it gave back.
    private(set) var submitted = 0
    private(set) var encoded = 0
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
        let now = CMTimeGetSeconds(pts) // when the screen changed, not when we got around to it
        // Follow a schedule instead of the gap since the last frame, so a frame that lands a little
        // early or late isn't dropped.
        let interval = 1 / Double(max(1, settings.fps))
        if now < nextDue - interval / 2 { return }
        // Skip frames while the link is backed up (about 250 ms of video queued).
        if backlog() > UInt64(max(64_000, bitrate / 8 / 4)) {
            congested += 1
            return
        }
        nextDue = max(nextDue + interval, now)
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
        submitted += 1
        VTCompressionSessionEncodeFrame(session, imageBuffer: pixelBuffer, presentationTimeStamp: pts,
                                        duration: .invalid, frameProperties: props, infoFlagsOut: nil) { [weak self] status, _, sbuf in
            guard status == noErr, let sbuf, let data = Self.annexB(sbuf) else { return }
            self?.queue.async {
                self?.encoded += 1
                self?.sendFrame(kind: 1, key: data.key, ts: tsUs, data: data.bytes)
            }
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
