// Runs the broadcast extension's encoder on a Mac with a fake phone screen and app audio, and writes
// the packets the display would receive: [type u8][length u32 BE][bytes], type 0 = control JSON, 1 = packet.
import AVFoundation
import CoreMedia
import Foundation
import VideoToolbox

let out = CommandLine.arguments[1]
let queue = DispatchQueue(label: "test")
var log = Data()
func write(_ type: UInt8, _ d: Data) {
    log.append(type)
    withUnsafeBytes(of: UInt32(d.count).bigEndian) { log.append(contentsOf: $0) }
    log.append(d)
}
let sender = queue.sync {
    AvCodecSender(queue: queue, settings: .preset(.smooth),
                  send: { write(1, $0) }, backlog: { 0 },
                  control: { write(0, try! JSONSerialization.data(withJSONObject: $0)) })
}

// Screen: 1170x2532 NV12, white bar moving down a grey background
func screen(_ i: Int) -> CVPixelBuffer {
    var pb: CVPixelBuffer?
    CVPixelBufferCreate(nil, 1170, 2532, kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
                        [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &pb)
    let b = pb!
    CVPixelBufferLockBaseAddress(b, [])
    let y = CVPixelBufferGetBaseAddressOfPlane(b, 0)!, uv = CVPixelBufferGetBaseAddressOfPlane(b, 1)!
    let stride = CVPixelBufferGetBytesPerRowOfPlane(b, 0)
    memset(y, 80, stride * 2532)
    memset(uv, 128, CVPixelBufferGetBytesPerRowOfPlane(b, 1) * 1266)
    memset(y + stride * ((i * 20) % 2300), 235, stride * 200)
    CVPixelBufferUnlockBaseAddress(b, [])
    return b
}

// App audio the way ReplayKit gives it: 44.1 kHz 16-bit big-endian stereo, 440 Hz tone
var asbd = AudioStreamBasicDescription(
    mSampleRate: 44100, mFormatID: kAudioFormatLinearPCM,
    mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked | kAudioFormatFlagIsBigEndian,
    mBytesPerPacket: 4, mFramesPerPacket: 1, mBytesPerFrame: 4, mChannelsPerFrame: 2, mBitsPerChannel: 16, mReserved: 0)
var fmt: CMAudioFormatDescription?
CMAudioFormatDescriptionCreate(allocator: nil, asbd: &asbd, layoutSize: 0, layout: nil, magicCookieSize: 0,
                               magicCookie: nil, extensions: nil, formatDescriptionOut: &fmt)
func tone(_ block: Int) -> CMSampleBuffer {
    let n = 1024
    var pcm = [Int16]()
    for i in 0..<n {
        let v = Int16(sin(Double(block * n + i) * 2 * .pi * 440 / 44100) * 12000).bigEndian
        pcm.append(v); pcm.append(v)
    }
    var bb: CMBlockBuffer?
    CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: n * 4, blockAllocator: nil,
                                       customBlockSource: nil, offsetToData: 0, dataLength: n * 4,
                                       flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &bb)
    CMBlockBufferReplaceDataBytes(with: pcm, blockBuffer: bb!, offsetIntoDestination: 0, dataLength: n * 4)
    var sb: CMSampleBuffer?
    CMAudioSampleBufferCreateReadyWithPacketDescriptions(
        allocator: nil, dataBuffer: bb!, formatDescription: fmt!, sampleCount: n,
        presentationTimeStamp: CMTime(value: CMTimeValue(100 * 44100 + block * n), timescale: 44100),
        packetDescriptions: nil, sampleBufferOut: &sb)
    return sb!
}

let screens = (0..<30).map(screen) // drawn up front so drawing doesn't slow the feed
// 4 s of a 60 fps screen whose frames land up to 5 ms early or late; the 30 fps preset should keep 120.
let shown = 240
var block = 0
for frame in 0..<shown {
    let t = Double(frame) / 60 + Double((frame * 7) % 11 - 5) / 1000 + 0.005
    while Double(block) * 1024 / 44100 < t { let s = tone(block); queue.sync { sender.encodeAudio(s) }; block += 1 }
    queue.sync { sender.encode(screens[(frame / 2) % 30], pts: CMTime(value: CMTimeValue(100_000_000 + Int(t * 1_000_000)), timescale: 1_000_000), rotation: 0) }
}
usleep(500_000)
queue.sync {
    sender.stop()
    try! log.write(to: URL(fileURLWithPath: out))
}
print("fed \(shown) frames, \(block) audio blocks; encoder took \(sender.submitted), returned \(sender.encoded); wrote \(log.count) bytes")
