/**
 * Video + audio test grid for browsers whose <video> element is blocked (e.g. car screens):
 * video is decoded by the page (WebCodecs) and drawn on a canvas; sound goes through Web Audio.
 * Each tile is numbered so results can be reported back by number.
 */
import { APP_VERSION } from '../src/version.js';

const grid = document.getElementById('grid');
const summary = document.getElementById('summary');
const MEDIA = './media/';
let results = [];
let stopCurrent = null; // stops whatever tile is playing
let ctx = null; // one shared AudioContext, created on the first tap

document.getElementById('meta').textContent =
  `QR Cast v${APP_VERSION} · ${navigator.userAgent} · screen ${screen.width}×${screen.height} @${devicePixelRatio}x`;
document.getElementById('back').addEventListener('click', () => { location.href = '../'; });
document.getElementById('restart').addEventListener('click', () => location.reload());

function audioCtx() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('Web Audio not available');
    ctx = new AC({ latencyHint: 'interactive' });
  }
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

/** Test tone: 880 Hz beep for 0.1 s at the start of every second over a quiet 220 Hz hum. */
const toneAt = (t) => 0.5 * Math.sin(2 * Math.PI * 880 * t) * (t % 1 < 0.1 ? 1 : 0) + 0.1 * Math.sin(2 * Math.PI * 220 * t);

const fileCache = new Map();
function fetchBytes(name) {
  if (!fileCache.has(name)) fileCache.set(name, fetch(MEDIA + name).then((r) => {
    if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
    return r.arrayBuffer();
  }));
  return fileCache.get(name);
}

function decodeAudioFile(name) {
  return fetchBytes(name).then((buf) => new Promise((resolve, reject) => {
    // Older Safari/Chromium builds only support the callback form.
    const p = audioCtx().decodeAudioData(buf.slice(0), resolve, reject);
    if (p?.then) p.then(resolve, reject);
  }));
}

// ---------- tile UI ----------

function section(text) {
  const h = document.createElement('h2');
  h.className = 'section';
  h.textContent = text;
  grid.appendChild(h);
}

function makeTile(num, title, how, { wide = false } = {}) {
  const el = document.createElement('section');
  el.className = `tile${wide ? ' wide' : ''}`;
  el.innerHTML = `<div class="num">${num}</div><div class="area"></div>
    <div class="info"><b></b><small></small><div class="status">not started</div>
    <button type="button" class="play">▶ Play</button></div>`;
  el.querySelector('b').textContent = title;
  el.querySelector('small').textContent = how;
  grid.appendChild(el);
  const statusEl = el.querySelector('.status');
  const btn = el.querySelector('.play');
  const result = { num, state: 'pending' };
  results.push(result);
  const tile = {
    area: el.querySelector('.area'),
    btn,
    set: (t) => { statusEl.textContent = t; },
    mark(state, text) {
      result.state = state;
      el.classList.toggle('ok', state === 'ok');
      el.classList.toggle('fail', state === 'fail');
      statusEl.textContent = (state === 'ok' ? '✓ ' : state === 'fail' ? '✗ ' : '') + text;
      updateSummary();
    },
    ok: (t) => tile.mark('ok', t),
    fail: (t) => tile.mark('fail', t),
  };
  return tile;
}

function updateSummary() {
  const ok = results.filter((r) => r.state === 'ok').map((r) => r.num);
  const fail = results.filter((r) => r.state === 'fail').map((r) => r.num);
  summary.textContent = `Working: ${ok.join(', ') || '–'}   ·   Failed: ${fail.join(', ') || '–'}`;
}

/** Wires a Play/Stop button. start(tile) returns a stop function (or a promise of one). */
function playable(tile, start, seconds = null) {
  let stopFn = null;
  let timer = null;
  const stop = () => {
    clearTimeout(timer);
    if (stopFn) { try { stopFn(); } catch { /* ignore */ } }
    stopFn = null;
    tile.btn.textContent = '▶ Play';
    tile.btn.classList.remove('playing');
    if (stopCurrent === stop) stopCurrent = null;
  };
  tile.btn.addEventListener('click', async () => {
    if (stopFn) return stop();
    stopCurrent?.();
    stopCurrent = stop;
    tile.btn.textContent = '■ Stop';
    tile.btn.classList.add('playing');
    tile.set('starting…');
    try {
      stopFn = (await start(tile)) || (() => {});
      if (stopCurrent !== stop) { stopFn(); stopFn = null; return; }
      if (seconds) timer = setTimeout(stop, seconds * 1000);
    } catch (err) {
      tile.fail(`${err?.name || 'Error'}: ${err?.message || err}`);
      stop();
    }
  });
}

