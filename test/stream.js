/**
 * Streaming lab: Big Buck Bunny as VP8 video + Opus audio (what QR Cast sends from the phone),
 * pushed through a simulated connection (bandwidth, delay, loss, queueing) that both share, then
 * decoded onto a canvas and played through Web Audio.
 *
 * Nothing is encoded on this screen: the phone does that in real use, and a car or TV CPU can't
 * encode live without stuttering. The clip is pre-encoded at several VP8 bitrates with keyframes
 * at the same frames, so the sender can switch level at any keyframe, like an adaptive stream.
 */
const V = new URL(import.meta.url).search; // ?v=<version>, passed on to everything loaded below
const { APP_VERSION } = await import(`../src/version.js${V}`);
document.querySelector('h1').textContent += ` · v${APP_VERSION}`;
const { parseIvf, CLIP_FPS, CLIP_CREDIT } = await import(`./clip.js${V}`);

const FPS = CLIP_FPS;
const W = 640;
const H = 360;
const TIERS = [150, 250, 500, 900, 1600]; // kbps; media/vp8-<kbps>.ivf, keyframes every 48 frames
const REF_TIER = 1600; // the "original" panel and the quality reference
const THUMB_W = 320;
const THUMB_H = 180;
const WINDOW_MS = 3000;
const $ = (id) => document.getElementById(id);

document.getElementById('meta').textContent = `QR Cast v${APP_VERSION} · ${CLIP_CREDIT} · ${navigator.userAgent}`;

const opts = { mbps: 2, delay: 80, loss: 0, adapt: true };

