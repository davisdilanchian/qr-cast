/**
 * Multi-transport, end-to-end encrypted signaling bus.
 *
 * Simultaneously bridges:
 * 1. Redundant public MQTT-over-WSS relays (zero-knowledge ciphertext only)
 * 2. Optional user-supplied custom WSS MQTT relay
 * 3. Same-origin BroadcastChannel (instant local multi-tab testing even offline)
 *
 * Every packet is AES-256-GCM encrypted + AAD-bound to the room topic, and
 * deduplicated by message ID so whichever relay delivers first wins.
 */

import { MqttWsClient } from './mqtt-ws.js';
import { encryptEnvelope, decryptEnvelope, toBase64Url, fromBase64Url } from './crypto.js';

export const DEFAULT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

export const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const SETTINGS_KEY = 'qrcast_settings_v1';

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { customBroker: '', customIce: '', lockAfterPair: true, autoFullscreen: false };
    const parsed = JSON.parse(raw);
    return {
      customBroker: typeof parsed.customBroker === 'string' ? parsed.customBroker.trim() : '',
      customIce: typeof parsed.customIce === 'string' ? parsed.customIce.trim() : '',
      lockAfterPair: parsed.lockAfterPair !== false,
      autoFullscreen: Boolean(parsed.autoFullscreen),
    };
  } catch {
    return { customBroker: '', customIce: '', lockAfterPair: true, autoFullscreen: false };
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota / private mode failures
  }
}

/**
 * Like resolveIceServers, but also accepts an https:// TURN credentials endpoint
 * (e.g. Metered: https://<app>.metered.live/api/v1/turn/credentials?apiKey=...)
 * that returns an RTCIceServer[] JSON array.
 */
export async function resolveIceServersAsync(settings) {
  const raw = settings?.customIce?.trim();
  if (raw && /^https:\/\//i.test(raw)) {
    try {
      const res = await fetch(raw, { cache: 'no-store' });
      const list = await res.json();
      if (Array.isArray(list) && list.length > 0) return [...list, ...DEFAULT_ICE_SERVERS];
    } catch (err) {
      console.warn('[ICE] TURN credentials fetch failed:', err);
    }
    return [...DEFAULT_ICE_SERVERS];
  }
  return resolveIceServers(settings);
}

/** The user-configured (non-default) ICE servers, to share with the paired phone. */
export function customOnly(servers) {
  const defaults = new Set(DEFAULT_ICE_SERVERS.map((s) => s.urls));
  return servers.filter((s) => !defaults.has(s.urls));
}

export function resolveIceServers(settings) {
  const servers = [...DEFAULT_ICE_SERVERS];
  if (settings?.customIce) {
    try {
      const parsed = JSON.parse(settings.customIce);
      if (Array.isArray(parsed)) {
        return [...parsed, ...servers];
      }
      if (parsed && typeof parsed === 'object' && parsed.urls) {
        return [parsed, ...servers];
      }
    } catch {
      // Allow plain comma-separated STUN/TURN URLs
      const urls = settings.customIce
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^(stun|turn|turns):/i.test(s));
      if (urls.length > 0) {
        return [{ urls }, ...servers];
      }
    }
  }
  return servers;
}

