#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { domainToASCII } from 'node:url';

const input = process.argv[2];
const force = process.argv.includes('--force');
if (!input || input.startsWith('-')) {
  console.error('Usage: npm run configure -- example.com [--force]');
  process.exit(1);
}
const domain = domainToASCII(input.toLowerCase().replace(/\.$/, ''));
if (domain.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain) || domain.endsWith('.workers.dev')) {
  console.error('Use a bare domain you control (no scheme, path, port, or workers.dev).');
  process.exit(1);
}
const root = new URL('../', import.meta.url);
const config = JSON.parse(await readFile(new URL('wrangler.jsonc', root), 'utf8'));
const upstreams = JSON.parse(await readFile(new URL('src/upstreams.json', root), 'utf8'));
const output = new URL('wrangler.domains.jsonc', root);
const generated = {
  ...config,
  workers_dev: false,
  preview_urls: false,
  routes: upstreams.map(({ prefix }) => ({ pattern: `${prefix}.${domain}`, custom_domain: true })),
};
let existing;
try { existing = await readFile(output, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const content = JSON.stringify(generated, null, 2) + '\n';
if (existing && existing !== content && !force) {
  console.error('wrangler.domains.jsonc already exists and differs. Inspect it, then use --force to replace it.');
  process.exit(1);
}
await writeFile(output, content, { flag: existing ? 'w' : 'wx' });
console.log(`Prepared ${generated.routes.length} custom domains. No deployment or DNS changes were made.`);
console.log('Review wrangler.domains.jsonc, then: npx wrangler deploy --config wrangler.domains.jsonc');
