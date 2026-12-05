/**
 * Media test grid: each tile tries a different way to get moving video onto this screen,
 * so we can see which playback paths a given browser (TV, car, kiosk) actually supports.
 */
import { MqttWsClient } from '../src/mqtt-ws.js';
import { DEFAULT_BROKERS } from '../src/signaling.js';
import { APP_VERSION } from '../src/version.js';

const W = 480;
const H = 270;
const TIMEOUT_MS = 12000;
const grid = document.getElementById('grid');
const summary = document.getElementById('summary');
let cleanups = [];
let results = [];

document.getElementById('meta').textContent =
  `QR Cast v${APP_VERSION} · ${navigator.userAgent} · screen ${screen.width}×${screen.height} @${devicePixelRatio}x`;
document.getElementById('back').addEventListener('click', () => { location.href = '../'; });
document.getElementById('restart').addEventListener('click', () => runAll());

function onCleanup(fn) { cleanups.push(fn); }

/** Animated test pattern: hue sweep, moving bar, label and frame counter. */
function makeSource(label) {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext('2d');
  let n = 0;
  const timer = setInterval(() => {
    n++;
    g.fillStyle = `hsl(${(n * 4) % 360} 65% 38%)`;
    g.fillRect(0, 0, W, H);
    g.fillStyle = '#ffffffcc';
    g.fillRect(((n * 6) % (W + 80)) - 80, 0, 80, H);
    g.fillStyle = '#000000a0';
    g.fillRect(0, H - 64, W, 64);
    g.fillStyle = '#fff';
    g.font = 'bold 30px system-ui, sans-serif';
    g.textAlign = 'center';
    g.fillText(`${label} · ${n}`, W / 2, H - 22);
  }, 33);
  onCleanup(() => clearInterval(timer));
  return { canvas, stream: () => canvas.captureStream?.(30) };
}

function makeTile(num, title, how) {
  const el = document.createElement('section');
  el.className = 'tile';
  el.innerHTML = `<div class="num">${num}</div><div class="area"></div>
    <div class="info"><b></b><small></small><div class="status">starting…</div></div>`;
  el.querySelector('b').textContent = title;
  el.querySelector('small').textContent = how;
  grid.appendChild(el);
  const statusEl = el.querySelector('.status');
  const result = { num, title, state: 'pending' };
  results.push(result);
  let done = false;
  const finish = (state, text) => {
    if (done) return;
    done = true;
    result.state = state;
    el.classList.toggle('ok', state === 'ok');
    el.classList.toggle('fail', state === 'fail');
    statusEl.textContent = (state === 'ok' ? '✓ ' : state === 'fail' ? '✗ ' : '') + text;
    updateSummary();
  };
  const timeout = setTimeout(() => finish('fail', 'nothing after 12 s'), TIMEOUT_MS);
  onCleanup(() => clearTimeout(timeout));
  return {
    area: el.querySelector('.area'),
    set: (text) => { if (!done) statusEl.textContent = text; },
    ok: (text) => { clearTimeout(timeout); finish('ok', text); },
    fail: (text) => { clearTimeout(timeout); finish('fail', text); },
    manual: (text) => { clearTimeout(timeout); finish('manual', text); },
  };
}

function updateSummary() {
  const ok = results.filter((r) => r.state === 'ok').map((r) => r.num);
  const fail = results.filter((r) => r.state === 'fail').map((r) => r.num);
  const pending = results.filter((r) => r.state === 'pending').length;
  summary.textContent = `Working: ${ok.join(', ') || '–'}   ·   Failed: ${fail.join(', ') || '–'}${pending ? `   ·   ${pending} still running` : ''}`;
}

function newVideo() {
  const v = document.createElement('video');
  v.muted = true;
  v.loop = true;
  v.autoplay = true;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  onCleanup(() => { try { v.pause(); v.removeAttribute('src'); v.srcObject = null; v.load(); } catch { /* ignore */ } });
  return v;
}

/** Marks the tile ok once the <video> really paints frames (not just "loaded"). */
function watchVideo(video, tile, extra = () => '') {
  let frames = 0;
  if (video.requestVideoFrameCallback) {
    const tick = () => { frames++; video.requestVideoFrameCallback(tick); };
    video.requestVideoFrameCallback(tick);
  }
  let lastT = -1;
  let advancing = 0;
  const poll = setInterval(() => {
    if (video.currentTime !== lastT) advancing++;
    lastT = video.currentTime;
    const painting = video.requestVideoFrameCallback ? frames > 10 : advancing > 3;
    if (video.videoWidth > 0 && painting) {
      tile.ok(`playing ${video.videoWidth}×${video.videoHeight}${extra()}`);
      clearInterval(poll);
    } else {
      tile.set(`waiting… size ${video.videoWidth}×${video.videoHeight}, frames ${frames}`);
    }
  }, 500);
  onCleanup(() => clearInterval(poll));
  video.addEventListener('error', () => {
    const e = video.error;
    tile.fail(`error ${e?.code ?? ''} ${e?.message || ''}`.trim());
  });
  video.play().catch((err) => tile.set(`play() blocked: ${err.name} — tap "Run again"`));
}

