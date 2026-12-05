/**
 * WebRTC Perfect Negotiation peer session for low-latency screen mirroring,
 * live camera streaming, high-resolution chunked photo casting, and remote control.
 */

export class CastPeerSession {
  /**
   * @param {{
   *   role: 'receiver' | 'sender',
   *   signaling: import('./signaling.js').EncryptedSignaling,
   *   iceServers: RTCIceServer[],
   *   lockAfterPair?: boolean,
   *   onConnectionState?: (state: string) => void,
   *   onRemotePeerPaired?: (remotePeerId: string, deviceName?: string) => void,
   *   onRemoteStream?: (stream: MediaStream | null) => void,
   *   onControlMessage?: (msg: object) => void,
   *   onStats?: (stats: object) => void,
   * }} opts
   */
  constructor(opts) {
    this.role = opts.role;
    this.polite = opts.role === 'receiver';
    this.signaling = opts.signaling;
    this.iceServers = opts.iceServers;
    this.lockAfterPair = opts.lockAfterPair !== false;

    this.onConnectionState = opts.onConnectionState || (() => {});
    this.onRemotePeerPaired = opts.onRemotePeerPaired || (() => {});
    this.onRemoteStream = opts.onRemoteStream || (() => {});
    this.onControlMessage = opts.onControlMessage || (() => {});
    this.onStats = opts.onStats || (() => {});
    this.onLinkInfo = opts.onLinkInfo || (() => {});
    // WebCodecs media path: binary packets over a 'qrcast-av' DataChannel, or through the relay
    this.onAvPacket = opts.onAvPacket || null;
    this.avDc = null;
    // Receiver-only: extra ICE servers (e.g. TURN) shared with the phone inside the encrypted 'ready'
    this.shareIceServers = Array.isArray(opts.shareIceServers) ? opts.shareIceServers : [];
    this.linkTimer = null;
    // Set when the display reports it can't render our video codec; sticks for this session.
    this.forceVp8 = false;

    this.pc = null;
    this.dc = null;
    this.remotePeerId = null;
    this.makingOffer = false;
    this.pendingNegotiation = false;
    this.ignoreOffer = false;
    this.isSettingRemoteAnswerPending = false;
    this.activeSenders = [];
    this.remoteStream = null;
    this.statsTimer = null;
    this.prevBytes = 0;
    this.prevStatsTs = 0;
    this.helloTimer = null;
    this.reconnectTimer = null;
    this.closed = false;
  }

  start() {
    this._createPeerConnection();

    if (this.role === 'sender') {
      // Sender creates the reliable control DataChannel so the P2P link comes up
      // immediately on QR scan (even before the user picks Mirror/Camera/Media).
      const dc = this.pc.createDataChannel('qrcast-control', { ordered: true });
      this._attachDataChannel(dc);
      this._attachAvChannel(this.pc.createDataChannel('qrcast-av', { ordered: true }));

      // Announce presence until receiver acknowledges
      const sendHello = () => {
        if (this.closed || this.remotePeerId) return;
        this.signaling.send('hello', {
          role: 'sender',
          device: detectDeviceLabel(),
        });
      };
      sendHello();
      this.helloTimer = setInterval(sendHello, 1800);
    }
  }

