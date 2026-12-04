import ReplayKit

/// ReplayKit broadcast upload extension: keeps mirroring after the user leaves the app.
final class SampleHandler: RPBroadcastSampleHandler {
    private var peer: MirrorPeer?

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        guard let secret = PairingStore.secret, let context = try? SessionContext(secret: secret) else {
            fail("Open QR Cast and scan the code on your display first.")
            return
        }
        let peer = MirrorPeer(context: context, preset: .named(PairingStore.quality))
        peer.onStatus = { PairingStore.broadcastStatus = $0 }
        peer.onFatal = { [weak self] in self?.fail($0) }
        self.peer = peer
        peer.start()
    }

    override func broadcastPaused() { peer?.setAway(true) }
    override func broadcastResumed() { peer?.setAway(false) }

    override func broadcastFinished() {
        peer?.stop()
        peer = nil
        PairingStore.broadcastStatus = nil
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with type: RPSampleBufferType) {
        if type == .video { peer?.push(sampleBuffer) }
    }

    private func fail(_ message: String) {
        PairingStore.broadcastStatus = nil
        peer?.stop()
        peer = nil
        finishBroadcastWithError(NSError(domain: "QRCast", code: 1, userInfo: [NSLocalizedDescriptionKey: message]))
    }
}