// ---------- Tests ----------

function testCanvas(tile) {
  const src = makeSource('Canvas');
  tile.area.appendChild(src.canvas);
  let n = 0;
  const raf = () => { n++; id = requestAnimationFrame(raf); };
  let id = requestAnimationFrame(raf);
  onCleanup(() => cancelAnimationFrame(id));
  setTimeout(() => tile.ok(`drawing (${Math.round(n / 2)} fps screen refresh)`), 2000);
}

function testFile(file, mime) {
  return (tile) => {
    const v = newVideo();
    tile.area.appendChild(v);
    const can = v.canPlayType(mime) || 'no';
    if (can === 'no') tile.set(`canPlayType says no; trying anyway…`);
    v.src = `./media/${file}`;
    watchVideo(v, tile, () => ` (canPlayType: ${can})`);
  };
}

async function testMse(tile) {
  const mime = 'video/mp4; codecs="avc1.42C01E"';
  const MS = window.MediaSource || window.ManagedMediaSource;
  if (!MS) return tile.fail('MediaSource API not available');
  if (!MS.isTypeSupported(mime)) return tile.fail('MSE says H.264 not supported');
  const v = newVideo();
  v.loop = false;
  tile.area.appendChild(v);
  const ms = new MS();
  v.src = URL.createObjectURL(ms);
  ms.addEventListener('sourceopen', async () => {
    try {
      const buf = await (await fetch('./media/h264.mp4')).arrayBuffer();
      const sb = ms.addSourceBuffer(mime);
      sb.addEventListener('updateend', () => { if (ms.readyState === 'open') ms.endOfStream(); }, { once: true });
      sb.appendBuffer(buf);
    } catch (err) {
      tile.fail(`append failed: ${err.message}`);
    }
  }, { once: true });
  v.addEventListener('ended', () => { v.currentTime = 0; v.play().catch(() => {}); });
  watchVideo(v, tile);
}

/** Pair of RTCPeerConnections in this page; nothing leaves the device. */
async function loopbackPair() {
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  onCleanup(() => { a.close(); b.close(); });
  a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate).catch(() => {});
  b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate).catch(() => {});
  return { a, b };
}

async function connect(a, b) {
  await a.setLocalDescription(await a.createOffer());
  await b.setRemoteDescription(a.localDescription);
  await b.setLocalDescription(await b.createAnswer());
  await a.setRemoteDescription(b.localDescription);
}

function testWebRtc(codecName) {
  return async (tile) => {
    if (!window.RTCPeerConnection) return tile.fail('WebRTC not available');
    const caps = RTCRtpReceiver.getCapabilities?.('video')?.codecs || [];
    const wanted = caps.filter((c) => c.mimeType.toLowerCase() === `video/${codecName.toLowerCase()}`);
    if (wanted.length === 0) return tile.fail(`${codecName} not offered by this browser`);
    const src = makeSource(`WebRTC ${codecName}`);
    const stream = src.stream();
    if (!stream) return tile.fail('canvas.captureStream not available');
    const { a, b } = await loopbackPair();
    const tx = a.addTransceiver(stream.getVideoTracks()[0], { direction: 'sendonly', streams: [stream] });
    try { tx.setCodecPreferences(wanted); } catch (err) { return tile.fail(`setCodecPreferences: ${err.message}`); }
    const v = newVideo();
    tile.area.appendChild(v);
    b.ontrack = (e) => { v.srcObject = e.streams[0] || new MediaStream([e.track]); watchVideo(v, tile, () => usedCodec); };
    let usedCodec = '';
    const statsTimer = setInterval(async () => {
      const r = await b.getStats();
      r.forEach((s) => {
        if (s.type === 'inbound-rtp' && s.kind === 'video') {
          const c = r.get(s.codecId)?.mimeType?.replace('video/', '') || '?';
          const impl = s.decoderImplementation ? ` (${s.decoderImplementation})` : '';
          usedCodec = ` · ${c}${impl} · decoded ${s.framesDecoded ?? 0}`;
        }
      });
    }, 700);
    onCleanup(() => clearInterval(statsTimer));
    try { await connect(a, b); } catch (err) { tile.fail(`negotiation: ${err.message}`); }
  };
}

