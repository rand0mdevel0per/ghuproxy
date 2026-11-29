import { PRIMARY, Routing, UPSTREAMS } from './routing';

type Rule = { from: string; to: string; form: 'plain' | 'escaped' | 'encoded' | 'css-root'; relative: boolean };
export interface RewriteOptions { css?: boolean }
const SLICE_BYTES = 16 * 1024;
const LEFT_CONTEXT = 8;
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Literal, bounded URL-origin matching. Never apply this to raw files/binary data. */
export class OriginRewriter {
  private readonly rules = new Map<string, Rule>();
  private readonly pattern: RegExp;
  readonly overlap: number;
  private pending = '';
  private leftContext = '';

  constructor(routing: Routing, options: RewriteOptions = {}) {
    for (const target of UPSTREAMS) {
      const destination = routing.baseFor(target);
      for (const [scheme, port] of [['https:', ':443'], ['http:', ':80'], ['', '']] as const) {
        for (const suffix of port ? ['', port] : ['']) {
          const source = `${scheme}//${target.hostname}${suffix}`;
          const replacement = scheme ? destination : destination.replace(/^https?:/, '');
          for (const form of ['plain', 'escaped', 'encoded'] as const) {
            const encode = form === 'plain' ? (s: string) => s : form === 'escaped'
              ? (s: string) => s.replaceAll('/', '\\/') : encodeURIComponent;
            const from = encode(source);
            this.rules.set(from.toLowerCase(), { from, to: encode(replacement), form, relative: !scheme });
          }
        }
      }
    }
    if (options.css && routing.mode === 'path' && routing.target !== PRIMARY) {
      // CSS root-relative URLs resolve against the stylesheet, not the document.
      // Bounded whitespace variants keep the matcher finite; JS root paths are NOT
      // rewritten this way because fetch() resolves them against the document.
      for (const gap of ['', ' ', '  ', '   ', '    ', '\t', '\n']) {
        for (const quote of ['', '"', "'"]) {
          const from = `url(${gap}${quote}/`;
          this.rules.set(from, { from, to: `url(${gap}${quote}${routing.baseFor(routing.target)}/`, form: 'css-root', relative: false });
        }
        for (const quote of ['"', "'"]) {
          const from = `@import${gap}${quote}/`;
          this.rules.set(from, { from, to: `@import${gap}${quote}${routing.baseFor(routing.target)}/`, form: 'css-root', relative: false });
        }
      }
    }
    const sources = [...this.rules.values()].map((rule) => rule.from).sort((a, b) => b.length - a.length);
    this.pattern = new RegExp(sources.map(escapeRegex).join('|'), 'gi');
    // Longest token + enough right context for an escaped/percent-encoded delimiter.
    this.overlap = Math.max(...sources.map((source) => source.length)) + 8;
  }

  get pendingCharacters(): number { return this.pending.length; }

  push(text: string, final = false): string {
    this.pending += text;
    let cutoff = final ? this.pending.length : Math.max(0, this.pending.length - this.overlap);
    // JS strings use UTF-16. Never hand TextEncoder half of a surrogate pair.
    if (!final && cutoff > 0 && /[\uD800-\uDBFF]/.test(this.pending[cutoff - 1]!) &&
        /[\uDC00-\uDFFF]/.test(this.pending[cutoff] ?? '')) cutoff--;
    if (cutoff === 0 && !final) return '';
    this.pattern.lastIndex = 0;
    const pieces: string[] = [];
    let cursor = 0;
    for (let match = this.pattern.exec(this.pending); match && match.index < cutoff; match = this.pattern.exec(this.pending)) {
      const rule = this.rules.get(match[0].toLowerCase())!;
      const end = match.index + match[0].length;
      const before = match.index >= LEFT_CONTEXT ? this.pending.slice(match.index - LEFT_CONTEXT, match.index)
        : (this.leftContext + this.pending.slice(0, match.index)).slice(-LEFT_CONTEXT);
      const after = this.pending.slice(end, end + 8);
      if (!validLeft(before, rule) || !validRight(after, rule)) {
        // A rejected CSS root prefix may contain a valid //host token.
        this.pattern.lastIndex = match.index + 1;
        continue;
      }
      pieces.push(this.pending.slice(cursor, match.index), rule.to);
      cursor = end;
    }
    // A complete match may extend beyond the nominal cutoff; consume it atomically.
    const consumed = Math.max(cutoff, cursor);
    pieces.push(this.pending.slice(cursor, consumed));
    this.leftContext = (this.leftContext + this.pending.slice(0, consumed)).slice(-LEFT_CONTEXT);
    this.pending = this.pending.slice(consumed);
    return pieces.join('');
  }
}

function validLeft(before: string, rule: Rule): boolean {
  if (!before || /%(?:3d|22|27|28|20)$/i.test(before)) return true;
  const last = before.at(-1)!;
  if (/[a-z0-9_.+%/\\-]/i.test(last)) return false;
  return !(rule.relative && last === ':');
}

function validRight(after: string, rule: Rule): boolean {
  if (rule.form === 'css-root') return !after.startsWith('/');
  if (!after || /^[\s"'`<>\)\]\}]/.test(after)) return true;
  if (/^[?#]/.test(after)) return true;
  if (rule.form === 'plain' && after.startsWith('/')) return true;
  if (rule.form === 'escaped' && after.startsWith('\\/')) return true;
  if (/^\\["']/.test(after)) return true;
  return rule.form === 'encoded' && /^(?:%(?:2f|3f|23|22|27|20)|[&])/i.test(after);
}

export function rewriteText(text: string, routing: Routing): string {
  return new OriginRewriter(routing).push(text, true);
}

/** Pull-based processing propagates client backpressure and cancellation upstream. */
export function rewriteStream(input: ReadableStream<Uint8Array>, routing: Routing, options: RewriteOptions = {}): ReadableStream<Uint8Array> {
  const reader = input.getReader();
  const decoder = new TextDecoder('utf-8');
  const encoder = new TextEncoder();
  const rewriter = new OriginRewriter(routing, options);
  let current: Uint8Array | undefined;
  let offset = 0;
  let finished = false;
  let released = false;
  const release = () => { if (!released) { released = true; reader.releaseLock(); } };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!finished) {
          if (!current || offset === current.byteLength) {
            const next = await reader.read();
            if (next.done) {
              finished = true;
              const output = rewriter.push(decoder.decode(), true);
              if (output) controller.enqueue(encoder.encode(output));
              controller.close();
              release();
              return;
            }
            current = next.value;
            offset = 0;
          }
          const end = Math.min(offset + SLICE_BYTES, current.byteLength);
          const text = decoder.decode(current.subarray(offset, end), { stream: true });
          offset = end;
          const output = rewriter.push(text);
          if (output) { controller.enqueue(encoder.encode(output)); return; }
        }
      } catch (error) {
        finished = true;
        controller.error(error);
        try { await reader.cancel(error); } catch { /* Already failed. */ }
        release();
      }
    },
    async cancel(reason) {
      finished = true;
      current = undefined;
      try { await reader.cancel(reason); } finally { release(); }
    },
  }, { highWaterMark: 0 });
}
