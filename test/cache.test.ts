import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cacheKey, cacheLimit, cacheTtl, captureForCache, type ProxyCache } from '../src/cache';
import { Routing } from '../src/routing';

import { MemoryCache, lifetime } from './helpers';

const url = 'https://ghuc.example.test/o/r/main/file';
const routing = new Routing(url);

test('cache key rejects user state, signatures, ranges and conditional requests', async () => {
  for (const headers of [
    { Cookie: 'a=b' }, { Authorization: 'Bearer x' }, { Range: 'bytes=0-1' },
    { 'If-None-Match': 'x' }, { 'Cache-Control': 'no-cache' }, { Pragma: 'no-cache' },
  ]) assert.equal(await cacheKey(new Request(url, { headers }), routing, {}), undefined);
  for (const query of ['?token=x', '?X-Amz-Signature=x', '?jwt=x', '?access_token=x', '?Policy=x']) {
    const target = new Routing(url + query);
    assert.equal(await cacheKey(new Request(target.proxy.href), target, {}), undefined);
  }
  const page = new Routing('https://gh.example.test/o/r');
  assert.equal(await cacheKey(new Request(page.proxy.href), page, {}), undefined);
  assert.equal(await cacheKey(new Request(url, { method: 'HEAD' }), routing, {}), undefined);
  assert.equal(await cacheKey(new Request(url), routing, { CACHE_MAX_BYTES: '0' }), undefined);
});

test('cache keys include query strings, deployment origin, content variants and policy', async () => {
  const keys = new Set<string>();
  const cases: [string, Record<string, string>, Record<string, string>][] = [
    [url, {}, {}], [url + '?v=1', {}, {}], [url + '?v=2', {}, {}],
    [url.replace('example.test', 'other.test'), {}, {}],
    [url, { Accept: 'image/avif' }, {}], [url, { Origin: 'https://gh.example.test' }, {}],
    [url, { 'Accept-Language': 'zh-CN' }, {}], [url, {}, { CACHE_TTL: '60' }],
  ];
  for (const [href, headers, env] of cases) {
    const key = await cacheKey(new Request(href, { headers }), new Routing(href), env);
    assert.ok(key);
    assert.match(key.url, /\/__ghproxy-cache\/v1\/[a-f0-9]{64}$/);
    keys.add(key.url);
  }
  assert.equal(keys.size, cases.length);
});

test('cache admission honors freshness, Set-Cookie, Vary, status and size', () => {
  const response = (headers: Record<string, string>, status = 200) => new Response('body', { status, headers });
  assert.equal(cacheTtl(response({ 'Cache-Control': 'public, max-age=600', Age: '30' }), {}), 300);
  assert.equal(cacheTtl(response({ 'Cache-Control': 'max-age=60', Age: '10' }), {}), 50);
  assert.equal(cacheTtl(response({ 'Cache-Control': 'max-age=60, s-maxage=10' }), {}), 10);
  assert.equal(cacheTtl(response({ 'Cache-Control': 'max-age=600', Vary: 'Authorization, Accept-Encoding, Origin' }), {}), 300);
  for (const headers of [
    {}, { 'Cache-Control': 'private, max-age=600' }, { 'Cache-Control': 'no-store' },
    { 'Cache-Control': 'no-cache, max-age=600' }, { 'Cache-Control': 'max-age=0' },
    { 'Cache-Control': 'max-age=30', Age: '31' }, { 'Cache-Control': 'max-age=600', 'Set-Cookie': 'a=b' },
    { 'Cache-Control': 'max-age=600', Vary: '*' }, { 'Cache-Control': 'max-age=600', Vary: 'X-Unknown' },
    { 'Cache-Control': 'max-age=600', 'Content-Length': '9999999' },
  ]) assert.equal(cacheTtl(response(headers), {}), undefined);
  assert.equal(cacheTtl(response({ 'Cache-Control': 'max-age=600' }, 404), {}), undefined);
  assert.equal(cacheTtl(response({ 'Cache-Control': 'max-age=600' }, 206), {}), undefined);
  assert.equal(cacheLimit({ CACHE_MAX_BYTES: '999999999' }), 1024 * 1024);
});

