/**
 * End-to-end cryptographic session helpers built on Web Crypto API.
 *
 * Security model:
 * - The 128-bit master secret lives ONLY inside the QR code's URL #fragment.
 * - URL fragments are never sent to GitHub Pages or HTTP proxies.
 * - The signaling topic is a one-way SHA-256 hash of the master secret so
 *   relays can route ciphertext without learning the secret.
 * - All signaling messages (offers, answers, ICE candidates, handshakes) are
 *   authenticated and encrypted with AES-256-GCM derived from the secret.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Unambiguous Crockford-like alphabet (no 0/O/1/I/L) for visual pairing codes.
const VERIFY_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/**
 * Encode a Uint8Array to URL-safe Base64 without padding.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Decode a URL-safe Base64 string back to Uint8Array.
 * @param {string} str
 * @returns {Uint8Array}
 */
export function fromBase64Url(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Encode bytes to lowercase hex.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function toHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Compute SHA-256 digest of a UTF-8 string.
 * @param {string} input
 * @returns {Promise<Uint8Array>}
 */
async function sha256(input) {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  return new Uint8Array(digest);
}

/**
 * Generate a fresh 128-bit URL-safe random secret (22 characters).
 * @returns {string}
 */
export function generateSessionSecret() {
  const raw = new Uint8Array(16);
  crypto.getRandomValues(raw);
  return toBase64Url(raw);
}

/**
 * Generate a random ephemeral peer ID (for distinguishing sender vs receiver).
 * @param {string} prefix
 * @returns {string}
 */
export function generatePeerId(prefix = 'p') {
  const raw = new Uint8Array(6);
  crypto.getRandomValues(raw);
  return `${prefix}_${toHex(raw)}`;
}

/**
 * Validate a session secret format before deriving keys.
 * @param {string} secret
 * @returns {boolean}
 */
export function isValidSessionSecret(secret) {
  return typeof secret === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(secret);
}

/**
 * Derive isolated room routing topic, AES-256-GCM key, and human-readable
 * short authentication string (SAS) from the master QR secret.
 * @param {string} secret
 * @returns {Promise<{secret: string, roomTopic: string, aesKey: CryptoKey, verifyCode: string}>}
 */
export async function deriveSessionContext(secret) {
  if (!isValidSessionSecret(secret)) {
    throw new Error('Invalid session secret format');
  }

  const [topicBytes, keyBytes, sasBytes] = await Promise.all([
    sha256(`qrcast:topic:v1:${secret}`),
    sha256(`qrcast:aes256:v1:${secret}`),
    sha256(`qrcast:sas:v1:${secret}`),
  ]);

  const roomTopic = `qrcast/v1/${toHex(topicBytes.slice(0, 16))}`;

  const aesKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  const c0 = VERIFY_ALPHABET[sasBytes[0] % VERIFY_ALPHABET.length];
  const c1 = VERIFY_ALPHABET[sasBytes[1] % VERIFY_ALPHABET.length];
  const c2 = VERIFY_ALPHABET[sasBytes[2] % VERIFY_ALPHABET.length];
  const c3 = VERIFY_ALPHABET[sasBytes[3] % VERIFY_ALPHABET.length];
  const verifyCode = `${c0}${c1}-${c2}${c3}`;

  return { secret, roomTopic, aesKey, verifyCode };
}

/**
 * Encrypt a JSON-serializable signaling object using AES-256-GCM.
 * Returns a compact UTF-8 JSON envelope containing base64url IV and ciphertext.
 * @param {CryptoKey} aesKey
 * @param {object} payload
 * @param {string} aadTopic
 * @returns {Promise<string>}
 */
export async function encryptEnvelope(aesKey, payload, aadTopic) {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const plaintext = textEncoder.encode(JSON.stringify(payload));
  const additionalData = textEncoder.encode(aadTopic);

  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData },
    aesKey,
    plaintext
  );

  return JSON.stringify({
    v: 1,
    iv: toBase64Url(iv),
    ct: toBase64Url(new Uint8Array(ciphertext)),
  });
}

/**
 * Decrypt and authenticate an AES-256-GCM signaling envelope.
 * Returns null if tampered, malformed, or encrypted with a different key.
 * @param {CryptoKey} aesKey
 * @param {string} envelopeJson
 * @param {string} aadTopic
 * @returns {Promise<object|null>}
 */
export async function decryptEnvelope(aesKey, envelopeJson, aadTopic) {
  try {
    const parsed = JSON.parse(envelopeJson);
    if (!parsed || parsed.v !== 1 || typeof parsed.iv !== 'string' || typeof parsed.ct !== 'string') {
      return null;
    }
    const iv = fromBase64Url(parsed.iv);
    const ct = fromBase64Url(parsed.ct);
    const additionalData = textEncoder.encode(aadTopic);

    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData },
      aesKey,
      ct
    );

    return JSON.parse(textDecoder.decode(plaintext));
  } catch {
    return null;
  }
}
