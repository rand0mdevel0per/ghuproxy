#!/usr/bin/env node
// Optional live, read-only smoke test; never used by npm run check.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const reserve = createServer();
reserve.listen(0, '127.0.0.1');
await once(reserve, 'listening');
const port = reserve.address().port;
await new Promise((resolve) => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
let log = '';
const worker = spawn(process.execPath, [
  'node_modules/wrangler/bin/wrangler.js', 'dev', '--local', '--ip', '127.0.0.1',
  '--port', String(port), '--inspector-port', '0',
], { cwd: root, env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
worker.stdout.on('data', (data) => { log = (log + data).slice(-12000); });
worker.stderr.on('data', (data) => { log = (log + data).slice(-12000); });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const get = (path, options = {}) => fetch(new URL(path, origin), { signal: AbortSignal.timeout(30000), ...options });

try {
  let ready = false;
  for (let i = 0; i < 300; i++) {
    if (worker.exitCode !== null) throw new Error(`Wrangler exited: ${log}`);
    try {
      const health = await get('/__ghproxy/health');
      if (health.ok) { ready = true; break; }
    } catch { /* Local startup. */ }
    await pause(100);
  }
  assert.ok(ready, `Wrangler startup timed out: ${log}`);
  const page = await get('/octocat/Hello-World');
  assert.equal(page.status, 200, 'Public repository page');
  const html = await page.text();
  assert.match(html, /Hello-World/);
  assert.match(html, /Independent read-only proxy/);
  assert.ok(html.includes(`${origin}/__ghproxy/ghassets/`), 'asset URLs must be mapped');
  assert.ok(html.includes(`${origin}/__ghproxy/avatars/`), 'avatar URLs must be mapped');
  console.log(`PASS public repository HTML (${Buffer.byteLength(html)} bytes); URLs and notice mapped`);
  const assets = [...html.matchAll(/(?:src|href)="(http:\/\/127\.0\.0\.1:\d+\/__ghproxy\/ghassets\/[^" ]+)"/g)]
    .map((match) => match[1].replaceAll('&amp;', '&'));
  for (const extension of ['css', 'js']) {
    const asset = assets.find((url) => new URL(url).pathname.endsWith(`.${extension}`));
    assert.ok(asset, `A live ${extension} asset must be discoverable`);
    const resource = await get(asset);
    assert.equal(resource.status, 200, `Live ${extension} asset`);
    const assetBody = await resource.arrayBuffer();
    assert.ok(assetBody.byteLength > 0);
    console.log(`PASS live ${extension} asset (${assetBody.byteLength} bytes); ${resource.headers.get('x-ghproxy-cache')}`);
  }
  const raw = await get('/__ghproxy/ghuc/octocat/Hello-World/master/README');
  assert.equal(raw.status, 200, 'Raw README');
  assert.match(await raw.text(), /Hello World/i);
  console.log('PASS raw README passthrough');
  const avatar = await get('/__ghproxy/avatars/u/583231?s=40');
  assert.equal(avatar.status, 200, 'Avatar image');
  assert.match(avatar.headers.get('content-type'), /^image\//);
  assert.ok((await avatar.arrayBuffer()).byteLength > 0);
  console.log('PASS avatar passthrough');
  const archive = await get('/octocat/Hello-World/archive/refs/heads/master.zip', { redirect: 'manual' });
  assert.ok([301, 302, 303, 307, 308].includes(archive.status), 'Archive redirect');
  assert.ok(archive.headers.get('location').startsWith(`${origin}/__ghproxy/codeload/`));
  await archive.arrayBuffer();
  console.log('PASS archive redirect maps to codeload');
  const blocked = await get(`${origin}//login`);
  assert.equal(blocked.status, 403);
  assert.match(await blocked.text(), /Unavailable in this build/);
  console.log('PASS double-slash login blocked locally');
} finally {
  if (worker.exitCode === null) {
    const exited = once(worker, 'exit');
    try { if (process.platform === 'win32') worker.kill('SIGTERM'); else process.kill(-worker.pid, 'SIGTERM'); } catch { /* Already exited. */ }
    await Promise.race([exited, pause(3000)]);
    if (worker.exitCode === null && worker.signalCode === null) {
      try { if (process.platform === 'win32') worker.kill('SIGKILL'); else process.kill(-worker.pid, 'SIGKILL'); } catch { /* Already exited. */ }
    }
  }
}
