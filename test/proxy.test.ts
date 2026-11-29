import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProxy } from '../src/index';
import { getSetCookies } from '../src/cookies';
import { MemoryCache, lifetime } from './helpers';

const textHeaders = { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=600' };

test('blocked auth/methods never contact the upstream', async () => {
  let calls = 0;
  const proxy = createProxy({ fetch: async () => { calls++; return new Response('unexpected'); }, cache: null });
  for (const path of ['/login', '//login', '/%2fsignup', '/join', '/login/oauth/authorize']) {
    const response = await proxy(new Request('https://gh.example.test' + path), {}, lifetime());
    assert.equal(response.status, 403);
    assert.match(await response.text(), /Unavailable in this build/);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  const post = await proxy(new Request('https://gh.example.test/o/r/issues', { method: 'POST' }), {}, lifetime());
  assert.equal(post.status, 405);
  const auth = await proxy(new Request('https://gh.example.test/o/r', { headers: { Authorization: 'Bearer secret' } }), {}, lifetime());
  assert.equal(auth.status, 403);
  assert.equal(calls, 0);
});

test('redirects are manual and do not leak credentials to a second upstream', async () => {
  let calls = 0;
  const proxy = createProxy({ cache: null, fetch: async (url, init) => {
    calls++;
    assert.equal(url, 'https://github.com/o/r/releases/download/v1/a.zip');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.cache, 'no-store');
    assert.equal(new Headers(init.headers).get('cookie'), '_gh_sess=anon');
    return new Response(null, { status: 302, headers: { Location: 'https://release-assets.githubusercontent.com/a?sig=x' } });
  } });
  const response = await proxy(new Request('https://gh.example.test/o/r/releases/download/v1/a.zip', { headers: { Cookie: '_gh_sess=anon' } }), {}, lifetime());
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), 'https://release-assets.example.test/a?sig=x');
  assert.equal(calls, 1);
});

test('JS is streamed and invalid representation metadata is removed', async () => {
  const proxy = createProxy({ cache: null, fetch: async () => new Response('"https://raw.githubusercontent.com/o/r"', { headers: {
    ...textHeaders, ETag: 'original', 'Last-Modified': 'Wed, 21 Oct 2015 07:28:00 GMT', 'Content-Length': '50', 'Accept-Ranges': 'bytes', Digest: 'old',
  } }) });
  const response = await proxy(new Request('https://ghassets.example.test/a.js'), {}, lifetime());
  assert.equal(await response.text(), '"https://ghuc.example.test/o/r"');
  for (const name of ['etag', 'last-modified', 'content-length', 'accept-ranges', 'digest']) assert.equal(response.headers.get(name), null);
});

test('raw files are unchanged even when their MIME is HTML/JS/JSON', async () => {
  for (const type of ['text/html', 'application/javascript', 'application/json']) {
    const data = 'https://raw.githubusercontent.com/o/r; 中文🙂';
    const proxy = createProxy({ cache: null, fetch: async () => new Response(data, { headers: { 'Content-Type': type, ETag: 'original' } }) });
    const response = await proxy(new Request('https://ghuc.example.test/o/r/main/file'), {}, lifetime());
    assert.equal(await response.text(), data);
    assert.equal(response.headers.get('etag'), 'original');
  }
});

test('attachments, binary responses and partial downloads are not rewritten', async () => {
  const bytes = new Uint8Array([0, 255, 12, 237, 13, 10]);
  for (const fixture of [
    { url: 'https://release-assets.example.test/file', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes, status: 200 },
    { url: 'https://gh.example.test/file', headers: { 'Content-Type': 'application/javascript', 'Content-Disposition': 'attachment' }, body: new TextEncoder().encode('https://github.com/a'), status: 200 },
    { url: 'https://ghassets.example.test/a.js', headers: { 'Content-Type': 'application/javascript', 'Content-Range': 'bytes 0-5/20' }, body: bytes, status: 206 },
  ]) {
    const proxy = createProxy({ cache: null, fetch: async () => new Response(fixture.body, { status: fixture.status, headers: fixture.headers }) });
    const response = await proxy(new Request(fixture.url), {}, lifetime());
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), fixture.body);
    assert.equal(response.status, fixture.status);
  }
});

