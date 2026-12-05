/**
 * Receiver Display Controller (Big Screen / TV / Monitor / Laptop).
 *
 * Manages:
 * - Ephemeral private QR session generation & rotation
 * - Screen Wake Lock while displaying QR or receiving a cast
 * - Full-bleed video mirroring, HD chunked photo display, live whiteboard, and cast cards
 * - Auto-hiding HUD bar, rotation, fit/fill, audio unmute prompt, PiP, and Fullscreen
 */

import { generateSessionSecret, generatePeerId, deriveSessionContext } from './crypto.js';
import { renderQRSvg } from './qr.js';
import {
  EncryptedSignaling,
  DEFAULT_BROKERS,
  loadSettings,
  saveSettings,
  resolveIceServersAsync,
  customOnly,
} from './signaling.js';
import { CastPeerSession } from './webrtc.js';
import { AvReceiver, receiverCaps } from './av-cast.js';

export function mountReceiver(root, { showToast }) {
  let settings = loadSettings();
  let context = null;
  let signaling = null;
  let peer = null;
  let wakeLock = null;
  let hudTimer = null;

  // Active display transforms & states
  let rotationDeg = 0;
  let fitCover = false;
  let isMuted = false;
  let pairedDeviceName = 'Phone';
  let activeStageMode = 'standby'; // 'standby' | 'video' | 'photo' | 'board' | 'card'
  let boardLight = false;
  let boardHistory = [];
  let activeDirectVideo = null;
  let activeHls = null;
  let activeYouTubeIframe = null;
  let ytIsPaused = false;

  // Incoming chunked photo assembler
  const photoTransfers = new Map();

  root.innerHTML = `
    <div class="receiver-shell" id="receiver-shell">
      <header class="receiver-topbar">
        <div class="brand-mark">
          <img src="./assets/icon.svg" alt="" width="28" height="28" />
          <span>QR Cast</span>
        </div>
        <div class="topbar-actions">
          <div class="relay-status" id="relay-status" title="Encrypted signaling relay status">
            <span class="status-dot pending" id="relay-dot"></span>
            <span id="relay-label">Connecting relay…</span>
          </div>
          <button type="button" class="btn btn-secondary btn-icon" id="btn-fullscreen-top" title="Toggle Fullscreen" aria-label="Toggle Fullscreen">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
          </button>
          <button type="button" class="btn btn-secondary btn-icon" id="btn-settings" title="Display Settings" aria-label="Display Settings">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
        </div>
      </header>

      <main class="pairing-stage" id="pairing-stage">
        <section class="pairing-grid" aria-label="Private QR Code Pairing">
          <div class="qr-plinth-wrap">
            <div class="qr-plinth" id="qr-container" aria-live="polite"></div>
            <div class="session-code-strip" title="Verify this code matches your phone after scanning">
              <span>Security code</span>
              <span class="session-code-value" id="verify-code">----</span>
            </div>
          </div>

          <div class="pairing-copy">
            <h1 class="pairing-heading">Scan to cast to this screen.</h1>
            <p class="pairing-subtitle">
              Point your phone camera at the private QR code to pair instantly. No app install, no sign-in, and no server sees your key.
            </p>
            <ol class="pairing-steps">
              <li><span class="step-num">01</span><span>Scan the QR code with your phone’s camera.</span></li>
              <li><span class="step-num">02</span><span>Confirm the 4-character security code matches both screens.</span></li>
              <li><span class="step-num">03</span><span>Mirror your display, stream live camera, cast photos/videos, or draw live.</span></li>
            </ol>
            <div class="pairing-controls">
              <button type="button" class="btn btn-primary" id="btn-rotate-qr">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
                New Private QR
              </button>
              <button type="button" class="btn btn-secondary" id="btn-copy-link">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                Copy Link
              </button>
              <button type="button" class="btn btn-ghost" id="btn-open-local-tab" title="Open the phone controller in a new tab on this device to test locally">
                Test in New Tab
              </button>
              <a class="btn btn-ghost" href="./test/" title="Grid of playback tests: which kinds of video work on this screen">
                Media test
              </a>
            </div>
            <div class="privacy-footnote">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#22c58b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
              <span>End-to-end encrypted via AES-256-GCM &amp; DTLS-SRTP · Secret stays in URL hash · 1-to-1 locked</span>
            </div>
          </div>
        </section>
      </main>

      <!-- Full-bleed Cinema Stage (shown once phone pairs) -->
      <section class="cast-stage hidden" id="cast-stage" aria-label="Active Cast Display">
        <div class="cast-top-badge" id="cast-top-badge">
          <span class="status-dot ready" id="cast-live-dot"></span>
          <strong id="cast-peer-name">Paired</strong>
          <span class="mono" id="cast-verify-pill">----</span>
          <span class="mono" id="cast-stats-pill"></span>
        </div>

        <button type="button" class="unmute-prompt hidden" id="btn-unmute-prompt">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
          Tap to enable audio
        </button>

        <!-- Standby state when phone is paired but hasn't started casting yet -->
        <div class="cast-standby" id="stage-standby">
          <div class="standby-ring">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 16.1A5 5 0 0 1 5.9 20M2 12.05A9 9 0 0 1 9.95 20M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6"/><line x1="2" y1="20" x2="2.01" y2="20"/></svg>
          </div>
          <h2 id="standby-title">Phone connected</h2>
          <p id="standby-desc">Choose Mirror Screen, Live Camera, Photos/Videos, or Whiteboard on your phone to cast here.</p>
          <p class="standby-link mono" id="standby-link"></p>
          <button type="button" class="btn btn-primary hidden" id="btn-standby-turn">Add a TURN relay</button>
        </div>

        <!-- Video stream stage -->
        <div class="cast-video-wrap hidden" id="stage-video">
          <video class="cast-video" id="remote-video" autoplay playsinline></video>
          <canvas class="cast-video hidden" id="remote-canvas" aria-label="Phone video"></canvas>
        </div>

        <!-- High-res Photo stage -->
        <div class="cast-photo-wrap hidden" id="stage-photo">
          <img class="cast-photo-img" id="remote-photo" alt="Casted photo" />
        </div>

        <!-- Live Whiteboard stage -->
        <div class="cast-board-wrap hidden" id="stage-board">
          <canvas class="cast-board-canvas" id="remote-board"></canvas>
        </div>

        <!-- Cast Text / YouTube Card stage -->
        <div class="cast-card-wrap hidden" id="stage-card"></div>

        <!-- Shown when the phone leaves the QR Cast page (iOS suspends the page) -->
        <div class="sender-away-overlay hidden" id="stage-away" role="status">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>
          <span class="sr-only">Paused: the phone left QR Cast</span>
        </div>

        <!-- Floating auto-hide HUD -->
        <div class="cast-hud" id="cast-hud" role="toolbar" aria-label="Display controls">
          <button type="button" class="hud-btn" id="hud-rotate" title="Rotate 90°">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>
            Rotate
          </button>
          <button type="button" class="hud-btn" id="hud-fit" title="Toggle Fit / Fill">
            Fit
          </button>
          <button type="button" class="hud-btn" id="hud-mute" title="Mute / Unmute">
            Audio On
          </button>
          <button type="button" class="hud-btn" id="hud-pip" title="Picture in Picture">
            PiP
          </button>
          <button type="button" class="hud-btn" id="hud-fs" title="Toggle Fullscreen">
            Fullscreen
          </button>
          <div class="hud-divider"></div>
          <button type="button" class="hud-btn danger" id="hud-disconnect" title="Disconnect and return to QR">
            Show QR
          </button>
        </div>
      </section>

      <!-- Settings Modal -->
      <div class="modal-backdrop hidden" id="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <div class="modal-card">
          <div class="modal-header">
            <h2 id="settings-title">Display Settings</h2>
            <button type="button" class="btn btn-ghost btn-icon" id="btn-close-settings" aria-label="Close settings">✕</button>
          </div>

          <div class="toggle-row">
            <div>
              <div>Lock session after first device pairs</div>
              <div class="field-hint">Prevents any second device from joining this QR session.</div>
            </div>
            <input type="checkbox" id="opt-lock-pair" />
          </div>

          <div class="toggle-row">
            <div>
              <div>Auto-fullscreen when cast begins</div>
              <div class="field-hint">Attempts fullscreen mode when a stream starts (browser permission permitting).</div>
            </div>
            <input type="checkbox" id="opt-auto-fs" />
          </div>

          <div class="field-group">
            <label for="opt-broker">Custom WSS MQTT Signaling Relay (optional)</label>
            <input type="url" class="cast-input" id="opt-broker" placeholder="wss://your-broker.example.com:8084/mqtt" />
            <div class="field-hint">Leave blank to use redundant public WSS relays. Payloads are always AES-256-GCM encrypted end-to-end.</div>
          </div>

          <div class="field-group">
            <label for="opt-ice">TURN relay (needed when the phone and display can't connect directly)</label>
            <input type="text" class="cast-input" id="opt-ice" placeholder='https://yourapp.metered.live/api/v1/turn/credentials?apiKey=… or RTCIceServer JSON' />
            <div class="field-hint">Paste a TURN credentials URL (e.g. a free Metered.ca account) or RTCIceServer JSON with username/credential. It's shared with the paired phone over the encrypted channel. Media stays DTLS-SRTP encrypted end-to-end through the relay.</div>
          </div>

          <div class="action-row">
            <button type="button" class="btn btn-secondary" id="btn-reset-settings">Reset Defaults</button>
            <button type="button" class="btn btn-primary" id="btn-save-settings">Save &amp; Rotate QR</button>
          </div>
        </div>
      </div>
    </div>
  `;

  // DOM handles
  const elQr = root.querySelector('#qr-container');
  const elVerifyCode = root.querySelector('#verify-code');
  const elRelayDot = root.querySelector('#relay-dot');
  const elRelayLabel = root.querySelector('#relay-label');
  const elPairingStage = root.querySelector('#pairing-stage');
  const elCastStage = root.querySelector('#cast-stage');
  const elCastLiveDot = root.querySelector('#cast-live-dot');
  const elCastPeerName = root.querySelector('#cast-peer-name');
  const elCastVerifyPill = root.querySelector('#cast-verify-pill');
  const elCastStatsPill = root.querySelector('#cast-stats-pill');
  const elUnmutePrompt = root.querySelector('#btn-unmute-prompt');

  const elStageStandby = root.querySelector('#stage-standby');
  let decodeWatch = { ticks: 0, bytes: 0, decoded: null, fallbackSent: false };
  const elStandbyTitle = root.querySelector('#standby-title');
  const elStandbyDesc = root.querySelector('#standby-desc');
  const elStandbyLink = root.querySelector('#standby-link');
  const elStandbyTurn = root.querySelector('#btn-standby-turn');
  const STANDBY_READY_DESC = 'Choose Mirror Screen, Live Camera, Photos/Videos, or Whiteboard on your phone to cast here.';

  function setLinkStage(stage, detail = '') {
    if (stage === 'linking') {
      elStandbyTitle.textContent = `${pairedDeviceName} paired`;
      elStandbyDesc.textContent = 'Opening the direct encrypted link…';
      elStandbyLink.textContent = '';
      elStandbyTurn.classList.add('hidden');
    } else if (stage === 'connected') {
      elStandbyTitle.textContent = `${pairedDeviceName} connected`;
      elStandbyDesc.textContent = STANDBY_READY_DESC;
      elStandbyLink.textContent = detail;
      elStandbyTurn.classList.add('hidden');
    } else if (stage === 'failed') {
      elStandbyTitle.textContent = `Can't reach ${pairedDeviceName} directly`;
      elStandbyDesc.textContent = settings.customIce
        ? 'Paired, but the direct link failed even with your TURN relay. Check the TURN URL or credentials in Settings.'
        : 'Paired, but this network blocks direct device-to-device links (common on cellular, guest, office and school Wi-Fi). Add a TURN relay so the video can route through it.';
      elStandbyLink.textContent = detail;
      elStandbyTurn.classList.remove('hidden');
    }
  }
  const elStageVideo = root.querySelector('#stage-video');
  const elRemoteVideo = root.querySelector('#remote-video');
  const elRemoteCanvas = root.querySelector('#remote-canvas');
  // Codec path: the phone sends VP8/H.264 + Opus packets, decoded here onto a canvas (no <video>)
  let avRx = null;
  let avViaRelay = false;
  const capsPromise = receiverCaps().catch(() => ({ video: [], audio: [] }));

  async function sendCaps() {
    peer?.sendControl({ kind: 'av-caps', caps: await capsPromise });
  }

  function startAvReceiver() {
    if (avRx) return avRx;
    avRx = new AvReceiver({
      canvas: elRemoteCanvas,
      requestKey: () => peer?.sendControl({ kind: 'av-key' }),
      requestResend: (seqs) => peer?.sendControl({ kind: 'av-nack', seqs }),
      onFirstFrame: () => {
        elRemoteVideo.classList.add('hidden');
        elRemoteCanvas.classList.remove('hidden');
        switchStageMode('video');
        resetHudTimeout();
      },
      onAudioBlocked: () => elUnmutePrompt.classList.remove('hidden'),
      onStats: (st) => {
        if (activeStageMode !== 'video') return;
        const parts = [`${(st.codec || '').toUpperCase()}${st.audio ? ` + ${st.audio}` : ''}`];
        if (st.width) parts.push(`${st.width}×${st.height}`);
        parts.push(`${st.fps}fps`);
        parts.push(st.kbps >= 1000 ? `${(st.kbps / 1000).toFixed(1)} Mbps` : `${st.kbps} kbps`);
        parts.push(`buffer ${(st.buffer / 1000).toFixed(1)}s`);
        parts.push(avViaRelay ? 'via relay' : 'direct');
        // Diagnostics: frames lost on the way / sent again in time / skipped to the next keyframe
        if (st.gaps) parts.push(`lost ${st.gaps} · fixed ${st.recovered} · skips ${st.skipped}`);
        elCastStatsPill.textContent = parts.join(' · ');
      },
    });
    avRx.setMuted(isMuted);
    return avRx;
  }

  function stopAvReceiver() {
    avRx?.close();
    avRx = null;
    avViaRelay = false;
    elRemoteCanvas.classList.add('hidden');
    elRemoteVideo.classList.remove('hidden');
  }
  const elStagePhoto = root.querySelector('#stage-photo');
  const elRemotePhoto = root.querySelector('#remote-photo');
  const elStageBoard = root.querySelector('#stage-board');
  const elRemoteBoard = root.querySelector('#remote-board');
  const elStageCard = root.querySelector('#stage-card');

  const elHudFit = root.querySelector('#hud-fit');
  const elHudMute = root.querySelector('#hud-mute');
  const elStageAway = root.querySelector('#stage-away');
  const elModal = root.querySelector('#settings-modal');
  const elOptLock = root.querySelector('#opt-lock-pair');
  const elOptAutoFs = root.querySelector('#opt-auto-fs');
  const elOptBroker = root.querySelector('#opt-broker');
  const elOptIce = root.querySelector('#opt-ice');

  function getPairingUrl() {
    const base = `${location.origin}${location.pathname}`;
    return `${base}#c=${context.secret}`;
  }

  function applyTransforms() {
    const rot = `rotate(${rotationDeg}deg)`;
    // When rotated 90 or 270 degrees, scale down slightly if needed so rotated frame fits viewport cleanly
    let scale = 1;
    if (rotationDeg % 180 !== 0) {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (vw > 0 && vh > 0) {
        scale = Math.min(vw / vh, vh / vw);
      }
    }
    const transform = scale !== 1 ? `${rot} scale(${scale.toFixed(3)})` : rot;
    elRemoteVideo.style.transform = transform;
    elRemoteCanvas.style.transform = transform;
    elRemotePhoto.style.transform = transform;
    elRemoteVideo.classList.toggle('fit-cover', fitCover);
    elRemoteCanvas.classList.toggle('fit-cover', fitCover);
    elHudFit.textContent = fitCover ? 'Fill' : 'Fit';
    elHudFit.classList.toggle('active', fitCover);
  }

  function sendYouTubeCommand(func, args = []) {
    if (!activeYouTubeIframe?.contentWindow) return false;
    try {
      activeYouTubeIframe.contentWindow.postMessage(
        JSON.stringify({ event: 'command', func, args }),
        'https://www.youtube.com'
      );
      return true;
    } catch {
      return false;
    }
  }

  function cleanupDirectMedia() {
    activeYouTubeIframe = null;
    ytIsPaused = false;
    if (activeHls) {
      try { activeHls.destroy(); } catch { /* ignore */ }
      activeHls = null;
    }
    if (activeDirectVideo) {
      try {
        activeDirectVideo.pause();
        activeDirectVideo.removeAttribute('src');
        activeDirectVideo.load();
      } catch { /* ignore */ }
      activeDirectVideo = null;
    }
  }

  function setMuteState(muted) {
    isMuted = muted;
    elRemoteVideo.muted = muted;
    avRx?.setMuted(muted);
    if (activeDirectVideo) {
      activeDirectVideo.muted = muted;
    }
    if (activeYouTubeIframe) {
      sendYouTubeCommand(muted ? 'mute' : 'unMute');
    }
    elHudMute.textContent = muted ? 'Muted' : 'Audio On';
    elHudMute.classList.toggle('active', muted);
    if (!muted) {
      elUnmutePrompt.classList.add('hidden');
    }
  }

  function switchStageMode(mode) {
    activeStageMode = mode;
    elStageStandby.classList.toggle('hidden', mode !== 'standby');
    elStageVideo.classList.toggle('hidden', mode !== 'video');
    elStagePhoto.classList.toggle('hidden', mode !== 'photo');
    elStageBoard.classList.toggle('hidden', mode !== 'board');
    elStageCard.classList.toggle('hidden', mode !== 'card');

    elCastLiveDot.className = `status-dot ${mode === 'standby' ? 'ready' : 'live'}`;
    if (mode === 'board') {
      resizeBoardCanvas();
      redrawBoard();
    }
    if (mode !== 'card') {
      cleanupDirectMedia();
      elStageCard.innerHTML = '';
    }
  }

  function showCastView() {
    elPairingStage.classList.add('hidden');
    elCastStage.classList.remove('hidden');
    elCastPeerName.textContent = pairedDeviceName;
    setLinkStage('linking');
    elCastVerifyPill.textContent = context.verifyCode;
    resetHudTimeout();
  }

  function showPairingView() {
    elCastStage.classList.add('hidden');
    elPairingStage.classList.remove('hidden');
    stopAvReceiver();
    elRemoteVideo.srcObject = null;
    elRemotePhoto.removeAttribute('src');
    elStageCard.innerHTML = '';
    elCastStatsPill.textContent = '';
    elUnmutePrompt.classList.add('hidden');
    rotationDeg = 0;
    fitCover = false;
    boardHistory = [];
    applyTransforms();
    switchStageMode('standby');
    clearTimeout(hudTimer);
    elCastStage.classList.remove('hud-hidden');
  }

  function resetHudTimeout() {
    elCastStage.classList.remove('hud-hidden');
    clearTimeout(hudTimer);
    if (activeStageMode !== 'standby') {
      hudTimer = setTimeout(() => {
        elCastStage.classList.add('hud-hidden');
      }, 3200);
    }
  }

  // Whiteboard rendering
  function resizeBoardCanvas() {
    const rect = elStageBoard.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    elRemoteBoard.width = Math.max(1, Math.floor(rect.width * dpr));
    elRemoteBoard.height = Math.max(1, Math.floor(rect.height * dpr));
  }

  function drawStrokeOnCanvas(stroke) {
    const ctx = elRemoteBoard.getContext('2d');
    if (!ctx) return;
    const w = elRemoteBoard.width;
    const h = elRemoteBoard.height;
    ctx.strokeStyle = stroke.color || '#F5F4F0';
    ctx.lineWidth = Math.max(2, (stroke.size || 0.004) * Math.min(w, h));
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(stroke.x0 * w, stroke.y0 * h);
    ctx.lineTo(stroke.x1 * w, stroke.y1 * h);
    ctx.stroke();
  }

  function redrawBoard() {
    const ctx = elRemoteBoard.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, elRemoteBoard.width, elRemoteBoard.height);
    for (const s of boardHistory) {
      drawStrokeOnCanvas(s);
    }
  }

  function parseTimestampSeconds(raw) {
    if (!raw) return 0;
    if (/^\d+$/.test(raw)) return parseInt(raw, 10);
    let total = 0;
    const h = raw.match(/(\d+)h/i);
    const m = raw.match(/(\d+)m/i);
    const s = raw.match(/(\d+)s/i);
    if (h) total += parseInt(h[1], 10) * 3600;
    if (m) total += parseInt(m[1], 10) * 60;
    if (s) total += parseInt(s[1], 10);
    return total;
  }

  function normalizeHttpUrl(input) {
    const raw = String(input || '').trim();
    if (!raw) return null;
    // Only allow safe http/https URLs (or bare host/path that looks like a domain)
    let candidate = raw;
    if (!/^https?:\/\//i.test(candidate)) {
      if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$|\?|#)/i.test(candidate) || /^(localhost|\d{1,3}(?:\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(candidate)) {
        candidate = `https://${candidate}`;
      } else {
        return null;
      }
    }
    try {
      const u = new URL(candidate);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return u;
    } catch {
      return null;
    }
  }

  function resolveEmbedTarget(u) {
    const host = u.hostname.replace(/^www\./i, '').toLowerCase();
    const path = u.pathname;

    // YouTube (watch, shorts, live, embed, youtu.be, m.youtube.com, music.youtube.com)
    if (
      host === 'youtu.be' ||
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtube-nocookie.com'
    ) {
      let videoId = null;
      if (host === 'youtu.be') {
        videoId = path.slice(1).split('/')[0];
      } else if (path.startsWith('/watch')) {
        videoId = u.searchParams.get('v');
      } else {
        const m = path.match(/^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
        if (m) videoId = m[1];
      }
      if (videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId)) {
        const params = new URLSearchParams({
          autoplay: '1',
          rel: '0',
          playsinline: '1',
          enablejsapi: '1',
          origin: location.origin,
        });
        const startSec = parseTimestampSeconds(u.searchParams.get('t') || u.searchParams.get('start'));
        if (startSec > 0) params.set('start', String(startSec));
        const list = u.searchParams.get('list');
        if (list) params.set('list', list);
        return {
          type: 'iframe',
          provider: 'youtube',
          title: 'YouTube',
          src: `https://www.youtube.com/embed/${videoId}?${params.toString()}`,
          originalUrl: u.toString(),
          fullBleed: true,
        };
      }
    }

    // Dailymotion
    if (host === 'dailymotion.com' || host === 'dai.ly') {
      const m = host === 'dai.ly' ? path.match(/^\/([A-Za-z0-9]+)/) : path.match(/\/video\/([A-Za-z0-9]+)/);
      if (m) {
        return {
          type: 'iframe',
          title: 'Dailymotion',
          src: `https://geo.dailymotion.com/player.html?video=${m[1]}`,
          originalUrl: u.toString(),
          fullBleed: true,
        };
      }
    }

    // Spotify (tracks, albums, playlists, episodes)
    if (host === 'open.spotify.com') {
      const m = path.match(/^\/(track|album|playlist|episode|show)\/([A-Za-z0-9]+)/);
      if (m) {
        return {
          type: 'iframe',
          title: 'Spotify',
          src: `https://open.spotify.com/embed/${m[1]}/${m[2]}?utm_source=generator&theme=0`,
          originalUrl: u.toString(),
          fullBleed: true,
        };
      }
    }

    // Vimeo
    if (host === 'vimeo.com' || host === 'player.vimeo.com') {
      const m = path.match(/\/(?:video\/)?(\d+)/);
      if (m) {
        return {
          type: 'iframe',
          title: 'Vimeo',
          src: `https://player.vimeo.com/video/${m[1]}?autoplay=1`,
          originalUrl: u.toString(),
          fullBleed: true,
        };
      }
    }

    // Twitch (channels & VODs)
    if (host === 'twitch.tv' || host === 'm.twitch.tv') {
      const parent = location.hostname || 'localhost';
      const vodMatch = path.match(/^\/videos\/(\d+)/);
      if (vodMatch) {
        return {
          type: 'iframe',
          title: 'Twitch VOD',
          src: `https://player.twitch.tv/?video=${vodMatch[1]}&parent=${encodeURIComponent(parent)}&autoplay=true`,
          originalUrl: u.toString(),
          fullBleed: true,
        };
      }
      const chanMatch = path.match(/^\/([A-Za-z0-9_]{2,32})\/?$/);
      if (chanMatch && !['directory', 'downloads', 'jobs', 'turbo', 'settings'].includes(chanMatch[1].toLowerCase())) {
        return {
          type: 'iframe',
          title: `Twitch · ${chanMatch[1]}`,
          src: `https://player.twitch.tv/?channel=${encodeURIComponent(chanMatch[1])}&parent=${encodeURIComponent(parent)}&autoplay=true`,
          originalUrl: u.toString(),
          fullBleed: true,
        };
      }
    }

    // Google Drive video preview
    if (host === 'drive.google.com') {
      const m = path.match(/\/file\/d\/([A-Za-z0-9_-]+)/);
      if (m) {
        return {
          type: 'iframe',
          title: 'Google Drive Video',
          src: `https://drive.google.com/file/d/${m[1]}/preview`,
          originalUrl: u.toString(),
          fullBleed: true,
        };
      }
    }

    // Direct video / HLS streams (.m3u8, .mp4, .webm, .mov, .m4v, .ogg, .mpd)
    if (/\.(m3u8|mp4|webm|mov|m4v|ogg|ogv)(\?|#|$)/i.test(u.pathname + u.search)) {
      const isHls = /\.m3u8(\?|#|$)/i.test(u.pathname + u.search);
      return {
        type: 'direct-video',
        isHls,
        title: u.hostname,
        src: u.toString(),
        originalUrl: u.toString(),
      };
    }

    // Known apps that strictly block iframe embedding via X-Frame-Options / CSP (Plex, Netflix, Disney+, etc.)
    const blocksIframe =
      host === 'app.plex.tv' ||
      host.endsWith('.plex.tv') ||
      host === 'plex.tv' ||
      host === 'netflix.com' ||
      host === 'disneyplus.com' ||
      host === 'hulu.com' ||
      host === 'max.com' ||
      host === 'primevideo.com' ||
      host === 'youtube.com' ||
      host === 'm.youtube.com';

    return {
      type: blocksIframe ? 'launch-card' : 'iframe',
      title: u.hostname,
      src: u.toString(),
      originalUrl: u.toString(),
      fullBleed: true,
    };
  }

  function loadHlsLibrary() {
    if (window.Hls) return Promise.resolve(window.Hls);
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js';
      script.async = true;
      script.onload = () => (window.Hls ? resolve(window.Hls) : reject(new Error('Hls unavailable')));
      script.onerror = () => reject(new Error('Could not load HLS player'));
      document.head.appendChild(script);
    });
  }

  function renderUnsupportedEmbedCard(urlStr, title) {
    cleanupDirectMedia();
    elStageCard.innerHTML = '';

    const card = document.createElement('div');
    card.className = 'web-launch-card';

    let hostLabel = title || urlStr;
    try {
      hostLabel = new URL(urlStr).host;
    } catch { /* ignore */ }

    card.innerHTML = `
      <div class="web-launch-badge">In-Page Cast</div>
      <h2 class="web-launch-title">${hostLabel} blocks embedded playback</h2>
      <p class="web-launch-url mono"></p>
      <p class="web-launch-note">
        This website does not allow being embedded inside another web page. To stream it into QR Cast, open it in a browser tab on your laptop/PC and cast it via the <b>Mirror</b> tab, or paste a direct video/HLS (<code>.mp4</code> / <code>.m3u8</code>) stream URL.
      </p>
    `;
    card.querySelector('.web-launch-url').textContent = urlStr;

    elStageCard.appendChild(card);
    switchStageMode('card');
  }

  async function renderDirectVideo(urlStr, isHls) {
    cleanupDirectMedia();
    elStageCard.innerHTML = '';

    const wrap = document.createElement('div');
    wrap.className = 'cast-direct-wrap';

    const video = document.createElement('video');
    video.className = 'cast-video';
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    video.muted = isMuted;
    activeDirectVideo = video;

    wrap.appendChild(video);
    elStageCard.appendChild(wrap);
    switchStageMode('card');

    try {
      if (isHls && !video.canPlayType('application/vnd.apple.mpegurl')) {
        const Hls = await loadHlsLibrary();
        if (Hls.isSupported()) {
          const hls = new Hls({ enableWorker: true });
          activeHls = hls;
          hls.loadSource(urlStr);
          hls.attachMedia(video);
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            video.play().catch(() => {
              video.muted = true;
              setMuteState(true);
              elUnmutePrompt.classList.remove('hidden');
              video.play().catch(() => {});
            });
          });
          return;
        }
      }
      video.src = urlStr;
      await video.play();
    } catch {
      video.muted = true;
      setMuteState(true);
      elUnmutePrompt.classList.remove('hidden');
      video.play().catch(() => {});
    }
  }

  function renderWebOpen(payload) {
    cleanupDirectMedia();
    elStageCard.innerHTML = '';
    const u = normalizeHttpUrl(payload?.url || payload?.text);
    if (!u) {
      switchStageMode('standby');
      return;
    }

    const urlStr = u.toString();
    const target = resolveEmbedTarget(u);
    if (target.type === 'direct-video') {
      renderDirectVideo(target.src, target.isHls);
      return;
    }
    if (target.type === 'launch-card') {
      renderUnsupportedEmbedCard(urlStr, target.title);
      return;
    }

    const container = document.createElement('div');
    container.className = 'cast-embed-shell';

    const iframe = document.createElement('iframe');
    iframe.className = 'cast-embed-frame';
    iframe.src = target.src;
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    iframe.allow =
      'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen';
    iframe.allowFullscreen = true;
    iframe.title = target.title || 'Casted Web Content';

    if (target.provider === 'youtube') {
      activeYouTubeIframe = iframe;
      ytIsPaused = false;
    }

    container.appendChild(iframe);
    elStageCard.appendChild(container);
    switchStageMode('card');
  }

  function renderCastCard(payload) {
    cleanupDirectMedia();
    elStageCard.innerHTML = '';
    const text = String(payload?.text || '').trim();
    if (!text) {
      switchStageMode('standby');
      return;
    }

    // If the text is a URL, use the full Web/Video/YouTube renderer
    const parsedUrl = normalizeHttpUrl(text);
    if (parsedUrl) {
      renderWebOpen({ url: parsedUrl.toString(), mode: 'embed' });
      return;
    }

    const card = document.createElement('div');
    card.className = 'cast-text-card';
    card.textContent = text;
    elStageCard.appendChild(card);
    switchStageMode('card');
  }

  function handleControlMessage(msg) {
    if (!msg || !msg.kind) return;

    switch (msg.kind) {
      case 'rotate':
        rotationDeg = (rotationDeg + 90) % 360;
        applyTransforms();
        break;
      case 'fit-toggle':
        fitCover = !fitCover;
        applyTransforms();
        break;
      case 'mute-toggle':
        setMuteState(!isMuted);
        break;
      case 'sender-away':
        elStageAway.classList.toggle('hidden', !msg.away);
        break;
      case 'av-config':
        startAvReceiver().configure(msg);
        break;
      case 'av-want-caps':
      case 'av-link':
        // Our direct media channel opened (local event): tell the phone what we can decode
        sendCaps();
        break;
      case 'stop-cast':
        stopAvReceiver();
        elStageAway.classList.add('hidden');
        elRemoteVideo.srcObject = null;
        switchStageMode('standby');
        elCastStatsPill.textContent = '';
        break;
      case 'photo-start':
        photoTransfers.set(msg.id, {
          name: msg.name || 'Photo',
          total: msg.total,
          chunks: new Array(msg.total),
          received: 0,
        });
        break;
      case 'photo-chunk': {
        const entry = photoTransfers.get(msg.id);
        if (entry && typeof msg.index === 'number') {
          entry.chunks[msg.index] = msg.chunk;
          entry.received++;
        }
        break;
      }
      case 'photo-end': {
        const entry = photoTransfers.get(msg.id);
        if (entry) {
          const dataUrl = entry.chunks.join('');
          photoTransfers.delete(msg.id);
          if (dataUrl.startsWith('data:image/')) {
            elRemotePhoto.src = dataUrl;
            elRemotePhoto.alt = entry.name;
            switchStageMode('photo');
            resetHudTimeout();
          }
        }
        break;
      }
      case 'board-open':
        boardLight = Boolean(msg.light);
        elStageBoard.classList.toggle('board-light', boardLight);
        switchStageMode('board');
        resetHudTimeout();
        break;
      case 'board-theme':
        boardLight = Boolean(msg.light);
        elStageBoard.classList.toggle('board-light', boardLight);
        break;
      case 'board-stroke':
        if (activeStageMode !== 'board') {
          switchStageMode('board');
        }
        boardHistory.push(msg.stroke);
        if (boardHistory.length > 6000) boardHistory.shift();
        drawStrokeOnCanvas(msg.stroke);
        break;
      case 'board-clear':
        boardHistory = [];
        redrawBoard();
        break;
      case 'card-show':
        renderCastCard(msg);
        resetHudTimeout();
        break;
      case 'web-open':
        renderWebOpen(msg);
        resetHudTimeout();
        break;
      case 'media-play-toggle':
        if (activeDirectVideo) {
          if (activeDirectVideo.paused) {
            activeDirectVideo.play().catch(() => {});
          } else {
            activeDirectVideo.pause();
          }
        } else if (activeYouTubeIframe) {
          ytIsPaused = !ytIsPaused;
          sendYouTubeCommand(ytIsPaused ? 'pauseVideo' : 'playVideo');
        }
        break;
      case 'media-play':
        if (activeDirectVideo) {
          activeDirectVideo.play().catch(() => {});
        } else if (activeYouTubeIframe) {
          ytIsPaused = false;
          sendYouTubeCommand('playVideo');
        }
        break;
      case 'media-pause':
        if (activeDirectVideo) {
          activeDirectVideo.pause();
        } else if (activeYouTubeIframe) {
          ytIsPaused = true;
          sendYouTubeCommand('pauseVideo');
        }
        break;
      case 'media-seek':
        if (activeDirectVideo && typeof msg.delta === 'number') {
          const next = Math.max(0, (activeDirectVideo.currentTime || 0) + msg.delta);
          activeDirectVideo.currentTime = Number.isFinite(activeDirectVideo.duration)
            ? Math.min(activeDirectVideo.duration, next)
            : next;
        }
        break;
      default:
        break;
    }
  }

  async function acquireWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
    } catch {
      // Optional; ignore if browser denies without user gesture
    }
  }

  async function startFreshSession() {
    // Tear down any previous session
    if (peer) {
      peer.close();
      peer = null;
    }
    if (signaling) {
      signaling.close();
      signaling = null;
    }

    showPairingView();

    const secret = generateSessionSecret();
    context = await deriveSessionContext(secret);
    const pairingUrl = getPairingUrl();

    elQr.innerHTML = renderQRSvg(pairingUrl, { fg: '#0B0C0E', bg: '#F7F6F2', quietZone: 3 });
    elVerifyCode.textContent = context.verifyCode;

    const iceServers = await resolveIceServersAsync(settings);
    decodeWatch = { ticks: 0, bytes: 0, decoded: null, fallbackSent: false };
    const brokers = settings.customBroker
      ? [settings.customBroker, ...DEFAULT_BROKERS]
      : DEFAULT_BROKERS;

    const peerId = generatePeerId('rx');
    signaling = new EncryptedSignaling({
      context,
      peerId,
      brokers,
      onMessage: (msg) => peer?.handleSignal(msg),
      onStatusChange: ({ connected, total }) => {
        if (connected > 0) {
          elRelayDot.className = 'status-dot ready';
          elRelayLabel.textContent =
            connected === 1 ? 'Encrypted relay ready' : `${connected}/${total} relays ready`;
        } else {
          elRelayDot.className = 'status-dot pending';
          elRelayLabel.textContent = 'Connecting relay…';
        }
      },
    });

    signaling.listenForAv((u8) => {
      if (!avRx) return;
      if (!avViaRelay && !peer?.avDirect) {
        avViaRelay = true;
        setLinkStage('connected', 'Link: internet relay (direct link blocked) · lower quality');
      }
      avRx.push(u8);
    });

    peer = new CastPeerSession({
      role: 'receiver',
      onAvPacket: (u8) => {
        avViaRelay = false;
        avRx?.push(u8);
      },
      signaling,
      iceServers,
      shareIceServers: customOnly(iceServers),
      lockAfterPair: settings.lockAfterPair,
      onRemotePeerPaired: (_id, device) => {
        pairedDeviceName = device || 'Phone';
        sendCaps();
        showCastView();
        showToast(`${pairedDeviceName} paired · Code ${context.verifyCode}`);
      },
      onConnectionState: (state) => {
        if (state === 'peer-disconnected') {
          elStageAway.classList.add('hidden');
          showToast(`${pairedDeviceName} disconnected`);
          showPairingView();
        } else if (state === 'connected') {
          if (elStandbyDesc.textContent !== STANDBY_READY_DESC) setLinkStage('connected', elStandbyLink.textContent);
        } else if (state === 'failed' || state === 'link-timeout') {
          setLinkStage('failed', state === 'failed' ? 'ICE: failed' : 'ICE: no route after 15s');
        }
      },
      onRemoteStream: async (stream) => {
        if (!stream || stream.getTracks().length === 0) {
          elRemoteVideo.srcObject = null;
          if (activeStageMode === 'video') switchStageMode('standby');
          return;
        }
        const alreadyAttached = elRemoteVideo.srcObject === stream;
        if (!alreadyAttached) {
          elRemoteVideo.srcObject = stream;
        }
        switchStageMode('video');
        resetHudTimeout();

        // Attempt autoplay with audio; gracefully fall back to muted + tap prompt if blocked
        try {
          elRemoteVideo.muted = isMuted;
          await elRemoteVideo.play();
        } catch {
          if (!alreadyAttached) {
            elRemoteVideo.muted = true;
            isMuted = true;
            elHudMute.textContent = 'Muted';
            elUnmutePrompt.classList.remove('hidden');
            try {
              await elRemoteVideo.play();
            } catch {
              // ignore
            }
          }
        }

        if (!alreadyAttached && settings.autoFullscreen && !document.fullscreenElement) {
          document.documentElement.requestFullscreen?.().catch(() => {});
        }
      },
      onLinkInfo: ({ local, remote, relayed }) => {
        const label = relayed
          ? 'Link: via TURN relay'
          : local === 'host' && remote === 'host'
            ? 'Link: direct (same network)'
            : 'Link: direct (through NAT)';
        setLinkStage('connected', `${label} · ${local}/${remote}`);
      },
      onControlMessage: handleControlMessage,
      onStats: ({ width, height, fps, rttMs, kbps, codec, bytes, framesDecoded }) => {
        if (avRx) return; // the codec path reports its own stats
        if (activeStageMode !== 'video') {
          decodeWatch.ticks = 0;
          elCastStatsPill.textContent = rttMs != null ? `${rttMs} ms` : '';
          return;
        }
        // Video bytes arriving but nothing decoded/painted: this browser can't play the codec
        // (some Chromium builds advertise H.264 but show black). Ask the phone for VP8 once.
        const rendered = elRemoteVideo.getVideoPlaybackQuality?.().totalVideoFrames ?? null;
        const bytesGrew = bytes > decodeWatch.bytes;
        const noDecode = framesDecoded != null && framesDecoded === decodeWatch.decoded;
        const noPaint = framesDecoded > 0 && rendered === 0 && elRemoteVideo.videoWidth === 0;
        decodeWatch.ticks = bytesGrew && (noDecode || noPaint) ? decodeWatch.ticks + 1 : 0;
        decodeWatch.bytes = bytes;
        decodeWatch.decoded = framesDecoded;
        if (decodeWatch.ticks === 1 && noPaint) elRemoteVideo.play().catch(() => {});
        if (decodeWatch.ticks >= 2 && !decodeWatch.fallbackSent && !/vp8/i.test(codec || '')) {
          decodeWatch.fallbackSent = true;
          decodeWatch.ticks = 0;
          peer?.sendControl({ kind: 'codec-fallback' });
          showToast(`This browser can't show ${codec || 'that'} video — switching to VP8…`);
        }
        const parts = [];
        if (codec) parts.push(codec);
        if (width && height) parts.push(`${width}×${height}`);
        if (fps) parts.push(`${fps}fps`);
        if (kbps) parts.push(kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${kbps} kbps`);
        if (rttMs != null) parts.push(`${rttMs}ms`);
        if (framesDecoded != null && !fps) parts.push(`decoded ${framesDecoded}`);
        elCastStatsPill.textContent = parts.join(' · ');
      },
    });

    peer.start();
    signaling.start();
  }

  // Event wiring
  root.querySelector('#btn-rotate-qr').addEventListener('click', () => {
    startFreshSession();
    showToast('Generated new private QR session');
  });

  root.querySelector('#btn-copy-link').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(getPairingUrl());
      showToast('Private pairing link copied');
    } catch {
      showToast('Copy failed — use the QR code directly');
    }
  });

  root.querySelector('#btn-open-local-tab').addEventListener('click', () => {
    window.open(getPairingUrl(), '_blank', 'noopener');
  });

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {
        showToast('Fullscreen not supported in this browser');
      });
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  root.querySelector('#btn-fullscreen-top').addEventListener('click', toggleFullscreen);
  root.querySelector('#hud-fs').addEventListener('click', toggleFullscreen);

  root.querySelector('#hud-rotate').addEventListener('click', () => {
    rotationDeg = (rotationDeg + 90) % 360;
    applyTransforms();
    resetHudTimeout();
  });

  root.querySelector('#hud-fit').addEventListener('click', () => {
    fitCover = !fitCover;
    applyTransforms();
    resetHudTimeout();
  });

  root.querySelector('#hud-mute').addEventListener('click', () => {
    setMuteState(!isMuted);
    resetHudTimeout();
  });

  // Browsers keep new audio muted until the page is tapped: any tap or key press turns it on.
  const resumeOnGesture = () => {
    if (avRx && !isMuted) avRx.resumeAudio()?.then?.(() => elUnmutePrompt.classList.add('hidden'));
  };
  document.addEventListener('pointerdown', resumeOnGesture, true);
  document.addEventListener('keydown', resumeOnGesture, true);

  elUnmutePrompt.addEventListener('click', () => {
    setMuteState(false);
    avRx?.resumeAudio();
    elRemoteVideo.play().catch(() => {});
    activeDirectVideo?.play().catch(() => {});
  });

  root.querySelector('#hud-pip').addEventListener('click', async () => {
    if (!document.pictureInPictureEnabled || activeStageMode !== 'video') {
      showToast('Start a video stream first to use Picture-in-Picture');
      return;
    }
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await elRemoteVideo.requestPictureInPicture();
      }
    } catch {
      showToast('Picture-in-Picture unavailable');
    }
  });

  root.querySelector('#hud-disconnect').addEventListener('click', async () => {
    await peer?.disconnect();
    await startFreshSession();
    showToast('Disconnected · Ready for new scan');
  });

  // Auto-hide HUD on mouse/touch movement
  elCastStage.addEventListener('mousemove', resetHudTimeout);
  elCastStage.addEventListener('pointerdown', resetHudTimeout);

  // Resize board & rotation scaling on viewport change
  const onResize = () => {
    applyTransforms();
    if (activeStageMode === 'board') {
      resizeBoardCanvas();
      redrawBoard();
    }
  };
  window.addEventListener('resize', onResize);

  // Re-acquire Wake Lock if tab becomes visible again
  const onVisibility = () => {
    if (document.visibilityState === 'visible') {
      acquireWakeLock();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  // Settings Modal
  function openSettings() {
    elOptLock.checked = settings.lockAfterPair;
    elOptAutoFs.checked = settings.autoFullscreen;
    elOptBroker.value = settings.customBroker;
    elOptIce.value = settings.customIce;
    elModal.classList.remove('hidden');
  }

  function closeSettings() {
    elModal.classList.add('hidden');
  }

  root.querySelector('#btn-settings').addEventListener('click', openSettings);
  elStandbyTurn.addEventListener('click', () => {
    openSettings();
    elOptIce.focus();
  });
  root.querySelector('#btn-close-settings').addEventListener('click', closeSettings);
  elModal.addEventListener('click', (e) => {
    if (e.target === elModal) closeSettings();
  });

  root.querySelector('#btn-reset-settings').addEventListener('click', () => {
    elOptLock.checked = true;
    elOptAutoFs.checked = false;
    elOptBroker.value = '';
    elOptIce.value = '';
  });

  root.querySelector('#btn-save-settings').addEventListener('click', () => {
    settings = {
      lockAfterPair: elOptLock.checked,
      autoFullscreen: elOptAutoFs.checked,
      customBroker: elOptBroker.value.trim(),
      customIce: elOptIce.value.trim(),
    };
    saveSettings(settings);
    closeSettings();
    startFreshSession();
    showToast('Settings saved · QR rotated');
  });

  // Boot receiver
  acquireWakeLock();
  startFreshSession();

  return () => {
    document.removeEventListener('pointerdown', resumeOnGesture, true);
    document.removeEventListener('keydown', resumeOnGesture, true);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('visibilitychange', onVisibility);
    clearTimeout(hudTimer);
    cleanupDirectMedia();
    wakeLock?.release?.().catch(() => {});
    peer?.close();
    signaling?.close();
  };
}
