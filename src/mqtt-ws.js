/**
 * Minimal zero-dependency MQTT 3.1.1 over WebSocket client.
 *
 * Used strictly as an ephemeral, zero-knowledge ciphertext relay:
 * - Clean session, QoS 0, retain=false
 * - Every published payload is already AES-256-GCM encrypted before touching MQTT.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Encode an MQTT Remaining Length field (1..4 bytes).
 * @param {number} len
 * @returns {number[]}
 */
export function encodeRemainingLength(len) {
  const out = [];
  let x = len;
  do {
    let byte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) byte |= 0x80;
    out.push(byte);
  } while (x > 0);
  return out;
}

/**
 * Encode a UTF-8 string with 2-byte big-endian length prefix.
 * @param {string} str
 * @returns {Uint8Array}
 */
function encodeMqttString(str) {
  const bytes = textEncoder.encode(str);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >>> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function concatBytes(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export function buildConnectPacket(clientId, keepAliveSec = 45) {
  const protoName = encodeMqttString('MQTT');
  const protoLevel = new Uint8Array([0x04]); // MQTT 3.1.1
  const connectFlags = new Uint8Array([0x02]); // Clean Session
  const keepAlive = new Uint8Array([(keepAliveSec >>> 8) & 0xff, keepAliveSec & 0xff]);
  const clientIdBytes = encodeMqttString(clientId);

  const body = concatBytes([protoName, protoLevel, connectFlags, keepAlive, clientIdBytes]);
  const remLen = new Uint8Array(encodeRemainingLength(body.length));
  return concatBytes([new Uint8Array([0x10]), remLen, body]);
}

export function buildSubscribePacket(packetId, topic) {
  const pid = new Uint8Array([(packetId >>> 8) & 0xff, packetId & 0xff]);
  const topicBytes = encodeMqttString(topic);
  const qos = new Uint8Array([0x00]);
  const body = concatBytes([pid, topicBytes, qos]);
  const remLen = new Uint8Array(encodeRemainingLength(body.length));
  return concatBytes([new Uint8Array([0x82]), remLen, body]);
}

export function buildPublishPacket(topic, payloadText) {
  const topicBytes = encodeMqttString(topic);
  const payloadBytes = textEncoder.encode(payloadText);
  const body = concatBytes([topicBytes, payloadBytes]);
  const remLen = new Uint8Array(encodeRemainingLength(body.length));
  return concatBytes([new Uint8Array([0x30]), remLen, body]);
}

export function buildPingReqPacket() {
  return new Uint8Array([0xc0, 0x00]);
}

export function buildDisconnectPacket() {
  return new Uint8Array([0xe0, 0x00]);
}

/**
 * Parse one or more MQTT packets from a raw binary buffer.
 * Returns { packets, remaining }.
 * @param {Uint8Array} buf
 */
export function parseMqttPackets(buf) {
  const packets = [];
  let offset = 0;

  while (offset + 2 <= buf.length) {
    const header = buf[offset];
    const type = (header >>> 4) & 0x0f;
    const qos = (header >>> 1) & 0x03;

    // Decode variable byte remaining length
    let multiplier = 1;
    let remLen = 0;
    let pos = offset + 1;
    let encodedByte = 0;
    let completeHeader = false;

    while (pos < buf.length) {
      encodedByte = buf[pos++];
      remLen += (encodedByte & 0x7f) * multiplier;
      if ((encodedByte & 0x80) === 0) {
        completeHeader = true;
        break;
      }
      multiplier *= 128;
      if (multiplier > 128 * 128 * 128) {
        // Malformed remaining length; discard buffer
        return { packets, remaining: new Uint8Array(0) };
      }
    }

    if (!completeHeader || pos + remLen > buf.length) {
      break;
    }

    const body = buf.subarray(pos, pos + remLen);
    offset = pos + remLen;

    if (type === 2 && body.length >= 2) {
      packets.push({ type: 'connack', returnCode: body[1] });
    } else if (type === 9 && body.length >= 3) {
      packets.push({ type: 'suback', packetId: (body[0] << 8) | body[1] });
    } else if (type === 13) {
      packets.push({ type: 'pingresp' });
    } else if (type === 3 && body.length >= 2) {
      const topicLen = (body[0] << 8) | body[1];
      let payloadStart = 2 + topicLen;
      if (payloadStart <= body.length) {
        const topic = textDecoder.decode(body.subarray(2, payloadStart));
        if (qos > 0) payloadStart += 2; // Skip packet ID if broker sent QoS > 0
        const payload = textDecoder.decode(body.subarray(payloadStart));
        packets.push({ type: 'publish', topic, payload });
      }
    }
  }

  return { packets, remaining: buf.slice(offset) };
}

/**
 * Lightweight reconnecting MQTT-over-WSS client.
 */
export class MqttWsClient {
  constructor(url, { onOpen, onMessage, onClose, onError } = {}) {
    this.url = url;
    this.onOpen = onOpen || (() => {});
    this.onMessage = onMessage || (() => {});
    this.onClose = onClose || (() => {});
    this.onError = onError || (() => {});

    this.ws = null;
    this.closed = false;
    this.connected = false;
    this.buffer = new Uint8Array(0);
    this.packetId = 1;
    this.subscriptions = new Set();
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.retryDelay = 1200;
  }

  connect() {
    if (this.closed) return;
    try {
      this.ws = new WebSocket(this.url, ['mqtt']);
      this.ws.binaryType = 'arraybuffer';
    } catch (err) {
      this.onError(err);
      this._scheduleReconnect();
      return;
    }

    this.ws.onopen = () => {
      this.buffer = new Uint8Array(0);
      const rand = new Uint8Array(6);
      crypto.getRandomValues(rand);
      const hex = Array.from(rand, (b) => b.toString(16).padStart(2, '0')).join('');
      this._sendRaw(buildConnectPacket(`qc_${hex}`, 45));
    };

    this.ws.onmessage = (evt) => {
      if (!(evt.data instanceof ArrayBuffer)) return;
      const chunk = new Uint8Array(evt.data);
      const merged = concatBytes([this.buffer, chunk]);
      const { packets, remaining } = parseMqttPackets(merged);
      this.buffer = remaining;

      for (const pkt of packets) {
        if (pkt.type === 'connack') {
          if (pkt.returnCode === 0) {
            this.connected = true;
            this.retryDelay = 1200;
            for (const topic of this.subscriptions) {
              this._sendRaw(buildSubscribePacket(this._nextPid(), topic));
            }
            this._startPing();
            this.onOpen();
          } else {
            this.onError(new Error(`MQTT CONNACK rejected (${pkt.returnCode})`));
            this.ws?.close();
          }
        } else if (pkt.type === 'publish') {
          this.onMessage(pkt.topic, pkt.payload);
        }
      }
    };

    this.ws.onerror = (err) => {
      this.onError(err);
    };

    this.ws.onclose = () => {
      const wasConnected = this.connected;
      this.connected = false;
      this._stopPing();
      if (wasConnected) this.onClose();
      if (!this.closed) this._scheduleReconnect();
    };
  }

  subscribe(topic) {
    this.subscriptions.add(topic);
    if (this.connected) {
      this._sendRaw(buildSubscribePacket(this._nextPid(), topic));
    }
  }

  publish(topic, payloadText) {
    if (!this.connected) return false;
    return this._sendRaw(buildPublishPacket(topic, payloadText));
  }

  close() {
    this.closed = true;
    this._stopPing();
    clearTimeout(this.reconnectTimer);
    if (this.connected) {
      this._sendRaw(buildDisconnectPacket());
    }
    this.connected = false;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }

  _nextPid() {
    this.packetId = (this.packetId % 65535) + 1;
    return this.packetId;
  }

  _sendRaw(bytes) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(bytes);
      return true;
    } catch {
      return false;
    }
  }

  _startPing() {
    this._stopPing();
    this.pingTimer = setInterval(() => {
      if (this.connected) this._sendRaw(buildPingReqPacket());
    }, 28000);
  }

  _stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.closed) return;
    clearTimeout(this.reconnectTimer);
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 1.8, 15000);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }
}
