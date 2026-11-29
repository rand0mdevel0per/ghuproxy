import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OriginRewriter, rewriteStream, rewriteText } from '../src/rewrite';
import { Routing } from '../src/routing';

const routing = new Routing('https://gh.example.test/');
const before = [
  '<a href="https://github.com/o/r">中文🙂</a>',
  'const raw="https://raw.githubusercontent.com/o/r/main/a";',
  'url(//github.githubassets.com/assets/a.css)',
  String.raw`{"url":"https:\/\/avatars.githubusercontent.com\/u\/1"}`,
  'next=https%3A%2F%2Fgithub.com%2Flogin&n=1',
  '<a href="HTTPS://GITHUB.COM:443/o">upper</a>',
].join('\n');
const expected = [
  '<a href="https://gh.example.test/o/r">中文🙂</a>',
  'const raw="https://ghuc.example.test/o/r/main/a";',
  'url(//ghassets.example.test/assets/a.css)',
  String.raw`{"url":"https:\/\/avatars.example.test\/u\/1"}`,
  'next=https%3A%2F%2Fgh.example.test%2Flogin&n=1',
  '<a href="https://gh.example.test/o">upper</a>',
].join('\n');

test('absolute, protocol-relative, slash-escaped and percent-encoded URLs', () => {
  assert.equal(rewriteText(before, routing), expected);
});

test('every character cut gives the same result, including both sides of the overlap', () => {
  const input = 'padding.'.repeat(40) + before + before + '.tail'.repeat(40);
  const output = 'padding.'.repeat(40) + expected + expected + '.tail'.repeat(40);
  for (let cut = 0; cut <= input.length; cut++) {
    const rewriter = new OriginRewriter(routing);
    assert.equal(rewriter.push(input.slice(0, cut)) + rewriter.push(input.slice(cut), true), output, `cut=${cut}`);
  }
});

test('one byte chunks preserve UTF-8 and rewrite across arbitrary boundaries', async () => {
  const bytes = new TextEncoder().encode(before);
  let offset = 0;
  const input = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) controller.close(); else controller.enqueue(bytes.slice(offset, ++offset));
    },
  });
  assert.equal(await new Response(rewriteStream(input, routing)).text(), expected);
});

test('lookalike hosts, nondefault ports, credentials and other schemes are not rewritten', () => {
  const input = [
    'https://github.com.evil.test/a', 'https://github.com@evil.test/a', 'https://github.com:444/a',
    'https://github.com%2eevil.test/a', 'nothttps://github.com/a', 'ftp://github.com/a',
    'https://unrelated.test//github.com/a', 'raw.githubusercontent.com', 'user@github.com',
  ].join(' ');
  assert.equal(rewriteText(input, routing), input);
});

test('single-origin mode rewrites protocols and encoded path prefixes', () => {
  const local = new Routing('http://localhost:8787/');
  assert.equal(rewriteText('"https://raw.githubusercontent.com/o/r"', local), '"http://localhost:8787/__ghproxy/ghuc/o/r"');
  assert.equal(rewriteText('"https%3a%2f%2fraw.githubusercontent.com%2Fo"', local), '"http%3A%2F%2Flocalhost%3A8787%2F__ghproxy%2Fghuc%2Fo"');
});

test('left-boundary context survives a flush', () => {
  for (const prefix of ['x', '/', ':', '=', ' ']) {
    const input = 'a'.repeat(200) + prefix + '//github.com/hello' + 'z'.repeat(200);
    const expected = rewriteText(input, routing);
    for (let size = 1; size < 150; size++) {
      const rewriter = new OriginRewriter(routing);
      let result = '';
      for (let offset = 0; offset < input.length; offset += size) result += rewriter.push(input.slice(offset, offset + size));
      assert.equal(result + rewriter.push('', true), expected);
    }
  }
});

test('pending storage stays bounded over a large document', () => {
  const rewriter = new OriginRewriter(routing);
  let length = 0;
  const chunk = 'a'.repeat(4096) + ' https://github.com/x ';
  for (let i = 0; i < 3000; i++) {
    length += rewriter.push(chunk).length;
    assert.ok(rewriter.pendingCharacters <= rewriter.overlap);
  }
  length += rewriter.push('', true).length;
  assert.equal(length, 3000 * ('a'.repeat(4096) + ' https://gh.example.test/x ').length);
});

test('stream starts producing before EOF and propagates cancellation', async () => {
  let cancelled = false;
  let pulls = 0;
  const input = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      controller.enqueue(new TextEncoder().encode('x'.repeat(64 * 1024)));
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const reader = rewriteStream(input, routing).getReader();
  const first = await reader.read();
  assert.ok(first.value && first.value.length > 0 && first.value.length <= 16 * 1024);
  assert.equal(pulls, 1);
  await reader.cancel();
  assert.ok(cancelled);
});

test('upstream stream errors reach the client', async () => {
  const stream = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error('fixture failure')); } });
  await assert.rejects(new Response(rewriteStream(stream, routing)).text(), /fixture failure/);
});

test('single-origin CSS preserves stylesheet-relative roots and protocol-relative hosts', () => {
  const local = new Routing('http://localhost:8787/__ghproxy/ghassets/assets/a.css');
  const before = 'a{background:url(/assets/a.png)}b{src:url( "/fonts/a.woff2")}c{src:url(//avatars.githubusercontent.com/u/1)}@import "/assets/b.css";';
  const expected = 'a{background:url(http://localhost:8787/__ghproxy/ghassets/assets/a.png)}b{src:url( "http://localhost:8787/__ghproxy/ghassets/fonts/a.woff2")}c{src:url(//localhost:8787/__ghproxy/avatars/u/1)}@import "http://localhost:8787/__ghproxy/ghassets/assets/b.css";';
  for (let split = 0; split <= before.length; split++) {
    const rewriter = new OriginRewriter(local, { css: true });
    assert.equal(rewriter.push(before.slice(0, split)) + rewriter.push(before.slice(split), true), expected);
  }
});
