/**
 * QR Cast entry point & mode router.
 *
 * - Default (no hash secret): launches the Receiver Display showing a fresh private QR code.
 * - Scanned QR (#c=<secret>): extracts the secret into memory/sessionStorage, scrubs it from
 *   the address bar for URL hygiene, and launches the Phone Sender controller.
 */

import { isValidSessionSecret } from './crypto.js';
import { mountReceiver } from './receiver-ui.js';
import { mountSender } from './sender-ui.js';
import { APP_VERSION } from './version.js';

const versionBadge = document.createElement('div');
versionBadge.className = 'app-version mono';
versionBadge.textContent = `v${APP_VERSION}`;
document.body.appendChild(versionBadge);

const root = document.getElementById('app');
const toastRoot = document.getElementById('toast-container');

let teardownCurrent = null;

function showToast(message, durationMs = 2800) {
  if (!toastRoot) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('role', 'status');
  el.textContent = message;
  toastRoot.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 200ms ease';
    setTimeout(() => el.remove(), 220);
  }, durationMs);
}

function extractSecretFromHash() {
  const rawHash = (window.location.hash || '').replace(/^#/, '');
  if (!rawHash) return null;
  const params = new URLSearchParams(rawHash);
  const candidate = params.get('c');
  return isValidSessionSecret(candidate) ? candidate : null;
}

function bootReceiver() {
  if (teardownCurrent) {
    teardownCurrent();
    teardownCurrent = null;
  }
  document.title = 'QR Cast — Private Screen Mirror & Cast';
  teardownCurrent = mountReceiver(root, { showToast });
}

async function bootSender(secret) {
  if (teardownCurrent) {
    teardownCurrent();
    teardownCurrent = null;
  }
  document.title = 'QR Cast — Phone Controller';
  try {
    teardownCurrent = await mountSender(root, {
      secret,
      showToast,
      onExitToReceiver: () => bootReceiver(),
    });
  } catch (err) {
    console.error('[QR Cast] Failed to start sender:', err);
    showToast('Invalid or expired QR pairing link');
    sessionStorage.removeItem('qrcast_active_secret');
    bootReceiver();
  }
}

function init() {
  if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
    root.innerHTML = `
      <main class="pairing-stage">
        <div class="modal-card" style="text-align:center;">
          <h1 class="panel-heading">HTTPS Required</h1>
          <p class="panel-desc">
            Private QR cryptography (Web Crypto) and screen/camera casting (WebRTC) require a secure HTTPS origin such as GitHub Pages or <code>localhost</code>.
          </p>
        </div>
      </main>
    `;
    return;
  }

  const hashSecret = extractSecretFromHash();
  if (hashSecret) {
    // Store ephemerally for the current tab lifetime and strip secret from URL bar/history
    try {
      sessionStorage.setItem('qrcast_active_secret', hashSecret);
      history.replaceState(null, '', `${location.pathname}${location.search}`);
    } catch {
      // ignore in restricted browsing modes
    }
    bootSender(hashSecret);
    return;
  }

  const storedSecret = (() => {
    try {
      const s = sessionStorage.getItem('qrcast_active_secret');
      return isValidSessionSecret(s) ? s : null;
    } catch {
      return null;
    }
  })();

  if (storedSecret) {
    bootSender(storedSecret);
    return;
  }

  bootReceiver();
}

window.addEventListener('hashchange', () => {
  const hashSecret = extractSecretFromHash();
  if (hashSecret) {
    try {
      sessionStorage.setItem('qrcast_active_secret', hashSecret);
      history.replaceState(null, '', `${location.pathname}${location.search}`);
    } catch {
      // ignore
    }
    bootSender(hashSecret);
  }
});

init();