  /**
   * Handle an already-authenticated signaling message from EncryptedSignaling.
   */
  async handleSignal(msg) {
    if (this.closed) return;

    // Enforce 1-to-1 private lock once paired on receiver
    if (this.role === 'receiver' && this.lockAfterPair && this.remotePeerId && msg.from !== this.remotePeerId) {
      if (msg.type === 'hello') {
        await this.signaling.send('busy', { target: msg.from });
      }
      return;
    }

    if (msg.type === 'busy' && this.role === 'sender') {
      if (!msg.data?.target || msg.data.target === this.signaling.peerId) {
        this.onConnectionState('busy');
      }
      return;
    }

    if (msg.type === 'bye') {
      if (msg.from === this.remotePeerId) {
        this.onConnectionState('peer-disconnected');
        if (this.role === 'receiver') {
          this.resetForNextPeer();
        }
      }
      return;
    }

    // Control messages that came through the relay because the direct link is down
    if (msg.type === 'ctl') {
      if (msg.from === this.remotePeerId && msg.data && typeof msg.data === 'object') this._handleControl(msg.data);
      return;
    }

    if (msg.type === 'hello' && this.role === 'receiver') {
      this.remotePeerId = msg.from;
      // The phone may bring its own TURN relay (e.g. configured in the iPhone app): use it here too.
      this._addIceServers(msg.data?.iceServers);
      this.onRemotePeerPaired(msg.from, msg.data?.device || 'Phone');
      this._armLinkTimer();
      await this.signaling.send('ready', { target: msg.from, iceServers: this.shareIceServers });
      return;
    }

    if (msg.type === 'ready' && this.role === 'sender') {
      if (!this.remotePeerId) {
        this.remotePeerId = msg.from;
        clearInterval(this.helloTimer);
        this._addIceServers(msg.data?.iceServers);
        this.onRemotePeerPaired(msg.from, 'Display');
        this._armLinkTimer();
        await this._negotiate();
      }
      return;
    }

    if (!this.pc) return;

    if (msg.type === 'description') {
      const description = msg.data?.description;
      if (!description) return;
      try {
        const readyForOffer =
          !this.makingOffer &&
          (this.pc.signalingState === 'stable' || this.isSettingRemoteAnswerPending);
        const offerCollision = description.type === 'offer' && !readyForOffer;

        this.ignoreOffer = !this.polite && offerCollision;
        if (this.ignoreOffer) return;

        this.isSettingRemoteAnswerPending = description.type === 'answer';
        await this.pc.setRemoteDescription(description);
        this.isSettingRemoteAnswerPending = false;

        if (description.type === 'offer') {
          await this.pc.setLocalDescription();
          await this.signaling.send('description', {
            description: this.pc.localDescription,
          });
        }
      } catch (err) {
        console.warn('[WebRTC] description error:', err);
      }
      return;
    }

    if (msg.type === 'candidate') {
      const candidate = msg.data?.candidate;
      if (!candidate) return;
      try {
        await this.pc.addIceCandidate(candidate);
      } catch (err) {
        if (!this.ignoreOffer) {
          console.warn('[WebRTC] ICE candidate error:', err);
        }
      }
    }
  }

  /**
   * Sender: attach a MediaStream (screen mirror, camera, or captured video) to cast.
   * Replaces any previously attached media stream cleanly.
   * @param {MediaStream | null} stream
   * @param {{ maxBitrate?: number, degradation?: RTCDegradationPreference, contentHint?: string, preferH264?: boolean }} [opts]
   */
  async setOutboundStream(stream, opts = {}) {
    if (!this.pc) return;

    const maxBitrate = opts.maxBitrate || 6_000_000;
    const degradation = opts.degradation || 'balanced';
    const preferH264 = opts.preferH264 !== false;

    // Remove previous senders
    for (const sender of this.activeSenders) {
      try {
        this.pc.removeTrack(sender);
      } catch {
        // ignore
      }
    }
    this.activeSenders = [];

    if (stream) {
      // Add all tracks synchronously first so audio + video negotiate together cleanly
      const added = [];
      for (const track of stream.getTracks()) {
        if (track.kind === 'video' && 'contentHint' in track) {
          try {
            track.contentHint = opts.contentHint || track.contentHint || 'motion';
          } catch {
            // ignore
          }
        }
        const sender = this.pc.addTrack(track, stream);
        this.activeSenders.push(sender);
        added.push({ track, sender });

        // Prefer H.264 so phones use their hardware video encoder instead of slow software VP8/VP9.
        // Must run synchronously before the queued negotiationneeded offer is created.
        if (track.kind === 'video' && this.forceVp8) {
          this._preferVp8(sender);
        } else if (track.kind === 'video' && preferH264) {
          this._preferH264(sender);
        }
      }

      for (const { track, sender } of added) {
        if (track.kind === 'video' && sender.getParameters && sender.setParameters) {
          try {
            const params = sender.getParameters();
            if (!params.encodings || params.encodings.length === 0) {
              params.encodings = [{}];
            }
            params.encodings[0].maxBitrate = maxBitrate;
            params.degradationPreference = degradation;
            await sender.setParameters(params);
          } catch {
            // Optional hint; ignore on browsers that disallow setParameters here
          }
        }
      }
    }
  }

  /** Put VP8 first and drop H.264 entirely: every Chromium build can decode VP8 in software. */
  _preferVp8(sender) {
    try {
      const transceiver = this.pc.getTransceivers().find((t) => t.sender === sender);
      if (!transceiver?.setCodecPreferences || typeof RTCRtpReceiver?.getCapabilities !== 'function') return false;
      const caps = RTCRtpReceiver.getCapabilities('video');
      if (!caps?.codecs?.length) return false;
      const vp8 = caps.codecs.filter((c) => /vp8/i.test(c.mimeType));
      if (vp8.length === 0) return false;
      const rest = caps.codecs.filter((c) => !/vp8|h264/i.test(c.mimeType));
      transceiver.setCodecPreferences([...vp8, ...rest]);
      return true;
    } catch {
      return false;
    }
  }

