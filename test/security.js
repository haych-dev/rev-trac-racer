'use strict';
/* Security regression checks against a throwaway server: response headers,
 * and that a game connection or rename is only accepted from the page this
 * server itself served (same Origin host), never from another site. */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { io } = require('socket.io-client');

const PORT = 4397;
const base = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtr-sec-'));
const srv = spawn('node', ['server.js'], {
  cwd: path.join(__dirname, '..'),
  env: { ...process.env, PORT, RTR_STORE_PATH: path.join(dir, 'store.json'), RECORDS_FILE: path.join(dir, 'records.json') },
  stdio: 'ignore',
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => { console.log(` ${ok ? 'ok ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); if (!ok) failed++; };

function connect(headers) {
  return new Promise((resolve) => {
    const s = io(base, { transports: ['websocket'], reconnection: false, extraHeaders: headers });
    s.on('connect', () => s.emit('createRoom', {}, (a) => { s.close(); resolve(a && a.ok ? 'room' : 'connected'); }));
    s.on('connect_error', () => resolve('refused'));
    setTimeout(() => { s.close(); resolve('timeout'); }, 3000);
  });
}

(async () => {
  await sleep(900);
  let r = await fetch(base + '/');
  const h = r.headers;
  check('no X-Powered-By header', !h.get('x-powered-by'));
  check('Content-Security-Policy forbids foreign and inline scripts', /script-src 'self'(;|$)/.test(h.get('content-security-policy') || ''));
  check('X-Content-Type-Options: nosniff', h.get('x-content-type-options') === 'nosniff');
  check('framing denied', h.get('x-frame-options') === 'DENY' && /frame-ancestors 'none'/.test(h.get('content-security-policy') || ''));
  r = await fetch(base + '/api/records');
  check('headers are on API responses too', r.headers.get('x-content-type-options') === 'nosniff');

  r = await fetch(base + '/api/profile/me');
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const json = { 'content-type': 'application/json' };
  r = await fetch(base + '/api/profile/name', { method: 'POST', headers: { cookie, ...json, origin: 'http://evil.example' }, body: JSON.stringify({ name: 'Hijacked' }) });
  check('rename from another site is refused', r.status === 403, `HTTP ${r.status}`);
  r = await fetch(base + '/api/profile/name', { method: 'POST', headers: { cookie, ...json, origin: base }, body: JSON.stringify({ name: 'Sec Tester' }) });
  check('rename from the game page works', r.status === 200, `HTTP ${r.status}`);

  check('socket from another site is refused', (await connect({ cookie, origin: 'http://evil.example' })) === 'refused');
  check('socket from another port on this host is refused', (await connect({ cookie, origin: 'http://127.0.0.1:9999' })) === 'refused');
  check('socket with a junk Origin is refused', (await connect({ cookie, origin: 'null' })) === 'refused');
  check('socket from the game page can create a room', (await connect({ cookie, origin: base })) === 'room');
  check('socket with no Origin (not a browser) still works', (await connect({ cookie })) === 'room');

  srv.kill();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failed ? `${failed} SECURITY TEST(S) FAILED` : 'ALL SECURITY TESTS PASSED');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); srv.kill(); process.exit(1); });
