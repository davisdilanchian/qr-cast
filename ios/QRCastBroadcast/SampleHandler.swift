import ReplayKit

/// ReplayKit broadcast upload extension: keeps mirroring after the user leaves the app.
final class SampleHandler: RPBroadcastSampleHandler {
    private var peer: MirrorPeer?
    private var observers: [AnyObject] = []

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        guard let secret = PairingStore.secret, let context = try? SessionContext(secret: secret) else {
            finish("Open QR Cast and scan the code on your display first.")
            return
        }
        let peer = MirrorPeer(context: context, settings: PairingStore.settings)
        peer.onStatus = { PairingStore.live = $0 }
        peer.onFatal = { [weak self] in self?.finish($0) }
        self.peer = peer
        observers = [
            BroadcastSignal.observe(.stop) { [weak self] in self?.finish("Mirroring stopped.") },
            BroadcastSignal.observe(.settingsChanged) { [weak self] in self?.peer?.update(PairingStore.settings) },
        ]
        peer.start()
    }

    override func broadcastPaused() { peer?.setAway(true) }
    override func broadcastResumed() { peer?.setAway(false) }

    override func broadcastFinished() {
        tearDown()
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with type: RPSampleBufferType) {
        switch type {
        case .video: peer?.push(sampleBuffer)
        case .audioApp: peer?.pushAudio(sampleBuffer)
        default: break
        }
    }

    private func tearDown() {
        observers.removeAll()
        peer?.stop()
        peer = nil
        PairingStore.live = nil
    }

    /// Ends the broadcast. iOS shows `message` in its "Screen Broadcasting" alert.
    private func finish(_ message: String) {
        tearDown()
        finishBroadcastWithError(NSError(domain: "QRCast", code: 1, userInfo: [NSLocalizedDescriptionKey: message]))
    }
}