// ---------- controls ----------
function segmented(groupId, key, values, label) {
  const g = $(groupId);
  const buttons = values.map((v) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label(v);
    b.addEventListener('click', () => set(v));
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
$('adapt').addEventListener('click', () => {
  opts.adapt = !opts.adapt;
  $('adapt').classList.toggle('on', opts.adapt);
  $('adapt').textContent = `Adapt quality: ${opts.adapt ? 'on' : `off (${REF_TIER} kbps)`}`;
});

let soundOn = true;
$('sound').addEventListener('click', () => {
  soundOn = !soundOn;
  $('sound').classList.toggle('on', soundOn);
  $('sound').textContent = `Sound: ${soundOn ? 'on' : 'off'}`;
  if (labAudio) labAudio.gain.gain.value = soundOn ? 1 : 0;
});

// One AudioContext, created inside the first tap (browsers keep audio muted otherwise).
let labAudio = null;
function audioFromTap() {
  if (!labAudio) {
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    const gain = ac.createGain();
    gain.connect(ac.destination);
    labAudio = { ac, gain };
  }
  labAudio.gain.gain.value = soundOn ? 1 : 0;
  if (labAudio.ac.state === 'suspended') labAudio.ac.resume().catch(() => {});
  return labAudio;
}

// ---------- media ----------
let media = null; // { tiers: { kbps: frames[] }, opus: { head, packets: [{ data, start, dur }] } }
async function loadMedia(status) {
  if (media) return media;
  const tiers = {};
  for (const k of TIERS) {
    status(`loading clip (${k} kbps)…`);
    tiers[k] = parseIvf(await (await fetch(`./media/vp8-${k}.ivf${V}`)).arrayBuffer());
  }
  status('loading soundtrack…');
  const opus = parseOggOpus(await (await fetch(`./media/clip.ogg${V}`)).arrayBuffer());
  media = { tiers, opus };
  return media;
}

/** Splits an Ogg Opus file into Opus packets with their start time and duration (seconds). */
function parseOggOpus(buf) {
  const b = new Uint8Array(buf);
  const packets = [];
  let cur = [];
  for (let o = 0; o + 27 <= b.length;) {
    if (b[o] !== 0x4f || b[o + 1] !== 0x67 || b[o + 2] !== 0x67 || b[o + 3] !== 0x53) break; // "OggS"
    const nseg = b[o + 26];
    let p = o + 27 + nseg;
    for (let i = 0; i < nseg; i++) {
      const len = b[o + 27 + i];
      cur.push(b.subarray(p, p + len));
      p += len;
      if (len < 255) {
        const size = cur.reduce((n, x) => n + x.length, 0);
        const pkt = new Uint8Array(size);
        let q = 0;
        for (const x of cur) { pkt.set(x, q); q += x.length; }
        packets.push(pkt);
        cur = [];
      }
    }
    o = p;
  }
  const head = packets[0]; // OpusHead; packets[1] is OpusTags
  const channels = head ? head[9] : 2;
  let t = 0;
  const out = [];
  for (const data of packets.slice(2)) {
    const dur = opusDuration(data);
    out.push({ data, start: t, dur });
    t += dur;
  }
  return { head, channels, packets: out, length: t };
}

function opusDuration(pkt) {
  const toc = pkt[0];
  const config = toc >> 3;
  const size = config < 12 ? [10, 20, 40, 60][config & 3] : config < 16 ? [10, 20][config & 1] : [2.5, 5, 10, 20][config & 3];
  const c = toc & 3;
  const frames = c === 0 ? 1 : c === 3 ? pkt[1] & 0x3f : 2;
  return (size * frames) / 1000;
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

// ---------- VP8 video lane: pre-encoded frames -> link -> decoder -> canvas ----------
const GOP = 48; // keyframe spacing in every tier file
const tsOf = (n) => Math.round((n * 1e6) / FPS);

class VideoLane {
  constructor(session) {
    this.session = session;
    this.link = session.link;
    this.canvas = $('v-vp8');
    this.g = this.canvas.getContext('2d');
    this.tier = null;
    this.skipToKey = false; // congestion: hold off until the next keyframe
    this.waitKey = true; // receiver: nothing decodes until a keyframe
    this.lastKick = 0;
    this.reset();
  }

  reset() {
    this.st = { t0: performance.now(), shows: [], sends: [], lat: [], q: [], freezes: 0, lost: 0, qdrop: 0, skipped: 0, lastShow: 0 };
  }

  /** Highest level that fits ~80% of the connection after audio (like a real adaptive sender). */
  wantTier() {
    if (!opts.adapt || opts.mbps === Infinity) return REF_TIER;
    const budget = opts.mbps * 1000 * 0.8 - 80;
    return [...TIERS].reverse().find((k) => k <= budget) ?? TIERS[0];
  }

  async init() {
    const ok = await VideoDecoder.isConfigSupported({ codec: 'vp8', codedWidth: W, codedHeight: H }).catch(() => null);
    if (!ok?.supported) {
      $('s-vp8').textContent = '✗ VP8 decoding not supported here';
      return false;
    }
    this.makeDecoder();
    return true;
  }

  makeDecoder() {
    try { this.dec?.close(); } catch { /* */ }
    this.dec = new VideoDecoder({ output: (f) => this.show(f), error: () => { this.waitKey = true; } });
    this.dec.configure({ codec: 'vp8', optimizeForLatency: true });
    this.waitKey = true;
  }

  send(n, k) {
    const atKey = k % GOP === 0;
    if (atKey) {
      this.tier = this.wantTier();
      if (this.skipToKey && this.link.queueDelay() < 150) this.skipToKey = false;
    }
    if (this.tier === null) return;
    // Backed up: stop sending until the next keyframe rather than piling onto the queue.
    if (opts.adapt && this.link.queueDelay() > 300) this.skipToKey = true;
    if (this.skipToKey) { this.st.skipped++; return; }
    const f = media.tiers[this.tier][k];
    this.st.sends.push([performance.now(), f.data.byteLength]);
    this.link.send({ lane: this, data: f.data, type: f.key ? 'key' : 'delta', ts: tsOf(n) });
  }

  receive(p) {
    if (this.dec?.state !== 'configured') return;
    if (this.waitKey && p.type !== 'key') return;
    this.waitKey = false;
    try { this.dec.decode(new EncodedVideoChunk({ type: p.type, timestamp: p.ts, data: p.data })); } catch { this.waitKey = true; }
  }

  lost(why) {
    if (why === 'queue') this.st.qdrop++; else this.st.lost++;
    this.waitKey = true; // a missing frame breaks the chain until the next keyframe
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
      freezes: st.freezes,
      lost: st.lost,
      qdrop: st.qdrop,
      skipped: st.skipped,
      tier: this.tier,
    };
  }

  /** Recovers a stalled lane (e.g. the decoder hit an error). */
  watchdog() {
    const now = performance.now();
    if (now - (this.st.lastShow || this.st.t0) < 2000 || now - this.lastKick < 2000) return;
    this.lastKick = now;
    this.kicks = (this.kicks || 0) + 1;
    if (this.dec?.state === 'closed') this.makeDecoder();
    this.waitKey = true;
  }

  close() {
    try { this.dec?.close(); } catch { /* */ }
  }
}

// ---------- Opus audio lane: pre-encoded soundtrack -> same link -> decoder -> Web Audio ----------
class AudioLane {
  constructor(session, audio) {
    this.session = session;
    this.link = session.link;
    this.audio = audio;
    this.idx = 0;
    this.loopBase = 0; // session time (s) where the current pass of the soundtrack started
    this.nextT = 0;
    this.next = 0;
    this.reset();
  }

  reset() {
    this.st = { t0: performance.now(), sent: [], lost: 0, dropouts: 0 };
  }

  async init() {
    const o = media.opus;
    if (typeof AudioDecoder === 'undefined' || !o.packets.length) return false;
    this.cfg = { codec: 'opus', sampleRate: 48000, numberOfChannels: o.channels, description: o.head };
    const ok = await AudioDecoder.isConfigSupported(this.cfg).catch(() => null);
    if (!ok?.supported) return false;
    this.dec = new AudioDecoder({ output: (ad) => this.play(ad), error: () => {} });
    this.dec.configure(this.cfg);
    return true;
  }

  /** Send the soundtrack packets that belong before the end of video frame n (loops with the video). */
  send(n) {
    const o = media.opus;
    const period = media.tiers[REF_TIER].length / FPS;
    const until = (n + 1) / FPS;
    while (this.nextT < until) {
      const p = o.packets[this.idx];
      if (!p || p.start >= period) { // end of the clip: start the soundtrack over with the video
        this.idx = 0;
        this.loopBase += period;
        this.nextT = this.loopBase;
        continue;
      }
      this.st.sent.push([performance.now(), p.data.byteLength]);
      this.link.send({ lane: this, data: p.data, type: 'key', ts: Math.round(this.nextT * 1e6) });
      this.nextT = this.loopBase + p.start + p.dur;
      this.idx++;
    }
  }

  receive(p) {
    if (this.dec?.state !== 'configured') return;
    try { this.dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: p.ts, data: p.data })); } catch { /* skip */ }
  }

  lost() {
    this.st.lost++;
  }

  play(ad) {
    const ac = this.audio.ac;
    if (ac.state !== 'running') { ad.close(); return; }
    const ch = ad.numberOfChannels;
    const buf = ac.createBuffer(ch, ad.numberOfFrames, ad.sampleRate);
    const tmp = new Float32Array(ad.numberOfFrames);
    for (let c = 0; c < ch; c++) {
      ad.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
      buf.copyToChannel(tmp, c);
    }
    ad.close();
    // Small jitter buffer; if playback ran dry (late or lost packets) that's an audible dropout.
    let at = this.next;
    if (at < ac.currentTime + 0.02) {
      if (this.next) this.st.dropouts++;
      at = ac.currentTime + 0.15;
    } else if (at > ac.currentTime + 1) {
      at = ac.currentTime + 0.15; // fell far behind after a stall: catch up
    }
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(this.audio.gain);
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
    try { this.dec?.close(); } catch { /* */ }
  }
}

