import SwiftUI

@main
struct QRCastApp: App {
    @StateObject private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(model)
                .onOpenURL { model.pair(withScanned: $0.absoluteString) }
                .preferredColorScheme(.dark)
        }
    }
}

@MainActor
final class AppModel: ObservableObject {
    @Published var secret: String? = PairingStore.secret
    @Published var quality: String = PairingStore.quality { didSet { PairingStore.quality = quality } }
    @Published var status: String?
    @Published var scanError: String?
    private var timer: Timer?

    var verifyCode: String? { secret.flatMap { try? SessionContext(secret: $0).verifyCode } }

    init() {
        // The extension writes its status to the App Group; poll it while the app is open.
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.status = PairingStore.broadcastStatus }
        }
    }

    @discardableResult
    func pair(withScanned text: String) -> Bool {
        guard let s = PairingStore.secret(fromScanned: text) else {
            scanError = "That isn't a QR Cast code. Open QR Cast on the display and scan the code it shows."
            return false
        }
        PairingStore.secret = s
        secret = s
        scanError = nil
        return true
    }

    func forget() {
        PairingStore.secret = nil
        secret = nil
    }
}