  /** Sender: the display can't show our video; renegotiate with VP8. */
  async _fallbackToVp8() {
    if (this.role !== 'sender' || this.forceVp8 || !this.pc) return;
    this.forceVp8 = true;
    let changed = false;
    for (const sender of this.activeSenders) {
      if (sender.track?.kind === 'video') changed = this._preferVp8(sender) || changed;
    }
    if (changed) await this._negotiate();
  }

  _preferH264(sender) {
    try {
      const transceiver = this.pc.getTransceivers().find((t) => t.sender === sender);
      if (!transceiver?.setCodecPreferences || typeof RTCRtpReceiver?.getCapabilities !== 'function') return;
      const caps = RTCRtpReceiver.getCapabilities('video');
      if (!caps?.codecs?.length) return;
      const h264 = caps.codecs.filter((c) => /h264/i.test(c.mimeType));
      if (h264.length === 0) return;
      // Constrained-baseline (profile-level-id 42e0xx) has the widest hardware support
      h264.sort((a, b) => {
        const score = (c) => (/profile-level-id=42e0/i.test(c.sdpFmtpLine || '') ? 0 : 1);
        return score(a) - score(b);
      });
      const rest = caps.codecs.filter((c) => !/h264/i.test(c.mimeType));
      transceiver.setCodecPreferences([...h264, ...rest]);
    } catch {
      // Codec preference is an optimization only
    }
  }

  /**
   * Send a structured control/media/board message over the encrypted DataChannel.
   * @param {object} obj
   * @returns {boolean}
   */
  sendControl(obj) {
    if (!this.dc || this.dc.readyState !== 'open') {
      // No direct link: small control messages still reach the paired peer through the relay.
      if (this.remotePeerId && !this.closed) {
        this.signaling.send('ctl', obj);
        return true;
      }
      return false;
    }
    try {
      this.dc.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  /** True when media packets go straight to the peer (else they go through the relay). */
  get avDirect() {
    return this.avDc?.readyState === 'open';
  }

  /** Send one binary media packet: direct DataChannel if open, otherwise the encrypted relay. */
  sendAv(u8) {
    if (this.avDirect) {
      try {
        this.avDc.send(u8);
        return true;
      } catch {
        return false;
      }
    }
    return this.remotePeerId ? this.signaling.sendAv(u8) : false;
  }

  avBacklog() {
    return this.avDirect ? this.avDc.bufferedAmount : this.signaling.avBacklog();
  }

  /**
   * Send a large base64 data URL (e.g., high-res photo) in 16KB DataChannel chunks
   * with backpressure control so it never overflows SCTP send buffers.
   * @param {{ id: string, name: string, mime: string, dataUrl: string }} photo
   * @param {(progress: number) => void} [onProgress]
   */
  async sendPhotoChunked(photo, onProgress) {
    if (!this.dc || this.dc.readyState !== 'open') {
      throw new Error('Display connection is not ready');
    }
    const chunkSize = 14000;
    const total = Math.ceil(photo.dataUrl.length / chunkSize);

    this.sendControl({
      kind: 'photo-start',
      id: photo.id,
      name: photo.name,
      mime: photo.mime,
      total,
    });

    for (let i = 0; i < total; i++) {
      // Respect DataChannel backpressure
      while (this.dc && this.dc.bufferedAmount > 256 * 1024) {
        await new Promise((r) => setTimeout(r, 15));
      }
      if (!this.dc || this.dc.readyState !== 'open') {
        throw new Error('Connection lost while sending photo');
      }
      const chunk = photo.dataUrl.slice(i * chunkSize, (i + 1) * chunkSize);
      this.sendControl({
        kind: 'photo-chunk',
        id: photo.id,
        index: i,
        chunk,
      });
      if (onProgress) onProgress((i + 1) / total);
    }

    this.sendControl({ kind: 'photo-end', id: photo.id });
  }

  /**
   * Gracefully notify peer and shut down WebRTC resources.
   */
  async disconnect() {
    if (this.closed) return;
    try {
      this.sendControl({ kind: 'bye' });
      await this.signaling.send('bye', {});
    } catch {
      // ignore
    }
    this.close();
  }

  /**
   * Receiver-side reset when a paired phone leaves, ready for the next scan
   * without forcing a page reload.
   */
  resetForNextPeer() {
    this._stopStats();
    this._clearLinkTimer();
    this.remotePeerId = null;
    this.remoteStream = null;
    this.onRemoteStream(null);
    if (this.avDc) {
      try { this.avDc.close(); } catch { /* ignore */ }
      this.avDc = null;
    }
    if (this.dc) {
      try { this.dc.close(); } catch { /* ignore */ }
      this.dc = null;
    }
    if (this.pc) {
      try { this.pc.close(); } catch { /* ignore */ }
      this.pc = null;
    }
    if (!this.closed) {
      this._createPeerConnection();
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.helloTimer);
    clearTimeout(this.reconnectTimer);
    this._clearLinkTimer();
    this._stopStats();
    if (this.avDc) {
      try { this.avDc.close(); } catch { /* ignore */ }
      this.avDc = null;
    }
    if (this.dc) {
      try { this.dc.close(); } catch { /* ignore */ }
      this.dc = null;
    }
    if (this.pc) {
      try { this.pc.close(); } catch { /* ignore */ }
      this.pc = null;
    }
  }

  _createPeerConnection() {
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      bundlePolicy: 'max-bundle',
    });
    this.pc = pc;
    this.activeSenders = [];
    this.remoteStream = new MediaStream();

    pc.onnegotiationneeded = async () => {
      if (!this.remotePeerId) return;
      await this._negotiate();
    };

    pc.onicecandidate = ({ candidate }) => {
      if (candidate && this.remotePeerId) {
        this.signaling.send('candidate', { candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      this.onConnectionState(state);
      if (state === 'connected') {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        this._clearLinkTimer();
        this._startStats();
        this._reportLinkInfo(pc);
      } else if (state === 'failed') {
        clearTimeout(this.reconnectTimer);
        if (this.role === 'sender' && pc.restartIce) {
          pc.restartIce();
        }
      } else if (state === 'disconnected') {
        this._stopStats();
        if (this.role === 'sender' && pc.restartIce && !this.reconnectTimer) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.closed && this.pc === pc && pc.connectionState === 'disconnected') {
              try { pc.restartIce(); } catch { /* ignore */ }
            }
          }, 2500);
        }
      } else if (state === 'closed') {
        clearTimeout(this.reconnectTimer);
        this._stopStats();
      }
    };

