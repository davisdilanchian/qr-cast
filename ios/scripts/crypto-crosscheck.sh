#!/bin/sh
# Checks that ios/Shared/SessionCrypto.swift stays byte-compatible with src/crypto.js (both directions).
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
SECRET=AbCdEfGhIjKlMnOpQrStUv
cat > "$TMP/js.mjs" <<JS
import { deriveSessionContext, encryptEnvelope, decryptEnvelope } from '$ROOT/src/crypto.js';
const ctx = await deriveSessionContext('$SECRET');
if (process.argv[2] === 'decrypt') {
  const out = await decryptEnvelope(ctx.aesKey, process.argv[3], ctx.roomTopic);
  if (!out || out.type !== 'hello') { console.error('web could not open Swift envelope'); process.exit(1); }
} else {
  const env = await encryptEnvelope(ctx.aesKey, { id: 'a', from: 'rx', ts: 1, type: 'ready', data: {} }, ctx.roomTopic);
  console.log(JSON.stringify({ topic: ctx.roomTopic, code: ctx.verifyCode, env }));
}
JS
node "$TMP/js.mjs" > "$TMP/vec.json"
cat > "$TMP/main.swift" <<SW
import Foundation
let js = try! JSONSerialization.jsonObject(with: FileManager.default.contents(atPath: "$TMP/vec.json")!) as! [String: String]
let c = try! SessionContext(secret: "$SECRET")
guard c.roomTopic == js["topic"], c.verifyCode == js["code"] else { print("topic/code mismatch"); exit(1) }
guard (c.open(js["env"]!)?["type"] as? String) == "ready" else { print("Swift could not open web envelope"); exit(1) }
guard PairingStore.secret(fromScanned: "https://x.github.io/qr-cast/#c=$SECRET") == "$SECRET",
      PairingStore.secret(fromScanned: "qrcast://pair?c=$SECRET") == "$SECRET",
      PairingStore.secret(fromScanned: "https://example.com") == nil else { print("QR parsing failed"); exit(1) }
FileManager.default.createFile(atPath: "$TMP/env.txt", contents: Data(try! c.seal(["id": "b", "from": "tx", "ts": 2, "type": "hello", "data": [:]]).utf8))
SW
swiftc "$ROOT/ios/Shared/SessionCrypto.swift" "$ROOT/ios/Shared/StreamSettings.swift" "$TMP/main.swift" -o "$TMP/xc" 2>/dev/null
"$TMP/xc"
node "$TMP/js.mjs" decrypt "$(cat "$TMP/env.txt")"
echo "✓ Swift crypto matches web crypto"
