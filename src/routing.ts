import upstreamTable from './upstreams.json';

export interface Env {
  ROUTING_MODE?: string;
  CACHE_TTL?: string;
  CACHE_MAX_BYTES?: string;
  SHOW_NOTICE?: string;
}

export interface Upstream {
  prefix: string;
  hostname: string;
  kind: 'page' | 'raw' | 'asset' | 'image' | 'download' | 'api';
}

export const UPSTREAMS = upstreamTable as readonly Upstream[];
export const BY_PREFIX = new Map(UPSTREAMS.map((host) => [host.prefix, host]));
export const BY_HOST = new Map(UPSTREAMS.map((host) => [host.hostname, host]));
export const PRIMARY = UPSTREAMS[0]!;
export const PATH_PREFIX = '/__ghproxy/';

export class RoutingError extends Error {}

/** Derive routing ONLY from request.url, never Forwarded/X-Forwarded-Host. */
export class Routing {
  readonly proxy: URL;
  readonly mode: 'subdomain' | 'path';
  readonly baseDomain: string | undefined;
  readonly target: Upstream;
  readonly upstream: URL;

  constructor(url: string | URL, env: Env = {}) {
    this.proxy = new URL(url);
    if (!['http:', 'https:'].includes(this.proxy.protocol) || this.proxy.username || this.proxy.password) {
      throw new RoutingError('Invalid proxy URL');
    }
    const setting = env.ROUTING_MODE ?? 'auto';
    if (!['auto', 'subdomain', 'path'].includes(setting)) throw new RoutingError('Invalid ROUTING_MODE');
    const [label, ...rest] = this.proxy.hostname.split('.');
    const byLabel = BY_PREFIX.get(label!);
    const base = rest.join('.');
    const canUseSubdomains = Boolean(byLabel && base &&
      !this.proxy.hostname.endsWith('.workers.dev') &&
      (base.includes('.') || base === 'localhost'));
    if (setting === 'subdomain' && !canUseSubdomains) throw new RoutingError('Expected a mapped subdomain');
    this.mode = setting !== 'path' && canUseSubdomains ? 'subdomain' : 'path';
    this.baseDomain = this.mode === 'subdomain' ? base : undefined;
    const resolved = this.resolveProxy(this.proxy);
    if (!resolved) throw new RoutingError('Unknown proxy route');
    this.target = resolved.target;
    this.upstream = resolved.url;
  }

  /** URL origin plus the optional single-domain routing prefix (no trailing slash). */
  baseFor(target: Upstream): string {
    if (this.mode === 'subdomain') {
      const port = this.proxy.port ? `:${this.proxy.port}` : '';
      return `${this.proxy.protocol}//${target.prefix}.${this.baseDomain}${port}`;
    }
    return this.proxy.origin + (target === PRIMARY ? '' : `${PATH_PREFIX}${target.prefix}`);
  }

  pathFor(target: Upstream, pathname: string): string {
    return this.mode === 'path' && target !== PRIMARY
      ? `${PATH_PREFIX}${target.prefix}${pathname.startsWith('/') ? pathname : `/${pathname}`}`
      : pathname;
  }

  toProxy(value: string | URL, relativeTo: URL = this.upstream): string {
    let url: URL;
    try { url = new URL(value, relativeTo); } catch { return String(value); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return String(value);
    const target = BY_HOST.get(url.hostname);
    if (!target) return String(value);
    return this.baseFor(target) + url.pathname + url.search + url.hash;
  }

  toUpstream(value: string): string | undefined {
    let url: URL;
    try { url = new URL(value); } catch { return undefined; }
    return this.resolveProxy(url)?.url.href;
  }

  private resolveProxy(url: URL): { target: Upstream; url: URL } | undefined {
    if (url.protocol !== this.proxy.protocol || url.port !== this.proxy.port || url.username || url.password) return undefined;
    let target: Upstream;
    let path = url.pathname;
    if (this.mode === 'subdomain') {
      const suffix = `.${this.baseDomain}`;
      if (!url.hostname.endsWith(suffix)) return undefined;
      const match = BY_PREFIX.get(url.hostname.slice(0, -suffix.length));
      if (!match) return undefined;
      target = match;
    } else {
      if (url.origin !== this.proxy.origin) return undefined;
      target = PRIMARY;
      if (path.startsWith(PATH_PREFIX)) {
        const remainder = path.slice(PATH_PREFIX.length);
        const slash = remainder.indexOf('/');
        const prefix = slash < 0 ? remainder : remainder.slice(0, slash);
        const match = BY_PREFIX.get(prefix);
        if (!match) return undefined;
        target = match;
        path = slash < 0 ? '/' : remainder.slice(slash);
      }
    }
    const upstream = new URL(`https://${target.hostname}`);
    // Set pathname, rather than resolving a //path, to prevent authority injection.
    upstream.pathname = path;
    upstream.search = url.search;
    upstream.hash = url.hash;
    return { target, url: upstream };
  }
}
