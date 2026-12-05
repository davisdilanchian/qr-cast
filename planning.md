# Planning: iPhone Screen Mirroring

## Problem

On iPhone, mirroring stops as soon as you leave the QR Cast tab. Sharing the entire screen does not help.

## Root cause

iOS suspends any web page (Safari or Chrome, which both run on WebKit) as soon as it leaves the foreground. That pauses its video, WebRTC connection and JavaScript timers. The current keep-awake measures (Wake Lock, silent Web Audio, Media Session) do not stop this on iOS. **No change to the web app can keep mirroring going in the background on iPhone.**

## Options

### 1. AirPlay (works today, no code)
Open Control Center, tap Screen Mirroring, and pick a receiver:
- **Mac:** built in on macOS Monterey or later.
- **Windows PC:** needs a receiver app (AirServer, LonelyScreen).
- **TV:** Apple TV or an AirPlay 2 TV (many Samsung, LG, Sony, Vizio models).

Keeps mirroring in every app, but it bypasses QR Cast. A browser page can't be an AirPlay receiver.

### 2. Native iOS companion app (the real fix)
A small Swift app with a **ReplayKit Broadcast Upload Extension** that:
- scans the same QR code,
- reuses the same encrypted pairing (SHA-256 room topic, AES-256-GCM over MQTT relays),
- streams the screen to the existing receiver page over WebRTC.

The receiver page does not change. The broadcast keeps running after you leave the app, and iOS shows the red recording indicator.

What it needs:
- A Mac with Xcode to build it.
- With a free Apple ID: installs on your own phone, but must be reinstalled every 7 days.
- With the $99/year Apple Developer Program: TestFlight or App Store distribution.
- The broadcast extension's memory limit (~50 MB) means using hardware H.264 encoding and keeping the frame rate and resolution modest.

### 3. Quick web improvements (about 1 hour)
- Detect iPhone and show a clear "stay on this page" warning instead of failing silently.
- Add a one-tap guide to AirPlay mirroring.
- When the phone leaves the page, show "Paused – phone left QR Cast" on the receiver instead of a frozen frame, and resume automatically when the phone returns.

## Recommendation

1. Do **#3 now**: cheap, and it removes the confusion.
2. Do **#2** next if true background mirroring inside QR Cast is wanted. This depends on having a Mac with Xcode.
3. Point users to **#1** in the meantime.

## Open questions
- Is a Mac with Xcode available? (This decides whether #2 can happen.)
- Personal use only, or distribution (TestFlight / App Store)?

## Update: "iPhone connected" but nothing shows (any mode)

**Diagnosis:** the receiver said "connected" as soon as the pairing message arrived through the MQTT relays, before the direct WebRTC link existed. The app had only STUN servers and no TURN relay, so on networks that block peer-to-peer (cellular, guest, office or school Wi-Fi, some routers) the link never formed, and every mode showed nothing while the screen still said "connected".

**Fix (shipped):**
- The receiver shows the real link stage: *paired → opening link → connected*, plus which path won (same network, through NAT, or via TURN relay).
- If no route forms within 15 s, it shows "Can't reach iPhone directly" with an **Add a TURN relay** button.
- Settings → TURN relay accepts a TURN credentials URL (e.g. a free Metered.ca account) or RTCIceServer JSON. The receiver shares it with the phone inside the encrypted pairing message, so nothing needs to be set up on the phone.

**Next step:** create a free TURN account (Metered.ca), paste its credentials URL into the receiver's Settings, and retest on the target machine.

## Status (2026-12-03)

- **#3 done:** iPhone mirror card ("Mirror with the QR Cast app" + AirPlay guide), "keep this page open" note, and a `sender-away` control message that shows "Paused – phone left QR Cast" on the display and clears when the phone returns.
- **#2 built:** `ios/` holds the native app and its ReplayKit broadcast extension. WebRTC comes from `stasel/WebRTC` 158 (SPM). Video only (no app audio yet), hardware H.264. Presets (Battery saver, Smooth, Fluid, Sharp, Max) or Custom resolution / frame rate / bitrate / priority, applied live without renegotiation. Live card shows stats and a Stop Mirroring button (Darwin notification to the extension). Signed with the paid team; Release installed on DanPhone.
- Open questions answered: a Mac with Xcode is available; personal use on DanPhone for now.
- Not yet verified: a real broadcast from the phone to a display (needs a tap on the system broadcast sheet), memory use under the ~50 MB extension limit, and behavior over cellular / strict NAT (STUN only, no TURN).
