import type { Lifetime, ProxyCache } from '../src/cache';

export class MemoryCache implements ProxyCache {
  entries = new Map<string, { body: Uint8Array; headers: Headers }>();
  puts = 0;
  async match(request: Request): Promise<Response | undefined> {
    const entry = this.entries.get(request.url);
    return entry ? new Response(entry.body.slice(), { headers: entry.headers }) : undefined;
  }
  async put(request: Request, response: Response): Promise<void> {
    this.puts++;
    this.entries.set(request.url, { body: new Uint8Array(await response.arrayBuffer()), headers: new Headers(response.headers) });
  }
}
export function lifetime(): Lifetime & { done(): Promise<void> } {
  const promises: Promise<unknown>[] = [];
  return { waitUntil(promise) { promises.push(promise); }, async done() { await Promise.all(promises); } };
}
