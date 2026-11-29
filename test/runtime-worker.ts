// Local test entrypoint only. Production has no upstream-override route or binding.
import { createProxy } from '../src/index';
import type { Env } from '../src/routing';

function chunks(text: string, width = 7): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) { controller.close(); return; }
      controller.enqueue(bytes.slice(offset, offset + width));
      offset += width;
    },
  }, { highWaterMark: 0 });
}

const proxy = createProxy({
  async fetch(href, init) {
    const url = new URL(href);
    const path = url.pathname;
    if (path === '/fixture/headers') {
      const headers = new Headers(init.headers);
      return Response.json({
        headers: Object.fromEntries(headers),
        originIsUpstream: headers.get('origin') === 'https://github.com',
        refererIsUpstream: headers.get('referer') === 'https://github.com/o/r',
        urlIsUpstream: url.origin === 'https://github.com',
      });
    }
    if (path === '/fixture/failure') throw new Error('fixture upstream unavailable');
    if (path === '/fixture/redirect') return new Response(null, {
      status: 302, headers: { Location: 'https://release-assets.githubusercontent.com/fixture?X-Amz-Signature=test', 'Set-Cookie': 'pref=a; Domain=.github.com; Secure; SameSite=Lax' },
    });
    if (path === '/fixture') {
      const headers = new Headers({
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src https://github.githubassets.com; img-src https://avatars.githubusercontent.com; form-action 'self'; frame-ancestors 'none'",
        ETag: 'old-html',
      });
      headers.append('Set-Cookie', '_gh_sess=anon; Domain=.github.com; Path=/; Secure; HttpOnly; SameSite=Lax');
      headers.append('Set-Cookie', 'color=dark; Expires=Wed, 21 Oct 2030 07:28:00 GMT; SameSite=None');
      const html = `<!doctype html><html><head>
<link rel="preload" as="script" href="https://github.githubassets.com/assets/fixture.js" integrity="sha256-old-preload">
<script src="https://github.githubassets.com/assets/fixture.js" integrity="sha256-old-script"></script>
<script src="https://external.example/script.js" integrity="sha256-keep-external"></script>
<link rel="stylesheet" href="https://github.githubassets.com/assets/fixture.css" integrity="sha256-old-css">
</head><body><h1>中文🙂</h1><a href="https://raw.githubusercontent.com/o/r/main/file.txt">raw</a>
<form action="/session"><input type="password" name="password"><button>Login</button></form>
<script type="application/json">{"url":"https://github.com/o/r"}</script></body></html>`;
      return new Response(chunks(html), { headers });
    }
    if (path === '/assets/fixture.js') return new Response(chunks('/*中文🙂*/ const root = "https://github.com/o/r"; const raw = "https://raw.githubusercontent.com/o/r/main/file.txt";'), {
      headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300', ETag: 'old-js' },
    });
    if (path === '/assets/fixture.css') return new Response(chunks('a{background:url(/assets/a.png)}b{background:url(https://avatars.githubusercontent.com/u/1)}'), {
      headers: { 'Content-Type': 'text/css', 'Cache-Control': 'public, max-age=300' },
    });
    if (url.hostname === 'raw.githubusercontent.com') return new Response(chunks('中文🙂 https://github.com/original https://raw.githubusercontent.com/original'), {
      headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'public, max-age=300', ETag: 'original-raw' },
    });
    if (url.hostname === 'avatars.githubusercontent.com') return new Response(new Uint8Array([0, 255, 12, 237, 13, 10]), {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=300' },
    });
    return new Response('fixture not found', { status: 404 });
  },
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (new URL(request.url).pathname === '/__test/subdomain') return proxy(new Request('https://gh.example.test/fixture'), env, ctx);
    return proxy(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
