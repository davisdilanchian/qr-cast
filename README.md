# QR Cast

A zero-backend, static **GitHub Pages** web app that turns any browser screen into a private cast receiver. Open the page on a monitor, laptop, or TV to display a private end-to-end encrypted QR code; scan it with your phone to mirror your screen, stream your live camera, cast photos and videos, or draw on a real-time whiteboard.

## How It Works

1. **Private QR Code (Local Generation)**
   - Opening the page generates a fresh 128-bit cryptographic secret (`window.crypto.getRandomValues`) purely in browser memory and renders the QR code locally as an inline SVG (`src/qr.js`). No third-party QR image API ever sees your link.
   - The secret is placed exclusively inside the URL `#fragment` (`https://<user>.github.io/<repo>/#c=<secret>`), which browsers never send to GitHub Pages or HTTP servers.
   - When your phone opens the link, the secret is loaded into ephemeral `sessionStorage` and immediately scrubbed from the URL bar via `history.replaceState`.

2. **Zero-Knowledge Encrypted Signaling + Peer-to-Peer WebRTC**
   - Both devices derive an opaque room routing topic (`SHA-256`) and a 256-bit `AES-GCM` key (`src/crypto.js`), plus a matching 4-character visual security code (e.g. `K7-M4`).
   - WebRTC handshakes (SDP offers, answers, ICE candidates) are encrypted end-to-end with `AES-256-GCM` before traversing redundant public MQTT-over-WSS relays (`src/mqtt-ws.js`, `src/signaling.js`). Relays only ever see opaque ciphertext.
   - Once connected, video, audio, high-res photos, whiteboard strokes, and remote commands flow directly **peer-to-peer over WebRTC (DTLS-SRTP / SCTP)**.
   - By default, the receiver locks the session 1-to-1 after the first phone pairs so no other device can join.

3. **Casting & Mirroring Modes**
   - **Mirror Display (`getDisplayMedia`)**: Mirrors your screen or application window with optional audio (available on desktops and mobile browsers that expose screen capture).
   - **Live Camera (`getUserMedia`)**: Streams rear or front camera at 720p/1080p — works natively on iOS Safari and Android Chrome.
   - **Cast Photos & Videos**: Select photos (transferred at full crisp resolution over the encrypted DataChannel) or local videos (streamed live over WebRTC with playback controls).
   - **Live Whiteboard & Cast Card**: Sketch in real time on the paired display, or cast a YouTube video (`youtube-nocookie.com`) or full-screen text card.

> **iPhone:** iOS pauses any web page when you leave it, so true background mirroring needs the native **QR Cast iPhone app** in `ios/`. It scans the same QR code (or opens from the "Mirror with the QR Cast app" button on the phone page) and runs a ReplayKit broadcast extension that uses the same encrypted MQTT signaling and WebRTC. The receiver page needs no changes. On the web, iPhones get a "keep this page open" note and an AirPlay guide, and the display shows "Paused – phone left QR Cast" when the phone leaves the page.

> **Mobile Browser Screen-Mirroring Note:** iOS Safari and most mobile Chrome builds intentionally restrict `navigator.mediaDevices.getDisplayMedia()` (OS-level screen capture) from web pages. When scanned from those browsers, QR Cast detects this cleanly and guides you to one-tap **Media Cast**, **Live Camera**, and **Live Whiteboard** modes immediately.

## Deploy to GitHub Pages

This repository requires **zero build step** and uses relative `./` paths so it works under both `https://<username>.github.io/<repo>/` and custom domains.

1. Push this repository to GitHub:
   ```bash
   git remote add origin https://github.com/<your-username>/qr-cast.git
   git push -u origin main
   ```
2. In your GitHub repository, go to **Settings → Pages**.
3. Under **Build and deployment**, choose **GitHub Actions** (the included `.github/workflows/pages.yml` deploys automatically on push to `main`) — or choose **Deploy from a branch** (`main` / `/ (root)`).
4. Open your published `https://<your-username>.github.io/qr-cast/` URL on your big screen and scan the QR code with your phone.

## Run Locally & Test

```bash
# Run unit tests (crypto, MQTT codec, QR encoder)
node tests/verify.mjs

# Serve locally over HTTP (localhost is a secure context for Web Crypto & WebRTC)
python3 -m http.server 8080
# Open http://localhost:8080 — click "Test in New Tab" to test Receiver + Phone Sender locally!
```

## Project Structure

```text
qr-cast/
├── index.html                  # Static GitHub Pages entry point
├── manifest.json               # PWA metadata
├── assets/icon.svg             # App icon
├── styles/main.css             # Studio display & mobile controller styles
├── src/
│   ├── app.js                  # Hash router & URL secret hygiene
│   ├── crypto.js               # Web Crypto 128-bit keygen, SHA-256, AES-256-GCM
│   ├── qr.js                   # Local ISO/IEC 18004 QR encoder & SVG renderer
│   ├── mqtt-ws.js              # Pure-JS MQTT 3.1.1 over WebSocket codec/client
│   ├── signaling.js            # Redundant encrypted relay + BroadcastChannel bus
│   ├── webrtc.js               # Perfect Negotiation WebRTC & chunked DataChannel
│   ├── receiver-ui.js          # Big-screen QR display, full-bleed player & HUD
│   └── sender-ui.js            # Phone controller (Mirror, Camera, Media, Board)
├── tests/verify.mjs            # Automated verification tests
├── ios/                        # Native iPhone app (XcodeGen: `cd ios && xcodegen generate`)
│   ├── QRCast/                 # SwiftUI app: QR scan, qrcast:// link, broadcast button
│   ├── QRCastBroadcast/        # ReplayKit upload extension + WebRTC sender (H.264)
│   ├── Shared/                 # Swift ports of crypto.js, mqtt-ws.js, signaling.js
│   └── scripts/crypto-crosscheck.sh  # Checks Swift crypto against src/crypto.js
└── .github/workflows/pages.yml # GitHub Pages deployment workflow
```
