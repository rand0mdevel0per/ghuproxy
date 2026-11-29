import { potentiallyRewritten } from './headers';
import { isBlockedPath } from './policy';
import { BY_HOST, type Env, type Routing } from './routing';
import { rewriteRefresh } from './headers';

export function shouldRewrite(response: Response, routing: Routing): boolean {
  if (!potentiallyRewritten(routing) || response.status === 206 || response.status === 304) return false;
  if (/\battachment\b/i.test(response.headers.get('content-disposition') ?? '')) return false;
  const type = response.headers.get('content-type') ?? '';
  const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(type)?.[1];
  if (charset && !/^(?:utf-?8|us-ascii)$/i.test(charset)) return false;
  const mime = type.split(';')[0]!.trim().toLowerCase();
  return ['text/html', 'text/css', 'text/javascript', 'application/javascript', 'application/x-javascript', 'application/json', 'text/x-component'].includes(mime)
    || /^application\/[a-z0-9.+-]+\+json$/.test(mime);
}

export function prepareHtml(response: Response, routing: Routing, env: Env): Response {
  const rewriter = new HTMLRewriter()
    .on('[src], [href], [action], [poster], [data-src], [data-url]', {
      element(element) {
        const resource = element.getAttribute('src') ?? element.getAttribute('href');
        if (resource && ['script', 'link'].includes(element.tagName)) {
          try {
            const url = new URL(resource, routing.upstream);
            const target = BY_HOST.get(url.hostname);
            if (target && ['page', 'asset', 'api'].includes(target.kind) &&
                (element.tagName === 'script' || /\.(?:m?js|css)$/i.test(url.pathname) || ['script', 'style'].includes(element.getAttribute('as') ?? ''))) element.removeAttribute('integrity');
          } catch { /* Leave unrelated/malformed resource attributes alone. */ }
        }
        for (const attribute of ['src', 'href', 'action', 'poster', 'data-src', 'data-url']) {
          const value = element.getAttribute(attribute);
          if (value && (/^https?:\/\//i.test(value) || value.startsWith('/'))) {
            element.setAttribute(attribute, routing.toProxy(value));
          }
        }
      },
    })
    .on('meta[http-equiv="refresh"]', {
      element(element) {
        const value = element.getAttribute('content');
        if (value) element.setAttribute('content', rewriteRefresh(value, routing));
      },
    })
    .on('form', {
      element(element) {
        const action = element.getAttribute('action');
        if (!action) return;
        try {
          // A previous attribute handler may already have mapped the form action.
          const original = routing.toUpstream(action) ?? new URL(action, routing.upstream).href;
          const url = new URL(original);
          if (url.hostname === 'github.com' && isBlockedPath(url.pathname)) {
            element.replace('<p>Unavailable in this build</p>', { html: true });
          }
        } catch { /* The upstream browser would also reject this malformed URL. */ }
      },
    })
    .on('input[type="password"]', { element(element) { element.remove(); } });
  if (env.SHOW_NOTICE !== 'false' && routing.target.kind === 'page') {
    rewriter.on('body', {
      element(element) {
        element.prepend('<aside role="note" aria-label="Proxy notice"><strong>Independent read-only proxy.</strong> Not operated by GitHub. Sign-in and account actions are disabled.</aside>', { html: true });
      },
    });
  }
  return rewriter.transform(response);
}