    pc.ondatachannel = (evt) => {
      if (evt.channel.label === 'qrcast-av') this._attachAvChannel(evt.channel);
      else this._attachDataChannel(evt.channel);
    };

    pc.ontrack = (evt) => {
      const stream = evt.streams && evt.streams[0] ? evt.streams[0] : this.remoteStream;
      if (stream === this.remoteStream && !this.remoteStream.getTrackById(evt.track.id)) {
        this.remoteStream.addTrack(evt.track);
      }
      evt.track.onunmute = () => {
        this.onRemoteStream(stream);
      };
      evt.track.onended = () => {
        if (stream.getTracks().every((t) => t.readyState === 'ended')) {
          this.onRemoteStream(null);
        }
      };
      // Remote tracks start muted until media actually flows. Wait for that so the display keeps
      // showing link status instead of switching to a black video stage that may never get frames.
      if (!evt.track.muted) this.onRemoteStream(stream);
    };
  }

  async _negotiate() {
    if (!this.pc) return;
    if (this.makingOffer) {
      this.pendingNegotiation = true;
      return;
    }
    try {
      this.makingOffer = true;
      this.pendingNegotiation = false;
      await this.pc.setLocalDescription();
      await this.signaling.send('description', {
        description: this.pc.localDescription,
      });
    } catch (err) {
      console.warn('[WebRTC] negotiation error:', err);
    } finally {
      this.makingOffer = false;
      if (this.pendingNegotiation && !this.closed && this.pc) {
        this.pendingNegotiation = false;
        this._negotiate();
      }
    }
  }

  /** Merge ICE servers shared by the other side (TURN relays) into the live connection. */
  _addIceServers(shared) {
    if (!Array.isArray(shared) || shared.length === 0 || !this.pc?.setConfiguration) return;
    try {
      const cfg = this.pc.getConfiguration();
      const valid = shared.filter((s) => s && (typeof s.urls === 'string' || Array.isArray(s.urls)));
      this.pc.setConfiguration({ ...cfg, iceServers: [...valid, ...(cfg.iceServers || [])] });
    } catch (err) {
      console.warn('[WebRTC] could not apply shared ICE servers:', err);
    }
  }

  /** Report a clear failure if the direct P2P link hasn't come up shortly after pairing. */
  _armLinkTimer(ms = 15000) {
    this._clearLinkTimer();
    this.linkTimer = setTimeout(() => {
      this.linkTimer = null;
      if (this.closed || !this.pc) return;
      const st = this.pc.connectionState;
      if (st !== 'connected') this.onConnectionState('link-timeout');
    }, ms);
  }

  _clearLinkTimer() {
    if (this.linkTimer) {
      clearTimeout(this.linkTimer);
      this.linkTimer = null;
    }
  }

  /** Find which ICE path won: host (same network), srflx (through NAT), or relay (TURN). */
  async _reportLinkInfo(pc) {
    try {
      const report = await pc.getStats();
      let pair = null;
      report.forEach((st) => {
        if (st.type === 'transport' && st.selectedCandidatePairId) pair = report.get(st.selectedCandidatePairId);
      });
      if (!pair) {
        report.forEach((st) => {
          if (!pair && st.type === 'candidate-pair' && st.state === 'succeeded' && st.nominated) pair = st;
        });
      }
      if (!pair) return;
      const local = report.get(pair.localCandidateId)?.candidateType || 'unknown';
      const remote = report.get(pair.remoteCandidateId)?.candidateType || 'unknown';
      this.onLinkInfo({ local, remote, relayed: local === 'relay' || remote === 'relay' });
    } catch {
      // diagnostics only
    }
  }

  _attachDataChannel(dc) {
    this.dc = dc;
    dc.onopen = () => {
      this.onConnectionState('connected');
    };
    dc.onclose = () => {
      if (!this.closed && this.pc?.connectionState !== 'connected') {
        this.onConnectionState('disconnected');
      }
    };
    dc.onmessage = (evt) => {
      try {
        this._handleControl(JSON.parse(evt.data));
      } catch {
        // ignore malformed control packets
      }
    };
  }

  _handleControl(msg) {
    if (msg?.kind === 'codec-fallback') {
      this._fallbackToVp8();
      return;
    }
    if (msg?.kind === 'bye') {
      this.onConnectionState('peer-disconnected');
      if (this.role === 'receiver') {
        this.resetForNextPeer();
      }
      return;
    }
    this.onControlMessage(msg);
  }

  _attachAvChannel(dc) {
    this.avDc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 64 * 1024;
    dc.onopen = () => this.onControlMessage({ kind: 'av-link', direct: true });
    dc.onmessage = (evt) => {
      if (this.onAvPacket && evt.data instanceof ArrayBuffer) this.onAvPacket(new Uint8Array(evt.data));
    };
  }

  _startStats() {
    this._stopStats();
    this.prevBytes = 0;
    this.prevStatsTs = 0;

    this.statsTimer = setInterval(async () => {
      if (!this.pc || this.pc.connectionState !== 'connected') return;
      try {
        const report = await this.pc.getStats();
        let width = 0;
        let height = 0;
        let fps = 0;
        let rttMs = null;
        let bytes = 0;
        let ts = 0;
        let codecId = null;
        let framesDecoded = null;
        let framesReceived = null;

        report.forEach((stat) => {
          if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
            width = stat.frameWidth || width;
            height = stat.frameHeight || height;
            fps = Math.round(stat.framesPerSecond || fps);
            bytes = stat.bytesReceived || 0;
            ts = stat.timestamp || 0;
            codecId = stat.codecId || codecId;
            framesDecoded = stat.framesDecoded ?? framesDecoded;
            framesReceived = stat.framesReceived ?? framesReceived;
          } else if (stat.type === 'outbound-rtp' && stat.kind === 'video') {
            width = stat.frameWidth || width;
            height = stat.frameHeight || height;
            fps = Math.round(stat.framesPerSecond || fps);
            bytes = stat.bytesSent || 0;
            ts = stat.timestamp || 0;
            codecId = stat.codecId || codecId;
          } else if (stat.type === 'candidate-pair' && stat.state === 'succeeded') {
            if (typeof stat.currentRoundTripTime === 'number') {
              rttMs = Math.round(stat.currentRoundTripTime * 1000);
            }
          }
        });

        let kbps = 0;
        if (bytes > 0 && this.prevStatsTs > 0 && ts > this.prevStatsTs) {
          const dtSec = (ts - this.prevStatsTs) / 1000;
          kbps = Math.max(0, Math.round(((bytes - this.prevBytes) * 8) / dtSec / 1000));
        }
        if (bytes > 0) {
          this.prevBytes = bytes;
          this.prevStatsTs = ts;
        }

        const codec = codecId ? (report.get(codecId)?.mimeType || '').replace(/^video\//i, '') : '';
        this.onStats({ width, height, fps, rttMs, kbps, codec, bytes, framesDecoded, framesReceived });
      } catch {
        // ignore transient stats error
      }
    }, 2000);
  }

  _stopStats() {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }
}

function detectDeviceLabel() {
  const ua = navigator.userAgent || '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android Phone';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows PC';
  if (/Linux/i.test(ua)) return 'Linux Device';
  return 'Mobile Device';
}
