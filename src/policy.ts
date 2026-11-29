import type { Routing } from './routing';

const AUTH_ROOTS = new Set([
  'login', 'signup', 'join', 'session', 'sessions', 'logout', 'password_reset',
  'password-reset', 'reset_password', 'account', 'accounts', 'settings', 'sudo',
  'sudo_mode', 'two-factor', 'two_factor_authentication', 'device', 'oauth', 'auth', 'sso',
]);
const AUTH_COOKIES = new Set([
  'user_session', '__Host-user_session_same_site', 'dotcom_user', 'saved_user_sessions',
]);

export function isAuthenticationCookie(name: string, value = ''): boolean {
  return AUTH_COOKIES.has(name) || (name === 'logged_in' && value !== 'no');
}

/** Normalize for policy checks only. Never turn a normalized path into a fetch URL. */
export function policyPath(path: string): string | undefined {
  let decoded = path;
  try {
    for (let i = 0; i < 4; i++) {
      if (!/%[0-9a-f]{2}/i.test(decoded)) break;
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch { return undefined; }
  // Reject ambiguous, deeply encoded separators rather than risk a policy bypass.
  if (/%[0-9a-f]{2}/i.test(decoded) || /[\u0000-\u001f\u007f]/.test(decoded)) return undefined;
  const parts: string[] = [];
  for (const part of decoded.replaceAll('\\', '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop(); else parts.push(part.toLowerCase());
  }
  return '/' + parts.join('/');
}

export function isBlockedPath(pathname: string, isApi = false): boolean {
  const canonical = policyPath(pathname);
  if (canonical === undefined) return true;
  const candidates = [canonical];
  let stage = pathname;
  // Check before AND after decoding/dot normalization: upstream routers can
  // disagree about when an encoded separator becomes structural.
  for (let i = 0; i <= 4; i++) {
    candidates.push(stage.replaceAll('\\', '/').toLowerCase());
    if (!/%[0-9a-f]{2}/i.test(stage)) break;
    try { stage = decodeURIComponent(stage); } catch { return true; }
  }
  return candidates.some((path) => {
    const parts = path.split('/').filter(Boolean);
    const first = (parts[0] ?? '').split(/[;.?#]/)[0]!;
    if (AUTH_ROOTS.has(first)) return true;
    if (isApi && ['user', 'authorizations', 'applications', 'installation'].includes(first)) return true;
    return /^(?:orgs|organizations|enterprises)$/.test(first) &&
      /^(?:sso|saml|authentication|settings)$/.test((parts[2] ?? '').split(/[;.?#]/)[0]!);
  });
}

export function isGitReadPost(request: Request, routing: Routing): boolean {
  return request.method === 'POST' && routing.target.hostname === 'github.com' &&
    /^\/[^/]+\/[^/]+\/git-upload-pack$/.test(routing.upstream.pathname) &&
    /^application\/x-git-upload-pack-request(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '');
}

export function isGitTransport(routing: Routing): boolean {
  return routing.target.hostname === 'github.com' &&
    /\/(?:info\/refs|git-upload-pack|git-receive-pack)$/.test(routing.upstream.pathname);
}

export function denial(request: Request, routing: Routing): number | undefined {
  if (request.headers.has('authorization') || request.headers.has('proxy-authorization')) return 403;
  if (request.headers.has('upgrade')) return 403;
  if ((routing.target.kind === 'page' || routing.target.kind === 'api') &&
      isBlockedPath(routing.upstream.pathname, routing.target.kind === 'api')) return 403;
  if (isGitTransport(routing) &&
      (routing.upstream.pathname.endsWith('/git-receive-pack') ||
       [...routing.upstream.searchParams.getAll('service')].some((value) => value !== 'git-upload-pack'))) return 403;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !isGitReadPost(request, routing)) return 405;
  return undefined;
}

const UNAVAILABLE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Unavailable in this build</title><style>
:root{color-scheme:light dark}body{margin:0;padding:48px 16px;font:16px/1.6 system-ui,sans-serif;background:light-dark(#f7f8fa,#15171b);color:light-dark(#24292f,#e6edf3)}main{max-width:620px;margin:auto}h1{font-size:26px}p{opacity:.85}
</style></head><body><main><h1>Unavailable in this build</h1>
<p>This is an independent, read-only proxy, not a GitHub-operated service.</p>
<p>Sign-in, sign-up, account operations and writes are disabled. Do not enter or send account credentials here.</p>
</main></body></html>`;

export function unavailable(method: string, status = 403): Response {
  return new Response(method === 'HEAD' ? null : UNAVAILABLE, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow, noarchive',
      'X-GHProxy-Mode': 'read-only',
      ...(status === 405 ? { Allow: 'GET, HEAD, OPTIONS' } : {}),
    },
  });
}