async function testDataChannelJpeg(tile) {
  if (!window.RTCPeerConnection) return tile.fail('WebRTC not available');
  const src = makeSource('DataChannel JPEG');
  const img = document.createElement('img');
  tile.area.appendChild(img);
  const { a, b } = await loopbackPair();
  const dc = a.createDataChannel('frames', { ordered: false, maxRetransmits: 0 });
  let got = 0;
  b.ondatachannel = (e) => { e.channel.onmessage = (m) => { img.src = m.data; got++; }; };
  dc.onopen = () => {
    const t = setInterval(() => { if (dc.readyState === 'open') dc.send(src.canvas.toDataURL('image/jpeg', 0.6)); }, 100);
    onCleanup(() => clearInterval(t));
    setTimeout(() => (got > 10 ? tile.ok(`${Math.round(got / 3)} frames/s, no video decoder needed`) : tile.fail(`only ${got} frames`)), 3000);
  };
  try { await connect(a, b); } catch (err) { tile.fail(`negotiation: ${err.message}`); }
}

function testWebCodecs(codec, label) {
  return async (tile) => {
    if (!('VideoEncoder' in window) || !('VideoDecoder' in window)) return tile.fail('WebCodecs not available');
    const encCfg = { codec, width: W, height: H, bitrate: 600_000, framerate: 30 };
    if (codec.startsWith('avc1')) encCfg.avc = { format: 'annexb' };
    const decCfg = { codec, codedWidth: W, codedHeight: H };
    const [es, ds] = await Promise.all([
      VideoEncoder.isConfigSupported(encCfg).catch(() => ({ supported: false })),
      VideoDecoder.isConfigSupported(decCfg).catch(() => ({ supported: false })),
    ]);
    if (!ds.supported) return tile.fail(`${label} decoder not supported`);
    if (!es.supported) return tile.fail(`${label} decoder OK, but no encoder to make test frames`);
    const src = makeSource(`WebCodecs ${label}`);
    const out = document.createElement('canvas');
    out.width = W;
    out.height = H;
    tile.area.appendChild(out);
    const g = out.getContext('2d');
    let decoded = 0;
    const dec = new VideoDecoder({
      output: (f) => { g.drawImage(f, 0, 0, W, H); f.close(); decoded++; },
      error: (e) => tile.fail(`decode error: ${e.message}`),
    });
    dec.configure(decCfg);
    const enc = new VideoEncoder({
      output: (chunk) => { if (dec.state === 'configured') dec.decode(chunk); },
      error: (e) => tile.fail(`encode error: ${e.message}`),
    });
    enc.configure(encCfg);
    onCleanup(() => { try { enc.close(); } catch { /* */ } try { dec.close(); } catch { /* */ } });
    let n = 0;
    const t = setInterval(() => {
      if (enc.state !== 'configured') return;
      const frame = new VideoFrame(src.canvas, { timestamp: n * 33333 });
      enc.encode(frame, { keyFrame: n % 30 === 0 });
      frame.close();
      n++;
    }, 33);
    onCleanup(() => clearInterval(t));
    setTimeout(() => (decoded > 10 ? tile.ok(`decoded ${Math.round(decoded / 3)} fps to canvas`) : tile.fail(`decoded only ${decoded} frames`)), 3000);
  };
}

/** JPEG frames through the same public internet relays QR Cast uses for pairing. */
function testRelayJpeg(tile) {
  const src = makeSource('Internet relay');
  const img = document.createElement('img');
  tile.area.appendChild(img);
  const topic = `qrcast-test/${crypto.getRandomValues(new Uint32Array(2)).join('')}`;
  const small = document.createElement('canvas');
  small.width = 320;
  small.height = 180;
  let got = 0;
  let latency = 0;
  let winner = null;
  const clients = DEFAULT_BROKERS.map((url) => {
    const host = new URL(url).hostname;
    const c = new MqttWsClient(url, {
      onOpen: () => {
        if (winner) return;
        winner = { c, host };
        tile.set(`connected to ${host}, sending frames…`);
        const t = setInterval(() => {
          small.getContext('2d').drawImage(src.canvas, 0, 0, 320, 180);
          c.publish(topic, `${Date.now()}|${small.toDataURL('image/jpeg', 0.5)}`);
        }, 200);
        onCleanup(() => clearInterval(t));
        setTimeout(() => (got > 4
          ? tile.ok(`${(got / 4).toFixed(1)} frames/s via ${host}, ~${latency} ms delay`)
          : tile.fail(`relay connected but only ${got} frames came back`)), 4500);
      },
      onMessage: (_t, payload) => {
        const i = payload.indexOf('|');
        latency = Date.now() - Number(payload.slice(0, i));
        img.src = payload.slice(i + 1);
        got++;
      },
    });
    c.subscribe(topic);
    c.connect();
    return c;
  });
  onCleanup(() => clients.forEach((c) => c.close()));
}