// ---------- session ----------
let session = null;

async function startSession() {
  if (!('VideoDecoder' in window)) {
    $('s-src').textContent = '✗ WebCodecs not available in this browser';
    return false;
  }
  const audio = audioFromTap(); // must happen before the first await to count as the tap
  const s = { captured: new Map(), n: 0, timer: 0, statsTimer: 0 };
  session = s;
  $('start').textContent = '■ Stop';
  $('start').className = 'stop';
  try {
    await loadMedia((t) => { $('s-src').textContent = t; });
  } catch (e) {
    $('s-src').textContent = `✗ clip failed to load: ${e.message}`;
    stopSession();
    return false;
  }
  if (session !== s) return false;
  const src = $('v-src');
  for (const c of [src, $('v-vp8')]) { c.width = W; c.height = H; }
  const sg = src.getContext('2d');
  s.link = new Link((p) => p.lane.receive(p), (p, why) => p.lane.lost(why));
  s.video = new VideoLane(s);
  s.audio = new AudioLane(s, audio);
  const [ok, audioOk] = await Promise.all([s.video.init(), s.audio.init()]);
  if (!ok) { stopSession(); return false; }
  if (!audioOk) s.audio = null;
  if (session !== s) return false;

  // The "original" panel: the top-quality file, decoded locally (also the quality reference).
  s.srcDec = new VideoDecoder({
    output: (f) => {
      sg.drawImage(f, 0, 0, W, H);
      const cap = s.captured.get(f.timestamp);
      if (cap && cap.wantThumb) cap.thumb = thumb(f);
      f.close();
    },
    error: () => {},
  });
  s.srcDec.configure({ codec: 'vp8', optimizeForLatency: true });
  const ref = media.tiers[REF_TIER];

  let next = performance.now();
  const tick = () => {
    if (session !== s) return;
    const k = s.n % ref.length;
    const ts = tsOf(s.n);
    s.captured.set(ts, { at: performance.now(), wantThumb: s.n % 3 === 0 });
    s.captured.delete(tsOf(s.n - 90));
    if (s.srcDec.state === 'configured') {
      s.srcDec.decode(new EncodedVideoChunk({ type: ref[k].key ? 'key' : 'delta', timestamp: ts, data: ref[k].data }));
    }
    s.video.send(s.n, k);
    s.audio?.send(s.n);
    s.n++;
    next += 1000 / FPS;
    s.timer = setTimeout(tick, Math.max(0, next - performance.now()));
  };
  tick();

  s.statsTimer = setInterval(() => {
    $('s-src').textContent =
      `${W}×${H} · ${FPS} fps · VP8 ${REF_TIER} kbps + Opus\n` +
      `connection: ${opts.mbps === Infinity ? 'unlimited' : `${opts.mbps} Mbps`} · ${opts.delay} ms · ${opts.loss}% loss`;
    s.video.watchdog();
    const r = s.video.summary();
    const a = s.audio?.summary();
    const audioLine = a ? `\nOpus ${fmtKbps(a.kbps)} · dropouts ${a.dropouts} · lost ${a.lost}` : '\n✗ Opus audio decoding not available here';
    const blocked = labAudio?.ac.state === 'suspended' ? '\n🔇 tap Start again to allow sound' : '';
    $('s-vp8').textContent =
      `${r.fps.toFixed(0)} fps · ${r.tier ?? '–'} kbps level · ${fmtKbps(r.kbps)} sent\n` +
      `delay ${isNaN(r.lat) ? '–' : `${Math.round(r.lat)} ms`} · quality ${isNaN(r.q) ? '–' : r.tier === REF_TIER ? '= original' : `${r.q.toFixed(1)} dB`}\n` +
      `freezes ${r.freezes} · lost ${r.lost} · held back ${r.skipped}${s.video.kicks ? ` · recovered ${s.video.kicks}×` : ''}` +
      audioLine + blocked;
  }, 500);
  return true;
}

