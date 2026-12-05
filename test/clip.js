/**
 * Shared test clip: 10 s of Big Buck Bunny (640x360, 24 fps), the standard open test movie.
 * vp8-<kbps>.ivf (VP8 at several bitrates, keyframes every 48 frames) and clip.ogg (Opus) feed the
 * streaming lab; the other formats are for the A/V tests.
 * Raw H.264 (Annex B) and IVF (VP8) so pages can decode it with WebCodecs, without <video>.
 */
export const CLIP_FPS = 24;
export const CLIP_CREDIT = 'Big Buck Bunny © Blender Foundation · peach.blender.org · CC BY 3.0';

// ---------- containers: raw H.264 (Annex B) and IVF (VP8) ----------

/** Splits an Annex B H.264 stream into access units (one per frame) using AUD NAL units. */
export function parseAnnexB(buf) {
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

export function parseIvf(buf) {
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

/**
 * Loops the VP8 clip through a VideoDecoder and hands out one frame per call to next(), for use
 * as a live source. Keeps a few decoded frames ready; returns null until the first one is ready.
 */
export class ClipSource {
  static async load(url = new URL(`./media/vp8-900.ivf${new URL(import.meta.url).search}`, import.meta.url)) {
    const frames = parseIvf(await (await fetch(url)).arrayBuffer());
    const src = new ClipSource(frames);
    await src.ready;
    return src;
  }

  constructor(frames) {
    this.frames = frames;
    this.feed = 0; // next chunk to decode (wraps around)
    this.ts = 0; // running timestamp so the decoder never sees time go backwards
    this.queue = [];
    this.last = null;
    this.dec = new VideoDecoder({
      output: (f) => { this.queue.push(f); this._resolve?.(); },
      error: (e) => console.warn('clip decode error', e),
    });
    this.dec.configure({ codec: 'vp8', optimizeForLatency: true });
    this.ready = new Promise((r) => { this._resolve = r; });
    this.pump();
  }

  pump() {
    while (this.dec.state === 'configured' && this.queue.length + this.dec.decodeQueueSize < 6) {
      const f = this.frames[this.feed];
      this.dec.decode(new EncodedVideoChunk({ type: f.key ? 'key' : 'delta', timestamp: this.ts, data: f.data }));
      this.ts += Math.round(1e6 / CLIP_FPS);
      this.feed = (this.feed + 1) % this.frames.length;
    }
  }

  /** The next frame of the loop (owned by the source: draw it, don't close it). */
  next() {
    if (this.queue.length) {
      this.last?.close();
      this.last = this.queue.shift();
    }
    this.pump();
    return this.last;
  }

  close() {
    this.queue.forEach((f) => f.close());
    this.last?.close();
    try { this.dec.close(); } catch { /* already closed */ }
  }
}