function randomMsgId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export class EncryptedSignaling {
  /**
   * @param {{
   *   context: { roomTopic: string, aesKey: CryptoKey, verifyCode: string },
   *   peerId: string,
   *   brokers?: string[],
   *   onMessage: (msg: object) => void,
   *   onStatusChange?: (status: { connected: number, total: number }) => void,
   * }} opts
   */
  constructor({ context, peerId, brokers, onMessage, onStatusChange }) {
    this.context = context;
    this.peerId = peerId;
    this.brokers = brokers && brokers.length > 0 ? brokers : DEFAULT_BROKERS;
    this.onMessage = onMessage;
    this.onStatusChange = onStatusChange || (() => {});

    this.clients = [];
    this.bc = null;
    this.seenIds = new Set();
    this.pendingQueue = [];
    this.closed = false;
    // Media fallback through the relay (when the direct WebRTC link can't be made)
    this.avTopic = `${context.roomTopic}/av`;
    this.avAad = new TextEncoder().encode(this.avTopic);
    this.onAvPacket = null;
    this.avSendChain = Promise.resolve();
    this.avRecvChain = Promise.resolve();
    this.avPending = 0;
  }

  start() {
    if (this.closed) return;

    // 1. Same-origin BroadcastChannel (zero latency for local preview/testing)
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.bc = new BroadcastChannel(`qrcast:${this.context.roomTopic}`);
        this.bc.onmessage = (evt) => {
          if (typeof evt.data === 'string') {
            this._handleRaw(evt.data);
          } else if (typeof evt.data?.av === 'string') {
            this._handleAv(evt.data.av);
          }
        };
      } catch {
        this.bc = null;
      }
    }

    // 2. Redundant encrypted MQTT-over-WSS relays
    for (const url of this.brokers) {
      const client = new MqttWsClient(url, {
        onOpen: () => {
          this._emitStatus();
          this._flushQueue();
        },
        onClose: () => this._emitStatus(),
        onError: () => this._emitStatus(),
        onMessage: (topic, payload) => {
          if (topic === this.avTopic) this._handleAv(payload);
          else this._handleRaw(payload);
        },
      });
      client.subscribe(this.context.roomTopic);
      if (this.onAvPacket) client.subscribe(this.avTopic);
      client.connect();
      this.clients.push(client);
    }

    this._emitStatus();
  }

  getRelayStatus() {
    const connected = this.clients.filter((c) => c.connected).length;
    return { connected, total: this.clients.length };
  }

  async send(type, data = {}) {
    if (this.closed) return;
    const envelopeObj = {
      id: randomMsgId(),
      from: this.peerId,
      ts: Date.now(),
      type,
      data,
    };

    const encrypted = await encryptEnvelope(
      this.context.aesKey,
      envelopeObj,
      this.context.roomTopic
    );

    // Send over local BroadcastChannel immediately
    if (this.bc) {
      try {
        this.bc.postMessage(encrypted);
      } catch {
        // ignore
      }
    }

    // Publish to all connected MQTT relays; queue briefly if still connecting
    let delivered = 0;
    for (const c of this.clients) {
      if (c.publish(this.context.roomTopic, encrypted)) {
        delivered++;
      }
    }

    if (delivered === 0) {
      this.pendingQueue.push(encrypted);
      if (this.pendingQueue.length > 40) {
        this.pendingQueue.shift();
      }
    }
  }

  /** Display: also receive media packets that come through the relay. */
  listenForAv(onPacket) {
    this.onAvPacket = onPacket;
    for (const c of this.clients) c.subscribe(this.avTopic);
  }

  /**
   * Phone: send one binary media packet through the relay, encrypted (AES-GCM, bound to the room).
   * Uses a single relay so the stream isn't sent twice; packets stay in order.
   */
  sendAv(u8) {
    if (this.closed) return false;
    const client = this.clients.find((c) => c.connected);
    if (!client && !this.bc) return false;
    this.avPending += u8.byteLength;
    this.avSendChain = this.avSendChain.then(async () => {
      try {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: this.avAad }, this.context.aesKey, u8));
        const out = new Uint8Array(12 + ct.byteLength);
        out.set(iv);
        out.set(ct, 12);
        const text = toBase64Url(out);
        const live = this.clients.find((c) => c.connected) || client;
        if (live) live.publish(this.avTopic, text);
        else this.bc?.postMessage({ av: text }); // same-device tabs (local testing)
      } catch {
        // dropped packet; the receiver recovers at the next keyframe
      } finally {
        this.avPending -= u8.byteLength;
      }
    });
    return true;
  }

  /** Bytes waiting to go out through the relay (for congestion control). */
  avBacklog() {
    const ws = this.clients.find((c) => c.connected)?.ws;
    return this.avPending + (ws?.bufferedAmount || 0);
  }

  _handleAv(payload) {
    if (!this.onAvPacket || this.closed) return;
    this.avRecvChain = this.avRecvChain.then(async () => {
      try {
        const buf = fromBase64Url(payload);
        const pt = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: buf.subarray(0, 12), additionalData: this.avAad },
          this.context.aesKey,
          buf.subarray(12)
        );
        this.onAvPacket(new Uint8Array(pt));
      } catch {
        // not ours or corrupted
      }
    });
  }

  close() {
    this.closed = true;
    this.pendingQueue = [];
    for (const c of this.clients) {
      c.close();
    }
    this.clients = [];
    if (this.bc) {
      try {
        this.bc.close();
      } catch {
        // ignore
      }
      this.bc = null;
    }
  }

  _flushQueue() {
    if (this.pendingQueue.length === 0) return;
    const batch = this.pendingQueue.splice(0, this.pendingQueue.length);
    for (const encrypted of batch) {
      for (const c of this.clients) {
        c.publish(this.context.roomTopic, encrypted);
      }
    }
  }

  _emitStatus() {
    this.onStatusChange(this.getRelayStatus());
  }

  async _handleRaw(raw) {
    if (this.closed) return;
    const msg = await decryptEnvelope(this.context.aesKey, raw, this.context.roomTopic);
    if (!msg || typeof msg.id !== 'string' || typeof msg.from !== 'string') return;
    if (msg.from === this.peerId) return;
    if (this.seenIds.has(msg.id)) return;

    this.seenIds.add(msg.id);
    if (this.seenIds.size > 400) {
      const first = this.seenIds.values().next().value;
      this.seenIds.delete(first);
    }

    this.onMessage(msg);
  }
}