/** Level meter on a canvas, fed by an AnalyserNode. Returns { analyser, peak(), stop() }. */
function meter(tile) {
  const c = document.createElement('canvas');
  c.width = 480;
  c.height = 270;
  tile.area.replaceChildren(c);
  const g = c.getContext('2d');
  const analyser = audioCtx().createAnalyser();
  analyser.fftSize = 1024;
  const data = new Float32Array(analyser.fftSize);
  let peak = 0;
  let raf = 0;
  const draw = () => {
    analyser.getFloatTimeDomainData(data);
    let max = 0;
    for (const v of data) max = Math.max(max, Math.abs(v));
    peak = Math.max(peak, max);
    g.fillStyle = '#0b0c0e';
    g.fillRect(0, 0, c.width, c.height);
    g.strokeStyle = '#34d399';
    g.lineWidth = 3;
    g.beginPath();
    for (let i = 0; i < data.length; i++) {
      const x = (i / data.length) * c.width;
      const y = c.height / 2 - data[i] * c.height * 0.45;
      i ? g.lineTo(x, y) : g.moveTo(x, y);
    }
    g.stroke();
    g.fillStyle = '#34d399';
    g.fillRect(0, c.height - 14, Math.min(1, max * 1.6) * c.width, 14);
    raf = requestAnimationFrame(draw);
  };
  draw();
  return { analyser, peak: () => peak, stop: () => cancelAnimationFrame(raf) };
}

// ---------- containers: raw H.264 (Annex B) and IVF (VP8) ----------

/** Splits an Annex B H.264 stream into access units (one per frame) using AUD NAL units. */
function parseAnnexB(buf) {
  const b = new Uint8Array(buf);
  const starts = [];
  for (let i = 0; i + 3 < b.length; i++) {
    if (b[i] === 0 && b[i + 1] === 0 && (b[i + 2] === 1 || (b[i + 2] === 0 && b[i + 3] === 1))) {
      const sc = b[i + 2] === 1 ? 3 : 4;
      starts.push({ at: i, data: i + sc });
      i += sc - 1;
    }
  }
  const frames = [];
  let cur = null;
  starts.forEach((s, k) => {
    const end = k + 1 < starts.length ? starts[k + 1].at : b.length;
    const type = b[s.data] & 0x1f;
    if (type === 9 || !cur) {
      if (cur && cur.parts.length) frames.push(cur);
      cur = { parts: [], key: false };
    }
    if (type === 5) cur.key = true;
    cur.parts.push(b.subarray(s.at, end));
  });
  if (cur && cur.parts.length) frames.push(cur);
  return frames.map((f) => {
    const len = f.parts.reduce((n, p) => n + p.length, 0);
    const data = new Uint8Array(len);
    let o = 0;
    for (const p of f.parts) { data.set(p, o); o += p.length; }
    return { data, key: f.key };
  });
}

function parseIvf(buf) {
  const v = new DataView(buf);
  const headerLen = v.getUint16(6, true);
  const frames = [];
  for (let o = headerLen; o + 12 <= buf.byteLength;) {
    const size = v.getUint32(o, true);
    const data = new Uint8Array(buf, o + 12, size);
    frames.push({ data, key: (data[0] & 1) === 0 });
    o += 12 + size;
  }
  return frames;
}

// ---------- video player: WebCodecs -> canvas, Web Audio clock ----------

