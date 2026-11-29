import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getSetCookies, requestCookies, rewriteCookie } from '../src/cookies';
import { buildRequestHeaders, buildResponseHeaders, rewriteCsp } from '../src/headers';
import { Routing } from '../src/routing';

const routing = new Routing('https://gh.example.test/o/r');

test('cookies remain separate even with commas in Expires', () => {
  const headers = new Headers();
  headers.append('Set-Cookie', '_gh_sess=abc; Domain=.github.com; Path=/; HttpOnly; Secure; SameSite=Lax');
  headers.append('Set-Cookie', 'color=dark; Expires=Wed, 21 Oct 2030 07:28:00 GMT; SameSite=Strict');
  const rewritten = buildResponseHeaders(new Response('x', { headers }), routing);
  const cookies = getSetCookies(rewritten);
  assert.equal(cookies.length, 2);
  assert.match(cookies[0]!, /HttpOnly; Secure; SameSite=Lax/);
  assert.doesNotMatch(cookies.join(';'), /Domain=/i);
  assert.match(cookies[1]!, /Expires=Wed, 21 Oct 2030 07:28:00 GMT/);
});

test('SameSite is not indiscriminately relaxed and prefix rules survive', () => {
  assert.equal(rewriteCookie('a=b; SameSite=None', routing), 'a=b; SameSite=None; Secure');
  assert.equal(rewriteCookie('a=b; SameSite=Strict', routing), 'a=b; SameSite=Strict');
  assert.equal(rewriteCookie('a=b; SameSite=bogus', routing), 'a=b; SameSite=Lax');
  const host = rewriteCookie('__Host-anon=a; Domain=github.com; Path=/wrong', routing)!;
  assert.match(host, /Path=\//);
  assert.match(host, /Secure/);
  assert.doesNotMatch(host, /Domain=/);
  assert.equal(rewriteCookie('a=b; Domain=evil.test', routing), undefined);
  assert.equal(rewriteCookie('user_session=secret; Path=/', routing), undefined);
  assert.equal(rewriteCookie('logged_in=yes', routing), undefined);
  assert.equal(rewriteCookie('logged_in=no', routing), 'logged_in=no');
});

test('path routing namespaces secondary cookies and prevents cross-upstream leakage', () => {
  const raw = new Routing('https://proxy.example.test/__ghproxy/ghuc/o/r/file');
  const root = new Routing('https://proxy.example.test/o/r');
  assert.equal(rewriteCookie('pref=raw; Path=/; SameSite=Lax', raw), 'ghp_ghuc__pref=raw; Path=/__ghproxy/ghuc/; SameSite=Lax');
  const cookies = '_gh_sess=main; ghp_ghuc__pref=raw; ghp_api__pref=api; user_session=secret';
  assert.equal(requestCookies(cookies, raw), 'pref=raw');
  assert.equal(requestCookies(cookies, root), '_gh_sess=main');
  const host = rewriteCookie('__Host-anon=raw; Secure; Path=/', raw)!;
  assert.equal(host, '__Host-ghp_ghuc__anon=raw; Secure; Path=/');
  assert.equal(requestCookies('__Host-ghp_ghuc__anon=raw; __Host-anon=main', raw), '__Host-anon=raw');
});

test('Host, Origin, Referer and Fetch Metadata are consistently reverse-mapped', () => {
  const assets = new Routing('https://ghassets.example.test/assets/a.js');
  const request = new Request(assets.proxy.href, { headers: {
    Host: 'evil.test', Origin: 'https://gh.example.test', Referer: 'https://gh.example.test/o/r?tab=readme',
    'Sec-Fetch-Site': 'same-site', Cookie: 'color=dark; user_session=secret; logged_in=yes',
    'X-Forwarded-Host': 'evil.test', 'CF-Connecting-IP': '192.0.2.1',
    'If-None-Match': 'original', Range: 'bytes=0-99',
  } });
  const headers = buildRequestHeaders(request, assets);
  assert.equal(headers.get('host'), 'github.githubassets.com');
  assert.equal(headers.get('origin'), 'https://github.com');
  assert.equal(headers.get('referer'), 'https://github.com/o/r?tab=readme');
  assert.equal(headers.get('sec-fetch-site'), 'cross-site');
  assert.equal(headers.get('cookie'), 'color=dark');
  for (const name of ['x-forwarded-host', 'cf-connecting-ip', 'if-none-match', 'range']) assert.equal(headers.get(name), null);
});

test('unrelated origins are never converted into trusted origins', () => {
  for (const origin of ['null', 'https://evil.test', 'https://gh.example.test/path']) {
    const headers = buildRequestHeaders(new Request(routing.proxy.href, { headers: { Origin: origin, 'Sec-Fetch-Site': 'cross-site' } }), routing);
    assert.equal(headers.get('origin'), origin);
    assert.equal(headers.get('sec-fetch-site'), 'cross-site');
  }
});

test('raw response validators and Range requests are preserved', () => {
  const raw = new Routing('https://ghuc.example.test/o/r/main/f');
  const headers = buildRequestHeaders(new Request(raw.proxy.href, { headers: { Range: 'bytes=5-10', 'If-Range': 'etag' } }), raw);
  assert.equal(headers.get('range'), 'bytes=5-10');
  assert.equal(headers.get('if-range'), 'etag');
});

test('CSP is mapped, not deleted; wildcard sources stay inside the allowlist', () => {
  const policy = "default-src 'none'; script-src github.githubassets.com 'nonce-abc'; connect-src 'self' https://api.github.com https://*.githubusercontent.com; frame-ancestors 'none'";
  const output = rewriteCsp(policy, routing);
  assert.match(output, /default-src 'none'/);
  assert.match(output, /https:\/\/ghassets.example.test\//);
  assert.match(output, /'nonce-abc'/);
  assert.match(output, /https:\/\/api.example.test\//);
  assert.match(output, /https:\/\/ghuc.example.test\//);
  assert.doesNotMatch(output, /\*\.example.test|githubusercontent.com/);
  const path = rewriteCsp('script-src https://github.githubassets.com', new Routing('https://proxy.example.test/'));
  assert.equal(path, 'script-src https://proxy.example.test/__ghproxy/ghassets/');
});

test('Location, CORS, Refresh, Link and transport headers are handled', () => {
  const response = new Response('x', { headers: {
    Location: '/login', Refresh: '0; url="https://github.com/signup"',
    'Access-Control-Allow-Origin': 'https://github.com',
    Link: '<https://github.githubassets.com/a.js>; rel=preload; integrity="sha256-old"',
    Connection: 'X-Remove', 'X-Remove': 'value', 'Alt-Svc': 'h3=":443"',
  } });
  const headers = buildResponseHeaders(response, routing);
  assert.equal(headers.get('location'), 'https://gh.example.test/login');
  assert.equal(headers.get('refresh'), '0; url="https://gh.example.test/signup"');
  assert.equal(headers.get('access-control-allow-origin'), 'https://gh.example.test');
  assert.equal(headers.get('link'), '<https://ghassets.example.test/a.js>; rel=preload');
  for (const name of ['connection', 'x-remove', 'alt-svc']) assert.equal(headers.get(name), null);
});