test('bounded capture caches only after the stream reaches EOF', async () => {
  const cache = new MemoryCache();
  const life = lifetime();
  const headers = new Headers({ 'Cache-Control': 'public, max-age=60', 'X-GHProxy-Cache': 'MISS' });
  const source = new Response('small body').body!;
  const tapped = captureForCache(source, cache, new Request(url), headers, 100, life);
  assert.equal(cache.puts, 0);
  assert.equal(await new Response(tapped).text(), 'small body');
  await life.done();
  assert.equal(cache.puts, 1);
  const saved = await cache.match(new Request(url));
  assert.equal(saved?.headers.get('content-length'), '10');
  assert.equal(saved?.headers.get('x-ghproxy-cache'), null);
});

test('oversized unknown-length bodies stream in full without entering the cache', async () => {
  const cache = new MemoryCache();
  const life = lifetime();
  let sent = 0;
  const input = new ReadableStream<Uint8Array>({ pull(controller) {
    if (sent++ === 50) controller.close(); else controller.enqueue(new Uint8Array(4096).fill(123));
  } }, { highWaterMark: 0 });
  const output = captureForCache(input, cache, new Request(url), new Headers(), 8192, life);
  assert.equal((await new Response(output).arrayBuffer()).byteLength, 50 * 4096);
  await life.done();
  assert.equal(cache.puts, 0);
});

test('cancellation discards partial capture, releases budget and cancels upstream', async () => {
  const cache = new MemoryCache();
  const life = lifetime();
  let cancelled = false;
  const input = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(1024)); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const reader = captureForCache(input, cache, new Request(url), new Headers(), 2048, life).getReader();
  await reader.read();
  await reader.cancel();
  await life.done();
  assert.ok(cancelled);
  assert.equal(cache.puts, 0);
});

test('cache-write failures do not fail the client response', async () => {
  const life = lifetime();
  const cache: ProxyCache = { async match() { return undefined; }, async put() { throw new Error('unavailable'); } };
  const tapped = captureForCache(new Response('ok').body!, cache, new Request(url), new Headers(), 100, life);
  assert.equal(await new Response(tapped).text(), 'ok');
  await life.done();
});

test('capture obeys client backpressure instead of draining the upstream for cache', async () => {
  let pulls = 0;
  const cache = new MemoryCache();
  const life = lifetime();
  const input = new ReadableStream<Uint8Array>({ pull(controller) {
    pulls++; controller.enqueue(new Uint8Array(1024));
  } }, { highWaterMark: 0 });
  const reader = captureForCache(input, cache, new Request(url), new Headers(), 2048, life).getReader();
  assert.equal(pulls, 0);
  await reader.read();
  await Promise.resolve();
  assert.equal(pulls, 1);
  assert.equal(cache.puts, 0);
  await reader.cancel();
  await life.done();
});

test('parallel captures share the isolate budget and release it after completion', async () => {
  const cache = new MemoryCache();
  const states = [];
  for (let i = 0; i < 6; i++) {
    const life = lifetime();
    const input = new Response(new Uint8Array(1024 * 1024).fill(i)).body!;
    const reader = captureForCache(input, cache, new Request(`${url}?i=${i}`), new Headers(), 1024 * 1024, life).getReader();
    await reader.read();
    states.push({ reader, life });
  }
  for (const state of states) { assert.ok((await state.reader.read()).done); await state.life.done(); }
  assert.equal(cache.puts, 4);
  const life = lifetime();
  const next = captureForCache(new Response('budget released').body!, cache, new Request(`${url}?last`), new Headers(), 100, life);
  assert.equal(await new Response(next).text(), 'budget released');
  await life.done();
  assert.equal(cache.puts, 5);
});