function playerTest({ video, parse, codec, audio, fps = 30 }) {
  return async (tile) => {
    if (!('VideoDecoder' in window)) throw new Error('WebCodecs not available');
    const sup = await VideoDecoder.isConfigSupported({ codec, codedWidth: 640, codedHeight: 360 });
    if (!sup.supported) throw new Error(`${codec} decoder not supported`);
    const frames = parse(await fetchBytes(video));
    let buffer = null;
    let audioErr = '';
    try { buffer = await decodeAudioFile(audio); } catch (err) { audioErr = err?.message || String(err); }

    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    tile.area.replaceChildren(canvas);
    const g = canvas.getContext('2d');

    const queue = [];
    let drawn = 0;
    let lastDrawnTs = 0;
    const dec = new VideoDecoder({
      output: (f) => queue.push(f),
      error: (e) => tile.fail(`decode error: ${e.message}`),
    });
    dec.configure({ codec, codedWidth: 640, codedHeight: 360, optimizeForLatency: true });

    // Audio drives the clock when it works (that's what keeps lip sync); otherwise wall time.
    const ac = audioCtx();
    let src = null;
    let level = null;
    const t0 = ac.currentTime + 0.2;
    const wall0 = performance.now() + 200;
    if (buffer) {
      level = ac.createAnalyser();
      src = ac.createBufferSource();
      src.buffer = buffer;
      src.connect(level).connect(ac.destination);
      src.start(t0);
    }
    const now = () => (buffer && ac.state === 'running' ? ac.currentTime - t0 : (performance.now() - wall0) / 1000);
    const duration = frames.length / fps;
    const lvl = new Float32Array(512);
    let heard = 0;

    let feed = 0;
    let raf = 0;
    const startWall = performance.now();
    const loop = () => {
      const t = now();
      if (t >= 0) {
        while (feed < frames.length && feed <= t * fps + 6 && dec.decodeQueueSize < 8) {
          const f = frames[feed];
          dec.decode(new EncodedVideoChunk({ type: f.key ? 'key' : 'delta', timestamp: Math.round((feed * 1e6) / fps), data: f.data }));
          feed++;
        }
        let show = null;
        while (queue.length && queue[0].timestamp / 1e6 <= t) {
          if (show) show.close();
          show = queue.shift();
        }
        if (show) {
          g.drawImage(show, 0, 0, canvas.width, canvas.height);
          lastDrawnTs = show.timestamp / 1e6;
          show.close();
          drawn++;
        }
        if (level) {
          level.getFloatTimeDomainData(lvl);
          for (const x of lvl) heard = Math.max(heard, Math.abs(x));
        }
        const secs = Math.max(0.5, (performance.now() - startWall) / 1000 - 0.2);
        tile.set(`${Math.round(drawn / secs)} fps · sync ${Math.round((t - lastDrawnTs) * 1000)} ms · sound ${buffer ? (heard > 0.05 ? 'playing' : '…') : 'off'}`);
      }
      if (t < duration + 0.3) raf = requestAnimationFrame(loop);
      else finish();
    };
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      const fpsOut = Math.round(drawn / duration);
      if (drawn > fps * 2 && buffer) tile.ok(`video ${fpsOut} fps + sound. Hear a beep on each white flash?`);
      else if (drawn > fps * 2) tile.fail(`video ${fpsOut} fps OK, but no sound: ${audioErr || 'audio blocked'}`);
      else tile.fail(`only ${drawn} frames drawn${buffer ? '' : `; audio: ${audioErr}`}`);
      tile.btn.click();
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      try { src?.stop(); } catch { /* ignore */ }
      queue.forEach((f) => f.close());
      try { dec.close(); } catch { /* ignore */ }
      if (!finished && drawn > 0) {
        finished = true;
        tile.set(`stopped after ${drawn} frames`);
      }
    };
  };
}

// ---------- audio tests ----------

function toneTest(tile) {
  const ac = audioCtx();
  const m = meter(tile);
  const osc = ac.createOscillator();
  const gain = ac.createGain();
  osc.frequency.value = 660;
  gain.gain.value = 0.25;
  osc.connect(gain).connect(m.analyser).connect(ac.destination);
  osc.start();
  setTimeout(() => (ac.state === 'running' ? tile.ok(`tone playing (${ac.sampleRate} Hz output). Hear it?`) : tile.fail(`audio context ${ac.state}`)), 800);
  return () => { osc.stop(); m.stop(); };
}

function fileAudioTest(name) {
  return async (tile) => {
    const buffer = await decodeAudioFile(name);
    const ac = audioCtx();
    const m = meter(tile);
    const src = ac.createBufferSource();
    src.buffer = buffer;
    src.connect(m.analyser).connect(ac.destination);
    src.start();
    tile.ok(`decoded ${buffer.duration.toFixed(1)} s, playing. Hear beeps?`);
    return () => { try { src.stop(); } catch { /* */ } m.stop(); };
  };
}

