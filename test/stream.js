/**
 * Streaming lab: a phone-screen-like source is encoded live with WebCodecs (H.264 and VP8),
 * pushed through a simulated connection (bandwidth, delay, loss, queueing), decoded and
 * drawn on canvases. This mirrors the planned car path: phone encodes, display decodes to canvas.
 */
import { APP_VERSION } from '../src/version.js';

const FPS = 30;
const GOP = FPS * 4; // periodic keyframe every 4 s; loss also triggers one on demand
const THUMB_W = 320;
const THUMB_H = 180;
const WINDOW_MS = 3000;
const $ = (id) => document.getElementById(id);

document.getElementById('meta').textContent = `QR Cast v${APP_VERSION} · ${navigator.userAgent}`;

const opts = { mbps: 2, delay: 80, loss: 0, res: 540, adapt: true };

// ---------- controls ----------
function segmented(groupId, key, values, label) {
  const g = $(groupId);
  const buttons = values.map((v) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label(v);
    b.addEventListener('click', () => { set(v); onChange(key); });
    g.appendChild(b);
    return [v, b];
  });
  const set = (v) => {
    opts[key] = v;
    buttons.forEach(([bv, b]) => b.classList.toggle('on', bv === v));
  };
  set(opts[key]);
  return set;
}
const setSpeed = segmented('g-speed', 'mbps', [0.3, 0.6, 1, 2, 4, 8, Infinity], (v) => (v === Infinity ? 'Unlimited' : `${v} Mbps`));
segmented('g-delay', 'delay', [20, 80, 200], (v) => `${v} ms`);
segmented('g-loss', 'loss', [0, 1, 3], (v) => `${v}%`);
segmented('g-res', 'res', [360, 540, 720], (v) => `${v}p`);
$('adapt').addEventListener('click', () => {
  opts.adapt = !opts.adapt;
  $('adapt').classList.toggle('on', opts.adapt);
  $('adapt').textContent = `Adapt bitrate: ${opts.adapt ? 'on' : 'off (fixed 3 Mbps)'}`;
  onChange('adapt');
});

function onChange(key) {
  if (!session) return;
  if (key === 'res') { restart(); return; }
  session.lanes.forEach((l) => l.retarget());
}

// ---------- phone-screen-like source ----------
const WORDS = 'mirror stream canvas decode frame relay network screen phone display latency bitrate quality smooth sharp text scroll motion'.split(' ');
const lines = Array.from({ length: 60 }, (_, i) => {
  let s = '';
  for (let k = 0; k < 6 + (i % 5); k++) s += WORDS[(i * 7 + k * 3) % WORDS.length] + ' ';
  return s.trim();
});

