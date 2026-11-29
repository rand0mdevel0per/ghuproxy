import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

let worker;
let origin;
let log = '';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const root = fileURLToPath(new URL('../', import.meta.url));

before(async () => {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  worker = spawn(process.execPath, [
    'node_modules/wrangler/bin/wrangler.js', 'dev', '--config', 'test/wrangler.jsonc',
    '--local', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0',
  ], { cwd: root, env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  worker.stdout.on('data', (data) => { log = (log + data).slice(-16000); });
  worker.stderr.on('data', (data) => { log = (log + data).slice(-16000); });
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (worker.exitCode !== null) throw new Error(`Wrangler exited (${worker.exitCode}):\n${log}`);
    try {
      const response = await fetch(`${origin}/__ghproxy/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok && (await response.json()).ok === true) return;
    } catch { /* Wait for local workerd startup, not an external service. */ }
    await pause(100);
  }
  throw new Error(`Wrangler startup timed out:\n${log}`);
}, { timeout: 50000 });

after(async () => {
  if (!worker || worker.exitCode !== null) return;
  const exited = once(worker, 'exit');
  try {
    if (process.platform === 'win32') worker.kill('SIGTERM'); else process.kill(-worker.pid, 'SIGTERM');
  } catch { return; }
  await Promise.race([exited, pause(3000)]);
  if (worker.exitCode === null && worker.signalCode === null) {
    try { if (process.platform === 'win32') worker.kill('SIGKILL'); else process.kill(-worker.pid, 'SIGKILL'); } catch { /* Already exited. */ }
  }
});

test('native HTMLRewriter handles attributes, SRI, forms, UTF-8, cookies and CSP', async () => {
  const response = await fetch(`${origin}/fixture`);
  assert.equal(response.status, 200, log);
  const html = await response.text();
  assert.ok(html.includes(`${origin}/__ghproxy/ghassets/assets/fixture.js`));
  assert.ok(html.includes(`${origin}/__ghproxy/ghuc/o/r/main/file.txt`));
  assert.ok(html.includes(`{"url":"${origin}/o/r"}`));
  assert.match(html, /中文🙂/);
  assert.match(html, /Independent read-only proxy/);
  assert.match(html, /Unavailable in this build/);
  assert.doesNotMatch(html, /type="password"|sha256-old-/);
  assert.match(html, /sha256-keep-external/);
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  assert.doesNotMatch(cookies.join('\n'), /Domain=/i);
  assert.match(cookies[1], /SameSite=None; Secure/);
  assert.ok(response.headers.get('content-security-policy').includes(`${origin}/__ghproxy/ghassets/`));
  assert.equal(response.headers.get('etag'), null);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
});

test('native runtime also supports automatic subdomain mode', async () => {
  const response = await fetch(`${origin}/__test/subdomain`);
  const html = await response.text();
  assert.match(html, /https:\/\/ghassets.example.test\/assets\/fixture.js/);
  assert.match(html, /https:\/\/ghuc.example.test\/o\/r\/main\/file.txt/);
  assert.match(html, /https:\/\/gh.example.test\/o\/r/);
});

test('login/signup and encoded/double-slash variants are fixed local pages', async () => {
  for (const path of ['/login', '//signup', '/%6cogin', '/%252fsignup', '/session', '/login/oauth/authorize']) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 403, path);
    assert.match(await response.text(), /Unavailable in this build/);
  }
  const head = await fetch(`${origin}/login`, { method: 'HEAD' });
  assert.equal(head.status, 403);
  assert.equal(await head.text(), '');
});

test('streamed asset rewrites and native cache API work together', async () => {
  const url = `${origin}/__ghproxy/ghassets/assets/fixture.js`;
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-ghproxy-cache'), 'MISS');
  const body = await first.text();
  assert.match(body, /中文🙂/);
  assert.ok(body.includes(`${origin}/o/r`));
  assert.ok(body.includes(`${origin}/__ghproxy/ghuc/o/r/main/file.txt`));
  let hit = false;
  for (let i = 0; i < 20; i++) {
    const next = await fetch(url);
    const result = await next.text();
    assert.equal(result, body);
    if (next.headers.get('x-ghproxy-cache') === 'HIT') { hit = true; break; }
    await pause(50);
  }
  assert.ok(hit, `Local Cache API did not produce a hit:\n${log}`);
});

test('CSS root URLs follow their stylesheet and binary/raw content is unchanged', async () => {
  const css = await (await fetch(`${origin}/__ghproxy/ghassets/assets/fixture.css`)).text();
  assert.ok(css.includes(`url(${origin}/__ghproxy/ghassets/assets/a.png)`));
  assert.ok(css.includes(`url(${origin}/__ghproxy/avatars/u/1)`));
  const raw = await fetch(`${origin}/__ghproxy/ghuc/o/r/main/file.txt`);
  assert.equal(await raw.text(), '中文🙂 https://github.com/original https://raw.githubusercontent.com/original');
  assert.equal(raw.headers.get('etag'), 'original-raw');
  const image = await fetch(`${origin}/__ghproxy/avatars/u/1`);
  assert.deepEqual(new Uint8Array(await image.arrayBuffer()), new Uint8Array([0, 255, 12, 237, 13, 10]));
});

test('real Worker request headers map back without spoofing foreign origins', async () => {
  const response = await fetch(`${origin}/fixture/headers`, { headers: { Origin: origin, Referer: `${origin}/o/r`, Cookie: '_gh_sess=anon; user_session=secret' } });
  const data = await response.json();
  // This is an API payload; URLs in its body are intentionally mapped on the return path.
  assert.equal(data.originIsUpstream, true);
  assert.equal(data.refererIsUpstream, true);
  assert.equal(data.urlIsUpstream, true);
  assert.equal(data.headers.host, 'github.com');
  assert.equal(data.headers.cookie, '_gh_sess=anon');
  assert.equal(data.headers.origin, origin);
  assert.equal(data.headers.referer, `${origin}/o/r`);
});

test('manual redirects stay on the mapped domain and preserve signed query strings', async () => {
  const response = await fetch(`${origin}/fixture/redirect`, { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `${origin}/__ghproxy/release-assets/fixture?X-Amz-Signature=test`);
});
