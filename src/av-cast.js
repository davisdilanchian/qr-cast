/**
 * Phone -> display video + audio without the <video> element.
 *
 * Some displays (car browsers) block <video> and WebRTC video tracks but run WebCodecs and
 * Web Audio fine. So the phone encodes itself (VP8 preferred, H.264 fallback; Opus audio, raw PCM
 * fallback) and sends the packets as binary messages: over the WebRTC DataChannel when the direct
 * link is up, or through the encrypted internet relay when it isn't. The display decodes onto a
 * <canvas> and plays audio through Web Audio on a shared clock.
 *
 * Packet: 18-byte header + payload fragment.
 *   0 kind (1 video, 2 audio, 3 new epoch) · 1 flags (bit0 keyframe) · 2-3 fragment index · 4-5 fragment count
 *   6-9 frame sequence · 10-17 timestamp (µs, float64)
 */

export const AV_HEADER = 18;
const FRAG = 15000; // stays under every browser's DataChannel message limit with the header
const KIND_VIDEO = 1;
const KIND_AUDIO = 2;
const KIND_EPOCH = 3; // in-band "start fresh" marker (pause/seek of a video file); body: av-config JSON

export function packFrames(kind, key, seq, ts, data) {
  const count = Math.max(1, Math.ceil(data.byteLength / FRAG));
  const out = [];
  for (let i = 0; i < count; i++) {
    const part = data.subarray(i * FRAG, (i + 1) * FRAG);
    const buf = new Uint8Array(AV_HEADER + part.byteLength);
    const v = new DataView(buf.buffer);
    v.setUint8(0, kind);
    v.setUint8(1, key ? 1 : 0);
    v.setUint16(2, i);
    v.setUint16(4, count);
    v.setUint32(6, seq);
    v.setFloat64(10, ts);
    buf.set(part, AV_HEADER);
    out.push(buf);
  }
  return out;
}

/** Frame numbers and epochs shared by every sender on this page, so switching sources stays in order. */
export const SEQ = { [KIND_VIDEO]: 0, [KIND_AUDIO]: 0 };
let epochCounter = (Math.random() * 1e6) | 0;

/** Packets that tell the display to drop what it holds and start fresh (optionally with a new av-config). */
export function epochPackets(config = {}) {
  epochCounter = (epochCounter + 1) >>> 0;
  return packFrames(KIND_EPOCH, true, epochCounter, 0, new TextEncoder().encode(JSON.stringify(config)));
}

/** Joins fragments back into whole frames; forgets frames that never completed. */
export class Reassembler {
  constructor() {
    this.pending = new Map();
  }

  push(u8) {
    if (u8.byteLength < AV_HEADER) return null;
    const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const kind = v.getUint8(0);
    const key = (v.getUint8(1) & 1) === 1;
    const idx = v.getUint16(2);
    const count = v.getUint16(4);
    const seq = v.getUint32(6);
    const ts = v.getFloat64(10);
    const body = u8.subarray(AV_HEADER);
    if (count === 1) return { kind, key, seq, ts, data: body.slice() };
    const id = `${kind}:${seq}`;
    let p = this.pending.get(id);
    if (!p) {
      p = { parts: new Array(count), got: 0, born: performance.now(), kind, key, seq };
      this.pending.set(id, p);
    }
    if (!p.parts[idx]) {
      p.parts[idx] = body.slice();
      p.got++;
    }
    if (p.got < count) {
      if (this.pending.size > 64) this._prune();
      return null;
    }
    this.pending.delete(id);
    const len = p.parts.reduce((n, x) => n + x.byteLength, 0);
    const data = new Uint8Array(len);
    let o = 0;
    for (const x of p.parts) { data.set(x, o); o += x.byteLength; }
    return { kind, key, seq, ts, data };
  }

  /** Latest keyframe of this kind that is still missing pieces, before the given sequence. */
  partialKey(kind, before) {
    let best = null;
    for (const p of this.pending.values()) {
      if (p.kind === kind && p.key && p.seq < before && (best === null || p.seq > best)) best = p.seq;
    }
    return best;
  }

  _prune() {
    const old = performance.now() - 2000;
    for (const [id, p] of this.pending) if (p.born < old) this.pending.delete(id);
  }
}

const VIDEO_CODECS = { vp8: 'vp8', h264: 'avc1.42E01F' };

