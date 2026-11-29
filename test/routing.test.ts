import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Routing, UPSTREAMS } from '../src/routing';
import { denial, isBlockedPath, policyPath } from '../src/policy';

for (const target of UPSTREAMS) {
  test(`subdomain round-trip: ${target.hostname}`, () => {
    const routing = new Routing(`https://${target.prefix}.example.test/a%20b?x=1&x=2`);
    assert.equal(routing.mode, 'subdomain');
    assert.equal(routing.upstream.href, `https://${target.hostname}/a%20b?x=1&x=2`);
    assert.equal(routing.toProxy(routing.upstream), routing.proxy.href);
    assert.equal(routing.toUpstream(routing.proxy.href), routing.upstream.href);
  });
  test(`path fallback round-trip: ${target.hostname}`, () => {
    const root = new Routing('https://demo.account.workers.dev/');
    const url = root.toProxy(`https://${target.hostname}/x?a=1#b`);
    const routing = new Routing(url);
    assert.equal(routing.mode, 'path');
    assert.equal(routing.upstream.href, `https://${target.hostname}/x?a=1#b`);
    assert.equal(routing.toProxy(routing.upstream), url);
  });
}

test('arbitrary base domains, explicit path mode and local ports', () => {
  const custom = new Routing('https://gh.some.deep.example.test/a');
  assert.equal(custom.toProxy('https://raw.githubusercontent.com/a'), 'https://ghuc.some.deep.example.test/a');
  const local = new Routing('http://localhost:8787/a');
  assert.equal(local.toProxy('https://github.githubassets.com/x.css'), 'http://localhost:8787/__ghproxy/ghassets/x.css');
  const forced = new Routing('https://gh.example.test/a', { ROUTING_MODE: 'path' });
  assert.equal(forced.toProxy('https://raw.githubusercontent.com/a'), 'https://gh.example.test/__ghproxy/ghuc/a');
  assert.throws(() => new Routing('https://anything.example.test', { ROUTING_MODE: 'subdomain' }));
  assert.throws(() => new Routing('https://gh.example.test', { ROUTING_MODE: 'unknown' }));
});

test('routing is allowlisted; no target parameter, credentials, or host-header routing', () => {
  const routing = new Routing('https://gh.example.test//evil.test/a?url=https://evil.test');
  assert.equal(routing.upstream.hostname, 'github.com');
  assert.equal(routing.upstream.pathname, '//evil.test/a');
  assert.equal(routing.toUpstream('https://gh.example.test.evil.test/'), undefined);
  assert.equal(routing.toUpstream('https://gh.example.test:444/'), undefined);
  assert.equal(routing.toUpstream('http://gh.example.test/'), undefined);
  assert.equal(routing.toUpstream('https://user@gh.example.test/'), undefined);
  for (const url of ['https://github.com.evil.test/', 'https://github.com@evil.test/', 'https://github.com:444/']) {
    assert.equal(routing.toProxy(url), url);
  }
  assert.throws(() => new Routing('http://localhost/__ghproxy/https://evil.test/'));
});

for (const path of [
  '/login', '//login', '///SIGNUP', '/signup/', '/join?ignored', '/%6cogin', '/%256cogin',
  '/%2flogin', '/%252fsignup', '/a/../login', '/a/%2e%2e/login', '/login;foo',
  '/login/%2f../octocat', '/login.json', '/signup%3fflow=1',
  '/login/oauth/authorize', '/session', '/password_reset', '/settings/security',
  '/orgs/example/sso', '/enterprises/example/saml', '/a\\..\\login',
]) {
  test(`blocks authentication path: ${path}`, () => {
    assert.ok(isBlockedPath(path.split('?')[0]!));
  });
}

test('normalization rejects ambiguous encodings and allows public paths', () => {
  assert.equal(policyPath('/%E0%A4'), undefined);
  assert.equal(policyPath('/%252525256cogin'), undefined);
  assert.equal(isBlockedPath('/octocat/Hello-World/blob/main/login.ts'), false);
  assert.equal(isBlockedPath('/users/octocat', true), false);
  assert.equal(isBlockedPath('/user', true), true);
});

test('only GET/HEAD/OPTIONS and public git-upload-pack POST are accepted', () => {
  const url = 'https://gh.example.test/o/r.git/git-upload-pack';
  const git = new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/x-git-upload-pack-request' }, body: '0000' });
  assert.equal(denial(git, new Routing(url)), undefined);
  assert.equal(denial(new Request(url, { method: 'POST', body: '{}' }), new Routing(url)), 405);
  const write = 'https://gh.example.test/o/r/issues';
  assert.equal(denial(new Request(write, { method: 'POST' }), new Routing(write)), 405);
  const push = 'https://gh.example.test/o/r.git/info/refs?service=git-receive-pack';
  assert.equal(denial(new Request(push), new Routing(push)), 403);
  const read = 'https://gh.example.test/o/r.git/info/refs?service=git-upload-pack';
  assert.equal(denial(new Request(read), new Routing(read)), undefined);
  assert.equal(denial(new Request(read, { headers: { Authorization: 'Bearer secret' } }), new Routing(read)), 403);
});
