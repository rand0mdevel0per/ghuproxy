import { cacheKey, cacheLimit, cacheTtl, captureForCache, hasSensitiveQuery, type Lifetime, type ProxyCache } from './cache';
import { prepareHtml, shouldRewrite } from './content';
import { getSetCookies } from './cookies';
import { buildRequestHeaders, buildResponseHeaders, removeRepresentationHeaders } from './headers';
import { denial, unavailable } from './policy';
import { Routing, RoutingError, type Env } from './routing';
import { rewriteStream } from './rewrite';

export interface Dependencies {
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  cache?: ProxyCache | null;
  html?: typeof prepareHtml;
}

function failure(method: string, message: string, status: number): Response {
  return new Response(method === 'HEAD' ? null : `${message}\n`, {
    status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
  });
}

function preflight(request: Request, routing: Routing): Response {
  const origin = request.headers.get('origin');
  if (!origin) return new Response(null, { status: 204, headers: { Allow: 'GET, HEAD, OPTIONS', 'Cache-Control': 'no-store' } });
  if (!routing.toUpstream(origin) || new URL(origin).origin !== origin) return unavailable(request.method);
  const method = request.headers.get('access-control-request-method') ?? 'GET';
  if (!['GET', 'HEAD'].includes(method.toUpperCase())) return unavailable(request.method, 405);
  const requested = (request.headers.get('access-control-request-headers') ?? '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean);
  const permitted = new Set(['accept', 'accept-language', 'content-type', 'range', 'x-requested-with', 'x-csrf-token', 'x-github-api-version']);
  if (requested.some((name) => !permitted.has(name))) return unavailable(request.method);
  return new Response(null, { status: 204, headers: {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': requested.join(', '),
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
    'Cache-Control': 'no-store',
  } });
}

export function createProxy(dependencies: Dependencies = {}) {
  return async function handle(request: Request, env: Env, lifetime: Lifetime): Promise<Response> {
    const clientUrl = new URL(request.url);
    if (clientUrl.pathname === '/__ghproxy/health' && ['GET', 'HEAD'].includes(request.method)) {
      return new Response(request.method === 'HEAD' ? null : JSON.stringify({ ok: true, mode: 'read-only' }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
      });
    }
    if (clientUrl.pathname.startsWith('/__ghproxy-cache/')) return failure(request.method, 'Not found', 404);
    let routing: Routing;
    try { routing = new Routing(clientUrl, env); }
    catch (error) {
      if (error instanceof RoutingError) return failure(request.method, 'Unknown route or invalid routing configuration', 404);
      throw error;
    }
    const denied = denial(request, routing);
    if (denied) return unavailable(request.method, denied);
    if (request.method === 'OPTIONS') return preflight(request, routing);

    const cache = dependencies.cache === undefined ? (typeof caches === 'undefined' ? undefined : caches.default) : dependencies.cache;
    const key = cache ? await cacheKey(request, routing, env) : undefined;
    if (cache && key) {
      try {
        const cached = await cache.match(key);
        if (cached) {
          const headers = new Headers(cached.headers);
          headers.set('X-GHProxy-Cache', 'HIT');
          return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers });
        }
      } catch { /* Cache unavailable: fall back to the upstream. */ }
    }

    const fetchUpstream = dependencies.fetch ?? ((url, init) => fetch(url, init));
    let upstream: Response;
    try {
      upstream = await fetchUpstream(routing.upstream.href, {
        method: request.method,
        headers: buildRequestHeaders(request, routing),
        body: request.method === 'GET' || request.method === 'HEAD' ? null : request.body,
        // Never forward cookies/headers across an automatic cross-host redirect.
        redirect: 'manual',
        cache: 'no-store',
        signal: request.signal,
      });
    } catch {
      return failure(request.method, 'Upstream request failed', 502);
    }

    const headers = buildResponseHeaders(upstream, routing);
    const rewrittenRepresentation = shouldRewrite(upstream, routing);
    const transform = rewrittenRepresentation && request.method !== 'HEAD';
    if (rewrittenRepresentation) removeRepresentationHeaders(headers);
    let body = upstream.body;
    if (transform && body) {
      const isHtml = upstream.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'text/html';
      const source = isHtml ? (dependencies.html ?? prepareHtml)(upstream, routing, env).body! : body;
      body = rewriteStream(source, routing, { css: /^text\/css(?:\s*;|$)/i.test(upstream.headers.get('content-type') ?? '') });
    }

    // Admission uses ORIGINAL headers, including Set-Cookie, never the sanitized ones.
    const ttl = key ? cacheTtl(upstream, env) : undefined;
    const encodedPassthrough = !transform && !!headers.get('content-encoding') && headers.get('content-encoding') !== 'identity';
    const cacheable = Boolean(cache && key && body && ttl !== undefined && !encodedPassthrough);
    if (request.headers.has('cookie') || request.headers.has('authorization') || hasSensitiveQuery(routing) ||
        /\b(?:private|no-store|no-cache)\b/i.test(upstream.headers.get('cache-control') ?? '') ||
        getSetCookies(upstream.headers).length ||
        !['raw', 'asset', 'image'].includes(routing.target.kind)) {
      headers.set('Cache-Control', 'private, no-store');
      headers.delete('CDN-Cache-Control');
      headers.delete('Cloudflare-CDN-Cache-Control');
      headers.delete('Expires');
    }
    headers.set('X-GHProxy-Cache', cacheable ? 'MISS' : 'BYPASS');
    if (cacheable) {
      headers.set('Cache-Control', `public, max-age=${ttl}`);
      headers.delete('CDN-Cache-Control');
      headers.delete('Cloudflare-CDN-Cache-Control');
      headers.delete('Expires');
      headers.delete('Age');
      headers.delete('Content-Length');
      body = captureForCache(body!, cache!, key!, headers, cacheLimit(env), lifetime);
    }
    if (request.method === 'HEAD' || [204, 205, 304].includes(upstream.status)) {
      if (body) lifetime.waitUntil(body.cancel().catch(() => {}));
      body = null;
    }
    return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers });
  };
}

export default { fetch: createProxy() } satisfies ExportedHandler<Env>;