/** What this browser can decode. Sent to the phone so it picks formats the display can show. */
export async function receiverCaps() {
  const caps = { video: [], audio: ['pcm'] };
  if (typeof VideoDecoder === 'undefined') return caps;
  for (const [name, codec] of Object.entries(VIDEO_CODECS)) {
    const r = await VideoDecoder.isConfigSupported({ codec, codedWidth: 1280, codedHeight: 720 }).catch(() => null);
    if (r?.supported) caps.video.push(name);
  }
  if (typeof AudioDecoder !== 'undefined') {
    const r = await AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 }).catch(() => null);
    if (r?.supported) caps.audio.unshift('opus');
  }
  return caps;
}

export function senderCanEncode() {
  return typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
}

// ---------------------------------------------------------------- sender (phone)

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0];
    if (ch && ch.length) {
      const n = ch[0].length;
      const out = new Float32Array(n);
      for (let c = 0; c < ch.length; c++) for (let i = 0; i < n; i++) out[i] += ch[c][i] / ch.length;
      this.port.postMessage(out, [out.buffer]);
    }
    return true;
  }
}
registerProcessor('qrcast-tap', Tap);`;

/** Call synchronously inside a tap handler: iOS only lets audio start from a user gesture. */
export function primeSenderAudio() {
  try {
    const A = getSenderAudio();
    if (A.ctx.state === 'suspended') A.ctx.resume().catch(() => {});
  } catch {
    // no Web Audio
  }
}

let senderAudio = null; // { ctx, elementSources: WeakMap } — media elements can only be tapped once
function getSenderAudio() {
  if (!senderAudio) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    senderAudio = { ctx: new Ctx({ latencyHint: 'interactive' }), elementSources: new WeakMap(), workletReady: null };
  }
  return senderAudio;
}

export class AvSender {
  /**
   * @param {{
   *   send: (u8: Uint8Array) => boolean,
   *   backlog: () => number,
   *   sendControl: (obj: object) => void,
   *   onStats?: (s: object) => void,
   * }} transport
   */
  constructor(transport) {
    this.t = transport;
    this.onStats = transport.onStats || (() => {});
    this.running = false;
    this.seq = SEQ;
    this.t0 = performance.now();
    this.history = new Map(); // recent video frames by seq, so the display can ask for lost ones again
  }

  /**
   * @param {{ video?: HTMLVideoElement | MediaStream | null, audio?: HTMLMediaElement | MediaStream | null,
   *   caps: { video: string[], audio: string[] }, maxBitrate?: number, maxHeight?: number, fps?: number,
   *   mode?: 'live' | 'media' }} o  media: buffer more and favor picture quality over latency
   */
  async start(o) {
    this.stop();
    this.running = true;
    this.caps = o.caps || { video: ['vp8', 'h264'], audio: ['opus', 'pcm'] };
    this.maxBitrate = o.maxBitrate || 2_500_000;
    this.bitrate = Math.min(this.maxBitrate, 1_500_000);
    this.maxHeight = o.maxHeight || 720;
    this.fps = o.fps || 30;
    this.mode = o.mode === 'media' ? 'media' : 'live';
    this.config = { video: null, audio: null, buffer: this.mode === 'media' ? 1500 : 600 };
    this.stat = { frames: 0, bytes: 0, skipped: 0, since: performance.now() };
    this.history.clear();
    for (const p of epochPackets()) this.t.send(p); // the display forgets the previous source
    this.encCodec = null; // announce the encoder again once it's configured
    if (o.video) await this._startVideo(o.video);
    if (o.audio) await this._startAudio(o.audio).catch((e) => console.warn('[av] audio capture failed', e));
    this._announce();
    this.statsTimer = setInterval(() => this._tickStats(), 1000);
  }

  requestKey() {
    this.forceKey = true;
  }

  /** Send lost video frames again (the display noticed gaps in the sequence). */
  resend(seqs) {
    if (!Array.isArray(seqs)) return;
    for (const seq of seqs.slice(0, 60)) {
      const packets = this.history.get(seq);
      if (!packets) continue;
      for (const p of packets) this.t.send(p);
      this.stat.resent = (this.stat.resent || 0) + 1;
    }
  }

  setMaxBitrate(b) {
    this.maxBitrate = b;
    if (this.bitrate > b) this.bitrate = b;
  }

  /** Re-send the stream description (e.g. the display reloaded or the transport changed). */
  reannounce() {
    if (!this.running) return;
    this._announce();
    this.forceKey = true;
  }

  stop() {
    this.running = false;
    clearInterval(this.statsTimer);
    clearTimeout(this.frameTimer);
    if (this.vEl && this.vEl.cancelVideoFrameCallback && this.vfcId) this.vEl.cancelVideoFrameCallback(this.vfcId);
    if (this.ownVideoEl) {
      this.vEl.srcObject = null;
      this.vEl.remove();
    }
    this.vEl = null;
    this.ownVideoEl = false;
    try { this.venc?.close(); } catch { /* closed */ }
    try { this.aenc?.close(); } catch { /* closed */ }
    this.venc = null;
    this.aenc = null;
    try { this.tapNode?.disconnect(); } catch { /* gone */ }
    try { this.audioSrc?.disconnect(); } catch { /* gone */ }
    if (this.streamSource) try { this.streamSource.disconnect(); } catch { /* gone */ }
    this.tapNode = null;
    this.audioSrc = null;
    this.streamSource = null;
  }

  _announce() {
    this.t.sendControl({ kind: 'av-config', video: this.config.video, audio: this.config.audio, buffer: this.config.buffer });
  }

  // ---- video
  async _startVideo(src) {
    let el = src;
    if (!(src instanceof HTMLVideoElement)) {
      el = document.createElement('video');
      el.muted = true;
      el.playsInline = true;
      el.setAttribute('playsinline', '');
      el.style.cssText = 'position:fixed;width:2px;height:2px;opacity:0;pointer-events:none;left:0;top:0';
      document.body.appendChild(el);
      el.srcObject = src;
      await el.play().catch(() => {});
      this.ownVideoEl = true;
    }
    this.vEl = el;
    this.canvas = document.createElement('canvas');
    this.g = this.canvas.getContext('2d', { alpha: false });
    this.lastKeyAt = 0;
    const order = ['vp8', 'h264'].filter((c) => this.caps.video.includes(c));
    this.codecOrder = order.length ? order : ['vp8', 'h264'];
    this._scheduleFrame();
  }

  _scheduleFrame() {
    if (!this.running || !this.vEl) return;
    // Pace by the clock, not requestVideoFrameCallback: paused/static sources must keep sending.
    this.frameTimer = setTimeout(() => {
      this._captureFrame();
      this._scheduleFrame();
    }, 1000 / this.fps);
  }

  async _ensureEncoder(w, h) {
    if (this.venc && this.encW === w && this.encH === h && this.encBitrate === this.bitrate) return true;
    if (this.configuring) return false;
    this.configuring = true;
    try {
      for (const name of this.codecOrder) {
        const cfg = { codec: VIDEO_CODECS[name], width: w, height: h, bitrate: this.bitrate, framerate: this.fps,
          latencyMode: this.mode === 'media' ? 'quality' : 'realtime' };
        if (name === 'h264') cfg.avc = { format: 'annexb' };
        const ok = await VideoEncoder.isConfigSupported(cfg).catch(() => null);
        if (!ok?.supported) continue;
        if (!this.venc || this.venc.state === 'closed' || this.encCodec !== name) {
          try { this.venc?.close(); } catch { /* closed */ }
          this.venc = new VideoEncoder({
            output: (chunk) => this._onVideoChunk(chunk),
            error: (e) => { console.warn('[av] video encoder error', e); this.venc = null; },
          });
        }
        this.venc.configure(cfg);
        const changed = this.encCodec !== name || this.encW !== w || this.encH !== h;
        Object.assign(this, { encCodec: name, encW: w, encH: h, encBitrate: this.bitrate });
        this.forceKey = true;
        if (changed) {
          this.config.video = { codec: VIDEO_CODECS[name], name, width: w, height: h };
          this._announce();
        }
        return true;
      }
      this.config.video = null;
      return false;
    } finally {
      this.configuring = false;
    }
  }

  _captureFrame() {
    const el = this.vEl;
    if (!el || el.readyState < 2 || !el.videoWidth) return;
    // Congestion: skip frames while the link is backed up (≈ 250 ms of data queued).
    if (this.t.backlog() > Math.max(64_000, (this.bitrate / 8) * 0.25)) {
      this.stat.skipped++;
      this.congested = (this.congested || 0) + 1;
      return;
    }
    if (this.venc && this.venc.encodeQueueSize > 2) { this.stat.skipped++; return; }
    const scale = Math.min(1, this.maxHeight / el.videoHeight);
    const w = Math.max(2, Math.round((el.videoWidth * scale) / 2) * 2);
    const h = Math.max(2, Math.round((el.videoHeight * scale) / 2) * 2);
    if (!this.venc || this.encW !== w || this.encH !== h || this.encBitrate !== this.bitrate) {
      this._ensureEncoder(w, h);
      if (!this.venc || this.venc.state !== 'configured' || this.encW !== w) return;
    }
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.g.drawImage(el, 0, 0, w, h);
    const now = performance.now();
    const ts = Math.round((now - this.t0) * 1000);
    let frame;
    try {
      frame = new VideoFrame(this.canvas, { timestamp: ts });
    } catch {
      return;
    }
    const key = this.forceKey || now - this.lastKeyAt > 3000;
    if (key) {
      this.forceKey = false;
      this.lastKeyAt = now;
    }
    try {
      this.venc.encode(frame, { keyFrame: key });
    } catch (e) {
      console.warn('[av] encode failed', e);
    }
    frame.close();
  }

  _onVideoChunk(chunk) {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this._sendFrame(KIND_VIDEO, chunk.type === 'key', chunk.timestamp, data);
    this.stat.frames++;
  }

  _sendFrame(kind, key, ts, data) {
    const seq = this.seq[kind]++ >>> 0;
    const packets = packFrames(kind, key, seq, ts, data);
    if (kind === KIND_VIDEO) {
      this.history.set(seq, packets);
      this.history.delete(seq - 300);
    }
    for (const p of packets) {
      this.t.send(p);
      this.stat.bytes += p.byteLength;
    }
  }

  // ---- audio
  async _startAudio(src) {
    const A = getSenderAudio();
    const ctx = A.ctx;
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    let node;
    if (src instanceof HTMLMediaElement) {
      node = A.elementSources.get(src);
      if (!node) {
        node = ctx.createMediaElementSource(src);
        A.elementSources.set(src, node);
      }
      this.audioSrc = null; // keep the element source alive across casts; only the tap disconnects
    } else {
      if (!src.getAudioTracks().length) return;
      node = ctx.createMediaStreamSource(src);
      this.streamSource = node;
    }
    const sr = ctx.sampleRate;
    const useOpus = this.caps.audio.includes('opus') && typeof AudioEncoder !== 'undefined' &&
      (await AudioEncoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 64000 }).catch(() => null))?.supported;
    if (useOpus) {
      this.aenc = new AudioEncoder({
        output: (chunk) => {
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          this._sendFrame(KIND_AUDIO, true, chunk.timestamp, data);
        },
        error: (e) => console.warn('[av] audio encoder error', e),
      });
      this.aenc.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 64000 });
      this.config.audio = { codec: 'opus', sampleRate: 48000, channels: 1 };
    } else {
      this.config.audio = { codec: 'pcm', sampleRate: 24000, channels: 1 };
    }
    // Collect 20 ms blocks from the tap, stamp them on the shared clock, encode or send raw.
    const block = Math.round(sr / 50);
    let acc = new Float32Array(block);
    let fill = 0;
    let anchor = null; // { ts µs at sample 0, samples }
    const onSamples = (data) => {
      if (!this.running) return;
      let i = 0;
      while (i < data.length) {
        const n = Math.min(block - fill, data.length - i);
        acc.set(data.subarray(i, i + n), fill);
        fill += n;
        i += n;
        if (fill === block) {
          const nowUs = (performance.now() - this.t0) * 1000;
          if (!anchor || Math.abs(anchor.ts + (anchor.samples / sr) * 1e6 + (block / sr) * 1e6 - nowUs) > 60_000) {
            anchor = { ts: nowUs - (block / sr) * 1e6, samples: 0 };
          }
          const ts = Math.round(anchor.ts + (anchor.samples / sr) * 1e6);
          anchor.samples += block;
          this._audioBlock(acc, sr, ts);
          acc = new Float32Array(block);
          fill = 0;
        }
      }
    };
    let tap;
    try {
      if (!A.workletReady) {
        const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
        A.workletReady = ctx.audioWorklet.addModule(url);
      }
      await A.workletReady;
      tap = new AudioWorkletNode(ctx, 'qrcast-tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2 });
      tap.port.onmessage = (e) => onSamples(e.data);
    } catch {
      tap = ctx.createScriptProcessor(1024, 2, 1);
      tap.onaudioprocess = (e) => {
        const b = e.inputBuffer;
        const out = new Float32Array(b.length);
        for (let c = 0; c < b.numberOfChannels; c++) {
          const d = b.getChannelData(c);
          for (let k = 0; k < d.length; k++) out[k] += d[k] / b.numberOfChannels;
        }
        onSamples(out);
      };
    }
    // The tap must reach the destination to be pulled; a muted gain keeps the phone silent.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    node.connect(tap);
    tap.connect(mute).connect(ctx.destination);
    this.tapNode = tap;
  }

  _audioBlock(samples, sr, ts) {
    if (this.aenc && this.aenc.state === 'configured') {
      const data = sr === 48000 ? samples : resample(samples, sr, 48000);
      try {
        const ad = new AudioData({ format: 'f32', sampleRate: 48000, numberOfFrames: data.length, numberOfChannels: 1, timestamp: ts, data });
        this.aenc.encode(ad);
        ad.close();
      } catch (e) {
        console.warn('[av] audio encode failed', e);
      }
      return;
    }
    const pcm = resample(samples, sr, 24000);
    const out = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) out[i] = Math.max(-1, Math.min(1, pcm[i])) * 32767;
    this._sendFrame(KIND_AUDIO, true, ts, new Uint8Array(out.buffer));
  }

  _tickStats() {
    const now = performance.now();
    const secs = (now - this.stat.since) / 1000;
    const kbps = Math.round((this.stat.bytes * 8) / secs / 1000);
    const fps = Math.round(this.stat.frames / secs);
    // Adapt: back off fast when frames had to be skipped, creep back up when the link keeps up.
    if ((this.congested || 0) >= 3) {
      this.bitrate = Math.max(250_000, Math.round(this.bitrate * 0.7));
      this.calm = 0;
    } else if (++this.calm >= 3 && this.bitrate < this.maxBitrate) {
      this.bitrate = Math.min(this.maxBitrate, Math.round(this.bitrate * 1.15));
      this.calm = 0;
    }
    this.congested = 0;
    this.onStats({ codec: this.encCodec, audio: this.config.audio?.codec, width: this.encW, height: this.encH, fps, kbps, target: this.bitrate, skipped: this.stat.skipped, resent: this.stat.resent || 0 });
    this.stat = { frames: 0, bytes: 0, skipped: 0, resent: 0, since: now };
  }
}

function resample(src, from, to) {
  if (from === to) return src;
  const n = Math.floor((src.length * to) / from);
  const out = new Float32Array(n);
  const r = from / to;
  for (let i = 0; i < n; i++) {
    const x = i * r;
    const j = Math.floor(x);
    const f = x - j;
    out[i] = (src[j] || 0) * (1 - f) + (src[j + 1] ?? src[j] ?? 0) * f;
  }
  return out;
}

// ---------------------------------------------------------------- receiver (display)

export class AvReceiver {
  /**
   * @param {{ canvas: HTMLCanvasElement, requestKey: () => void, requestResend: (seqs: number[]) => void, onFirstFrame?: () => void,
   *   onStats?: (s: object) => void, onAudioBlocked?: () => void }} o
   */
  constructor(o) {
    Object.assign(this, { onFirstFrame: () => {}, onStats: () => {}, onAudioBlocked: () => {} }, o);
    this.g = this.canvas.getContext('2d', { alpha: false });
    this.re = new Reassembler();
    this.queue = []; // decoded VideoFrames waiting for their play time
    this.baseDelay = 600; // ms of buffering; the phone sets it (more for video files)
    this.delay = this.baseDelay;
    this.offset = null; // local ms = ts/1000 + offset
    // Video frames must be decoded in order with none missing, or the picture smears until the
    // next keyframe. Frames wait here (encoded) until their turn; gaps are requested again.
    this.vNext = null; // next sequence number to decode (null: wait for a keyframe)
    this.vHold = new Map();
    this.missing = new Map(); // seq -> { since, tries }
    this.totals = { gaps: 0, recovered: 0, skipped: 0 };
    this.muted = false;
    this.waitKey = true;
    this.stat = { drawn: 0, bytes: 0, late: 0, since: performance.now() };
    this.shown = false;
    this.closed = false;
    this.raf = requestAnimationFrame(() => this._render());
    this.gapTimer = setInterval(() => this._checkGaps(), 100);
    this.statsTimer = setInterval(() => this._tickStats(), 1000);
  }

  configure(cfg) {
    if (Number.isFinite(cfg?.buffer) && cfg.buffer !== this.baseDelay) {
      this.baseDelay = Math.max(100, Math.min(3000, cfg.buffer));
      if (this.offset !== null) this.offset += this.baseDelay - this.delay;
      this.delay = this.baseDelay;
    }
    const v = cfg?.video;
    if (v && (!this.vcfg || v.codec !== this.vcfg.codec || v.width !== this.vcfg.width || v.height !== this.vcfg.height)) {
      this.vcfg = v;
      this._makeVideoDecoder();
    } else if (v) {
      this.vcfg = v; // e.g. a new rotation: the decoder carries on
    }
    const a = cfg?.audio;
    if (a && (!this.acfg || a.codec !== this.acfg.codec || a.sampleRate !== this.acfg.sampleRate)) {
      this.acfg = a;
      this._makeAudio();
    }
  }

  _makeVideoDecoder() {
    try { this.vdec?.close(); } catch { /* closed */ }
    this.vdec = new VideoDecoder({
      output: (f) => this._onVideoFrame(f),
      error: (e) => {
        console.warn('[av] video decode error', e);
        this.waitKey = true;
        this.requestKey();
        setTimeout(() => !this.closed && this._makeVideoDecoder(), 0);
      },
    });
    this.vdec.configure({ codec: this.vcfg.codec, optimizeForLatency: true });
    this.waitKey = true;
  }

  _makeAudio() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!this.ac) {
      this.ac = new Ctx({ latencyHint: 'interactive' });
      this.gain = this.ac.createGain();
      this.gain.gain.value = this.muted ? 0 : 1;
      this.gain.connect(this.ac.destination);
    }
    if (this.ac.state === 'suspended') {
      this.ac.resume().catch(() => {});
      setTimeout(() => this.ac?.state === 'suspended' && this.onAudioBlocked(), 600);
    }
    try { this.adec?.close(); } catch { /* closed */ }
    this.adec = null;
    this.nextPlay = 0;
    if (this.acfg.codec === 'opus') {
      this.adec = new AudioDecoder({
        output: (ad) => {
          const n = ad.numberOfFrames;
          const chs = Math.min(2, ad.numberOfChannels);
          const buf = this.ac.createBuffer(chs, n, ad.sampleRate);
          for (let c = 0; c < chs; c++) {
            const tmp = new Float32Array(n);
            ad.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
            buf.copyToChannel(tmp, c);
          }
          this._playAudio(buf, ad.timestamp);
          ad.close();
        },
        error: (e) => console.warn('[av] audio decode error', e),
      });
      this.adec.configure({ codec: 'opus', sampleRate: this.acfg.sampleRate, numberOfChannels: this.acfg.channels || 1 });
    }
  }

  /** Call after a user tap if audio was blocked by autoplay rules. */
  resumeAudio() {
    return this.ac?.resume();
  }

  setMuted(m) {
    this.muted = m;
    if (this.gain) this.gain.gain.value = m ? 0 : 1;
    if (!m) this.resumeAudio();
  }

  push(u8) {
    if (this.closed) return;
    this.stat.bytes += u8.byteLength;
    const f = this.re.push(u8);
    if (!f) return;
    if (f.kind === KIND_EPOCH) {
      if (f.seq !== this.epoch) {
        this.epoch = f.seq;
        this.reset(true);
        try {
          const cfg = JSON.parse(new TextDecoder().decode(f.data));
          if (cfg && (cfg.video || cfg.audio)) this.configure(cfg);
        } catch { /* no description */ }
      }
      return;
    }
    const now = performance.now();
    if (this.offset === null) this.offset = now - f.ts / 1000 + this.delay;
    // Arrived after its play time: grow the buffer so playback stops stuttering.
    const late = now - (f.ts / 1000 + this.offset);
    if (late > 0) {
      this.stat.late++;
      const add = Math.min(late + 30, this.baseDelay + 1500 - this.delay);
      if (add > 0) {
        this.offset += add;
        this.delay += add;
      }
    }
    if (f.kind === KIND_VIDEO) this._onVideo(f);
    else if (f.kind === KIND_AUDIO) this._decodeAudio(f);
  }

  _onVideo(f) {
    const now = performance.now();
    if (this.vNext === null) {
      if (!f.key) {
        // Start from a keyframe that only partly arrived: hold this frame and ask for the rest.
        const k = this.re.partialKey(KIND_VIDEO, f.seq);
        if (k === null) return;
        this.vNext = k;
      } else {
        this.vNext = f.seq;
      }
    }
    if (f.seq < this.vNext || this.vHold.has(f.seq)) return; // duplicate or too late
    this.vHold.set(f.seq, f);
    if (this.missing.delete(f.seq)) this.totals.recovered++;
    const fresh = [];
    for (let s = this.vNext; s < f.seq && fresh.length < 60; s++) {
      if (!this.vHold.has(s) && !this.missing.has(s)) {
        this.missing.set(s, { since: now, tries: 1 });
        fresh.push(s);
      }
    }
    if (fresh.length) {
      this.totals.gaps += fresh.length;
      this.requestResend(fresh);
    }
    this._drainVideo();
  }

  /** Decode in order, but only shortly before each frame is due (keeps few decoded frames in memory). */
  _drainVideo() {
    if (this.vNext === null || this.offset === null) return;
    const horizon = performance.now() + 200;
    while (this.vHold.has(this.vNext)) {
      const f = this.vHold.get(this.vNext);
      if (f.ts / 1000 + this.offset > horizon) break;
      this.vHold.delete(this.vNext);
      this.vNext++;
      this._decodeVideo(f);
    }
  }

  _checkGaps() {
    if (this.closed || this.vNext === null || !this.missing.size) return;
    const now = performance.now();
    const again = [];
    let giveUp = false;
    for (const [seq, m] of this.missing) {
      if (seq < this.vNext) { this.missing.delete(seq); continue; }
      const age = now - m.since;
      if (seq === this.vNext && age > Math.max(250, Math.min(this.delay * 0.7, 2000)) && this._dueIn() < 150) giveUp = true;
      else if (age > 350 * m.tries && m.tries < 12) { m.tries++; again.push(seq); }
    }
    if (again.length) this.requestResend(again);
    if (!giveUp) return;
    // A frame never came back in time: jump to the next keyframe we hold, or ask for one.
    const keys = [...this.vHold.values()].filter((f) => f.key && f.seq > this.vNext).map((f) => f.seq);
    this.totals.skipped++;
    if (keys.length) {
      const k = Math.min(...keys);
      for (const s of [...this.vHold.keys()]) if (s < k) this.vHold.delete(s);
      for (const s of [...this.missing.keys()]) if (s < k) this.missing.delete(s);
      this.vNext = k;
      this._drainVideo();
    } else {
      this.vHold.clear();
      this.missing.clear();
      this.vNext = null;
      this.requestKey();
    }
  }

  /** ms until the next held frame is due (frames sent well ahead leave time to resend a lost one). */
  _dueIn() {
    let ts = Infinity;
    for (const f of this.vHold.values()) if (f.ts < ts) ts = f.ts;
    return ts === Infinity || this.offset === null ? 0 : ts / 1000 + this.offset - performance.now();
  }

  _decodeVideo(f) {
    if (!this.vdec || this.vdec.state !== 'configured') return;
    if (this.waitKey && !f.key) return;
    if (f.key) this.waitKey = false;
    if (this.vdec.decodeQueueSize > 10) { // decoder falling behind: start over from the next keyframe
      this.waitKey = true;
      this.requestKey();
      return;
    }
    try {
      this.vdec.decode(new EncodedVideoChunk({ type: f.key ? 'key' : 'delta', timestamp: f.ts, data: f.data }));
    } catch {
      this.waitKey = true;
      this.requestKey();
    }
  }

  _decodeAudio(f) {
    if (!this.acfg || !this.ac) return;
    if (this.acfg.codec === 'opus') {
      if (this.adec?.state === 'configured') {
        try { this.adec.decode(new EncodedAudioChunk({ type: 'key', timestamp: f.ts, data: f.data })); } catch { /* skip */ }
      }
      return;
    }
    const pcm = new Int16Array(f.data.buffer, f.data.byteOffset, f.data.byteLength >> 1);
    const buf = this.ac.createBuffer(1, pcm.length, this.acfg.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    this._playAudio(buf, f.ts);
  }

  _playAudio(buf, ts) {
    const ac = this.ac;
    if (!ac || ac.state !== 'running' || this.offset === null) return;
    const dueMs = ts / 1000 + this.offset;
    let at = ac.currentTime + (dueMs - performance.now()) / 1000;
    if (at < ac.currentTime + 0.005) return; // too late to play
    if (this.nextPlay && Math.abs(at - this.nextPlay) < 0.04) at = this.nextPlay; // gapless
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(this.gain);
    src.start(at);
    this.nextPlay = at + buf.duration;
  }

  _onVideoFrame(frame) {
    if (this.closed) { frame.close(); return; }
    this.queue.push(frame);
    if (this.queue.length > 20) this.queue.shift().close();
  }

  _render() {
    if (this.closed) return;
    this._drainVideo();
    const now = performance.now();
    let pick = null;
    while (this.queue.length && this.queue[0].timestamp / 1000 + this.offset <= now) {
      pick?.close();
      pick = this.queue.shift();
    }
    if (pick) {
      // rotation: degrees clockwise to turn the picture upright (phone screens sent sideways)
      const rot = this.vcfg?.rotation || 0;
      const dw = pick.displayWidth;
      const dh = pick.displayHeight;
      const cw = rot % 180 ? dh : dw;
      const ch = rot % 180 ? dw : dh;
      if (this.canvas.width !== cw || this.canvas.height !== ch) {
        this.canvas.width = cw;
        this.canvas.height = ch;
      }
      if (rot === 90) this.g.setTransform(0, 1, -1, 0, cw, 0);
      else if (rot === 180) this.g.setTransform(-1, 0, 0, -1, cw, ch);
      else if (rot === 270) this.g.setTransform(0, -1, 1, 0, 0, ch);
      this.g.drawImage(pick, 0, 0, dw, dh);
      if (rot) this.g.setTransform(1, 0, 0, 1, 0, 0);
      pick.close();
      this.stat.drawn++;
      if (!this.shown) {
        this.shown = true;
        this.onFirstFrame();
      }
    }
    this.raf = requestAnimationFrame(() => this._render());
  }

  _tickStats() {
    const now = performance.now();
    const secs = (now - this.stat.since) / 1000;
    // Ease the buffer back down when nothing has been late for a while.
    if (this.stat.late === 0 && this.delay > this.baseDelay && this.offset !== null) {
      this.offset -= 10;
      this.delay -= 10;
    }
    this.onStats({
      codec: this.vcfg?.name || this.vcfg?.codec,
      audio: this.acfg?.codec,
      width: this.vcfg?.width,
      height: this.vcfg?.height,
      fps: Math.round(this.stat.drawn / secs),
      kbps: Math.round((this.stat.bytes * 8) / secs / 1000),
      buffer: Math.round(this.delay),
      gaps: this.totals.gaps,
      recovered: this.totals.recovered,
      skipped: this.totals.skipped,
      audioBlocked: this.ac?.state === 'suspended',
    });
    this.stat = { drawn: 0, bytes: 0, late: 0, since: now };
  }

  /**
   * Forget timing and pictures (new stream); decoders stay configured. With `hard`, also drop
   * frames still inside the decoders and audio already scheduled (pause/seek); the last picture stays.
   */
  reset(hard = false) {
    if (hard) {
      if (this.vcfg) this._makeVideoDecoder();
      if (this.acfg && this.ac) {
        try { this.gain.disconnect(); } catch { /* gone */ }
        this.gain = this.ac.createGain();
        this.gain.gain.value = this.muted ? 0 : 1;
        this.gain.connect(this.ac.destination);
        this._makeAudio();
      }
    }
    this.queue.forEach((f) => f.close());
    this.queue = [];
    this.offset = null;
    this.delay = this.baseDelay;
    this.vNext = null;
    this.vHold.clear();
    this.missing.clear();
    this.waitKey = true;
    this.shown = false;
    this.nextPlay = 0;
  }

  close() {
    this.closed = true;
    cancelAnimationFrame(this.raf);
    clearInterval(this.statsTimer);
    clearInterval(this.gapTimer);
    this.queue.forEach((f) => f.close());
    this.queue = [];
    try { this.vdec?.close(); } catch { /* closed */ }
    try { this.adec?.close(); } catch { /* closed */ }
    try { this.ac?.close(); } catch { /* closed */ }
  }
}