test('cache serves the rewritten representation only after a completed response', async () => {
  const cache = new MemoryCache();
  let calls = 0;
  const proxy = createProxy({ cache, fetch: async () => { calls++; return new Response('"https://github.com/o/r"', { headers: textHeaders }); } });
  const request = new Request('https://ghassets.example.test/a.js');
  const life = lifetime();
  const first = await proxy(request, {}, life);
  assert.equal(first.headers.get('x-ghproxy-cache'), 'MISS');
  assert.equal(await first.text(), '"https://gh.example.test/o/r"');
  await life.done();
  const second = await proxy(request, {}, lifetime());
  assert.equal(second.headers.get('x-ghproxy-cache'), 'HIT');
  assert.equal(await second.text(), '"https://gh.example.test/o/r"');
  assert.equal(calls, 1);
});

test('original Set-Cookie forbids caching even if the cookie is removed by policy', async () => {
  const cache = new MemoryCache();
  const proxy = createProxy({ cache, fetch: async () => new Response('ok', { headers: { ...textHeaders, 'Set-Cookie': 'user_session=secret; Secure; Path=/' } }) });
  const life = lifetime();
  const response = await proxy(new Request('https://ghassets.example.test/a.js'), {}, life);
  assert.equal(response.headers.get('x-ghproxy-cache'), 'BYPASS');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(getSetCookies(response.headers).length, 0);
  await response.text(); await life.done();
  assert.equal(cache.puts, 0);
});

test('cookie requests and signed queries are private and never share cached responses', async () => {
  const cache = new MemoryCache();
  const proxy = createProxy({ cache, fetch: async () => new Response('private-ish', { headers: textHeaders }) });
  for (const request of [
    new Request('https://ghuc.example.test/o/r/file', { headers: { Cookie: 'pref=a' } }),
    new Request('https://ghuc.example.test/o/r/file?token=secret'),
  ]) {
    const life = lifetime();
    const response = await proxy(request, {}, life);
    assert.equal(response.headers.get('x-ghproxy-cache'), 'BYPASS');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    await response.text(); await life.done();
  }
  assert.equal(cache.puts, 0);
});

test('HEAD has no body and no original validators for a rewritten resource', async () => {
  const proxy = createProxy({ cache: null, fetch: async () => new Response(null, { headers: { ...textHeaders, ETag: 'old', 'Content-Length': '100' } }) });
  const response = await proxy(new Request('https://ghassets.example.test/a.js', { method: 'HEAD' }), {}, lifetime());
  assert.equal(response.body, null);
  assert.equal(response.headers.get('etag'), null);
  assert.equal(response.headers.get('content-length'), null);
});

test('network failures are sanitized and are not cacheable', async () => {
  const proxy = createProxy({ cache: null, fetch: async () => { throw new Error('https://private.example/?token=secret'); } });
  const response = await proxy(new Request('https://gh.example.test/o/r'), {}, lifetime());
  assert.equal(response.status, 502);
  assert.equal(await response.text(), 'Upstream request failed\n');
});

test('CORS preflight only grants known proxy origins and read methods', async () => {
  const proxy = createProxy({ cache: null, fetch: async () => { throw new Error('must not fetch'); } });
  for (const [origin, method, status] of [
    ['https://gh.example.test', 'GET', 204], ['https://gh.example.test', 'POST', 405], ['https://evil.test', 'GET', 403], ['null', 'GET', 403],
  ] as const) {
    const response = await proxy(new Request('https://ghuc.example.test/file', { method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': method,
    } }), {}, lifetime());
    assert.equal(response.status, status);
    if (status === 204) assert.equal(response.headers.get('access-control-allow-origin'), origin);
  }
});

test('git upload-pack POST streams to the upstream without content rewriting', async () => {
  const proxy = createProxy({ cache: null, fetch: async (url, init) => {
    assert.equal(url, 'https://github.com/o/r.git/git-upload-pack');
    assert.equal(init.method, 'POST');
    assert.equal(await new Response(init.body).text(), '0000');
    return new Response('001ehttps://github.com/source', { headers: { 'Content-Type': 'application/x-git-upload-pack-result' } });
  } });
  const response = await proxy(new Request('https://gh.example.test/o/r.git/git-upload-pack', {
    method: 'POST', headers: { 'Content-Type': 'application/x-git-upload-pack-request' }, body: '0000',
  }), {}, lifetime());
  assert.equal(await response.text(), '001ehttps://github.com/source');
});
