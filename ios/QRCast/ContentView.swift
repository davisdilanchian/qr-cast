import ReplayKit
import SwiftUI
import VisionKit

struct ContentView: View {
    @EnvironmentObject var model: AppModel
    @State private var scanning = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if let code = model.verifyCode {
                        pairedSection(code: code)
                    } else {
                        unpairedSection
                    }
                    if let err = model.scanError {
                        Text(err).font(.footnote).foregroundStyle(.orange)
                    }
                    airPlayTip
                }
                .padding(20)
            }
            .navigationTitle("QR Cast")
            .sheet(isPresented: $scanning) {
                ScannerSheet { text in
                    if model.pair(withScanned: text) { scanning = false }
                }
            }
        }
    }

    private var unpairedSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Mirror your iPhone to any screen")
                .font(.title2.bold())
            Text("Open QR Cast on the TV, monitor or laptop, then scan the code it shows.")
                .foregroundStyle(.secondary)
            Button {
                scanning = true
            } label: {
                Label("Scan display code", systemImage: "qrcode.viewfinder")
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
        }
    }

    private func pairedSection(code: String) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Paired display").font(.caption).foregroundStyle(.secondary)
                    Text(code).font(.system(.largeTitle, design: .monospaced).bold())
                }
                Spacer()
                Image(systemName: "lock.fill").foregroundStyle(.green)
            }
            Text("Check that the display shows the same code.")
                .font(.footnote).foregroundStyle(.secondary)

            Picker("Quality", selection: $model.quality) {
                Text("Smooth · 720p").tag("smooth")
                Text("Sharp · 1080p").tag("balanced")
            }
            .pickerStyle(.segmented)

            BroadcastButton()
                .frame(height: 64)

            if let status = model.status {
                Label(status, systemImage: status == "Mirroring" ? "dot.radiowaves.left.and.right" : "hourglass")
                    .font(.callout)
                    .foregroundStyle(status == "Mirroring" ? .green : .secondary)
            }

            Text("Tap Start Mirroring, then Start Broadcast. Mirroring keeps going when you switch apps. Stop it from the red indicator at the top of the screen.")
                .font(.footnote).foregroundStyle(.secondary)

            HStack {
                Button("Scan a different display") { scanning = true }
                Spacer()
                Button("Forget", role: .destructive) { model.forget() }
            }
            .font(.callout)
        }
    }

    private var airPlayTip: some View {
        DisclosureGroup("Other option: AirPlay") {
            Text("Open Control Center, tap Screen Mirroring, and pick a Mac, Apple TV or AirPlay 2 TV. This doesn't go through QR Cast.")
                .font(.footnote).foregroundStyle(.secondary)
                .padding(.top, 6)
        }
        .padding(.top, 12)
    }
}

/// System broadcast picker restricted to our extension, drawn as a normal button.
struct BroadcastButton: UIViewRepresentable {
    func makeUIView(context: Context) -> UIView {
        let container = UIView()
        let picker = RPSystemBroadcastPickerView(frame: .zero)
        picker.preferredExtension = (Bundle.main.bundleIdentifier ?? "") + ".broadcast"
        picker.showsMicrophoneButton = false
        picker.translatesAutoresizingMaskIntoConstraints = false

        let label = UIButton(configuration: {
            var c = UIButton.Configuration.filled()
            c.title = "Start Mirroring"
            c.image = UIImage(systemName: "rectangle.on.rectangle")
            c.imagePadding = 8
            c.cornerStyle = .large
            c.baseBackgroundColor = .systemBlue
            return c
        }())
        label.isUserInteractionEnabled = false
        label.translatesAutoresizingMaskIntoConstraints = false

        container.addSubview(label)
        container.addSubview(picker)
        for v in [label, picker] {
            NSLayoutConstraint.activate([
                v.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                v.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                v.topAnchor.constraint(equalTo: container.topAnchor),
                v.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            ])
        }
        // Keep the picker's own button tappable but invisible over our label.
        for case let b as UIButton in picker.subviews {
            b.imageView?.alpha = 0
            b.frame = picker.bounds
            b.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        }
        picker.accessibilityLabel = "Start Mirroring"
        return container
    }

    func updateUIView(_ uiView: UIView, context: Context) {}
}

struct ScannerSheet: View {
    let onCode: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if DataScannerViewController.isSupported && DataScannerViewController.isAvailable {
                    QRScanner(onCode: onCode).ignoresSafeArea()
                } else {
                    ContentUnavailableView("Camera unavailable", systemImage: "camera",
                        description: Text("Allow camera access in Settings, or open the QR code link with the iPhone Camera app."))
                }
            }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .navigationTitle("Scan display code")
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}

struct QRScanner: UIViewControllerRepresentable {
    let onCode: (String) -> Void

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let vc = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced, isHighlightingEnabled: true)
        vc.delegate = context.coordinator
        try? vc.startScanning()
        return vc
    }

    func updateUIViewController(_ vc: DataScannerViewController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let onCode: (String) -> Void
        init(onCode: @escaping (String) -> Void) { self.onCode = onCode }

        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            for case let .barcode(b) in items {
                if let s = b.payloadStringValue { onCode(s) }
            }
        }
    }
}