function drawSource(g, w, h, n) {
  const t = n / FPS;
  g.fillStyle = '#0f1115';
  g.fillRect(0, 0, w, h);
  const s = h / 540;
  // Left half: scrolling feed of text cards (tests sharpness)
  const colW = w * 0.48;
  const scroll = (t * 70 * s) % (lines.length * 46 * s);
  g.save();
  g.beginPath();
  g.rect(0, 50 * s, colW, h - 50 * s);
  g.clip();
  for (let i = 0; i < lines.length + 14; i++) {
    const y = 60 * s + i * 46 * s - scroll;
    if (y < 20 * s || y > h) continue;
    g.fillStyle = i % 2 ? '#1b1e25' : '#20242c';
    g.fillRect(14 * s, y, colW - 28 * s, 38 * s);
    g.fillStyle = `hsl(${(i * 37) % 360} 70% 60%)`;
    g.fillRect(22 * s, y + 9 * s, 20 * s, 20 * s);
    g.fillStyle = '#e4e4e7';
    g.font = `${15 * s}px system-ui, sans-serif`;
    g.fillText(lines[i % lines.length], 52 * s, y + 24 * s);
  }
  g.restore();
  // Right half: motion (gradients, moving shapes, rotating bar) like video playback or a game
  const x0 = w * 0.5;
  const mw = w - x0 - 14 * s;
  const grad = g.createLinearGradient(x0, 0, w, h);
  grad.addColorStop(0, `hsl(${(t * 40) % 360} 70% 35%)`);
  grad.addColorStop(1, `hsl(${(t * 40 + 140) % 360} 70% 30%)`);
  g.fillStyle = grad;
  g.fillRect(x0, 60 * s, mw, h - 74 * s);
  for (let k = 0; k < 7; k++) {
    const cx = x0 + mw / 2 + Math.cos(t * (0.9 + k * 0.23) + k) * mw * 0.38;
    const cy = 60 * s + (h - 74 * s) / 2 + Math.sin(t * (1.3 + k * 0.17) + k * 2) * (h - 74 * s) * 0.36;
    g.fillStyle = `hsl(${(k * 52 + t * 90) % 360} 85% 60% / 0.85)`;
    g.beginPath();
    g.arc(cx, cy, (18 + k * 5) * s, 0, Math.PI * 2);
    g.fill();
  }
  g.save();
  g.translate(x0 + mw / 2, 60 * s + (h - 74 * s) / 2);
  g.rotate(t * 1.7);
  g.fillStyle = '#ffffffd0';
  g.fillRect(-mw * 0.35, -5 * s, mw * 0.7, 10 * s);
  g.restore();
  // Top bar: clock with milliseconds (compare panels to see delay)
  g.fillStyle = '#000';
  g.fillRect(0, 0, w, 50 * s);
  g.fillStyle = '#fff';
  g.font = `bold ${26 * s}px ui-monospace, Menlo, monospace`;
  const ms = Math.floor(performance.now()) % 100000;
  g.fillText(`${(ms / 1000).toFixed(3)} s   frame ${n}`, 16 * s, 35 * s);
}

// ---------- simulated connection ----------
class Link {
  constructor(onDeliver, onLost) {
    this.onDeliver = onDeliver;
    this.onLost = onLost;
    this.freeAt = 0;
    this.lastArrive = 0;
    this.fifo = [];
    this.timer = 0;
  }
  queueDelay() { return Math.max(0, this.freeAt - performance.now()); }
  send(pkt) {
    const now = performance.now();
    const bits = pkt.data.byteLength * 8 + 40 * 8 * Math.ceil(pkt.data.byteLength / 1200); // + packet headers
    if (this.queueDelay() > 800) { this.onLost(pkt, 'queue'); return; } // buffer overflow: router drops
    const start = Math.max(now, this.freeAt);
    this.freeAt = start + (opts.mbps === Infinity ? 0 : bits / (opts.mbps * 1000));
    const packets = Math.ceil(pkt.data.byteLength / 1200);
    const p = opts.loss / 100;
    // Each lost packet is resent once after a round trip (like WebRTC NACK). The frame arrives late;
    // it's only lost if a resent packet is lost again.
    let missing = 0;
    for (let k = 0; k < packets; k++) if (Math.random() < p) missing++;
    let lost = false;
    for (let k = 0; k < missing; k++) if (Math.random() < p) lost = true;
    let arrive = this.freeAt + opts.delay / 2 + Math.random() * opts.delay * 0.1 + (missing ? opts.delay : 0);
    arrive = Math.max(arrive, this.lastArrive);
    this.lastArrive = arrive;
    // One FIFO drained by a single timer: separate timers with equal due times can fire out of order.
    this.fifo.push({ pkt, lost, arrive });
    if (this.fifo.length === 1) this.arm();
  }
  arm() {
    if (!this.fifo.length) return;
    this.timer = setTimeout(() => this.drain(), Math.max(0, this.fifo[0].arrive - performance.now()));
  }
  drain() {
    const now = performance.now();
    while (this.fifo.length && this.fifo[0].arrive <= now + 1) {
      const { pkt, lost } = this.fifo.shift();
      lost ? this.onLost(pkt, 'loss') : this.onDeliver(pkt);
    }
    this.arm();
  }
  close() { clearTimeout(this.timer); this.fifo = []; }
}

// ---------- one codec lane: encoder -> link -> decoder -> canvas ----------
class Lane {
  constructor(name, codec, canvas, statsEl, session) {
    Object.assign(this, { name, codec, canvas, statsEl, session });
    this.g = canvas.getContext('2d');
    this.forceKey = true;
    this.waitKey = true; // nothing decodes until the first keyframe
    this.encN = 0;
    this.lastKick = 0;
    this.reset();
    this.link = new Link((p) => this.receive(p), (p, why) => this.lost(why));
  }

