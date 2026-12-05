/**
 * Streaming lab: Big Buck Bunny is encoded live with WebCodecs as VP8 video + Opus audio (what
 * QR Cast sends from the phone), pushed through a simulated connection (bandwidth, delay, loss,
 * queueing) that both share, then decoded onto a canvas and played through Web Audio.
 */
const V = new URL(import.meta.url).search; // ?v=<version>, passed on to everything loaded below
const { APP_VERSION } = await import(`../src/version.js${V}`);
document.querySelector('h1').textContent += ` · v${APP_VERSION}`;
const { ClipSource, CLIP_FPS, CLIP_CREDIT } = await import(`./clip.js${V}`);

const FPS = CLIP_FPS;
const GOP = FPS * 4; // periodic keyframe every 4 s; loss also triggers one on demand
const THUMB_W = 320;
const THUMB_H = 180;
const WINDOW_MS = 3000;
const $ = (id) => document.getElementById(id);

document.getElementById('meta').textContent = `QR Cast v${APP_VERSION} · ${CLIP_CREDIT} · ${navigator.userAgent}`;

const opts = { mbps: 2, delay: 80, loss: 0, res: 360, adapt: true };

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

let soundOn = true;
$('sound').addEventListener('click', () => {
  soundOn = !soundOn;
  $('sound').classList.toggle('on', soundOn);
  $('sound').textContent = `Sound: ${soundOn ? 'on' : 'off'}`;
  if (session) session.gain.gain.value = soundOn ? 1 : 0;
});

function onChange(key) {
  if (!session) return;
  if (key === 'res') { restart(); return; }
  session.lanes.forEach((l) => l.retarget());
}

// ---------- phone-screen-like source ----------
const WORDS = 'mirror stream canvas decode frame relay network screen phone display latency bitrate quality smooth sharp text scroll motion'.split(' ');
let clip = null; // ClipSource, loaded once and reused across sessions

function drawSource(g, w, h, n) {
  const f = clip.next();
  if (f) g.drawImage(f, 0, 0, w, h);
  // Clock with milliseconds (compare panels to see delay)
  const s = h / 540;
  g.fillStyle = '#000000b0';
  g.fillRect(0, 0, 330 * s, 44 * s);
  g.fillStyle = '#fff';
  g.font = `bold ${24 * s}px ui-monospace, Menlo, monospace`;
  const ms = Math.floor(performance.now()) % 100000;
  g.fillText(`${(ms / 1000).toFixed(3)} s  #${n}`, 12 * s, 31 * s);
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
    this.link = session.link;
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
    this.link.send({ lane: this, data, type: chunk.type, ts: chunk.timestamp });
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
    try { this.enc?.close(); } catch { /* */ }
    try { this.dec?.close(); } catch { /* */ }
  }
}

// ---------- Opus audio lane: soundtrack -> encoder -> same link -> decoder -> Web Audio ----------
const SR = 48000;
class AudioLane {
  constructor(session) {
    this.session = session;
    this.name = 'Opus';
    this.link = session.link;
    this.next = 0;
    this.reset();
  }

  reset() {
    this.st = { t0: performance.now(), sent: [], lost: 0, dropouts: 0 };
  }

  async init() {
    if (typeof AudioEncoder === 'undefined' || typeof AudioDecoder === 'undefined') return false;
    const cfg = { codec: 'opus', sampleRate: SR, numberOfChannels: 1, bitrate: 64000 };
    if (!(await AudioEncoder.isConfigSupported(cfg).catch(() => null))?.supported) return false;
    this.enc = new AudioEncoder({
      output: (c) => {
        const data = new Uint8Array(c.byteLength);
        c.copyTo(data);
        this.st.sent.push([performance.now(), data.byteLength]);
        this.link.send({ lane: this, data, type: 'key', ts: c.timestamp });
      },
      error: () => {},
    });
    this.enc.configure(cfg);
    this.dec = new AudioDecoder({ output: (ad) => this.play(ad), error: () => {} });
    this.dec.configure({ codec: 'opus', sampleRate: SR, numberOfChannels: 1 });
    return true;
  }

  /** Encode the slice of soundtrack that goes with video frame n (the clip loops). */
  encode(n) {
    const pcm = this.session.pcm;
    if (!pcm || this.enc?.state !== 'configured') return;
    const per = Math.round(SR / FPS);
    const slice = new Float32Array(per);
    for (let i = 0, k = (n * per) % pcm.length; i < per; i++, k = (k + 1) % pcm.length) slice[i] = pcm[k];
    const ad = new AudioData({ format: 'f32', sampleRate: SR, numberOfFrames: per, numberOfChannels: 1, timestamp: Math.round((n * 1e6) / FPS), data: slice });
    this.enc.encode(ad);
    ad.close();
  }

