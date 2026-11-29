import { isAuthenticationCookie } from './policy';
import { PRIMARY, type Routing } from './routing';

export function getSetCookies(headers: Headers): string[] {
  const extended = headers as Headers & { getSetCookie?: () => string[]; getAll?: (name: string) => string[] };
  if (typeof extended.getSetCookie === 'function') return extended.getSetCookie();
  if (typeof extended.getAll === 'function') return extended.getAll('Set-Cookie');
  if (!headers.has('Set-Cookie')) return [];
  // Never split on commas: Expires contains a comma.
  throw new Error('This runtime must support separate Set-Cookie headers');
}

const NAMESPACE = /^(?:__Host-|__Secure-)?ghp_[a-z0-9-]+__/;

function splitSecurityPrefix(name: string): [string, string] {
  const prefix = name.startsWith('__Host-') ? '__Host-' : name.startsWith('__Secure-') ? '__Secure-' : '';
  return [prefix, name.slice(prefix.length)];
}

function browserName(name: string, routing: Routing): string {
  if (routing.mode !== 'path' || routing.target === PRIMARY) return name;
  const [security, rest] = splitSecurityPrefix(name);
  return `${security}ghp_${routing.target.prefix}__${rest}`;
}

function upstreamName(name: string, routing: Routing): string | undefined {
  if (routing.mode !== 'path' || routing.target === PRIMARY) return NAMESPACE.test(name) ? undefined : name;
  const [security, rest] = splitSecurityPrefix(name);
  const namespace = `ghp_${routing.target.prefix}__`;
  return rest.startsWith(namespace) ? security + rest.slice(namespace.length) : undefined;
}

export function requestCookies(header: string | null, routing: Routing): string {
  if (!header) return '';
  const result: string[] = [];
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    const name = upstreamName(part.slice(0, separator).trim(), routing);
    const value = part.slice(separator + 1).trim();
    if (!name || isAuthenticationCookie(name, value)) continue;
    result.push(`${name}=${value}`);
  }
  return result.join('; ');
}

function defaultPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash <= 0 ? '/' : path.slice(0, slash);
}

/** Narrow Domain to host-only. Never share github.com cookies with user-content hosts. */
export function rewriteCookie(cookie: string, routing: Routing): string | undefined {
  const [pair, ...attributes] = cookie.split(';');
  const separator = pair!.indexOf('=');
  if (separator < 1) return undefined;
  const name = pair!.slice(0, separator).trim();
  const value = pair!.slice(separator + 1).trim();
  if (isAuthenticationCookie(name, value) || NAMESPACE.test(name)) return undefined;
  const attrs = new Map<string, { name: string; value: string | undefined }>();
  for (const attribute of attributes) {
    const equal = attribute.indexOf('=');
    const key = (equal < 0 ? attribute : attribute.slice(0, equal)).trim();
    if (!key) continue;
    attrs.set(key.toLowerCase(), { name: key, value: equal < 0 ? undefined : attribute.slice(equal + 1).trim() });
  }
  const domain = attrs.get('domain')?.value?.replace(/^\./, '').toLowerCase();
  if (domain && routing.target.hostname !== domain && !routing.target.hostname.endsWith(`.${domain}`)) return undefined;
  attrs.delete('domain');
  const set = (key: string, value?: string) => attrs.set(key.toLowerCase(), { name: key, value });
  let path = attrs.get('path')?.value;
  if (!path?.startsWith('/')) path = defaultPath(routing.upstream.pathname);
  if (routing.mode === 'path' && routing.target !== PRIMARY) set('Path', routing.pathFor(routing.target, path));
  const sameSite = attrs.get('samesite');
  if (sameSite) {
    const lower = sameSite.value?.toLowerCase();
    set('SameSite', lower === 'strict' ? 'Strict' : lower === 'none' ? 'None' : 'Lax');
    if (lower === 'none') set('Secure');
  }
  if (name.startsWith('__Host-')) { set('Secure'); set('Path', '/'); }
  if (name.startsWith('__Secure-') || attrs.has('partitioned')) set('Secure');
  return [
    `${browserName(name, routing)}=${value}`,
    ...[...attrs.values()].map((attribute) => attribute.name + (attribute.value === undefined ? '' : `=${attribute.value}`)),
  ].join('; ');
}