function audioElementTest(tile) {
  const a = new Audio(MEDIA + 'clip.mp3');
  tile.area.replaceChildren(Object.assign(document.createElement('div'), { className: 'big', textContent: '<audio> element' }));
  let last = -1;
  let moving = 0;
  const poll = setInterval(() => {
    if (a.currentTime !== last && a.currentTime > 0) moving++;
    last = a.currentTime;
    if (moving > 2) tile.ok(`playing (${a.currentTime.toFixed(1)} s). Hear beeps?`);
  }, 400);
  a.addEventListener('error', () => tile.fail(`error ${a.error?.code ?? ''} ${a.error?.message || ''}`));
  return a.play().then(() => () => { clearInterval(poll); a.pause(); }, (err) => {
    clearInterval(poll);
    throw err;
  });
}

/** Schedules PCM chunks back to back on the Web Audio clock (how a live stream would play). */
function pcmScheduler(ac, out) {
  let next = 0;
  return (samples, rate) => {
    const buf = ac.createBuffer(1, samples.length, rate);
    buf.copyToChannel(samples, 0);
    const s = ac.createBufferSource();
    s.buffer = buf;
    s.connect(out);
    if (next < ac.currentTime + 0.05) next = ac.currentTime + 0.12;
    s.start(next);
    next += buf.duration;
  };
}

async function webCodecsAudioTest(tile) {
  if (!('AudioEncoder' in window) || !('AudioDecoder' in window)) throw new Error('WebCodecs audio not available');
  const cfg = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 64000 };
  const [es, ds] = await Promise.all([AudioEncoder.isConfigSupported(cfg), AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 })]);
  if (!ds.supported) throw new Error('Opus decoder not supported');
  if (!es.supported) throw new Error('Opus decoder OK, but no encoder to make test audio');
  const ac = audioCtx();
  const m = meter(tile);
  const play = pcmScheduler(ac, m.analyser);
  m.analyser.connect(ac.destination);
  let decoded = 0;
  const dec = new AudioDecoder({
    output: (d) => {
      const pcm = new Float32Array(d.numberOfFrames);
      d.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
      play(pcm, d.sampleRate);
      decoded++;
      d.close();
    },
    error: (e) => tile.fail(`decode: ${e.message}`),
  });
  dec.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 });
  const enc = new AudioEncoder({ output: (chunk) => dec.state === 'configured' && dec.decode(chunk), error: (e) => tile.fail(`encode: ${e.message}`) });
  enc.configure(cfg);
  let n = 0;
  const N = 960; // 20 ms
  const t = setInterval(() => {
    for (let k = 0; k < 2; k++) {
      const data = new Float32Array(N);
      for (let i = 0; i < N; i++) data[i] = toneAt((n * N + i) / 48000);
      enc.encode(new AudioData({ format: 'f32', sampleRate: 48000, numberOfFrames: N, numberOfChannels: 1, timestamp: Math.round((n * N * 1e6) / 48000), data }));
      n++;
    }
  }, 40);
  setTimeout(() => (decoded > 20 ? tile.ok(`Opus decoded live (${decoded} packets). Hear beeps?`) : tile.fail(`only ${decoded} packets decoded`)), 2000);
  return () => { clearInterval(t); m.stop(); try { enc.close(); dec.close(); } catch { /* */ } };
}

async function loopback() {
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate).catch(() => {});
  b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate).catch(() => {});
  return { a, b, connect: async () => {
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription);
    await b.setLocalDescription(await b.createAnswer());
    await a.setRemoteDescription(b.localDescription);
  }, close: () => { a.close(); b.close(); } };
}

/** Raw PCM over a WebRTC data channel (the channel that worked on this screen), played via Web Audio. */
async function pcmDataChannelTest(tile) {
  if (!window.RTCPeerConnection) throw new Error('WebRTC not available');
  const ac = audioCtx();
  const m = meter(tile);
  m.analyser.connect(ac.destination);
  const play = pcmScheduler(ac, m.analyser);
  const lb = await loopback();
  const dc = lb.a.createDataChannel('pcm', { ordered: true });
  dc.binaryType = 'arraybuffer';
  let got = 0;
  lb.b.ondatachannel = (e) => {
    e.channel.binaryType = 'arraybuffer';
    e.channel.onmessage = (msg) => { play(new Float32Array(msg.data), 24000); got++; };
  };
  let n = 0;
  const N = 960; // 40 ms at 24 kHz
  let timer = 0;
  dc.onopen = () => {
    timer = setInterval(() => {
      const pcm = new Float32Array(N);
      for (let i = 0; i < N; i++) pcm[i] = toneAt((n * N + i) / 24000);
      n++;
      if (dc.readyState === 'open') dc.send(pcm.buffer);
    }, 40);
  };
  await lb.connect();
  setTimeout(() => (got > 20 ? tile.ok(`PCM streaming (${got} chunks). Hear beeps?`) : tile.fail(`only ${got} chunks arrived`)), 2500);
  return () => { clearInterval(timer); m.stop(); lb.close(); };
}