  reset() {
    // Event logs with timestamps; summary() looks at the last WINDOW_MS so numbers follow changes quickly.
    this.st = { t0: performance.now(), shows: [], sends: [], lat: [], q: [], freezes: 0, lost: 0, qdrop: 0, encSkip: 0, lastShow: 0 };
  }

  targetBps() {
    if (!opts.adapt) return 3_000_000;
    if (opts.mbps === Infinity) return 8_000_000;
    return Math.max(150_000, opts.mbps * 1_000_000 * 0.8);
  }

  async init() {
    const { w, h } = this.session;
    let cfg = this.encCfg();
    // Constant bitrate keeps the encoder near the target (variable mode overshoots badly on motion).
    this.cbr = (await VideoEncoder.isConfigSupported({ ...cfg, bitrateMode: 'constant' }).catch(() => ({}))).supported === true;
    cfg = this.encCfg();
    const [es, ds] = await Promise.all([
      VideoEncoder.isConfigSupported(cfg).catch(() => ({ supported: false })),
      VideoDecoder.isConfigSupported({ codec: this.codec, codedWidth: w, codedHeight: h }).catch(() => ({ supported: false })),
    ]);
    if (!es.supported || !ds.supported) {
      this.statsEl.textContent = `✗ ${this.name} ${es.supported ? 'decoder' : 'encoder'} not supported here`;
      return false;
    }
    this.dec = new VideoDecoder({ output: (f) => this.show(f), error: (e) => { this.statsEl.textContent = `decode error: ${e.message}`; } });
    this.dec.configure({ codec: this.codec, codedWidth: w, codedHeight: h, optimizeForLatency: true });
    this.enc = new VideoEncoder({ output: (c) => this.sendChunk(c), error: (e) => { this.statsEl.textContent = `encode error: ${e.message}`; } });
    this.enc.configure(cfg);
    this.bps = cfg.bitrate;
    return true;
  }

  encCfg() {
    const { w, h } = this.session;
    const cfg = { codec: this.codec, width: w, height: h, bitrate: this.targetBps(), framerate: FPS, latencyMode: 'realtime' };
    if (this.codec.startsWith('avc1')) cfg.avc = { format: 'annexb' };
    if (this.cbr) cfg.bitrateMode = 'constant';
    return cfg;
  }

  retarget() {
    if (!this.enc || this.enc.state !== 'configured') return;
    const b = this.targetBps();
    if (b === this.bps) return;
    this.bps = b;
    try { this.enc.configure(this.encCfg()); this.forceKey = true; } catch { /* keep old */ }
  }

  encode(frame) {
    if (!this.enc || this.enc.state !== 'configured') return;
    if (this.enc.encodeQueueSize > 2) { this.st.encSkip++; return; } // CPU can't keep up
    // Congestion control: like a real sender, skip frames while the connection is backed up.
    if (opts.adapt && this.link.queueDelay() > 120) { this.st.paced = (this.st.paced || 0) + 1; return; }
    const key = this.forceKey || this.encN % GOP === 0;
    this.forceKey = false;
    this.enc.encode(frame, { keyFrame: key });
    this.encN++;
  }

  sendChunk(chunk) {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.st.sends.push([performance.now(), data.byteLength]);
    this.link.send({ data, type: chunk.type, ts: chunk.timestamp });
  }

  receive(p) {
    if (!this.dec || this.dec.state !== 'configured') return;
    if (this.waitKey && p.type !== 'key') return; // can't decode until the next keyframe
    this.waitKey = false;
    try { this.dec.decode(new EncodedVideoChunk({ type: p.type, timestamp: p.ts, data: p.data })); } catch { this.waitKey = true; }
  }

  lost(why) {
    if (why === 'queue') this.st.qdrop++; else this.st.lost++;
    if (!this.waitKey) {
      this.waitKey = true;
      setTimeout(() => { this.forceKey = true; }, opts.delay); // receiver asks for a keyframe (one round trip)
    }
  }

