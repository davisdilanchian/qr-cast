import Foundation

/// Mirroring options shared by the app (editing) and the broadcast extension (applying).
struct StreamSettings: Codable, Equatable, Sendable {
    enum Preset: String, Codable, CaseIterable, Identifiable, Sendable {
        case saver, smooth, fluid, sharp, max, custom
        var id: String { rawValue }

        var title: String {
            switch self {
            case .saver: "Battery saver"
            case .smooth: "Smooth"
            case .fluid: "Fluid"
            case .sharp: "Sharp"
            case .max: "Max"
            case .custom: "Custom"
            }
        }

        var detail: String {
            switch self {
            case .saver: "540p · 15 fps · 1 Mbps. Slides, documents, long sessions."
            case .smooth: "720p · 30 fps · 3 Mbps. Good default for most Wi-Fi."
            case .fluid: "720p · 60 fps · 5 Mbps. Games and scrolling."
            case .sharp: "1080p · 30 fps · 6 Mbps. Small text, photos."
            case .max: "1080p · 60 fps · 10 Mbps. Strong Wi-Fi only. May stop on memory limits."
            case .custom: "Your own resolution, frame rate, bitrate and priority."
            }
        }
    }

    enum Priority: String, Codable, CaseIterable, Identifiable, Sendable {
        /// Drop resolution first (games, video).
        case motion
        /// Drop frame rate first (text, documents).
        case detail
        case balanced
        var id: String { rawValue }
        var title: String {
            switch self {
            case .motion: "Smoothness"
            case .detail: "Sharpness"
            case .balanced: "Balanced"
            }
        }
    }

    var preset: Preset
    /// Short edge in pixels: 540, 720, 1080, or 0 for the phone's full resolution.
    var shortEdge: Int
    var fps: Int
    /// Maximum video bitrate in kbps.
    var maxKbps: Int
    var priority: Priority

    static let shortEdges = [540, 720, 1080, 0]
    static let frameRates = [15, 24, 30, 60]
    static let bitrates = [1000, 2000, 3000, 5000, 8000, 12000]

    static func preset(_ p: Preset) -> StreamSettings {
        switch p {
        case .saver: StreamSettings(preset: p, shortEdge: 540, fps: 15, maxKbps: 1000, priority: .detail)
        case .smooth, .custom: StreamSettings(preset: p, shortEdge: 720, fps: 30, maxKbps: 3000, priority: .balanced)
        case .fluid: StreamSettings(preset: p, shortEdge: 720, fps: 60, maxKbps: 5000, priority: .motion)
        case .sharp: StreamSettings(preset: p, shortEdge: 1080, fps: 30, maxKbps: 6000, priority: .detail)
        case .max: StreamSettings(preset: p, shortEdge: 1080, fps: 60, maxKbps: 10000, priority: .balanced)
        }
    }

    /// Output size for a 19.5:9 portrait screen; the WebRTC adapter keeps the real aspect ratio.
    var outputSize: (long: Int32, short: Int32) {
        guard shortEdge > 0 else { return (4096, 4096) }
        return (Int32((Double(shortEdge) * 16 / 9).rounded()), Int32(shortEdge))
    }

    static func label(shortEdge: Int) -> String { shortEdge == 0 ? "Full" : "\(shortEdge)p" }
    static func label(kbps: Int) -> String { kbps >= 1000 ? "\(kbps / 1000) Mbps" : "\(kbps) kbps" }
}

struct LiveStatus: Codable, Sendable {
    var state: String
    var width = 0
    var height = 0
    var fps = 0
    var kbps = 0
    var rttMs: Int?
    var updated = Date()

    var isMirroring: Bool { state == "Mirroring" }
}

/// Cross-process pings between the app and the broadcast extension (Darwin notifications).
enum BroadcastSignal: String {
    case stop = "com.davisdilanchian.qrcast.stop"
    case settingsChanged = "com.davisdilanchian.qrcast.settings"

    static func post(_ s: BroadcastSignal) {
        CFNotificationCenterPostNotification(
            CFNotificationCenterGetDarwinNotifyCenter(), CFNotificationName(s.rawValue as CFString), nil, nil, true)
    }

    /// Calls `handler` on the main queue. Keep the returned token alive while observing.
    static func observe(_ s: BroadcastSignal, _ handler: @escaping () -> Void) -> AnyObject {
        let box = HandlerBox(handler)
        CFNotificationCenterAddObserver(
            CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(box).toOpaque(),
            { _, observer, _, _, _ in
                guard let observer else { return }
                let box = Unmanaged<HandlerBox>.fromOpaque(observer).takeUnretainedValue()
                DispatchQueue.main.async { box.handler() }
            },
            s.rawValue as CFString, nil, .deliverImmediately)
        return box
    }

    final class HandlerBox {
        let handler: () -> Void
        init(_ h: @escaping () -> Void) { handler = h }
        deinit {
            CFNotificationCenterRemoveEveryObserver(
                CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque())
        }
    }
}