/** Tone from Web Audio -> WebRTC audio track -> back out through an <audio> element or Web Audio. */
function webRtcAudioTest(viaWebAudio) {
  return async (tile) => {
    if (!window.RTCPeerConnection) throw new Error('WebRTC not available');
    const ac = audioCtx();
    const m = meter(tile);
    const osc = ac.createOscillator();
    const beep = ac.createGain();
    osc.frequency.value = 880;
    beep.gain.value = 0;
    for (let i = 0; i < 6; i++) {
      beep.gain.setValueAtTime(0.4, ac.currentTime + 0.3 + i);
      beep.gain.setValueAtTime(0, ac.currentTime + 0.4 + i);
    }
    const dest = ac.createMediaStreamDestination();
    osc.connect(beep).connect(dest);
    osc.start();
    const lb = await loopback();
    lb.a.addTrack(dest.stream.getAudioTracks()[0], dest.stream);
    const el = new Audio();
    lb.b.ontrack = (e) => {
      const stream = e.streams[0] || new MediaStream([e.track]);
      el.srcObject = stream;
      if (viaWebAudio) {
        el.muted = true; // Chromium only pulls remote audio into Web Audio if a media element also holds it
        ac.createMediaStreamSource(stream).connect(m.analyser).connect(ac.destination);
      }
      el.play().catch((err) => tile.fail(`play() blocked: ${err.name}`));
    };
    await lb.connect();
    setTimeout(() => {
      if (viaWebAudio) {
        m.peak() > 0.02 ? tile.ok('audio arriving into Web Audio. Hear beeps?') : tile.fail('no audio level arrived');
      } else {
        el.currentTime > 0.5 ? tile.ok(`<audio> playing ${el.currentTime.toFixed(1)} s. Hear beeps?`) : tile.fail('<audio> element did not play');
      }
    }, 2500);
    return () => { osc.stop(); m.stop(); el.pause(); lb.close(); };
  };
}

// ---------- grid ----------

section('Video with sound (decoded by the page, drawn on a canvas)');
playable(makeTile(1, 'H.264 + AAC player', 'WebCodecs H.264 → canvas, AAC via Web Audio. 8 s clip.', { wide: true }),
  playerTest({ video: 'clip.h264', parse: parseAnnexB, codec: 'avc1.42E01E', audio: 'clip.m4a' }));
playable(makeTile(2, 'VP8 + Opus player', 'WebCodecs VP8 → canvas, Opus via Web Audio. 8 s clip.', { wide: true }),
  playerTest({ video: 'clip.ivf', parse: parseIvf, codec: 'vp8', audio: 'clip.ogg' }));

section('Sound only (3 seconds each)');
playable(makeTile(3, 'Web Audio tone', 'Generated tone, no files'), toneTest, 3);
playable(makeTile(4, 'AAC file → Web Audio', 'decodeAudioData on .m4a'), fileAudioTest('clip.m4a'), 3);
playable(makeTile(5, 'MP3 file → Web Audio', 'decodeAudioData on .mp3'), fileAudioTest('clip.mp3'), 3);
playable(makeTile(6, 'Opus file → Web Audio', 'decodeAudioData on .ogg'), fileAudioTest('clip.ogg'), 3);
playable(makeTile(7, '<audio> element', 'Browser audio player with an MP3'), audioElementTest, 3);
playable(makeTile(8, 'WebCodecs Opus (live)', 'Opus encoded and decoded by the page, like a live stream'), webCodecsAudioTest, 3);
playable(makeTile(9, 'PCM over data channel (live)', 'Raw audio over the WebRTC data channel'), pcmDataChannelTest, 3);
playable(makeTile(10, 'WebRTC audio → <audio>', 'Normal WebRTC audio track'), webRtcAudioTest(false), 3);
playable(makeTile(11, 'WebRTC audio → Web Audio', 'WebRTC audio track played through Web Audio'), webRtcAudioTest(true), 3);
updateSummary();