function testYouTube(tile) {
  const f = document.createElement('iframe');
  f.src = 'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ?autoplay=1&mute=1&playsinline=1&controls=1';
  f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  f.referrerPolicy = 'strict-origin-when-cross-origin';
  tile.area.appendChild(f);
  onCleanup(() => { f.src = 'about:blank'; });
  setTimeout(() => tile.manual('can’t auto-check — is it playing?'), 1500);
}

async function testStun(tile) {
  if (!window.RTCPeerConnection) return tile.fail('WebRTC not available');
  const box = document.createElement('div');
  box.className = 'big';
  tile.area.appendChild(box);
  const pc = new RTCPeerConnection({ iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }] });
  onCleanup(() => pc.close());
  const types = { host: 0, srflx: 0, relay: 0 };
  pc.onicecandidate = (e) => {
    const m = e.candidate?.candidate?.match(/ typ (\w+)/);
    if (m && m[1] in types) types[m[1]]++;
    box.textContent = `Local addresses: ${types.host} · Public (via STUN): ${types.srflx}`;
  };
  pc.createDataChannel('probe');
  await pc.setLocalDescription(await pc.createOffer());
  setTimeout(() => {
    if (types.srflx > 0) tile.ok('UDP to the internet works; direct links can work on friendly networks');
    else tile.fail('no STUN reply: UDP is blocked here, so direct phone links need a TURN relay');
  }, 6000);
}

const TESTS = [
  ['Canvas animation', 'JavaScript drawing, no video decoding (baseline)', testCanvas],
  ['MP4 file · H.264', '<video> playing a small H.264 file', testFile('h264.mp4', 'video/mp4; codecs="avc1.42C01E"')],
  ['WebM file · VP8', '<video> playing a small VP8 file', testFile('vp8.webm', 'video/webm; codecs="vp8"')],
  ['WebM file · VP9', '<video> playing a small VP9 file', testFile('vp9.webm', 'video/webm; codecs="vp9"')],
  ['MP4 file · HEVC (H.265)', '<video> playing a small HEVC file', testFile('hevc.mp4', 'video/mp4; codecs="hvc1.1.6.L93.B0"')],
  ['MP4 file · AV1', '<video> playing a small AV1 file', testFile('av1.mp4', 'video/mp4; codecs="av01.0.04M.08"')],
  ['Streamed H.264 (MSE)', 'H.264 fed in chunks through Media Source Extensions', testMse],
  ['WebRTC · H.264', 'Live stream on this device, H.264 (what the iPhone app sends)', testWebRtc('H264')],
  ['WebRTC · VP8', 'Live stream on this device, VP8', testWebRtc('VP8')],
  ['WebRTC · VP9', 'Live stream on this device, VP9', testWebRtc('VP9')],
  ['WebRTC · AV1', 'Live stream on this device, AV1', testWebRtc('AV1')],
  ['WebRTC data channel · JPEG', 'Frames sent as pictures over WebRTC, no video decoder', testDataChannelJpeg],
  ['WebCodecs · H.264', 'Page decodes H.264 itself and draws to a canvas', testWebCodecs('avc1.42E01E', 'H.264')],
  ['WebCodecs · VP8', 'Page decodes VP8 itself and draws to a canvas', testWebCodecs('vp8', 'VP8')],
  ['Internet relay · JPEG', 'Pictures through the public pairing relays (works when direct links fail)', testRelayJpeg],
  ['YouTube embed', 'youtube-nocookie.com player', testYouTube],
  ['Direct-link check (STUN)', 'Can this network reach the internet over UDP?', testStun],
];

function runAll() {
  cleanups.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
  cleanups = [];
  results = [];
  grid.innerHTML = '';
  summary.textContent = 'Running…';
  TESTS.forEach(([title, how, fn], i) => {
    const tile = makeTile(i + 1, title, how);
    Promise.resolve()
      .then(() => fn(tile))
      .catch((err) => tile.fail(`${err?.name || 'Error'}: ${err?.message || err}`));
  });
}

runAll();