function stopSession() {
  if (!session) return;
  clearTimeout(session.timer);
  clearInterval(session.statsTimer);
  session.video?.close();
  session.audio?.close();
  session.link?.close();
  try { session.srcDec?.close(); } catch { /* */ }
  session = null;
  $('start').textContent = '▶ Start';
  $('start').className = 'primary';
}

const fmtKbps = (k) => (k >= 1000 ? `${(k / 1000).toFixed(1)} Mbps` : `${Math.round(k)} kbps`);

$('start').addEventListener('click', () => (session ? stopSession() : startSession()));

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
    await wait(2500); // settle: new bitrate, queues drain
    session?.video?.reset();
    session?.audio?.reset();
    await wait(4500);
    if (!session) break;
    const row = document.createElement('tr');
    const cells = [`${mbps} Mbps · ${opts.delay} ms · ${opts.loss}%`];
    const r = session.video?.summary();
    const a = session.audio?.summary();
    if (!r) cells.push(['–', 'bad'], ['–', 'bad'], ['–', 'bad']);
    else cells.push(
      [`${r.fps.toFixed(0)}${r.freezes ? ` (${r.freezes}❄)` : ''}`, cls('fps', r.fps)],
      [isNaN(r.lat) ? '–' : Math.round(r.lat), cls('lat', r.lat)],
      [isNaN(r.q) ? '–' : r.tier === REF_TIER ? '= original' : r.q.toFixed(1), cls('q', r.q)],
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
  const files = ['media/vp8-1600.ivf', 'media/vp8-900.ivf'];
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
