import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  generateSessionSecret,
  deriveSessionContext,
  encryptEnvelope,
  decryptEnvelope,
  isValidSessionSecret,
} from '../src/crypto.js';
import { encodeQR, renderQRSvg } from '../src/qr.js';
import {
  buildConnectPacket,
  buildSubscribePacket,
  buildPublishPacket,
  parseMqttPackets,
  encodeRemainingLength,
} from '../src/mqtt-ws.js';

async function testCrypto() {
  const secret = generateSessionSecret();
  assert.equal(isValidSessionSecret(secret), true, 'Generated secret should validate');
  assert.equal(secret.length, 22, '128-bit Base64URL secret should be 22 chars');

  const ctxA = await deriveSessionContext(secret);
  const ctxB = await deriveSessionContext(secret);

  assert.equal(ctxA.roomTopic, ctxB.roomTopic, 'Room topic derivation must be deterministic');
  assert.equal(ctxA.verifyCode, ctxB.verifyCode, 'SAS verify code must match both peers');
  assert.match(ctxA.verifyCode, /^[2-9A-HJ-NP-Z]{2}-[2-9A-HJ-NP-Z]{2}$/);
  assert.ok(!ctxA.roomTopic.includes(secret), 'Room topic must never expose master secret');

  const sample = { id: 'm1', from: 'tx_1', type: 'offer', data: { sdp: 'v=0\r\n...' } };
  const envelope = await encryptEnvelope(ctxA.aesKey, sample, ctxA.roomTopic);
  assert.ok(!envelope.includes('v=0'), 'Ciphertext must not leak plaintext SDP');

  const decrypted = await decryptEnvelope(ctxB.aesKey, envelope, ctxB.roomTopic);
  assert.deepEqual(decrypted, sample, 'Decrypted object must match original');

  // Tampered AAD or wrong key must fail authentication cleanly (return null)
  const wrongCtx = await deriveSessionContext(generateSessionSecret());
  assert.equal(
    await decryptEnvelope(wrongCtx.aesKey, envelope, ctxA.roomTopic),
    null,
    'Wrong key must fail decryption'
  );
  assert.equal(
    await decryptEnvelope(ctxB.aesKey, envelope, 'qrcast/v1/tampered'),
    null,
    'Wrong AAD topic must fail decryption'
  );
  console.log('✓ crypto.js tests passed');
}

function testMqttCodec() {
  assert.deepEqual(encodeRemainingLength(0), [0]);
  assert.deepEqual(encodeRemainingLength(127), [127]);
  assert.deepEqual(encodeRemainingLength(128), [0x80, 0x01]);
  assert.deepEqual(encodeRemainingLength(16383), [0xff, 0x7f]);

  const conn = buildConnectPacket('qc_test123', 45);
  assert.equal(conn[0], 0x10);

  const sub = buildSubscribePacket(7, 'qrcast/v1/abc');
  assert.equal(sub[0], 0x82);

  const payload = JSON.stringify({ v: 1, iv: 'abc', ct: 'xyz'.repeat(100) });
  const pub = buildPublishPacket('qrcast/v1/abc', payload);

  // Concatenate CONNACK + PUBLISH + partial trailing byte to test stream framing
  const connack = new Uint8Array([0x20, 0x02, 0x00, 0x00]);
  const partial = new Uint8Array([0x30, 0x20, 0x00]);
  const combined = new Uint8Array(connack.length + pub.length + partial.length);
  combined.set(connack, 0);
  combined.set(pub, connack.length);
  combined.set(partial, connack.length + pub.length);

  const { packets, remaining } = parseMqttPackets(combined);
  assert.equal(packets.length, 2);
  assert.deepEqual(packets[0], { type: 'connack', returnCode: 0 });
  assert.equal(packets[1].type, 'publish');
  assert.equal(packets[1].topic, 'qrcast/v1/abc');
  assert.equal(packets[1].payload, payload);
  assert.equal(remaining.length, partial.length, 'Incomplete packet should remain buffered');
  console.log('✓ mqtt-ws.js codec tests passed');
}

function testQrEncoder() {
  const urls = [
    'https://a.io/#c=AbCdEfGhIjKlMnOpQrStUv',
    'https://username.github.io/qr-cast/#c=AbCdEfGhIjKlMnOpQrStUv',
    'https://my-organization.github.io/private-screen-cast-demo/index.html#c=0123456789abcdefABCDEF',
  ];

  for (const u of urls) {
    const qr = encodeQR(u);
    assert.equal(qr.size, 17 + 4 * qr.version);
    assert.equal(qr.modules.length, qr.size);
    // Verify 7x7 finder corners are dark at (0,0), (0,6), (6,0), (6,6)
    assert.equal(qr.modules[0][0], 1);
    assert.equal(qr.modules[0][6], 1);
    assert.equal(qr.modules[6][0], 1);
    assert.equal(qr.modules[0][qr.size - 1], 1);
    assert.equal(qr.modules[qr.size - 1][0], 1);
    // Dark module at (size - 8, 8)
    assert.equal(qr.modules[qr.size - 8][8], 1);

    const svg = renderQRSvg(u);
    assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'));
    assert.ok(svg.includes('<path d="M'));
  }
  console.log('✓ qr.js encoder structure tests passed');
}

await testCrypto();
testMqttCodec();
testQrEncoder();
// index.html version-stamps every module through an import map; a module missing from that list
// would be served from a stale browser cache after a deploy.
{
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const listed = JSON.parse(html.match(/var MODULES = (\[[^\]]*\])/)[1].replace(/'/g, '"'));
  const files = readdirSync(new URL('../src/', import.meta.url)).filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3));
  assert.deepEqual([...listed].sort(), files.sort(), 'index.html MODULES must list every src/*.js');
  console.log('✓ index.html module list matches src/');
}

console.log('All verification tests passed!');