  receive(p) {
    if (this.dec?.state !== 'configured') return;
    try { this.dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: p.ts, data: p.data })); } catch { /* skip */ }
  }

  lost() {
    this.st.lost++;
  }

  play(ad) {
    const ac = this.session.ac;
    if (!ac || ac.state !== 'running') { ad.close(); return; }
    const buf = ac.createBuffer(1, ad.numberOfFrames, ad.sampleRate);
    const tmp = new Float32Array(ad.numberOfFrames);
    ad.copyTo(tmp, { planeIndex: 0, format: 'f32-planar' });
    buf.copyToChannel(tmp, 0);
    ad.close();
    // Small jitter buffer; if playback ran dry (late or lost packets) that's an audible dropout.
    let at = this.next;
    if (at < ac.currentTime + 0.02) {
      if (this.next) this.st.dropouts++;
      at = ac.currentTime + 0.12;
    } else if (at > ac.currentTime + 1) {
      at = ac.currentTime + 0.12; // fell far behind after a stall: catch up
    }
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(this.session.gain);
    src.start(at);
    this.next = at + buf.duration;
  }

  summary() {
    const now = performance.now();
    const from = Math.max(this.st.t0, now - WINDOW_MS);
    while (this.st.sent.length && this.st.sent[0][0] < from) this.st.sent.shift();
    const secs = Math.max(0.5, (now - from) / 1000);
    return { kbps: (this.st.sent.reduce((n, x) => n + x[1], 0) * 8) / secs / 1000, lost: this.st.lost, dropouts: this.st.dropouts };
  }

  close() {
    try { this.enc?.close(); } catch { /* */ }
    try { this.dec?.close(); } catch { /* */ }
  }
}

let soundtrack = null; // Float32Array, 48 kHz mono
async function loadSoundtrack() {
  const buf = await (await fetch(`./media/clip.ogg${V}`)).arrayBuffer();
  const off = new OfflineAudioContext(1, SR * 11, SR); // decode straight to 48 kHz mono
  const audio = await off.decodeAudioData(buf);
  return audio.getChannelData(0).slice();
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
  if (!clip) {
    $('s-src').textContent = 'loading Big Buck Bunny…';
    try { clip = await ClipSource.load(); } catch (e) { $('s-src').textContent = `✗ clip failed: ${e.message}`; return false; }
  }
  const h = opts.res;
  const w = Math.round((h * 16) / 9 / 2) * 2;
  const src = $('v-src');
  for (const c of [src, $('v-vp8')]) { c.width = w; c.height = h; }
  const sg = src.getContext('2d');
  const s = { w, h, captured: new Map(), lanes: [], n: 0, timer: 0, statsTimer: 0 };
  session = s;
  // Started from a tap, so audio may play. Video and audio share one simulated connection.
  s.ac = new (window.AudioContext || window.webkitAudioContext)();
  s.gain = s.ac.createGain();
  s.gain.gain.value = soundOn ? 1 : 0;
  s.gain.connect(s.ac.destination);
  s.link = new Link((p) => p.lane.receive(p), (p, why) => p.lane.lost(why));
  if (!soundtrack) soundtrack = await loadSoundtrack().catch(() => null);
  s.pcm = soundtrack;
  s.lanes = [new Lane('VP8', 'vp8', $('v-vp8'), $('s-vp8'), s)];
  s.audio = new AudioLane(s);
  const [ok, audioOk] = await Promise.all([s.lanes[0].init(), s.audio.init()]);
  if (!ok) s.lanes = [];
  if (!audioOk || !s.pcm) s.audio = null;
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
    s.audio?.encode(s.n);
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
      const a = s.audio?.summary();
      const audioLine = a ? `\nOpus ${fmtKbps(a.kbps)} · dropouts ${a.dropouts} · lost ${a.lost}` : '\n✗ Opus audio not available here';
      l.statsEl.textContent =
        `${r.fps.toFixed(0)} fps shown · ${fmtKbps(r.kbps)} video\n` +
        `delay ${isNaN(r.lat) ? '–' : `${Math.round(r.lat)} ms`} · quality ${isNaN(r.q) ? '–' : `${r.q.toFixed(1)} dB`}\n` +
        `freezes ${r.freezes} · lost ${r.lost} · queue drops ${r.qdrop}${l.kicks ? ` · recovered ${l.kicks}×` : ''}${audioLine}${warn}`;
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
  session.audio?.close();
  session.link.close();
  session.ac.close().catch(() => {});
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
  if (kind === 'fps') return v >= FPS - 2 ? 'good' : v >= FPS / 2 ? 'mid' : 'bad';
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
    session?.audio?.reset();
    await wait(4500);
    if (!session) break;
    const row = document.createElement('tr');
    const cells = [`${mbps} Mbps · ${opts.delay} ms · ${opts.loss}%`];
    const r = session.lanes[0]?.summary();
    const a = session.audio?.summary();
    if (!r) cells.push(['–', 'bad'], ['–', 'bad'], ['–', 'bad']);
    else cells.push(
      [`${r.fps.toFixed(0)}${r.freezes ? ` (${r.freezes}❄)` : ''}`, cls('fps', r.fps)],
      [isNaN(r.lat) ? '–' : Math.round(r.lat), cls('lat', r.lat)],
      [isNaN(r.q) ? '–' : r.q.toFixed(1), cls('q', r.q)],
    );
    cells.push(a ? [a.dropouts, a.dropouts === 0 ? 'good' : a.dropouts <= 3 ? 'mid' : 'bad'] : ['–', 'bad']);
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
  const files = ['media/clip.ivf', 'media/clip.ogg'];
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
