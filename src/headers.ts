import { getSetCookies, requestCookies, rewriteCookie } from './cookies';
import { isGitTransport } from './policy';
import { BY_HOST, UPSTREAMS, type Routing } from './routing';

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function stripTransportHeaders(headers: Headers): void {
  for (const token of (headers.get('connection') ?? '').split(',')) if (token.trim()) headers.delete(token.trim());
  for (const name of HOP_BY_HOP) headers.delete(name);
}

export function potentiallyRewritten(routing: Routing): boolean {
  return ['page', 'asset', 'api'].includes(routing.target.kind) && !isGitTransport(routing);
}

function upstreamSite(hostname: string): string {
  return ['github.com', 'githubusercontent.com', 'githubassets.com']
    .find((domain) => hostname === domain || hostname.endsWith(`.${domain}`)) ?? hostname;
}

export function buildRequestHeaders(request: Request, routing: Routing): Headers {
  const headers = new Headers(request.headers);
  stripTransportHeaders(headers);
  for (const name of [
    'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip',
    'true-client-ip', 'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor',
    'authorization', 'x-github-otp',
  ]) headers.delete(name);
  headers.set('Host', routing.target.hostname);
  if (!headers.has('User-Agent')) headers.set('User-Agent', 'read-only-proxy');
  const cookie = requestCookies(request.headers.get('cookie'), routing);
  if (cookie) headers.set('Cookie', cookie); else headers.delete('Cookie');

  let source: URL | undefined;
  const referer = headers.get('referer');
  if (referer) {
    const mapped = routing.toUpstream(referer);
    if (mapped) { headers.set('Referer', mapped); source = new URL(mapped); }
  }
  const origin = headers.get('origin');
  if (origin) {
    const mapped = routing.toUpstream(origin);
    // An Origin header is an origin, never a URL containing a path or credentials.
    if (mapped && new URL(origin).origin === origin) {
      const url = new URL(mapped);
      headers.set('Origin', url.origin);
      source = url;
    } else {
      // Do not turn an unrelated/null origin into a trusted GitHub origin.
      source = undefined;
    }
  }
  if (source && headers.get('sec-fetch-site') !== 'none') {
    headers.set('Sec-Fetch-Site', source.origin === routing.upstream.origin ? 'same-origin'
      : upstreamSite(source.hostname) === upstreamSite(routing.target.hostname) ? 'same-site' : 'cross-site');
  }
  if (potentiallyRewritten(routing)) {
    // A 304/206 for the original representation cannot be reused for rewritten bytes.
    for (const name of ['if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since', 'if-range', 'range']) headers.delete(name);
  }
  if (routing.target.kind !== 'download' && !isGitTransport(routing)) headers.set('Accept-Encoding', 'identity');
  return headers;
}

function rewriteSource(source: string, routing: Routing): string {
  const wildcard = /^(?:https?:\/\/)?\*\.([a-z0-9.-]+)(\/.*)?$/i.exec(source);
  if (wildcard) {
    const matches = UPSTREAMS.filter((target) => target.hostname.endsWith(`.${wildcard[1]!.toLowerCase()}`));
    if (matches.length) return matches.map((target) => routing.baseFor(target) + (wildcard[2] ?? '/')).join(' ');
  }
  const bare = /^([a-z0-9.-]+)(?::443)?(\/.*)?$/i.exec(source);
  if (bare) {
    const target = BY_HOST.get(bare[1]!.toLowerCase());
    if (target) return routing.baseFor(target) + (bare[2] ?? '/');
  }
  if (/^https?:\/\//i.test(source)) {
    try {
      const url = new URL(source);
      if (BY_HOST.has(url.hostname)) return routing.toProxy(url);
    } catch { /* A CSP source need not be a URL. */ }
  }
  return source;
}

export function rewriteCsp(value: string, routing: Routing): string {
  return value.split(';').map((directive) => {
    const [name, ...sources] = directive.trim().split(/\s+/);
    return [name, ...sources.map((source) => rewriteSource(source, routing))].join(' ');
  }).join('; ');
}

export function rewriteRefresh(value: string, routing: Routing): string {
  return value.replace(/(\burl\s*=\s*)(["']?)(.*?)\2\s*$/i,
    (_all, prefix: string, quote: string, url: string) => `${prefix}${quote}${routing.toProxy(url)}${quote}`);
}

export function buildResponseHeaders(response: Response, routing: Routing): Headers {
  const headers = new Headers(response.headers);
  stripTransportHeaders(headers);
  for (const name of ['alt-svc', 'clear-site-data', 'report-to', 'reporting-endpoints', 'nel']) headers.delete(name);
  for (const name of ['location', 'content-location']) {
    const value = headers.get(name);
    if (value) headers.set(name, routing.toProxy(value));
  }
  const refresh = headers.get('refresh');
  if (refresh) headers.set('Refresh', rewriteRefresh(refresh, routing));
  const link = headers.get('link');
  if (link) headers.set('Link', link.replace(/<([^>]+)>([^<]*)/g, (_all, url: string, attributes: string) => {
    const mapped = routing.toProxy(url);
    const modifiedAsset = mapped !== url && /\.(?:m?js|css)(?:[?#]|$)/i.test(url);
    return `<${mapped}>` + (modifiedAsset ? attributes.replace(/;\s*integrity\s*=\s*(?:"[^"]*"|[^;,\s]+)/gi, '') : attributes);
  }));
  for (const name of ['content-security-policy', 'content-security-policy-report-only']) {
    const value = headers.get(name);
    if (value) headers.set(name, rewriteCsp(value, routing));
  }
  const allowOrigin = headers.get('access-control-allow-origin');
  if (allowOrigin && allowOrigin !== '*' && allowOrigin !== 'null') {
    const mapped = routing.toProxy(allowOrigin);
    if (mapped !== allowOrigin) headers.set('Access-Control-Allow-Origin', new URL(mapped).origin);
  }
  headers.delete('Set-Cookie');
  for (const cookie of getSetCookies(response.headers)) {
    const rewritten = rewriteCookie(cookie, routing);
    if (rewritten) headers.append('Set-Cookie', rewritten);
  }
  headers.set('X-GHProxy-Mode', 'read-only');
  headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  if (!headers.has('Referrer-Policy')) headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  return headers;
}

export function removeRepresentationHeaders(headers: Headers): void {
  for (const name of ['content-length', 'content-encoding', 'etag', 'last-modified', 'content-md5', 'digest', 'content-digest', 'repr-digest', 'accept-ranges']) headers.delete(name);
}
