/**
 * Phone side of Media files and direct video links: converts an MP4/MOV (H.264 or HEVC video,
 * AAC audio) to VP8 + Opus and sends it to the display ahead of playback.
 *
 * Playing the file in a <video> element and capturing it in real time stutters whenever the phone
 * hiccups and loses the sound on iOS. Here the file is read directly instead: samples are demuxed,
 * decoded with WebCodecs, scaled (and rotated, for portrait phone videos), re-encoded, and sent
 * faster than real time until the display holds several seconds. The display plays from that
 * buffer, so a slow moment on the phone or the network doesn't show.
 *
 * Pause/seek start a new "epoch": an in-band marker (packet kind 3) tells the display to drop
 * what it buffered and start fresh, in order with the media packets.
 */
import { packFrames, SEQ, epochPackets } from './av-cast.js';

const KIND_VIDEO = 1;
const KIND_AUDIO = 2;
const LEAD_MS = 10_000; // how far ahead of the display's playback to send
const BUFFER_MS = 2000; // display buffer before the first picture
const KEY_EVERY_US = 3_000_000;
const WIN = 4 << 20; // read the file in 4 MB windows
const ENC_VIDEO = { vp8: 'vp8', h264: 'avc1.42E01F' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- byte sources

export function blobSource(blob) {
  return { size: blob.size, read: async (o, n) => new Uint8Array(await blob.slice(o, o + n).arrayBuffer()) };
}

/** A video URL readable by this page (CORS). Uses range requests when the server allows. */
export async function urlSource(url) {
  const res = await fetch(url, { headers: { Range: 'bytes=0-0' } });
  const total = Number((res.headers.get('Content-Range') || '').split('/')[1]);
  if (res.status === 206 && total > 0) {
    return {
      size: total,
      read: async (o, n) => {
        const r = await fetch(url, { headers: { Range: `bytes=${o}-${Math.min(total, o + n) - 1}` } });
        if (r.status !== 206 && r.status !== 200) throw new Error(`HTTP ${r.status}`);
        const b = new Uint8Array(await r.arrayBuffer());
        return r.status === 200 ? b.subarray(o, o + n) : b;
      },
    };
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return blobSource(await (res.status === 200 ? res : await fetch(url)).blob());
}

class Reader {
  constructor(src) {
    this.src = src;
    this.size = src.size;
    this.wins = [];
    this.chain = Promise.resolve();
  }

  read(off, n) {
    const p = this.chain.then(() => this._read(off, n));
    this.chain = p.catch(() => {});
    return p;
  }

  async _read(off, n) {
    for (const w of this.wins) {
      if (off >= w.off && off + n <= w.off + w.data.length) return w.data.subarray(off - w.off, off - w.off + n);
    }
    if (n > WIN / 2) return this.src.read(off, n);
    const data = await this.src.read(off, Math.min(WIN, this.size - off));
    this.wins.unshift({ off, data });
    if (this.wins.length > 3) this.wins.pop();
    return data.subarray(0, n);
  }
}

// ---------------------------------------------------------------- MP4 / MOV demuxing

const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const i32 = (b, o) => (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
const u64 = (b, o) => u32(b, o) * 2 ** 32 + u32(b, o + 4);
const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

function boxes(b, start = 0, end = b.length) {
  const out = [];
  let o = start;
  while (o + 8 <= end) {
    let len = u32(b, o);
    let hdr = 8;
    if (len === 1) { len = u64(b, o + 8); hdr = 16; } else if (len === 0) len = end - o;
    if (len < hdr) break;
    out.push({ type: fourcc(b, o + 4), start: o + hdr, end: Math.min(end, o + len) });
    o += len;
  }
  return out;
}
const child = (b, box, type) => box && boxes(b, box.start, box.end).find((x) => x.type === type);
const path = (b, box, ...types) => types.reduce((x, t) => child(b, x, t), box);

async function findMoov(rd) {
  let off = 0;
  while (off + 8 <= rd.size) {
    const h = await rd.read(off, Math.min(16, rd.size - off));
    let len = u32(h, 0);
    let hdr = 8;
    if (len === 1) { len = u64(h, 8); hdr = 16; } else if (len === 0) len = rd.size - off;
    if (len < hdr) break;
    if (fourcc(h, 4) === 'moov') return rd.src.read(off + hdr, len - hdr);
    off += len;
  }
  throw new Error('not-mp4');
}

function parseTrack(b, trak, movieScale) {
  const tkhd = child(b, trak, 'tkhd');
  const mdia = child(b, trak, 'mdia');
  const mdhd = child(b, mdia, 'mdhd');
  const hdlr = child(b, mdia, 'hdlr');
  const stbl = path(b, mdia, 'minf', 'stbl');
  if (!tkhd || !mdhd || !hdlr || !stbl) return null;
  const handler = fourcc(b, hdlr.start + 8);
  if (handler !== 'vide' && handler !== 'soun') return null;
  const scale = u32(b, mdhd.start + 4 + (b[mdhd.start] === 1 ? 16 : 8));

  let rotation = 0;
  {
    const m = tkhd.start + 4 + (b[tkhd.start] === 1 ? 32 : 20) + 16;
    const deg = Math.round((Math.atan2(i32(b, m + 4) / 65536, i32(b, m) / 65536) * 180) / Math.PI);
    rotation = ((deg % 360) + 360) % 360;
  }

  // Edit list: where the track's presentation starts
  let mediaTime = 0;
  let emptyDelay = 0;
  const elst = path(b, trak, 'edts', 'elst');
  if (elst) {
    const v1 = b[elst.start] === 1;
    const n = u32(b, elst.start + 4);
    for (let i = 0, o = elst.start + 8; i < n; i++, o += v1 ? 20 : 12) {
      const dur = v1 ? u64(b, o) : u32(b, o);
      const mt = v1 ? i32(b, o + 8) * 2 ** 32 + u32(b, o + 12) : i32(b, o + 4);
      if (mt === -1) { emptyDelay += dur / movieScale; continue; }
      mediaTime = mt;
      break;
    }
  }

  // Sample description
  const stsd = child(b, stbl, 'stsd');
  const e = stsd.start + 8;
  const format = fourcc(b, e + 4);
  const t = { kind: handler === 'vide' ? 'video' : 'audio', format, scale, rotation };
  if (t.kind === 'video') {
    t.width = u16(b, e + 32);
    t.height = u16(b, e + 34);
    const kids = boxes(b, e + 86, e + u32(b, e));
    const avcC = kids.find((x) => x.type === 'avcC');
    const hvcC = kids.find((x) => x.type === 'hvcC');
    if (avcC) {
      t.description = b.slice(avcC.start, avcC.end);
      t.codec = `${format === 'avc3' ? 'avc3' : 'avc1'}.${[1, 2, 3].map((i) => t.description[i].toString(16).padStart(2, '0')).join('')}`;
    } else if (hvcC) {
      t.description = b.slice(hvcC.start, hvcC.end);
      t.codec = hevcCodec(format === 'hev1' ? 'hev1' : 'hvc1', t.description);
    } else {
      return null;
    }
  } else {
    const ver = u16(b, e + 16);
    t.channels = u16(b, e + 24);
    t.sampleRate = u32(b, e + 32) >>> 16;
    const kidsStart = e + 36 + (ver === 1 ? 16 : ver === 2 ? 36 : 0);
    let kids = boxes(b, kidsStart, e + u32(b, e));
    const wave = kids.find((x) => x.type === 'wave');
    if (wave) kids = boxes(b, wave.start, wave.end);
    const esds = kids.find((x) => x.type === 'esds');
    if (format !== 'mp4a' || !esds) return null;
    const asc = parseEsds(b, esds);
    if (!asc) return null;
    t.description = asc;
    t.aot = asc[0] >> 3;
    t.codec = `mp4a.40.${t.aot}`;
    const sfi = ((asc[0] & 7) << 1) | (asc[1] >> 7);
    t.sfIndex = sfi;
    t.sampleRate = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350][sfi] || t.sampleRate;
    t.channels = ((asc[1] >> 3) & 15) || t.channels;
  }

  // Sample tables
  const stsz = child(b, stbl, 'stsz');
  const n = u32(b, stsz.start + 8);
  const fixed = u32(b, stsz.start + 4);
  const size = new Uint32Array(n);
  for (let i = 0; i < n; i++) size[i] = fixed || u32(b, stsz.start + 12 + i * 4);

  const stco = child(b, stbl, 'stco');
  const co64 = child(b, stbl, 'co64');
  const chunks = [];
  if (stco) for (let i = 0, c = u32(b, stco.start + 4); i < c; i++) chunks.push(u32(b, stco.start + 8 + i * 4));
  else if (co64) for (let i = 0, c = u32(b, co64.start + 4); i < c; i++) chunks.push(u64(b, co64.start + 8 + i * 8));

  const stsc = child(b, stbl, 'stsc');
  const sc = [];
  for (let i = 0, c = u32(b, stsc.start + 4); i < c; i++) {
    const o = stsc.start + 8 + i * 12;
    sc.push([u32(b, o), u32(b, o + 4)]);
  }
  const offset = new Float64Array(n);
  let si = 0;
  for (let k = 0; k < sc.length && si < n; k++) {
    const last = k + 1 < sc.length ? sc[k + 1][0] - 1 : chunks.length;
    for (let c = sc[k][0]; c <= last && si < n; c++) {
      let o = chunks[c - 1];
      for (let j = 0; j < sc[k][1] && si < n; j++) { offset[si] = o; o += size[si]; si++; }
    }
  }

  const pts = new Float64Array(n); // seconds
  const stts = child(b, stbl, 'stts');
  const ctts = child(b, stbl, 'ctts');
  let dts = 0;
  si = 0;
  for (let i = 0, c = u32(b, stts.start + 4); i < c; i++) {
    const cnt = u32(b, stts.start + 8 + i * 8);
    const delta = u32(b, stts.start + 12 + i * 8);
    for (let j = 0; j < cnt && si < n; j++, si++) { pts[si] = dts; dts += delta; }
  }
  t.duration = dts / scale + emptyDelay;
  if (ctts) {
    si = 0;
    for (let i = 0, c = u32(b, ctts.start + 4); i < c; i++) {
      const cnt = u32(b, ctts.start + 8 + i * 8);
      const off = i32(b, ctts.start + 12 + i * 8);
      for (let j = 0; j < cnt && si < n; j++, si++) pts[si] += off;
    }
  }
  for (let i = 0; i < n; i++) pts[i] = (pts[i] - mediaTime) / scale + emptyDelay;

  const key = new Uint8Array(n);
  const stss = child(b, stbl, 'stss');
  if (stss) for (let i = 0, c = u32(b, stss.start + 4); i < c; i++) key[u32(b, stss.start + 8 + i * 4) - 1] = 1;
  else key.fill(1);

  Object.assign(t, { n, offset, size, pts, key });
  return t;
}

function parseEsds(b, box) {
  let p = box.start + 4;
  const desc = () => {
    const tag = b[p++];
    let len = 0;
    for (let i = 0; i < 4; i++) {
      const x = b[p++];
      len = (len << 7) | (x & 0x7f);
      if (!(x & 0x80)) break;
    }
    return { tag, len };
  };
  let d = desc();
  if (d.tag !== 3) return null;
  p += 2;
  const flags = b[p++];
  if (flags & 0x80) p += 2;
  if (flags & 0x40) p += 1 + b[p];
  if (flags & 0x20) p += 2;
  d = desc();
  if (d.tag !== 4) return null;
  p += 13;
  d = desc();
  if (d.tag !== 5 || d.len < 2) return null;
  return b.slice(p, p + d.len);
}

function hevcCodec(prefix, c) {
  const space = ['', 'A', 'B', 'C'][c[1] >> 6];
  const tier = (c[1] >> 5) & 1 ? 'H' : 'L';
  const idc = c[1] & 31;
  let compat = u32(c, 2);
  let rev = 0;
  for (let i = 0; i < 32; i++) { rev = (rev << 1) | (compat & 1); compat >>>= 1; }
  const cons = Array.from(c.subarray(6, 12));
  while (cons.length && cons[cons.length - 1] === 0) cons.pop();
  return `${prefix}.${space}${idc}.${(rev >>> 0).toString(16)}.${tier}${c[12]}${cons.length ? `.${cons.map((x) => x.toString(16)).join('.')}` : ''}`;
}

/** Opens a file or URL source and returns its tracks. Throws 'not-mp4' for other containers. */
export async function openMedia(src) {
  const rd = new Reader(src);
  const moov = await findMoov(rd);
  const mvhd = child(moov, { start: 0, end: moov.length }, 'mvhd');
  const movieScale = mvhd ? u32(moov, mvhd.start + 4 + (moov[mvhd.start] === 1 ? 16 : 8)) : 1000;
  const tracks = boxes(moov).filter((x) => x.type === 'trak').map((tr) => parseTrack(moov, tr, movieScale)).filter(Boolean);
  const video = tracks.find((t) => t.kind === 'video' && t.n > 0);
  const audio = tracks.find((t) => t.kind === 'audio' && t.n > 0) || null;
  if (!video) throw new Error('no-video');
  return { rd, video, audio, duration: Math.max(video.duration, audio?.duration || 0) };
}

// ---------------------------------------------------------------- audio helpers

/** Streaming Catmull-Rom resampler, continuous across blocks. */
class Resampler {
  constructor(from, to, channels) {
    this.r = from / to;
    this.pos = 3;
    this.hist = Array.from({ length: channels }, () => new Float32Array(3));
  }

  process(chs) {
    const n = chs[0].length;
    const L = n + 3;
    const xs = chs.map((c, k) => {
      const x = new Float32Array(L);
      x.set(this.hist[k]);
      x.set(c, 3);
      return x;
    });
    const out = xs.map(() => new Float32Array(Math.ceil((L - this.pos) / this.r) + 1));
    let p = this.pos;
    let j = 0;
    while (Math.floor(p) + 2 < L) {
      const i = Math.floor(p);
      const t = p - i;
      for (let k = 0; k < xs.length; k++) {
        const x = xs[k];
        const a = x[i - 1];
        const b0 = x[i];
        const c = x[i + 1];
        const d = x[i + 2];
        out[k][j] = b0 + 0.5 * t * (c - a + t * (2 * a - 5 * b0 + 4 * c - d + t * (3 * (b0 - c) + d - a)));
      }
      j++;
      p += this.r;
    }
    this.pos = p - (L - 3); // the last 3 samples become the next block's history
    xs.forEach((x, k) => this.hist[k].set(x.subarray(L - 3)));
    return out.map((o) => o.subarray(0, j));
  }
}

function adtsHeader(t, len) {
  const h = new Uint8Array(7);
  const full = len + 7;
  const profile = Math.max(0, Math.min(3, t.aot - 1));
  h[0] = 0xff;
  h[1] = 0xf1;
  h[2] = (profile << 6) | (t.sfIndex << 2) | ((t.channels >> 2) & 1);
  h[3] = ((t.channels & 3) << 6) | (full >> 11);
  h[4] = (full >> 3) & 0xff;
  h[5] = ((full & 7) << 5) | 0x1f;
  h[6] = 0xfc;
  return h;
}

/** What the phone can do with this file; null when the codec path can't handle it. */
export async function canTranscode(media) {
  if (typeof VideoDecoder === 'undefined' || typeof VideoEncoder === 'undefined') return false;
  const v = media.video;
  const r = await VideoDecoder.isConfigSupported({ codec: v.codec, codedWidth: v.width, codedHeight: v.height, description: v.description }).catch(() => null);
  return Boolean(r?.supported);
}

// ---------------------------------------------------------------- the caster

export class FileCaster {
  /**
   * @param {{ send: (u8: Uint8Array) => boolean, backlog: () => number, sendControl: (o: object) => void,
   *   onStats?: (s: object) => void, onEnded?: () => void }} transport
   */
  constructor(transport) {
    this.t = transport;
    this.onStats = transport.onStats || (() => {});
    this.onEnded = transport.onEnded || (() => {});
    this.seq = SEQ;
    this.history = new Map();
    this.run = null;
    this.pos = 0;
    this.maxBitrate = 2_500_000;
    this.maxHeight = 720;
  }

  /** @param {{ media: object, caps: { video: string[], audio: string[] }, maxBitrate?: number, maxHeight?: number }} o */
  async open(o) {
    this.media = o.media;
    this.caps = o.caps;
    this.maxBitrate = o.maxBitrate || this.maxBitrate;
    this.maxHeight = o.maxHeight || this.maxHeight;
    this.bitrate = Math.min(this.maxBitrate, 1_800_000);
    this.pos = 0;
  }

  get duration() { return this.media?.duration || 0; }
  get playing() { return Boolean(this.run); }

  /** Media time (s) the display is showing now, roughly. */
  get position() {
    const r = this.run;
    if (!r) return this.pos;
    if (!r.startWall) return r.startSec;
    return Math.min(this.duration, r.startSec + Math.max(0, performance.now() - r.startWall - BUFFER_MS) / 1000);
  }

  async play(from = this.pos) {
    this._halt();
    this.pos = Math.max(0, Math.min(from, Math.max(0, this.duration - 0.5)));
    const now = performance.now();
    const run = { startSec: this.pos, vOut: [], aOut: [], startWall: 0, lastSentTs: 0, vSentAt: now, aSentAt: now };
    this.run = run;
    try {
      await this._setup(run);
    } catch (e) {
      if (this.run === run) this.run = null;
      throw e;
    }
    if (this.run !== run) return;
    this._announce();
    await wait(150); // let the description reach the display before the packets
    if (this.run !== run) return;
    this._newEpoch();
    this._feedVideo(run);
    if (run.audio) this._feedAudio(run);
    run.pumpTimer = setInterval(() => this._pump(run), 15);
    run.statsTimer = setInterval(() => this._tick(run), 1000);
  }

  pause() {
    if (!this.run) return;
    this.pos = this.position;
    this._halt();
    this._newEpoch(); // the display drops what it buffered and keeps the last picture
  }

  seek(sec) {
    const wasPlaying = Boolean(this.run);
    this.pos = sec;
    if (wasPlaying) return this.play(sec);
    this._halt();
    return undefined;
  }

  stop() {
    this._halt();
    this.media = null;
  }

  resend(seqs) {
    if (!Array.isArray(seqs)) return;
    for (const s of seqs.slice(0, 60)) for (const p of this.history.get(s) || []) this.t.send(p);
  }

  requestKey() {
    if (this.run) this.run.forceKey = true;
  }

  reannounce() {
    if (this.run) this._announce();
  }

  setMaxBitrate(b) {
    this.maxBitrate = b;
    if (this.bitrate > b && this.run) this._setBitrate(this.run, b);
  }

  // ---- internals

  _announce() {
    this.t.sendControl({ kind: 'av-config', ...this.config });
  }

  _newEpoch() {
    this.history.clear();
    const packets = epochPackets(this.config || {});
    for (let i = 0; i < 2; i++) for (const p of packets) this.t.send(p); // twice: the relay can drop one
  }

  _halt() {
    const r = this.run;
    if (!r) return;
    this.run = null;
    clearInterval(r.pumpTimer);
    clearInterval(r.statsTimer);
    for (const c of [r.vdec, r.venc, r.adec, r.aenc]) try { if (c && c.state !== 'closed') c.close(); } catch { /* closed */ }
  }

  async _setup(run) {
    const { video: v, audio: a } = this.media;
    const rot = v.rotation === 90 || v.rotation === 270;
    const dw = rot ? v.height : v.width;
    const dh = rot ? v.width : v.height;
    const maxH = this.maxHeight;
    const s = Math.min(1, maxH / dh, (maxH * 16) / 9 / dw);
    run.w = Math.max(2, Math.round((dw * s) / 2) * 2);
    run.h = Math.max(2, Math.round((dh * s) / 2) * 2);
    run.canvas = document.createElement('canvas');
    run.canvas.width = run.w;
    run.canvas.height = run.h;
    run.g = run.canvas.getContext('2d', { alpha: false });
    const srcFps = v.n / Math.max(0.1, v.duration);
    run.fps = Math.min(30, Math.round(srcFps) || 30);
    run.frameUs = 1e6 / run.fps;

    // Encoder: VP8 first (what the display decodes best), H.264 if the phone can't do VP8
    const order = ['vp8', 'h264'].filter((c) => this.caps.video.includes(c));
    for (const name of order.length ? order : ['vp8']) {
      const cfg = { codec: ENC_VIDEO[name], width: run.w, height: run.h, bitrate: this.bitrate, framerate: run.fps, latencyMode: 'quality', bitrateMode: 'variable' };
      if (name === 'h264') cfg.avc = { format: 'annexb' };
      const ok = await VideoEncoder.isConfigSupported(cfg).catch(() => null);
      if (!ok?.supported) continue;
      run.encCfg = cfg;
      run.encName = name;
      break;
    }
    if (!run.encCfg) throw new Error('no-encoder');
    run.venc = new VideoEncoder({
      output: (chunk) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        run.vOut.push({ kind: KIND_VIDEO, key: chunk.type === 'key', ts: chunk.timestamp, data });
      },
      error: (e) => console.warn('[transcode] video encoder', e),
    });
    run.venc.configure(run.encCfg);

    const vcfg = { codec: v.codec, codedWidth: v.width, codedHeight: v.height, description: v.description };
    const ok = await VideoDecoder.isConfigSupported(vcfg).catch(() => null);
    if (!ok?.supported) throw new Error('no-decoder');
    run.baseUs = run.startSec * 1e6;
    run.lastOut = null;
    run.lastKey = -Infinity;
    run.pendingFrames = 0;
    run.vdec = new VideoDecoder({
      output: (frame) => this._onDecoded(run, frame),
      error: (e) => console.warn('[transcode] video decoder', e),
    });
    run.vdec.configure(vcfg);
    // start at the keyframe at or before the start time
    let vi = 0;
    for (let i = 0; i < v.n; i++) if (v.key[i] && v.pts[i] <= run.startSec + 0.001) vi = i;
    run.vi = vi;

    this.config = {
      video: { codec: ENC_VIDEO[run.encName], name: run.encName, width: run.w, height: run.h },
      audio: null,
      buffer: BUFFER_MS,
    };

    if (a) await this._setupAudio(run, a).catch((e) => console.warn('[transcode] no audio', e));
  }

  async _setupAudio(run, a) {
    const ch = Math.min(2, a.channels || 2);
    run.ach = ch;
    // Encoder: Opus, or raw PCM if this phone has no Opus encoder
    const ocfg = { codec: 'opus', sampleRate: 48000, numberOfChannels: ch, bitrate: ch === 2 ? 96_000 : 64_000 };
    const opusOk = this.caps.audio.includes('opus') && typeof AudioEncoder !== 'undefined' &&
      (await AudioEncoder.isConfigSupported(ocfg).catch(() => null))?.supported;
    if (opusOk) {
      run.aenc = new AudioEncoder({
        output: (chunk) => {
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          run.aOut.push({ kind: KIND_AUDIO, key: true, ts: chunk.timestamp, data });
        },
        error: (e) => console.warn('[transcode] audio encoder', e),
      });
      run.aenc.configure(ocfg);
      this.config.audio = { codec: 'opus', sampleRate: 48000, channels: ch };
      run.outRate = 48000;
    } else {
      run.ach = 1;
      this.config.audio = { codec: 'pcm', sampleRate: 24000, channels: 1 };
      run.outRate = 24000;
    }
    run.outSamples = 0;
    run.firstAudioTs = null;

    // Decoder: WebCodecs if available, else the browser's audio file decoder on ADTS blocks
    const dcfg = { codec: a.codec, sampleRate: a.sampleRate, numberOfChannels: a.channels, description: a.description };
    const decOk = typeof AudioDecoder !== 'undefined' && (await AudioDecoder.isConfigSupported(dcfg).catch(() => null))?.supported;
    if (decOk) {
      run.adec = new AudioDecoder({
        output: (ad) => this._onAudioDecoded(run, ad),
        error: (e) => console.warn('[transcode] audio decoder', e),
      });
      run.adec.configure(dcfg);
    } else if (a.aot >= 1 && a.aot <= 4) {
      run.adts = true;
    } else {
      this.config.audio = null;
      return;
    }
    let ai = 0;
    while (ai < a.n && a.pts[ai] < run.startSec) ai++;
    run.ai = Math.max(0, ai - 2); // a little early: the decoder warms up, the extra is trimmed
    run.audio = a;
  }

  async _feedVideo(run) {
    const v = this.media.video;
    const rd = this.media.rd;
    while (this.run === run) {
      if (run.vi >= v.n) {
        try { await run.vdec.flush(); await run.venc.flush(); } catch { /* closed */ }
        run.vEnded = true;
        return;
      }
      if (run.vdec.decodeQueueSize > 4 || run.venc.encodeQueueSize > 3 || run.pendingFrames > 3 || run.vOut.length > 20) {
        await wait(8);
        continue;
      }
      const i = run.vi++;
      let data;
      try {
        data = await rd.read(v.offset[i], v.size[i]);
      } catch (e) {
        console.warn('[transcode] read failed', e);
        run.vEnded = true;
        return;
      }
      if (this.run !== run) return;
      run.vFedTs = v.pts[i];
      try {
        run.vdec.decode(new EncodedVideoChunk({ type: v.key[i] ? 'key' : 'delta', timestamp: Math.round(v.pts[i] * 1e6), data }));
      } catch (e) {
        console.warn('[transcode] decode failed', e);
      }
    }
  }

  _onDecoded(run, frame) {
    const t = frame.timestamp;
    if (this.run !== run || t < run.baseUs - 1000 || (run.lastOut !== null && t - run.lastOut < run.frameUs * 0.9)) {
      frame.close();
      return;
    }
    run.lastOut = t;
    const { g, w, h } = run;
    const rot = this.media.video.rotation;
    if (rot === 90) { g.setTransform(0, 1, -1, 0, w, 0); g.drawImage(frame, 0, 0, h, w); }
    else if (rot === 180) { g.setTransform(-1, 0, 0, -1, w, h); g.drawImage(frame, 0, 0, w, h); }
    else if (rot === 270) { g.setTransform(0, -1, 1, 0, 0, h); g.drawImage(frame, 0, 0, h, w); }
    else { g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(frame, 0, 0, w, h); }
    frame.close();
    const ts = Math.round(t - run.baseUs);
    let vf;
    try {
      vf = new VideoFrame(run.canvas, { timestamp: ts, duration: Math.round(run.frameUs) });
    } catch {
      return;
    }
    const key = run.forceKey || ts - run.lastKey >= KEY_EVERY_US;
    if (key) {
      run.forceKey = false;
      run.lastKey = ts;
    }
    try {
      if (run.venc.state === 'configured') run.venc.encode(vf, { keyFrame: key });
    } catch (e) {
      console.warn('[transcode] encode failed', e);
    }
    vf.close();
  }

  async _feedAudio(run) {
    const a = run.audio;
    const rd = this.media.rd;
    while (this.run === run) {
      if (run.ai >= a.n) {
        if (run.adec) try { await run.adec.flush(); await run.aenc?.flush(); } catch { /* closed */ }
        else if (run.aenc) try { await run.aenc.flush(); } catch { /* closed */ }
        run.aEnded = true;
        return;
      }
      // Stay about as far along as the video so neither waits on the other
      const ahead = a.pts[run.ai] - (run.vEnded ? Infinity : (run.vFedTs ?? run.startSec));
      if (ahead > 1 || run.aOut.length > 150 || (run.adec && run.adec.decodeQueueSize > 20) || (run.aenc && run.aenc.encodeQueueSize > 20)) {
        await wait(10);
        continue;
      }
      try {
        if (run.adec) {
          const i = run.ai++;
          const data = await rd.read(a.offset[i], a.size[i]);
          if (this.run !== run) return;
          run.adec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(a.pts[i] * 1e6), data }));
        } else {
          await this._adtsBlock(run);
        }
      } catch (e) {
        console.warn('[transcode] audio failed', e);
        run.aEnded = true;
        return;
      }
    }
  }

  /** No WebCodecs audio decoder (older iOS): decode ~5 s of AAC at a time as an ADTS file. */
  async _adtsBlock(run) {
    const a = run.audio;
    const rd = this.media.rd;
    const start = run.ai;
    const pre = Math.max(0, start - 2);
    const end = Math.min(a.n, start + 220);
    const parts = [];
    let total = 0;
    for (let i = pre; i < end; i++) {
      const d = await rd.read(a.offset[i], a.size[i]);
      parts.push(adtsHeader(a, d.length), d.slice());
      total += d.length + 7;
    }
    if (this.run !== run) return;
    const buf = new Uint8Array(total);
    let o = 0;
    for (const p of parts) { buf.set(p, o); o += p.length; }
    const Off = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ctx = new Off(run.ach, 1, 48000);
    const ab = await new Promise((res, rej) => {
      const p = ctx.decodeAudioData(buf.buffer, res, rej);
      if (p?.then) p.then(res, rej);
    });
    run.ai = end;
    const t0 = a.pts[start];
    const t1 = end < a.n ? a.pts[end] : a.duration;
    const drop = Math.round((t0 - a.pts[pre]) * 48000);
    const want = Math.max(0, Math.round((t1 - t0) * 48000));
    const chs = [];
    for (let c = 0; c < run.ach; c++) {
      const src = ab.getChannelData(Math.min(c, ab.numberOfChannels - 1));
      const out = new Float32Array(want);
      out.set(src.subarray(drop, drop + want));
      chs.push(out);
    }
    this._pcmOut(run, chs, 48000, Math.round(t0 * 1e6));
  }

  _onAudioDecoded(run, ad) {
    if (this.run !== run) { ad.close(); return; }
    const n = ad.numberOfFrames;
    const chs = [];
    for (let c = 0; c < run.ach; c++) {
      const x = new Float32Array(n);
      try {
        ad.copyTo(x, { planeIndex: Math.min(c, ad.numberOfChannels - 1), format: 'f32-planar' });
      } catch {
        // interleaved-only implementations: pull everything and split
        const all = new Float32Array(n * ad.numberOfChannels);
        ad.copyTo(all, { planeIndex: 0, format: 'f32' });
        const cc = Math.min(c, ad.numberOfChannels - 1);
        for (let i = 0; i < n; i++) x[i] = all[i * ad.numberOfChannels + cc];
      }
      chs.push(x);
    }
    const rate = ad.sampleRate;
    const ts = ad.timestamp;
    ad.close();
    this._pcmOut(run, chs, rate, ts);
  }

  /** PCM at its media timestamp -> trimmed to the start, resampled, encoded on a continuous clock. */
  _pcmOut(run, chs, rate, tsUs) {
    let k = 0;
    if (tsUs < run.baseUs) k = Math.round(((run.baseUs - tsUs) / 1e6) * rate);
    if (k >= chs[0].length) return;
    if (k) chs = chs.map((x) => x.subarray(k));
    if (run.firstAudioTs === null) run.firstAudioTs = Math.max(0, tsUs + (k / rate) * 1e6 - run.baseUs);
    if (run.ach === 1 && chs.length > 1) chs = [chs[0]];
    if (!run.resampler || run.resRate !== rate) {
      run.resampler = rate === run.outRate ? null : new Resampler(rate, run.outRate, chs.length);
      run.resRate = rate;
    }
    const out = run.resampler ? run.resampler.process(chs) : chs;
    const n = out[0].length;
    if (!n) return;
    const ts = Math.round(run.firstAudioTs + (run.outSamples / run.outRate) * 1e6);
    run.outSamples += n;
    if (run.aenc) {
      const data = new Float32Array(n * out.length);
      out.forEach((x, c) => data.set(x, c * n));
      try {
        const ad = new AudioData({ format: 'f32-planar', sampleRate: run.outRate, numberOfFrames: n, numberOfChannels: out.length, timestamp: ts, data });
        if (run.aenc.state === 'configured') run.aenc.encode(ad);
        ad.close();
      } catch (e) {
        console.warn('[transcode] audio encode failed', e);
      }
    } else {
      // PCM, in 40 ms packets
      const step = run.outRate / 25;
      for (let i = 0; i < n; i += step) {
        const part = out[0].subarray(i, i + step);
        const pcm = new Int16Array(part.length);
        for (let j = 0; j < part.length; j++) pcm[j] = Math.max(-1, Math.min(1, part[j])) * 32767;
        run.aOut.push({ kind: KIND_AUDIO, key: true, ts: ts + Math.round((i / run.outRate) * 1e6), data: new Uint8Array(pcm.buffer) });
      }
    }
  }

  /** Sends encoded frames in timestamp order, up to LEAD_MS ahead of what the display shows. */
  _pump(run) {
    if (this.run !== run) return;
    const now = performance.now();
    const limit = Math.max(200_000, this.bitrate / 8);
    for (let guard = 0; guard < 200; guard++) {
      const v = run.vOut[0];
      const a = run.aOut[0];
      const vDone = run.vEnded && !v;
      const aDone = !run.audio || (run.aEnded && !a);
      let item = null;
      if (v && a) item = v.ts <= a.ts ? v : a;
      else if (v && (aDone || now - (run.aSentAt || 0) > 1500)) item = v;
      else if (a && (vDone || now - (run.vSentAt || 0) > 1500)) item = a;
      if (!item) {
        if (vDone && aDone && !run.ended) {
          run.ended = true;
          const left = run.lastSentTs / 1000 - (now - run.startWall - BUFFER_MS);
          setTimeout(() => { if (this.run === run) { this.pos = this.duration; this._halt(); this.onEnded(); } }, Math.max(0, left) + 300);
        }
        return;
      }
      const playMs = run.startWall ? now - run.startWall - BUFFER_MS : -BUFFER_MS;
      if (item.ts / 1000 > playMs + LEAD_MS) return;
      if (this.t.backlog() > limit) { run.linkBound = true; return; }
      (item === v ? run.vOut : run.aOut).shift();
      if (!run.startWall) run.startWall = now;
      if (item === v) run.vSentAt = now; else run.aSentAt = now;
      run.lastSentTs = Math.max(run.lastSentTs, item.ts);
      const seq = this.seq[item.kind]++ >>> 0;
      const packets = packFrames(item.kind, item.key, seq, item.ts, item.data);
      if (item.kind === KIND_VIDEO) {
        this.history.set(seq, packets);
        this.history.delete(seq - 600);
        run.frames = (run.frames || 0) + 1;
      }
      for (const p of packets) {
        this.t.send(p);
        run.bytes = (run.bytes || 0) + p.byteLength;
      }
    }
  }

  _setBitrate(run, b) {
    this.bitrate = Math.round(b);
    if (!run.venc || run.venc.state !== 'configured') return;
    run.encCfg = { ...run.encCfg, bitrate: this.bitrate };
    try {
      run.venc.configure(run.encCfg);
      run.forceKey = true;
    } catch { /* keep going at the old rate */ }
  }

  _tick(run) {
    if (this.run !== run) return;
    const now = performance.now();
    const lead = run.startWall ? run.lastSentTs / 1000 - (now - run.startWall - BUFFER_MS) : 0;
    // The link decides the bitrate. When packets queue up, measure what actually got through this
    // second and aim the video at 75% of it (less the audio); raise it while the display holds plenty.
    const backlog = this.t.backlog();
    const throughput = Math.max(0, ((run.bytes || 0) - (backlog - (run.prevBacklog || 0))) * 8);
    run.prevBacklog = backlog;
    if (run.linkBound && run.startWall && lead < 8000) {
      const fit = Math.max(250_000, Math.min(this.maxBitrate, throughput * 0.75 - (this.config.audio ? 100_000 : 0)));
      // still draining: the encoder overshoots on busy pictures, so keep stepping down
      const want = lead < 3000 ? Math.max(250_000, Math.min(fit, this.bitrate * 0.8)) : fit;
      if (want < this.bitrate * 0.9) this._setBitrate(run, want);
    } else if (lead > 6000 && this.bitrate < this.maxBitrate) {
      this._setBitrate(run, Math.min(this.maxBitrate, this.bitrate * 1.2));
    }
    run.linkBound = false;
    this.onStats({
      codec: run.encName,
      audio: this.config.audio?.codec,
      width: run.w,
      height: run.h,
      fps: run.fps,
      sentFps: run.frames || 0,
      kbps: Math.round(((run.bytes || 0) * 8) / 1000),
      target: this.bitrate,
      lead: Math.max(0, lead / 1000),
      position: this.position,
      duration: this.duration,
    });
    run.frames = 0;
    run.bytes = 0;
  }
}
