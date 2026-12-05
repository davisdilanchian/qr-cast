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

            if let live = model.live {
                LiveCard(live: live) { model.stopMirroring() }
            } else {
                BroadcastButton()
                    .frame(height: 64)
                Text("Tap Start Mirroring, then Start Broadcast. Mirroring keeps going when you switch apps.")
                    .font(.footnote).foregroundStyle(.secondary)
            }

            StreamOptions()

            RelayOptions()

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

struct LiveCard: View {
    let live: LiveStatus
    let onStop: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Circle().fill(live.isMirroring ? .red : .orange).frame(width: 10, height: 10)
                Text(live.isMirroring ? "Live on display" : live.state).font(.headline)
            }
            if live.isMirroring {
                Text(statsLine).font(.system(.footnote, design: .monospaced)).foregroundStyle(.secondary)
            }
            Button(role: .destructive, action: onStop) {
                Label("Stop Mirroring", systemImage: "stop.fill")
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .tint(.red)
            .controlSize(.large)
            Text("You can also stop from the red indicator at the top of the screen, or with Disconnect on the display.")
                .font(.caption).foregroundStyle(.secondary)
        }
        .padding(16)
        .background(.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(.red.opacity(0.3)))
    }

    private var statsLine: String {
        var parts: [String] = []
        if live.width > 0 { parts.append("\(live.width)×\(live.height)") }
        parts.append("\(live.fps) fps")
        parts.append(StreamSettings.label(kbps: live.kbps))
        if let rtt = live.rttMs { parts.append("\(rtt) ms") }
        return parts.joined(separator: " · ")
    }
}

struct StreamOptions: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Streaming").font(.headline)
            if model.live != nil {
                Text("Changes apply right away.").font(.caption).foregroundStyle(.secondary)
            }
            ForEach(StreamSettings.Preset.allCases) { preset in
                Button { model.choose(preset) } label: {
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(preset.title).font(.body.weight(.semibold))
                            Text(preset.detail).font(.caption).foregroundStyle(.secondary)
                                .multilineTextAlignment(.leading)
                        }
                        Spacer()
                        if model.settings.preset == preset {
                            Image(systemName: "checkmark.circle.fill").foregroundStyle(.blue)
                        }
                    }
                    .padding(12)
                    .background(model.settings.preset == preset ? Color.blue.opacity(0.12) : Color.white.opacity(0.04),
                                in: RoundedRectangle(cornerRadius: 12))
                }
                .buttonStyle(.plain)
            }
            if model.settings.preset == .custom {
                customControls
            }
        }
    }

    private var customControls: some View {
        VStack(spacing: 12) {
            row("Resolution") {
                Picker("Resolution", selection: $model.settings.shortEdge) {
                    ForEach(StreamSettings.shortEdges, id: \.self) { Text(StreamSettings.label(shortEdge: $0)).tag($0) }
                }
            }
            row("Frame rate") {
                Picker("Frame rate", selection: $model.settings.fps) {
                    ForEach(StreamSettings.frameRates, id: \.self) { Text("\($0)").tag($0) }
                }
            }
            row("Max bitrate") {
                Picker("Max bitrate", selection: $model.settings.maxKbps) {
                    ForEach(StreamSettings.bitrates, id: \.self) { Text(StreamSettings.label(kbps: $0)).tag($0) }
                }
            }
            row("When the network is slow, keep") {
                Picker("Priority", selection: $model.settings.priority) {
                    ForEach(StreamSettings.Priority.allCases) { Text($0.title).tag($0) }
                }
            }
            if model.settings.shortEdge == 0 || (model.settings.shortEdge == 1080 && model.settings.fps == 60) {
                Text("High settings use more memory. iOS may stop the broadcast if it runs out.")
                    .font(.caption).foregroundStyle(.orange)
            }
        }
        .padding(12)
        .background(Color.white.opacity(0.04), in: RoundedRectangle(cornerRadius: 12))
    }

    private func row<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            content().pickerStyle(.segmented)
        }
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

/// TURN relay for cellular and other networks that block direct device-to-device links.
struct RelayOptions: View {
    @EnvironmentObject var model: AppModel
    @State private var expanded = false

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: 12) {
                Text("Needed on cellular data and on networks that block direct links (cars, TVs, guest or office Wi-Fi). Paste a TURN credentials link, e.g. from a free Metered.ca account. Video stays end-to-end encrypted through the relay. Applies the next time you start mirroring.")
                    .font(.caption).foregroundStyle(.secondary)
                TextField("https://yourapp.metered.live/api/v1/turn/credentials?apiKey=…", text: $model.relay.credentialsURL, axis: .vertical)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .font(.system(.footnote, design: .monospaced))
                    .textFieldStyle(.roundedBorder)
                Text("Or a TURN server").font(.caption.weight(.semibold)).padding(.top, 4)
                TextField("turn:relay.example.com:3478", text: $model.relay.server)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .font(.system(.footnote, design: .monospaced))
                    .textFieldStyle(.roundedBorder)
                HStack {
                    TextField("Username", text: $model.relay.username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("Password", text: $model.relay.password)
                }
                .font(.footnote)
                .textFieldStyle(.roundedBorder)
                if !model.relay.isEmpty {
                    Button("Remove relay", role: .destructive) { model.relay = RelaySettings() }
                        .font(.footnote)
                }
            }
            .padding(.top, 8)
        } label: {
            HStack {
                Text("Relay").font(.headline)
                Spacer()
                Text(model.relay.isEmpty ? "Off" : "On")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(model.relay.isEmpty ? Color.secondary : Color.green)
            }
        }
        .onAppear { if let live = model.live, live.state.hasPrefix("Can't reach") { expanded = true } }
    }
}