  show(frame) {
    const now = performance.now();
    this.g.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
    const cap = this.session.captured.get(frame.timestamp);
    if (cap) {
      this.st.lat.push([now, now - cap.at]);
      if (cap.thumb) this.st.q.push([now, psnr(frame, cap.thumb)]);
    }
    if (this.st.lastShow && now - this.st.lastShow > 250) this.st.freezes++;
    this.st.lastShow = now;
    this.st.shows.push(now);
    frame.close();
  }

  summary() {
    const now = performance.now();
    const from = Math.max(this.st.t0, now - WINDOW_MS);
    const secs = Math.max(0.5, (now - from) / 1000);
    const st = this.st;
    for (const k of ['shows', 'sends', 'lat', 'q']) {
      const arr = st[k];
      while (arr.length && (Array.isArray(arr[0]) ? arr[0][0] : arr[0]) < from) arr.shift();
    }
    const avg = (a) => (a.length ? a.reduce((x, y) => x + y[1], 0) / a.length : NaN);
    return {
      fps: st.shows.length / secs,
      kbps: (st.sends.reduce((n, x) => n + x[1], 0) * 8) / secs / 1000,
      lat: avg(st.lat),
      q: avg(st.q),
      freezes: this.st.freezes,
      lost: this.st.lost,
      qdrop: this.st.qdrop,
      encSkip: this.st.encSkip,
    };
  }

  /** Recovers a stalled lane: rebuild a dead decoder and ask for a fresh keyframe. */
  watchdog() {
    const now = performance.now();
    const stalled = now - (this.st.lastShow || this.st.t0) > 2000 && now - this.lastKick > 2000;
    if (!stalled || !this.dec) return;
    this.lastKick = now;
    this.kicks = (this.kicks || 0) + 1;
    if (this.dec.state === 'closed') {
      const { w, h } = this.session;
      this.dec = new VideoDecoder({ output: (f) => this.show(f), error: (e) => { this.statsEl.textContent = `decode error: ${e.message}`; } });
      this.dec.configure({ codec: this.codec, codedWidth: w, codedHeight: h, optimizeForLatency: true });
    }
    this.waitKey = true;
    this.forceKey = true;
  }

  close() {
    this.link.close();
    try { this.enc?.close(); } catch { /* */ }
    try { this.dec?.close(); } catch { /* */ }
  }
}

// Quality: PSNR between the original and the decoded frame on small thumbnails.
const qCanvas = document.createElement('canvas');
qCanvas.width = THUMB_W;
qCanvas.height = THUMB_H;
const qg = qCanvas.getContext('2d', { willReadFrequently: true });
function thumb(source) {
  qg.drawImage(source, 0, 0, THUMB_W, THUMB_H);
  return qg.getImageData(0, 0, THUMB_W, THUMB_H).data.slice();
}
function psnr(frame, ref) {
  // Decoders differ in YUV range/matrix (limited vs full, BT.601 vs 709), which shifts colors the
  // same way across the whole frame. That isn't compression damage, so fit the best global color
  // transform dec ≈ M·[R G B 1] (least squares) and measure only what's left over.
  const d = thumb(frame);
  const A = new Float64Array(16); // XᵀX for X = [R G B 1]
  const B = new Float64Array(12); // Xᵀy for each output channel
  for (let i = 0; i < d.length; i += 4) {
    const x = [ref[i], ref[i + 1], ref[i + 2], 1];
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) A[r * 4 + c] += x[r] * x[c];
      for (let ch = 0; ch < 3; ch++) B[ch * 4 + r] += x[r] * d[i + ch];
    }
  }
  const W = [0, 1, 2].map((ch) => solve4(A, B.subarray(ch * 4, ch * 4 + 4)));
  let se = 0;
  for (let i = 0; i < d.length; i += 4) {
    for (let ch = 0; ch < 3; ch++) {
      const w = W[ch];
      const e = d[i + ch] - (w[0] * ref[i] + w[1] * ref[i + 1] + w[2] * ref[i + 2] + w[3]);
      se += e * e;
    }
  }
  const mse = se / ((d.length / 4) * 3);
  return mse < 1e-6 ? 60 : Math.min(60, 10 * Math.log10((255 * 255) / mse));
}

