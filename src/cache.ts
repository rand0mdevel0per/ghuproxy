import { getSetCookies } from './cookies';
import { type Env, type Routing } from './routing';

export interface ProxyCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}
export interface Lifetime { waitUntil(promise: Promise<unknown>): void }

const CACHE_VERSION = 'v1';
const CONDITIONALS = ['range', 'if-range', 'if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since'];
const SENSITIVE_QUERY = /(?:token|auth|signature|credential|secret|jwt|policy|key-pair-id|x-amz-|x-goog-)/i;
const SAFE_VARY = new Set(['accept', 'accept-language', 'origin', 'accept-encoding', 'authorization', 'cookie']);
// Shared per-isolate budget, in addition to a per-response cap. No clone()/tee().
const POOL_LIMIT = 4 * 1024 * 1024;
let reservedBytes = 0;

export function cacheLimit(env: Env): number {
  return boundedInteger(env.CACHE_MAX_BYTES, 256 * 1024, 0, 1024 * 1024);
}
function boundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = value === undefined ? fallback : Number(value);
  return Number.isInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

export function hasSensitiveQuery(routing: Routing): boolean {
  return [...routing.upstream.searchParams.keys()].some((name) => SENSITIVE_QUERY.test(name));
}

export async function cacheKey(request: Request, routing: Routing, env: Env): Promise<Request | undefined> {
  if (request.method !== 'GET' || !['raw', 'asset', 'image'].includes(routing.target.kind) || cacheLimit(env) === 0) return undefined;
  if (request.headers.has('cookie') || request.headers.has('authorization') || CONDITIONALS.some((name) => request.headers.has(name))) return undefined;
  if (/\b(?:no-cache|no-store|max-age\s*=\s*0)\b/i.test(request.headers.get('cache-control') ?? '') ||
      /no-cache/i.test(request.headers.get('pragma') ?? '')) return undefined;
  if (hasSensitiveQuery(routing)) return undefined;
  const variant = JSON.stringify([
    CACHE_VERSION, request.url, env.CACHE_TTL ?? '300', env.CACHE_MAX_BYTES ?? '262144', routing.mode,
    ...['accept', 'accept-language', 'origin'].map((name) => request.headers.get(name) ?? ''),
  ]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(variant));
  const key = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return new Request(`${routing.proxy.origin}/__ghproxy-cache/${CACHE_VERSION}/${key}`);
}

export function cacheTtl(response: Response, env: Env): number | undefined {
  if (response.status !== 200 || getSetCookies(response.headers).length || !response.body) return undefined;
  const policy = response.headers.get('cache-control') ?? '';
  if (/\b(?:private|no-store|no-cache)\b/i.test(policy)) return undefined;
  if ((response.headers.get('vary') ?? '').split(',').some((name) => name.trim() && !SAFE_VARY.has(name.trim().toLowerCase()))) return undefined;
  // Honor the origin's freshness ceiling. No explicit freshness => no cache.
  const seconds = /(?:^|,)\s*s-maxage\s*=\s*"?(\d+)/i.exec(policy)?.[1]
    ?? /(?:^|,)\s*max-age\s*=\s*"?(\d+)/i.exec(policy)?.[1];
  if (seconds === undefined) return undefined;
  const age = Number(response.headers.get('age') ?? '0');
  const ttl = Math.floor(Math.min(Number(seconds) - (Number.isFinite(age) ? Math.max(0, age) : 0), boundedInteger(env.CACHE_TTL, 300, 0, 86400)));
  if (ttl <= 0) return undefined;
  const length = response.headers.get('content-length');
  if (length !== null && Number(length) > cacheLimit(env)) return undefined;
  return ttl;
}

/** A bounded tap driven by the client. Slow readers cannot build an unbounded tee queue. */
export function captureForCache(
  input: ReadableStream<Uint8Array>, cache: ProxyCache, key: Request,
  responseHeaders: Headers, limit: number, lifetime: Lifetime,
): ReadableStream<Uint8Array> {
  const reader = input.getReader();
  let chunks: Uint8Array[] = [];
  let size = 0;
  let capturing = true;
  let settled = false;
  let finish!: () => void;
  lifetime.waitUntil(new Promise<void>((resolve) => { finish = resolve; }));
  const release = () => { reservedBytes -= size; size = 0; chunks = []; };
  const settle = () => { if (!settled) { settled = true; finish(); } };
  const discard = () => { capturing = false; release(); settle(); };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          reader.releaseLock();
          if (!capturing) return;
          // Total capture memory remains capped even while cache.put is in flight.
          const body = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
          chunks = [];
          const headers = new Headers(responseHeaders);
          headers.delete('X-GHProxy-Cache');
          headers.set('Content-Length', String(size));
          try { await cache.put(key, new Response(body, { headers })); }
          catch { /* A failed/locality-limited cache must not fail a successful download. */ }
          finally { release(); settle(); }
          return;
        }
        if (capturing) {
          if (size + next.value.byteLength > limit || reservedBytes + next.value.byteLength > POOL_LIMIT) discard();
          else {
            const copy = next.value.slice();
            chunks.push(copy);
            size += copy.byteLength;
            reservedBytes += copy.byteLength;
          }
        }
        controller.enqueue(next.value);
      } catch (error) {
        discard();
        controller.error(error);
        try { await reader.cancel(error); } catch { /* Already failed. */ }
        reader.releaseLock();
      }
    },
    async cancel(reason) {
      discard();
      try { await reader.cancel(reason); } finally { reader.releaseLock(); }
    },
  }, { highWaterMark: 0 });
}
