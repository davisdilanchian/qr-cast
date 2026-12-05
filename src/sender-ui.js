/**
 * Phone Sender Controller (opened automatically when scanning the private QR code).
 *
 * Supports 4 real-world casting modes across iOS, Android, tablets, and desktops:
 * 1. Mirror Screen (getDisplayMedia with graceful mobile browser capability detection)
 * 2. Live Camera (getUserMedia with front/rear flip, HD quality, audio)
 * 3. Cast Photos & Videos (full-res chunked DataChannel photos + live video captureStream)
 * 4. Live Whiteboard & Web/YouTube/Text Card Casting
 */

import { generatePeerId, deriveSessionContext } from './crypto.js';
import {
  EncryptedSignaling,
  DEFAULT_BROKERS,
  loadSettings,
  resolveIceServers,
} from './signaling.js';
import { CastPeerSession } from './webrtc.js';
import { AvSender, senderCanEncode, primeSenderAudio } from './av-cast.js';

export async function mountSender(root, { secret, showToast, onExitToReceiver }) {
  const settings = loadSettings();
  const context = await deriveSessionContext(secret);

  const supportsScreenShare = Boolean(
    navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function'
  );
  // iPadOS reports itself as a Mac, so also check for touch.
  const isAppleMobile =
    /iPhone|iPad|iPod/i.test(navigator.userAgent || '') ||
    (/Macintosh/i.test(navigator.userAgent || '') && navigator.maxTouchPoints > 1);
  // The native QR Cast app pairs with the same secret and keeps mirroring in the background.
  const nativeAppLink = `qrcast://pair?c=${encodeURIComponent(secret)}`;

  let signaling = null;
  let peer = null;
  let activeMode = supportsScreenShare || isAppleMobile ? 'mirror' : 'watch';
  let activeStream = null;
  let activeCastType = null; // 'mirror' | 'camera' | 'video-file' | 'photo' | 'board' | 'card' | 'watch' | null
  // Codec path: displays that can't play <video> (car browsers) get WebCodecs packets instead
  let rxCaps = null; // what the display can decode, sent by it after pairing
  let avTx = null;
  let relayOnly = false; // direct link failed; media goes through the encrypted relay

  let wantBitrate = 2_500_000;
  // The relay is shared and slower, so cap the stream lower while using it.
  const codecMaxBitrate = () => Math.min(wantBitrate, peer?.avDirect ? 4_000_000 : 1_200_000);

  function useCodecPath() {
    return Boolean(rxCaps?.video?.length) && senderCanEncode();
  }

  /** Send media to the display: WebCodecs packets when it supports them, else a WebRTC track. */
  async function castOut(stream, { videoEl = null, audioEl = null, mode = 'live', ...rtcOpts } = {}) {
    if (useCodecPath()) {
      wantBitrate = rtcOpts.maxBitrate || 2_500_000;
      await peer.setOutboundStream(null);
      if (!avTx) {
        avTx = new AvSender({
          send: (u8) => peer.sendAv(u8),
          backlog: () => peer.avBacklog(),
          sendControl: (o) => peer.sendControl(o),
          onStats: (st) => {
            if (!activeCastType || !st.codec) return;
            const kbps = st.kbps >= 1000 ? `${(st.kbps / 1000).toFixed(1)} Mbps` : `${st.kbps} kbps`;
            elStatusTitle.textContent = `Casting · ${st.codec.toUpperCase()}${st.audio ? ` + ${st.audio}` : ''} · ${st.height}p ${st.fps} fps · ${kbps}${peer.avDirect ? '' : ' · via relay'}`;
          },
        });
      }
      await avTx.start({
        video: videoEl || stream,
        audio: audioEl || (stream?.getAudioTracks().length ? stream : null),
        caps: rxCaps,
        mode,
        maxBitrate: codecMaxBitrate(),
      });
      return 'codec';
    }
    await peer.setOutboundStream(stream, rtcOpts);
    return 'webrtc';
  }
  let facingMode = 'environment';
  let cameraQuality = '1080';
  let includeAudio = true;
  let senderWakeLock = null;
  let keepAliveCtx = null;
  let keepAliveOsc = null;
  const watchQueue = []; // { id, url, label }
  let nowPlayingUrl = null;
  let nowPlayingKind = null; // 'youtube' | 'stream' | 'embed' | null

  // Saved last casted URL
  const CUSTOM_URL_KEY = 'qrcast_custom_watch_url_v1';
  const savedCustomUrl = (() => {
    try { return localStorage.getItem(CUSTOM_URL_KEY) || ''; } catch { return ''; }
  })();

  // Media gallery state
  const mediaItems = []; // { id, kind: 'image'|'video', name, url, file }
  let activeMediaIndex = -1;
  let videoCanvasLoopId = null;

  // Whiteboard state
  let boardLight = false;
  let penColor = '#F5F4F0';
  let penSize = 0.005;
  let drawing = false;
  let lastPt = null;

  root.innerHTML = `
    <div class="sender-shell" id="sender-shell">
      <header class="sender-header">
        <div class="sender-conn">
          <span class="status-dot pending" id="sender-status-dot"></span>
          <div class="sender-conn-meta">
            <span class="sender-conn-title" id="sender-status-title">Pairing with display…</span>
            <span class="sender-conn-sub">Code ${context.verifyCode} · E2EE</span>
          </div>
        </div>
        <button type="button" class="btn btn-danger" id="btn-sender-disconnect">Disconnect</button>
      </header>

      <div class="stay-note ${isAppleMobile ? '' : 'hidden'}" id="stay-note" role="note">
        Keep this page open while casting. iPhone pauses the cast when you switch apps or lock the screen.
      </div>

      <nav class="mode-tabs mode-tabs-5" role="tablist" aria-label="Casting modes">
        <button type="button" class="mode-tab" data-mode="mirror" role="tab">Mirror</button>
        <button type="button" class="mode-tab" data-mode="watch" role="tab">Watch</button>
        <button type="button" class="mode-tab" data-mode="media" role="tab">Media</button>
        <button type="button" class="mode-tab" data-mode="camera" role="tab">Camera</button>
        <button type="button" class="mode-tab" data-mode="board" role="tab">Board</button>
      </nav>

      <!-- MODE 1: Screen Mirror -->
      <section class="sender-panel hidden ${isAppleMobile ? 'apple-mobile' : ''}" id="panel-mirror">
        <h1 class="panel-heading">Mirror Display</h1>
        <p class="panel-desc">Stream your screen or a browser tab directly into QR Cast over encrypted WebRTC.</p>

        ${
          isAppleMobile
            ? `<div class="ios-mirror-card" id="ios-mirror-card">
                <strong>Mirror your iPhone screen</strong>
                <p>iPhone browsers can't share the screen, and they pause any cast when you leave this page.</p>
                <a class="btn btn-primary btn-lg" id="btn-open-native" href="${nativeAppLink}">Mirror with the QR Cast app</a>
                <p class="ios-mirror-hint">The app keeps mirroring while you use other apps. It pairs with this display automatically.</p>
                <details class="airplay-guide">
                  <summary>No app? Use AirPlay instead</summary>
                  <ol>
                    <li>Swipe down from the top-right corner to open Control Center.</li>
                    <li>Tap <b>Screen Mirroring</b>.</li>
                    <li>Pick a Mac (macOS Monterey or later), an Apple TV, or an AirPlay 2 TV. A Windows PC needs a receiver app such as AirServer.</li>
                  </ol>
                  <p>AirPlay mirrors every app, but it doesn't go through QR Cast.</p>
                </details>
              </div>`
            : `<div class="capability-note ${supportsScreenShare ? 'hidden' : ''}" id="mirror-unsupported-note">
                <strong>Mobile browser screen-capture restriction</strong>
                This browser does not expose screen mirroring to web pages. Use <b>Watch</b> (YouTube, Vimeo, Twitch, direct streams), <b>Media</b> (photos/videos), or <b>Camera</b> right now.
              </div>`
        }

        <div class="surface-tip ${supportsScreenShare ? '' : 'hidden'}" id="mirror-surface-banner">
          <strong>Keep mirroring when switching tabs or apps</strong>
          Choose <b>Entire screen</b> (or a specific browser tab on desktop) in the share prompt. If it stutters, use <b>Smooth</b> quality.
        </div>

        <div class="preview-box" id="mirror-preview-box">
          <video id="mirror-preview" autoplay playsinline muted class="hidden"></video>
          <div class="preview-placeholder" id="mirror-placeholder">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
            <span>No active screen mirror</span>
          </div>
        </div>

        <div class="option-row">
          <span>Capture target</span>
          <select id="opt-mirror-surface">
            <option value="monitor" selected>Entire screen</option>
            <option value="browser">Browser tab / window</option>
          </select>
        </div>

        <div class="option-row">
          <span>Quality</span>
          <select id="opt-mirror-quality">
            <option value="smooth">Smooth · 720p 30fps</option>
            <option value="balanced">Balanced · 1080p 30fps</option>
            <option value="sharp">Sharp · full res 60fps</option>
          </select>
        </div>

        <div class="option-row">
          <span>Include system / tab audio (hi-fi)</span>
          <input type="checkbox" id="opt-mirror-audio" checked />
        </div>

        <div class="action-stack">
          <button type="button" class="btn btn-primary btn-lg" id="btn-start-mirror" ${supportsScreenShare ? '' : 'disabled'}>
            Start Screen Mirror
          </button>
          ${
            supportsScreenShare
              ? ''
              : `<div class="action-row">
                  <button type="button" class="btn btn-secondary" id="btn-jump-watch">Cast YouTube / Links</button>
                  <button type="button" class="btn btn-secondary" id="btn-jump-media">Cast Photos / Video</button>
                </div>`
          }
        </div>
      </section>

      <!-- MODE 2: Watch (Chromecast / AirPlay-style In-Page Casting & Queue) -->
      <section class="sender-panel hidden" id="panel-watch">
        <h1 class="panel-heading">Cast Video &amp; Links</h1>
        <p class="panel-desc">Play YouTube, Vimeo, Twitch, Dailymotion, Spotify, Google Drive, or direct video/HLS streams right inside the QR Cast display.</p>

        <div class="field-group">
          <label for="watch-url-input">Paste a Video, Playlist, or Stream Link</label>
          <input type="url" class="cast-input" id="watch-url-input" placeholder="https://youtu.be/... or https://vimeo.com/... or .m3u8 / .mp4" value="${savedCustomUrl.replace(/"/g, '&quot;')}" />
          <div class="field-hint">The big screen stays inside QR Cast — paste another link or tap Next anytime.</div>
        </div>

        <div class="action-row">
          <button type="button" class="btn btn-primary btn-lg" id="btn-watch-embed">
            Cast Now
          </button>
          <button type="button" class="btn btn-secondary btn-lg" id="btn-watch-queue">
            + Add to Queue
          </button>
        </div>

        <!-- Remote Playback Controls (shown while casting YouTube or Direct Stream) -->
        <div class="direct-stream-controls hidden" id="watch-remote-controls">
          <div class="now-playing-header">
            <span class="now-playing-badge">Now Playing</span>
            <span class="now-playing-label mono" id="watch-now-playing"></span>
          </div>
          <div class="action-row-3 hidden" id="watch-yt-btns">
            <button type="button" class="btn btn-secondary" id="btn-yt-play">▶ Play</button>
            <button type="button" class="btn btn-secondary" id="btn-yt-pause">⏸ Pause</button>
            <button type="button" class="btn btn-primary" id="btn-watch-next-yt">Next ⏭</button>
          </div>
          <div class="action-row-3 hidden" id="watch-stream-btns">
            <button type="button" class="btn btn-secondary" id="btn-stream-rew">↺ -15s</button>
            <button type="button" class="btn btn-primary" id="btn-stream-toggle">Play / Pause</button>
            <button type="button" class="btn btn-secondary" id="btn-stream-fwd">+15s ↻</button>
          </div>
        </div>

        <!-- Up Next Queue -->
        <div class="queue-section hidden" id="watch-queue-section">
          <div class="queue-header">
            <span>Up Next (<span id="watch-queue-count">0</span>)</span>
            <button type="button" class="btn btn-ghost" id="btn-watch-next" style="height:28px;padding:0 10px;font-size:0.78rem;">Play Next ⏭</button>
          </div>
          <div class="queue-list" id="watch-queue-list"></div>
        </div>
      </section>

      <!-- MODE 2: Live Camera -->
      <section class="sender-panel hidden" id="panel-camera">
        <h1 class="panel-heading">Live Camera Cast</h1>
        <p class="panel-desc">Stream your rear or front camera live at up to 1080p — works natively on iOS and Android.</p>

        <div class="preview-box">
          <video id="camera-preview" autoplay playsinline muted class="hidden"></video>
          <div class="preview-placeholder" id="camera-placeholder">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
            <span>Camera preview appears here</span>
          </div>
        </div>

        <div class="option-row">
          <span>Quality</span>
          <select id="opt-camera-quality">
            <option value="720">720p HD</option>
            <option value="1080" selected>1080p Full HD</option>
          </select>
        </div>

        <div class="option-row">
          <span>Include microphone audio</span>
          <input type="checkbox" id="opt-camera-audio" checked />
        </div>

        <div class="action-row">
          <button type="button" class="btn btn-primary btn-lg" id="btn-start-camera">Start Camera</button>
          <button type="button" class="btn btn-secondary btn-lg" id="btn-flip-camera">Flip Lens</button>
        </div>
      </section>

      <!-- MODE 3: Cast Photos & Videos -->
      <section class="sender-panel hidden" id="panel-media">
        <h1 class="panel-heading">Cast Photos &amp; Videos</h1>
        <p class="panel-desc">Pick photos or videos from your phone to cast directly to the big screen over your encrypted link.</p>

        <label class="file-drop" id="media-drop">
          <input type="file" id="media-file-input" accept="image/*,video/*" multiple />
          <strong>Tap to select photos or videos</strong>
          <span class="field-hint">Transfers peer-to-peer · Nothing is uploaded to any cloud</span>
        </label>

        <div class="media-thumbs hidden" id="media-thumbs"></div>

        <div class="action-row hidden" id="photo-nav-row">
          <button type="button" class="btn btn-secondary" id="btn-photo-prev">← Previous</button>
          <button type="button" class="btn btn-secondary" id="btn-photo-next">Next →</button>
        </div>

        <!-- Local video player driving captureStream() to the big screen -->
        <div class="video-scrubber hidden" id="video-cast-controls">
          <video id="local-cast-video" playsinline controls style="width:100%;max-height:180px;border-radius:8px;background:#000;"></video>
          <div class="field-hint" id="video-cast-status">Streaming video to paired display…</div>
        </div>
      </section>

      <!-- MODE 4: Live Whiteboard & Text / YouTube Cast -->
      <section class="sender-panel hidden" id="panel-board">
        <h1 class="panel-heading">Live Board &amp; Cast Card</h1>
        <p class="panel-desc">Sketch live on the big screen or cast a YouTube link or announcement note.</p>

        <div class="board-pad-wrap" id="board-pad-wrap">
          <canvas class="board-pad" id="sender-board"></canvas>
        </div>

        <div class="swatch-row">
          <div class="swatches" id="board-swatches">
            <button type="button" class="swatch active" data-color="#F5F4F0" style="background:#F5F4F0" aria-label="Ivory ink"></button>
            <button type="button" class="swatch" data-color="#E5484D" style="background:#E5484D" aria-label="Red ink"></button>
            <button type="button" class="swatch" data-color="#E5A93C" style="background:#E5A93C" aria-label="Amber ink"></button>
            <button type="button" class="swatch" data-color="#22C58B" style="background:#22C58B" aria-label="Emerald ink"></button>
            <button type="button" class="swatch" data-color="#38BDF8" style="background:#38BDF8" aria-label="Sky ink"></button>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-secondary" id="btn-board-theme">Light Board</button>
            <button type="button" class="btn btn-secondary" id="btn-board-clear">Clear</button>
          </div>
        </div>

        <div class="field-group" style="margin-top:6px;">
          <label for="cast-card-input">Cast YouTube Link or Full-Screen Text</label>
          <textarea class="cast-input" id="cast-card-input" rows="2" placeholder="Paste a YouTube URL or type a message for the display…"></textarea>
          <button type="button" class="btn btn-primary" id="btn-cast-card">Cast to Display</button>
        </div>
      </section>

      <!-- Persistent Display Remote Dock -->
      <footer class="remote-dock" aria-label="Display remote controls">
        <button type="button" class="remote-btn" id="rem-rotate">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>
          Rotate 90°
        </button>
        <button type="button" class="remote-btn" id="rem-fit">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
          Fit / Fill
        </button>
        <button type="button" class="remote-btn" id="rem-mute">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>
          Mute TV
        </button>
        <button type="button" class="remote-btn danger" id="rem-stop">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
          Stop Cast
        </button>
      </footer>
    </div>
  `;

  // DOM handles
  const elStatusDot = root.querySelector('#sender-status-dot');
  const elStatusTitle = root.querySelector('#sender-status-title');
  const tabBtns = Array.from(root.querySelectorAll('.mode-tab'));
  const panels = {
    mirror: root.querySelector('#panel-mirror'),
    watch: root.querySelector('#panel-watch'),
    camera: root.querySelector('#panel-camera'),
    media: root.querySelector('#panel-media'),
    board: root.querySelector('#panel-board'),
  };

  const elMirrorPreview = root.querySelector('#mirror-preview');
  const elMirrorPlaceholder = root.querySelector('#mirror-placeholder');
  const elMirrorSurfaceBanner = root.querySelector('#mirror-surface-banner');
  const elOptMirrorSurface = root.querySelector('#opt-mirror-surface');
  const elOptMirrorQuality = root.querySelector('#opt-mirror-quality');
  const elBtnStartMirror = root.querySelector('#btn-start-mirror');
  const elOptMirrorAudio = root.querySelector('#opt-mirror-audio');

  const elWatchUrlInput = root.querySelector('#watch-url-input');
  const elWatchRemote = root.querySelector('#watch-remote-controls');
  const elWatchNowPlaying = root.querySelector('#watch-now-playing');
  const elWatchYtBtns = root.querySelector('#watch-yt-btns');
  const elWatchStreamBtns = root.querySelector('#watch-stream-btns');
  const elWatchQueueSection = root.querySelector('#watch-queue-section');
  const elWatchQueueCount = root.querySelector('#watch-queue-count');
  const elWatchQueueList = root.querySelector('#watch-queue-list');

  const elCameraPreview = root.querySelector('#camera-preview');
  const elCameraPlaceholder = root.querySelector('#camera-placeholder');
  const elBtnStartCamera = root.querySelector('#btn-start-camera');
  const elOptCameraQuality = root.querySelector('#opt-camera-quality');
  const elOptCameraAudio = root.querySelector('#opt-camera-audio');

  const elMediaInput = root.querySelector('#media-file-input');
  const elMediaThumbs = root.querySelector('#media-thumbs');
  const elPhotoNavRow = root.querySelector('#photo-nav-row');
  const elVideoControls = root.querySelector('#video-cast-controls');
  const elLocalVideo = root.querySelector('#local-cast-video');

  const elBoardWrap = root.querySelector('#board-pad-wrap');
  const elSenderBoard = root.querySelector('#sender-board');
  const elBtnBoardTheme = root.querySelector('#btn-board-theme');
  const elCardInput = root.querySelector('#cast-card-input');

  function setMode(mode) {
    activeMode = mode;
    for (const btn of tabBtns) {
      const isAct = btn.dataset.mode === mode;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
    }
    for (const [k, panel] of Object.entries(panels)) {
      panel.classList.toggle('hidden', k !== mode);
    }
    if (mode === 'board') {
      resizeSenderBoard();
      peer?.sendControl({ kind: 'board-open', light: boardLight });
    }
  }

  function updateStatusUI(state) {
    if (state === 'connected') {
      elStatusDot.className = `status-dot ${activeCastType ? 'live' : 'ready'}`;
      elStatusTitle.textContent = activeCastType ? 'Casting live to display' : 'Connected to display';
    } else if (state === 'busy') {
      elStatusDot.className = 'status-dot live';
      elStatusTitle.textContent = 'Display already locked to another phone';
      showToast('This display is locked to another device. Rotate its QR code to pair.');
    } else if (state === 'peer-disconnected') {
      elStatusDot.className = 'status-dot';
      elStatusTitle.textContent = 'Display ended the session';
      stopActiveMedia(false);
    } else if (state === 'connecting' || state === 'new') {
      elStatusDot.className = 'status-dot pending';
      elStatusTitle.textContent = 'Connecting encrypted link…';
    } else if (state === 'link-timeout' || (relayOnly && (state === 'failed' || state === 'disconnected'))) {
      relayOnly = true;
      elStatusDot.className = `status-dot ${activeCastType ? 'live' : 'ready'}`;
      elStatusTitle.textContent = useCodecPath()
        ? 'Connected through the internet relay (direct link blocked) · video at lower quality'
        : 'Direct link blocked · this display needs a TURN relay for video';
    } else if (state === 'failed' || state === 'disconnected') {
      elStatusDot.className = 'status-dot pending';
      elStatusTitle.textContent = 'Reconnecting…';
    }
  }

  async function startBackgroundKeepAlive(label = 'Screen Mirroring') {
    if ('wakeLock' in navigator && !senderWakeLock) {
      try {
        senderWakeLock = await navigator.wakeLock.request('screen');
      } catch {
        // optional
      }
    }
    // Keep a near-silent Web Audio session + MediaSession active so Chrome does not
    // suspend the WebRTC screen capture pipeline when switching to Plex or another app.
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx && !keepAliveCtx) {
        keepAliveCtx = new AudioCtx();
        const osc = keepAliveCtx.createOscillator();
        const gain = keepAliveCtx.createGain();
        osc.frequency.value = 1;
        gain.gain.value = 0.00001;
        osc.connect(gain);
        gain.connect(keepAliveCtx.destination);
        osc.start();
        keepAliveOsc = osc;
      } else if (keepAliveCtx && keepAliveCtx.state === 'suspended') {
        await keepAliveCtx.resume();
      }
    } catch {
      // optional
    }
    try {
      if ('mediaSession' in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: `QR Cast · ${label}`,
          artist: `Paired Display (${context.verifyCode})`,
        });
        navigator.mediaSession.playbackState = 'playing';
      }
    } catch {
      // optional
    }
  }

  function stopBackgroundKeepAlive() {
    if (senderWakeLock) {
      senderWakeLock.release?.().catch(() => {});
      senderWakeLock = null;
    }
    if (keepAliveOsc) {
      try { keepAliveOsc.stop(); } catch { /* ignore */ }
      keepAliveOsc = null;
    }
    if (keepAliveCtx) {
      try { keepAliveCtx.close(); } catch { /* ignore */ }
      keepAliveCtx = null;
    }
    try {
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'none';
      }
    } catch {
      // optional
    }
  }

  function resetMirrorBanner() {
    if (!elMirrorSurfaceBanner) return;
    elMirrorSurfaceBanner.className = `surface-tip ${supportsScreenShare ? '' : 'hidden'}`;
    elMirrorSurfaceBanner.innerHTML =
      '<strong>Keep mirroring when switching tabs or apps</strong>Choose <b>Entire screen</b> (or a specific browser tab on desktop) in the share prompt. If it stutters, use <b>Smooth</b> quality.';
  }

  async function stopActiveMedia(notifyReceiver = true) {
    stopBackgroundKeepAlive();
    nowPlayingUrl = null;
    nowPlayingKind = null;
    elWatchRemote?.classList.add('hidden');
    elWatchYtBtns?.classList.add('hidden');
    elWatchStreamBtns?.classList.add('hidden');

    if (videoCanvasLoopId) {
      cancelAnimationFrame(videoCanvasLoopId);
      videoCanvasLoopId = null;
    }

    if (activeStream) {
      for (const t of activeStream.getTracks()) {
        try { t.stop(); } catch { /* ignore */ }
      }
      activeStream = null;
    }

    elMirrorPreview.srcObject = null;
    elMirrorPreview.classList.add('hidden');
    elMirrorPlaceholder.classList.remove('hidden');
    elBtnStartMirror.textContent = 'Start Screen Mirror';
    resetMirrorBanner();

    elCameraPreview.srcObject = null;
    elCameraPreview.classList.add('hidden');
    elCameraPlaceholder.classList.remove('hidden');
    elBtnStartCamera.textContent = 'Start Camera';

    elLocalVideo.pause();
    elVideoControls.classList.add('hidden');

    activeCastType = null;
    avTx?.stop();
    await peer?.setOutboundStream(null);
    if (notifyReceiver) {
      peer?.sendControl({ kind: 'stop-cast' });
    }
    if (peer?.pc?.connectionState === 'connected') {
      updateStatusUI('connected');
    }
  }

  // ---- Mode 1: Screen Mirror ----
  const isMobileDevice = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent || '');
  if (elOptMirrorQuality) {
    elOptMirrorQuality.value = isMobileDevice ? 'smooth' : 'balanced';
  }

  const MIRROR_PRESETS = {
    smooth: { longEdge: 1280, fps: 30, maxBitrate: 3_000_000, degradation: 'maintain-framerate', hint: 'motion' },
    balanced: { longEdge: 1920, fps: 30, maxBitrate: 6_000_000, degradation: 'balanced', hint: 'motion' },
    sharp: { longEdge: 0, fps: 60, maxBitrate: 10_000_000, degradation: 'maintain-resolution', hint: 'detail' },
  };

  async function applyMirrorPreset(track, preset) {
    const s = track.getSettings?.() || {};
    const constraints = { frameRate: { ideal: preset.fps, max: preset.fps } };
    if (preset.longEdge && s.width && s.height) {
      const long = Math.max(s.width, s.height);
      if (long > preset.longEdge) {
        const scale = preset.longEdge / long;
        constraints.width = { max: Math.round(s.width * scale) };
        constraints.height = { max: Math.round(s.height * scale) };
      }
    }
    try {
      await track.applyConstraints(constraints);
    } catch {
      // Some browsers ignore downscale constraints on display capture; bitrate cap still applies
    }
  }

  async function startScreenMirror() {
    primeSenderAudio();
    if (activeCastType === 'mirror') {
      await stopActiveMedia(true);
      showToast('Screen mirroring stopped');
      return;
    }
    if (!supportsScreenShare) {
      showToast('Screen capture is not supported in this mobile browser');
      return;
    }

    try {
      await stopActiveMedia(false);
      const wantAudio = elOptMirrorAudio.checked;
      const preferredSurface = elOptMirrorSurface?.value === 'browser' ? 'browser' : 'monitor';
      const preset = MIRROR_PRESETS[elOptMirrorQuality?.value] || MIRROR_PRESETS.smooth;
      let stream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: {
            displaySurface: preferredSurface,
            frameRate: { ideal: preset.fps, max: preset.fps },
            cursor: 'always',
          },
          audio: wantAudio
            ? {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
              }
            : false,
          systemAudio: wantAudio ? 'include' : 'exclude',
          surfaceSwitching: 'include',
          selfBrowserSurface: 'exclude',
          monitorTypeSurfaces: 'include',
        });
      } catch (firstErr) {
        if (firstErr?.name === 'AbortError' || firstErr?.name === 'NotAllowedError') {
          throw firstErr;
        }
        // Fallback for browsers that reject extended displayMedia options
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: preset.fps, max: preset.fps } },
          audio: wantAudio,
        });
      }

      activeStream = stream;
      activeCastType = 'mirror';
      elMirrorPreview.srcObject = stream;
      elMirrorPreview.classList.remove('hidden');
      elMirrorPlaceholder.classList.add('hidden');
      elBtnStartMirror.textContent = 'Stop Mirroring';

      await startBackgroundKeepAlive('Screen Mirroring');

      const vTrack = stream.getVideoTracks()[0];
      if (vTrack) {
        const surface = vTrack.getSettings?.()?.displaySurface;
        if (elMirrorSurfaceBanner) {
          if (surface === 'monitor') {
            elMirrorSurfaceBanner.className = 'surface-tip surface-ok';
            elMirrorSurfaceBanner.innerHTML =
              '<strong>Sharing entire screen</strong>Switch to any app — the TV follows your screen. Drop to <b>Smooth</b> quality if it lags.';
          } else if (surface === 'browser') {
            elMirrorSurfaceBanner.className = 'surface-tip surface-ok';
            elMirrorSurfaceBanner.innerHTML =
              '<strong>Sharing a browser tab</strong>On desktop Chrome, that tab keeps streaming with audio even when you switch to other windows.';
          } else if (surface === 'window') {
            elMirrorSurfaceBanner.className = 'capability-note';
            elMirrorSurfaceBanner.innerHTML =
              '<strong>Sharing a single app/window only</strong>Moving off that app hides other windows. To mirror your whole display, stop and choose <b>Entire screen</b>.';
          }
        }
        vTrack.onmute = () => {
          if (activeCastType === 'mirror') {
            elStatusTitle.textContent = 'Mirror paused (switching apps…)';
          }
        };
        vTrack.onunmute = () => {
          if (activeCastType === 'mirror') {
            updateStatusUI('connected');
          }
        };
        vTrack.onended = () => {
          stopActiveMedia(true);
        };
        await applyMirrorPreset(vTrack, preset);
      }

      await castOut(stream, {
        maxBitrate: preset.maxBitrate,
        degradation: preset.degradation,
        contentHint: preset.hint,
        preferH264: true,
      });
      updateStatusUI('connected');
      showToast('Mirroring to display');
    } catch (err) {
      if (err?.name !== 'AbortError' && err?.name !== 'NotAllowedError') {
        showToast('Could not start screen capture on this device');
      }
    }
  }

  // ---- Mode 2: Watch (Chromecast / AirPlay-style In-Page Casting & Queue) ----
  function parseValidWatchUrl(rawUrl) {
    const cleaned = String(rawUrl || '').trim();
    if (!cleaned) return null;
    const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
    try {
      const parsed = new URL(withScheme);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function formatQueueLabel(urlObj) {
    const host = urlObj.hostname.replace(/^www\./, '');
    const path = urlObj.pathname === '/' ? '' : urlObj.pathname;
    const v = urlObj.searchParams.get('v');
    if (v) return `${host} · ${v}`;
    const shortPath = path.length > 26 ? `${path.slice(0, 26)}…` : path;
    return `${host}${shortPath}`;
  }

  function renderWatchQueue() {
    if (!elWatchQueueSection || !elWatchQueueList || !elWatchQueueCount) return;
    elWatchQueueCount.textContent = String(watchQueue.length);
    elWatchQueueSection.classList.toggle('hidden', watchQueue.length === 0);
    elWatchQueueList.innerHTML = '';

    watchQueue.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'queue-item';

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'queue-item-play mono';
      playBtn.textContent = `${idx + 1}. ${item.label}`;
      playBtn.addEventListener('click', () => {
        watchQueue.splice(idx, 1);
        renderWatchQueue();
        launchWatchUrl(item.url);
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'queue-item-del';
      delBtn.setAttribute('aria-label', 'Remove from queue');
      delBtn.textContent = '✕';
      delBtn.addEventListener('click', () => {
        watchQueue.splice(idx, 1);
        renderWatchQueue();
      });

      row.appendChild(playBtn);
      row.appendChild(delBtn);
      elWatchQueueList.appendChild(row);
    });
  }

  function playNextInQueue() {
    if (watchQueue.length === 0) {
      showToast('Queue is empty');
      return;
    }
    const next = watchQueue.shift();
    renderWatchQueue();
    launchWatchUrl(next.url);
  }

  async function launchWatchUrl(rawUrl) {
    const parsed = parseValidWatchUrl(rawUrl);
    if (!parsed) {
      showToast('Paste a valid YouTube, Vimeo, Twitch, or video URL');
      return;
    }

    const urlStr = parsed.toString();
    try {
      localStorage.setItem(CUSTOM_URL_KEY, urlStr);
    } catch {
      // ignore storage failures
    }

    await stopActiveMedia(false);
    activeCastType = 'watch';
    nowPlayingUrl = urlStr;

    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
    const isYouTube =
      host === 'youtu.be' ||
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtube-nocookie.com';
    const isDirectStream = /\.(m3u8|mp4|webm|mov|m4v|ogg|ogv)(\?|#|$)/i.test(parsed.pathname + parsed.search);

    nowPlayingKind = isYouTube ? 'youtube' : isDirectStream ? 'stream' : 'embed';
    if (elWatchNowPlaying) elWatchNowPlaying.textContent = formatQueueLabel(parsed);
    elWatchRemote?.classList.remove('hidden');
    elWatchYtBtns?.classList.toggle('hidden', !isYouTube);
    elWatchStreamBtns?.classList.toggle('hidden', !isDirectStream);

    peer?.sendControl({ kind: 'web-open', url: urlStr });
    updateStatusUI('connected');
    showToast('Playing inside QR Cast display');
  }

  // ---- Mode 2: Live Camera ----
  async function startCameraCast() {
    primeSenderAudio();
    if (activeCastType === 'camera') {
      await stopActiveMedia(true);
      showToast('Camera cast stopped');
      return;
    }

    try {
      await stopActiveMedia(false);
      const height = elOptCameraQuality.value === '1080' ? 1080 : 720;
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: facingMode },
          height: { ideal: height },
          frameRate: { ideal: 30, max: 60 },
        },
        audio: elOptCameraAudio.checked,
      });

      activeStream = stream;
      activeCastType = 'camera';
      elCameraPreview.srcObject = stream;
      elCameraPreview.classList.remove('hidden');
      elCameraPlaceholder.classList.add('hidden');
      elBtnStartCamera.textContent = 'Stop Camera';

      await castOut(stream);
      updateStatusUI('connected');
      showToast('Casting live camera');
    } catch (err) {
      showToast(
        err?.name === 'NotAllowedError'
          ? 'Camera permission denied'
          : 'Unable to access camera'
      );
    }
  }

  // ---- Mode 3: Photos & Videos ----
  function compressPhotoToDataUrl(file, maxDim = 2160) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const objUrl = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(objUrl);
        let { naturalWidth: w, naturalHeight: h } = img;
        if (w > maxDim || h > maxDim) {
          const ratio = Math.min(maxDim / w, maxDim / h);
          w = Math.round(w * ratio);
          h = Math.round(h * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.88));
      };
      img.onerror = () => {
        URL.revokeObjectURL(objUrl);
        reject(new Error('Could not decode image'));
      };
      img.src = objUrl;
    });
  }

  async function castMediaItem(index) {
    const item = mediaItems[index];
    if (!item) return;
    if (item.kind === 'video') primeSenderAudio();
    activeMediaIndex = index;
    renderMediaThumbs();

    if (item.kind === 'image') {
      await stopActiveMedia(false);
      activeCastType = 'photo';
      elPhotoNavRow.classList.toggle('hidden', mediaItems.filter((m) => m.kind === 'image').length < 2);
      try {
        showToast(`Sending ${item.name}…`);
        const dataUrl = await compressPhotoToDataUrl(item.file);
        await peer.sendPhotoChunked({
          id: item.id,
          name: item.name,
          mime: 'image/jpeg',
          dataUrl,
        });
        updateStatusUI('connected');
        showToast('Photo displayed on screen');
      } catch (err) {
        showToast(err.message || 'Failed to send photo');
      }
      return;
    }

    if (item.kind === 'video') {
      await stopActiveMedia(false);
      elPhotoNavRow.classList.add('hidden');
      elVideoControls.classList.remove('hidden');
      elLocalVideo.src = item.url;
      elLocalVideo.muted = false;

      try {
        await elLocalVideo.play();
      } catch {
        elLocalVideo.muted = true;
        await elLocalVideo.play().catch(() => {});
      }

      if (useCodecPath()) {
        activeStream = null;
        activeCastType = 'video-file';
        await castOut(null, { videoEl: elLocalVideo, audioEl: elLocalVideo, mode: 'media' });
        updateStatusUI('connected');
        showToast(`Casting video: ${item.name}`);
        return;
      }

      // Prefer native captureStream(); fall back to canvas captureStream for iOS Safari
      let stream = null;
      if (typeof elLocalVideo.captureStream === 'function') {
        stream = elLocalVideo.captureStream();
      } else if (typeof elLocalVideo.mozCaptureStream === 'function') {
        stream = elLocalVideo.mozCaptureStream();
      } else {
        const c = document.createElement('canvas');
        c.width = elLocalVideo.videoWidth || 1280;
        c.height = elLocalVideo.videoHeight || 720;
        const ctx = c.getContext('2d');
        const pump = () => {
          if (!elLocalVideo.paused && !elLocalVideo.ended) {
            ctx.drawImage(elLocalVideo, 0, 0, c.width, c.height);
          }
          videoCanvasLoopId = requestAnimationFrame(pump);
        };
        pump();
        stream = c.captureStream(30);
      }

      activeStream = stream;
      activeCastType = 'video-file';
      await peer.setOutboundStream(stream);
      updateStatusUI('connected');
      showToast(`Casting video: ${item.name}`);
    }
  }

  function renderMediaThumbs() {
    elMediaThumbs.innerHTML = '';
    elMediaThumbs.classList.toggle('hidden', mediaItems.length === 0);

    mediaItems.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `media-thumb ${idx === activeMediaIndex ? 'active' : ''}`;
      btn.setAttribute('aria-label', `Cast ${item.name}`);

      if (item.kind === 'image') {
        const img = document.createElement('img');
        img.src = item.url;
        img.alt = item.name;
        btn.appendChild(img);
      } else {
        const vid = document.createElement('video');
        vid.src = item.url;
        vid.muted = true;
        vid.preload = 'metadata';
        btn.appendChild(vid);
        const badge = document.createElement('span');
        badge.className = 'media-thumb-badge';
        badge.textContent = 'VIDEO';
        btn.appendChild(badge);
      }

      btn.addEventListener('click', () => castMediaItem(idx));
      elMediaThumbs.appendChild(btn);
    });
  }

  // ---- Mode 4: Live Whiteboard ----
  function resizeSenderBoard() {
    const rect = elBoardWrap.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (rect.width <= 0 || rect.height <= 0) return;
    elSenderBoard.width = Math.floor(rect.width * dpr);
    elSenderBoard.height = Math.floor(rect.height * dpr);
  }

  function getNormPoint(evt) {
    const rect = elSenderBoard.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (evt.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (evt.clientY - rect.top) / rect.height)),
    };
  }

  function drawLocalSegment(stroke) {
    const ctx = elSenderBoard.getContext('2d');
    if (!ctx) return;
    const w = elSenderBoard.width;
    const h = elSenderBoard.height;
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = Math.max(2, stroke.size * Math.min(w, h));
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(stroke.x0 * w, stroke.y0 * h);
    ctx.lineTo(stroke.x1 * w, stroke.y1 * h);
    ctx.stroke();
  }

  elSenderBoard.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    elSenderBoard.setPointerCapture(e.pointerId);
    drawing = true;
    lastPt = getNormPoint(e);
    activeCastType = 'board';
  });

  elSenderBoard.addEventListener('pointermove', (e) => {
    if (!drawing || !lastPt) return;
    const pt = getNormPoint(e);
    const stroke = {
      x0: lastPt.x,
      y0: lastPt.y,
      x1: pt.x,
      y1: pt.y,
      color: penColor,
      size: penSize,
    };
    drawLocalSegment(stroke);
    peer?.sendControl({ kind: 'board-stroke', stroke });
    lastPt = pt;
  });

  const endDraw = () => {
    drawing = false;
    lastPt = null;
  };
  elSenderBoard.addEventListener('pointerup', endDraw);
  elSenderBoard.addEventListener('pointercancel', endDraw);

  root.querySelector('#board-swatches').addEventListener('click', (e) => {
    const sw = e.target.closest('.swatch');
    if (!sw) return;
    penColor = sw.dataset.color;
    root.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('active', s === sw));
  });

  elBtnBoardTheme.addEventListener('click', () => {
    boardLight = !boardLight;
    elBoardWrap.classList.toggle('board-light', boardLight);
    elBtnBoardTheme.textContent = boardLight ? 'Dark Board' : 'Light Board';
    if (boardLight && penColor === '#F5F4F0') {
      penColor = '#0B0C0E';
    } else if (!boardLight && penColor === '#0B0C0E') {
      penColor = '#F5F4F0';
    }
    peer?.sendControl({ kind: 'board-theme', light: boardLight });
  });

  root.querySelector('#btn-board-clear').addEventListener('click', () => {
    const ctx = elSenderBoard.getContext('2d');
    ctx?.clearRect(0, 0, elSenderBoard.width, elSenderBoard.height);
    peer?.sendControl({ kind: 'board-clear' });
  });

  root.querySelector('#btn-cast-card').addEventListener('click', async () => {
    const text = elCardInput.value.trim();
    if (!text) {
      showToast('Enter a YouTube link or message first');
      return;
    }
    await stopActiveMedia(false);
    activeCastType = 'card';
    peer?.sendControl({ kind: 'card-show', text });
    updateStatusUI('connected');
    showToast('Casted to display');
  });

  // Event bindings
  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => setMode(btn.dataset.mode));
  });

  elBtnStartMirror.addEventListener('click', startScreenMirror);
  root.querySelector('#btn-jump-watch')?.addEventListener('click', () => setMode('watch'));
  root.querySelector('#btn-jump-media')?.addEventListener('click', () => setMode('media'));
  root.querySelector('#btn-jump-camera')?.addEventListener('click', () => setMode('camera'));

  // Watch tab handlers (in-page Chromecast/AirPlay-style casting + queue)
  root.querySelector('#btn-watch-embed')?.addEventListener('click', () => {
    launchWatchUrl(elWatchUrlInput?.value);
  });
  root.querySelector('#btn-watch-queue')?.addEventListener('click', () => {
    const parsed = parseValidWatchUrl(elWatchUrlInput?.value);
    if (!parsed) {
      showToast('Paste a valid URL to add to the queue');
      return;
    }
    watchQueue.push({
      id: `q_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      url: parsed.toString(),
      label: formatQueueLabel(parsed),
    });
    renderWatchQueue();
    if (elWatchUrlInput) elWatchUrlInput.value = '';
    showToast('Added to Up Next queue');
  });
  elWatchUrlInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      launchWatchUrl(elWatchUrlInput.value);
    }
  });

  root.querySelector('#btn-yt-play')?.addEventListener('click', () => {
    peer?.sendControl({ kind: 'media-play' });
  });
  root.querySelector('#btn-yt-pause')?.addEventListener('click', () => {
    peer?.sendControl({ kind: 'media-pause' });
  });
  root.querySelector('#btn-watch-next-yt')?.addEventListener('click', playNextInQueue);
  root.querySelector('#btn-watch-next')?.addEventListener('click', playNextInQueue);

  root.querySelector('#btn-stream-rew')?.addEventListener('click', () => {
    peer?.sendControl({ kind: 'media-seek', delta: -15 });
  });
  root.querySelector('#btn-stream-toggle')?.addEventListener('click', () => {
    peer?.sendControl({ kind: 'media-play-toggle' });
  });
  root.querySelector('#btn-stream-fwd')?.addEventListener('click', () => {
    peer?.sendControl({ kind: 'media-seek', delta: 15 });
  });

  elBtnStartCamera.addEventListener('click', startCameraCast);
  root.querySelector('#btn-flip-camera').addEventListener('click', async () => {
    facingMode = facingMode === 'environment' ? 'user' : 'environment';
    if (activeCastType === 'camera') {
      await stopActiveMedia(false);
      await startCameraCast();
    } else {
      showToast(`Lens set to ${facingMode === 'environment' ? 'Rear' : 'Front'}`);
    }
  });

  elMediaInput.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    const startIdx = mediaItems.length;
    for (const file of files) {
      const kind = file.type.startsWith('video/') ? 'video' : 'image';
      mediaItems.push({
        id: `m_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
        kind,
        name: file.name,
        url: URL.createObjectURL(file),
        file,
      });
    }
    renderMediaThumbs();
    await castMediaItem(startIdx);
    elMediaInput.value = '';
  });

  root.querySelector('#btn-photo-prev').addEventListener('click', () => {
    if (mediaItems.length === 0) return;
    const nextIdx = (activeMediaIndex - 1 + mediaItems.length) % mediaItems.length;
    castMediaItem(nextIdx);
  });

  root.querySelector('#btn-photo-next').addEventListener('click', () => {
    if (mediaItems.length === 0) return;
    const nextIdx = (activeMediaIndex + 1) % mediaItems.length;
    castMediaItem(nextIdx);
  });

  // Remote Dock
  root.querySelector('#rem-rotate').addEventListener('click', () => {
    peer?.sendControl({ kind: 'rotate' });
  });
  root.querySelector('#rem-fit').addEventListener('click', () => {
    peer?.sendControl({ kind: 'fit-toggle' });
  });
  root.querySelector('#rem-mute').addEventListener('click', () => {
    peer?.sendControl({ kind: 'mute-toggle' });
  });
  root.querySelector('#rem-stop').addEventListener('click', async () => {
    await stopActiveMedia(true);
    showToast('Stopped casting');
  });

  root.querySelector('#btn-sender-disconnect').addEventListener('click', async () => {
    await stopActiveMedia(true);
    await peer?.disconnect();
    signaling?.close();
    sessionStorage.removeItem('qrcast_active_secret');
    onExitToReceiver();
  });

  // Start signaling & WebRTC peer
  const brokers = settings.customBroker
    ? [settings.customBroker, ...DEFAULT_BROKERS]
    : DEFAULT_BROKERS;

  const peerId = generatePeerId('tx');
  signaling = new EncryptedSignaling({
    context,
    peerId,
    brokers,
    onMessage: (msg) => peer?.handleSignal(msg),
  });

  peer = new CastPeerSession({
    role: 'sender',
    signaling,
    iceServers: resolveIceServers(settings),
    onRemotePeerPaired: () => {
      updateStatusUI('connecting');
      peer?.sendControl({ kind: 'av-want-caps' });
    },
    onConnectionState: (state) => {
      if (state === 'connected') relayOnly = false;
      updateStatusUI(state);
    },
    onControlMessage: (msg) => {
      if (msg.kind === 'av-caps') {
        rxCaps = msg.caps && typeof msg.caps === 'object' ? msg.caps : null;
      } else if (msg.kind === 'av-nack') {
        avTx?.resend(msg.seqs);
      } else if (msg.kind === 'av-key') {
        avTx?.requestKey();
      } else if (msg.kind === 'av-link') {
        // Direct link just opened: move media off the relay and restate the stream
        avTx?.setMaxBitrate(codecMaxBitrate());
        avTx?.reannounce();
      }
    },
  });

  setMode(activeMode);
  peer.start();
  signaling.start();

  // Clean up only when page is actually closing (not merely backgrounded/bfcached)
  const onUnload = (evt) => {
    if (evt?.persisted) return;
    try { peer?.disconnect(); } catch { /* ignore */ }
  };
  window.addEventListener('pagehide', onUnload);

  // Re-acquire sender Wake Lock when returning to the controller tab while casting.
  // Pause the on-page mirror preview while hidden so the phone isn't decoding its own capture.
  // Tell the display when this page is hidden: iOS suspends it, so the display would otherwise show a frozen frame.
  const onVisibility = () => {
    if (activeCastType) {
      peer?.sendControl({ kind: 'sender-away', away: document.visibilityState !== 'visible' });
    }
    if (document.visibilityState === 'visible') {
      if (activeCastType === 'mirror') {
        startBackgroundKeepAlive('Screen Mirroring');
        elMirrorPreview.play().catch(() => {});
      }
    } else if (activeCastType === 'mirror') {
      elMirrorPreview.pause();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  return () => {
    window.removeEventListener('pagehide', onUnload);
    document.removeEventListener('visibilitychange', onVisibility);
    stopActiveMedia(false);
    for (const item of mediaItems) {
      URL.revokeObjectURL(item.url);
    }
    peer?.close();
    signaling?.close();
  };
}