/** Solves the 4×4 system A·w = b (Gaussian elimination with partial pivoting). */
function solve4(Ain, bin) {
  const m = Array.from({ length: 4 }, (_, r) => [Ain[r * 4], Ain[r * 4 + 1], Ain[r * 4 + 2], Ain[r * 4 + 3], bin[r]]);
  for (let c = 0; c < 4; c++) {
    let p = c;
    for (let r = c + 1; r < 4; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    [m[c], m[p]] = [m[p], m[c]];
    if (Math.abs(m[c][c]) < 1e-9) return c === 3 ? [m[0][4] / (m[0][0] || 1), 0, 0, 0] : [1, 0, 0, 0];
    for (let r = 0; r < 4; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      for (let k = c; k < 5; k++) m[r][k] -= f * m[c][k];
    }
  }
  return m.map((row, r) => row[4] / row[r]);
}

// ---------- session ----------
let session = null;

async function startSession() {
  if (!('VideoEncoder' in window)) {
    $('s-src').textContent = '✗ WebCodecs not available in this browser';
    return false;
  }
  const h = opts.res;
  const w = Math.round((h * 16) / 9 / 2) * 2;
  const src = $('v-src');
  for (const c of [src, $('v-h264'), $('v-vp8')]) { c.width = w; c.height = h; }
  const sg = src.getContext('2d');
  const s = { w, h, captured: new Map(), lanes: [], n: 0, timer: 0, statsTimer: 0 };
  session = s;
  s.lanes = [
    new Lane('H.264', 'avc1.42E01F', $('v-h264'), $('s-h264'), s),
    new Lane('VP8', 'vp8', $('v-vp8'), $('s-vp8'), s),
  ];
  const ok = await Promise.all(s.lanes.map((l) => l.init()));
  s.lanes = s.lanes.filter((_, i) => ok[i]);
  if (session !== s) return false;

  let next = performance.now();
  let drawCost = 0;
  const tick = () => {
    if (session !== s) return;
    const t = performance.now();
    drawSource(sg, w, h, s.n);
    const ts = Math.round((s.n * 1e6) / FPS);
    const frame = new VideoFrame(src, { timestamp: ts });
    // Reference thumbnail from the same VideoFrame path the decoded frames take (same scaler).
    s.captured.set(ts, { at: t, thumb: s.n % 3 === 0 ? thumb(frame) : null });
    s.captured.delete(Math.round(((s.n - 90) * 1e6) / FPS));
    s.lanes.forEach((l) => l.encode(frame));
    frame.close();
    s.n++;
    drawCost = drawCost * 0.9 + (performance.now() - t) * 0.1;
    next += 1000 / FPS;
    s.timer = setTimeout(tick, Math.max(0, next - performance.now()));
  };
  tick();

  s.statsTimer = setInterval(() => {
    const secs = (performance.now() - s.lanes[0]?.st.t0) / 1000 || 1;
    $('s-src').textContent = `${w}×${h} · ${FPS} fps target\nconnection: ${opts.mbps === Infinity ? 'unlimited' : `${opts.mbps} Mbps`} · ${opts.delay} ms · ${opts.loss}% loss\nsource draw ${drawCost.toFixed(1)} ms/frame`;
    for (const l of s.lanes) {
      l.watchdog();
      const r = l.summary();
      const warn = r.encSkip > secs * 3 ? `\n⚠ this screen's CPU is skipping frames while encoding (${r.encSkip}); real phones encode in hardware` : '';
      l.statsEl.textContent =
        `${r.fps.toFixed(0)} fps shown · ${fmtKbps(r.kbps)} sent\n` +
        `delay ${isNaN(r.lat) ? '–' : `${Math.round(r.lat)} ms`} · quality ${isNaN(r.q) ? '–' : `${r.q.toFixed(1)} dB`}\n` +
        `freezes ${r.freezes} · lost ${r.lost} · queue drops ${r.qdrop}${l.kicks ? ` · recovered ${l.kicks}×` : ''}${warn}`;
    }
  }, 500);
  $('start').textContent = '■ Stop';
  $('start').className = 'stop';
  return true;
}

function stopSession() {
  if (!session) return;
  clearTimeout(session.timer);
  clearInterval(session.statsTimer);
  session.lanes.forEach((l) => l.close());
  session = null;
  $('start').textContent = '▶ Start';
  $('start').className = 'primary';
}

async function restart() {
  stopSession();
  await startSession();
}

const fmtKbps = (k) => (k >= 1000 ? `${(k / 1000).toFixed(1)} Mbps` : `${Math.round(k)} kbps`);

$('start').addEventListener('click', () => (session ? stopSession() : startSession()));

// ---------- sweep ----------
const SWEEP = [0.3, 0.6, 1, 2, 4, 8];
let sweeping = false;

function cls(kind, v) {
  if (isNaN(v)) return 'bad';
  if (kind === 'fps') return v >= 25 ? 'good' : v >= 15 ? 'mid' : 'bad';
  if (kind === 'lat') return v <= 150 ? 'good' : v <= 400 ? 'mid' : 'bad';
  return v >= 32 ? 'good' : v >= 28 ? 'mid' : 'bad';
}

$('sweep').addEventListener('click', async () => {
  if (sweeping) { sweeping = false; return; }
  sweeping = true;
  $('sweep').textContent = 'Stop sweep';
  const body = document.querySelector('#results tbody');
  body.innerHTML = '';
  if (!session && !(await startSession())) { sweeping = false; return; }
  for (const mbps of SWEEP) {
    if (!sweeping || !session) break;
    setSpeed(mbps);
    onChange('mbps');
    await wait(2500); // settle: new bitrate, queues drain
    session?.lanes.forEach((l) => l.reset());
    await wait(4500);
    if (!session) break;
    const row = document.createElement('tr');
    const cells = [`${mbps} Mbps · ${opts.delay} ms · ${opts.loss}%`];
    const byName = Object.fromEntries(session.lanes.map((l) => [l.name, l.summary()]));
    for (const name of ['H.264', 'VP8']) {
      const r = byName[name];
      if (!r) { cells.push(['–', 'bad'], ['–', 'bad'], ['–', 'bad']); continue; }
      cells.push(
        [`${r.fps.toFixed(0)}${r.freezes ? ` (${r.freezes}❄)` : ''}`, cls('fps', r.fps)],
        [isNaN(r.lat) ? '–' : Math.round(r.lat), cls('lat', r.lat)],
        [isNaN(r.q) ? '–' : r.q.toFixed(1), cls('q', r.q)],
      );
    }
    row.innerHTML = cells.map((c, i) => (i === 0 ? `<td>${c}</td>` : `<td class="${c[1]}">${c[0]}</td>`)).join('');
    body.appendChild(row);
  }
  sweeping = false;
  $('sweep').textContent = 'Run sweep (≈45 s)';
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- real download speed of this screen ----------
$('speedtest').addEventListener('click', async () => {
  const out = $('speed-result');
  out.textContent = 'measuring…';
  const files = ['media/clip.h264', 'media/clip.ivf'];
  let bytes = 0;
  let pings = [];
  const t0 = performance.now();
  try {
    let i = 0;
    while (performance.now() - t0 < 5000) {
      const s = performance.now();
      const r = await fetch(`${files[i++ % files.length]}?r=${Math.random()}`, { cache: 'no-store' });
      pings.push(performance.now() - s);
      bytes += (await r.arrayBuffer()).byteLength;
      out.textContent = `${((bytes * 8) / (performance.now() - t0) / 1000).toFixed(1)} Mbps…`;
    }
    const mbps = (bytes * 8) / (performance.now() - t0) / 1000;
    pings.sort((a, b) => a - b);
    out.textContent = `${mbps.toFixed(1)} Mbps down`;
    out.insertAdjacentHTML('beforeend', `<br><small>${Math.round(bytes / 1024)} KB in 5 s · fastest request ${Math.round(pings[0])} ms</small>`);
  } catch (err) {
    out.textContent = `failed: ${err.message}`;
  }
});
