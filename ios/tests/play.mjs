// node ios/tests/play.mjs packets.bin : checks the app's packets play on the display (picture + 440 Hz tone).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname } from 'node:path';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = new URL('../../', import.meta.url);
const types = { '.js': 'text/javascript', '.html': 'text/html' };
const server = createServer((q, s) => {
  try {
    const body = readFileSync(new URL(`.${q.url.split('?')[0]}`, root));
    s.setHeader('Content-Type', types[extname(q.url)] || 'application/octet-stream');
    s.end(body);
  } catch { s.statusCode = 404; s.end(); }
}).listen(0, '127.0.0.1');
await new Promise((k) => server.once('listening', k));
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
try {
  const page = await browser.newPage();
  page.on('console', (m) => m.type() === 'warning' && console.log('browser:', m.text()));
  await page.goto(`http://127.0.0.1:${server.address().port}/ios/tests/play.html`);
  const r = await page.evaluate((x) => window.go(x), readFileSync(process.argv[2]).toString('base64'));
  console.log('result', JSON.stringify(r));
  assert.ok(r.frames >= 116 && r.frames <= 122, 'about 30 fps sent from a 60 fps screen');
  assert.ok(r.drawn > r.frames * 0.85, 'display drew the frames');
  assert.ok(r.bright - r.dark > 100, 'picture has the white bar on grey');
  assert.ok(r.seconds > 3.5, 'audio covers the clip');
  assert.ok(Math.abs(r.hz - 440) <= 3, 'tone is 440 Hz');
  assert.equal(r.jumps, 0, 'no clicks in the audio');
  console.log('PLAYBACK OK');
} finally {
  await browser.close();
  server.close();
}
