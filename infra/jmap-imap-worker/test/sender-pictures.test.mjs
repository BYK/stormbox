import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const wranglerPackage = require.resolve('wrangler/package.json');
const { Miniflare, Response, convertV4MiniflareOptions } = createRequire(wranglerPackage)('miniflare');
const origin = 'https://webmail.example.test';
const accessToken = '0123456789abcdefghijklmnopqrstuvwxyz';
const hash = 'ab'.repeat(32);
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
let directory;
let worker;
let calls;
let providers;

const missing = () => new Response('', { status: 404 });
const image = (body, type) => new Response(body, { headers: { 'Content-Type': type } });
const dns = (body) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/dns-json' } });

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'stormbox-sender-pictures-'));
  execFileSync(process.execPath, [join(wranglerPackage, '../bin/wrangler.js'), 'deploy', '--dry-run',
    '--config', fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)), '--outdir', directory], {
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(directory, 'wrangler.log') },
  });
  worker = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: 'ESModule', path: 'worker.mjs', contents: await readFile(join(directory, 'worker.js'), 'utf8') }],
    compatibilityDate: '2026-11-20', compatibilityFlags: ['nodejs_compat'],
    durableObjects: {
      MAILBOXES: { className: 'AccountState', useSQLite: true },
      PUSH_SUBSCRIPTIONS: { className: 'PushSubscriptions', useSQLite: true },
      MANAGED_ACCOUNTS: { className: 'ManagedAccounts', useSQLite: true },
    },
    bindings: { PUBLIC_ORIGIN: origin, RELAY_ACCESS_TOKEN: accessToken },
    outboundService: (request) => {
      const url = new URL(request.url);
      calls.push(url.href);
      return (providers[url.hostname] ?? missing)(url);
    },
  }));
});

beforeEach(() => {
  calls = [];
  providers = { 'cloudflare-dns.com': () => dns({ Status: 3 }) };
});

after(async () => {
  await worker?.dispose();
  if (directory) await rm(directory, { recursive: true, force: true });
});

function lookUp(domain = 'news.example.co.uk', id = hash, headers = { Authorization: `Bearer ${accessToken}` }) {
  return worker.dispatchFetch(`${origin}/api/imap/v1/sender-pictures/${id}?domain=${encodeURIComponent(domain)}`, { headers });
}

test('requires a relay session and a well-formed sender before asking a provider', async () => {
  assert.equal((await lookUp(undefined, undefined, {})).status, 401);
  assert.equal((await lookUp('example.com', 'ann@example.com')).status, 400);
  for (const domain of ['', 'localhost', 'example.com/path', 'example.com:443', 'a@example.com']) {
    assert.equal((await lookUp(domain)).status, 400, domain);
  }
  assert.deepEqual(calls, []);
});

test('stops at the first provider with a picture', async () => {
  providers['gravatar.com'] = () => image(png, 'image/png');
  const response = await lookUp();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  assert.equal(calls.length, 1);
  assert.match(calls[0], new RegExp(`/avatar/${hash}\\?`));
});

test('accepts the JPEG label Libravatar sends', async () => {
  providers['seccdn.libravatar.org'] = () => image('jpeg', 'image/jpg');
  const response = await lookUp();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'image/jpeg');
});

test('serves a BIMI logo from the organizational domain as an inert document', async () => {
  providers['cloudflare-dns.com'] = (url) => dns(url.searchParams.get('name') === 'default._bimi.example.co.uk'
    ? { Status: 0, Answer: [{ type: 16, data: '"v=BIMI1; l=https://logo." "example.co.uk/logo.svg; a="' }] } : { Status: 3 });
  providers['logo.example.co.uk'] = () => image(svg, 'image/svg+xml');
  const response = await lookUp();
  assert.equal(await response.text(), svg);
  assert.equal(response.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox");
  assert.equal(response.headers.get('Content-Disposition'), 'attachment');
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
});

test('does not give a shared-host tenant the logo of its host', async () => {
  await lookUp('mail.someone.github.io');
  const names = calls.filter((url) => url.includes('dns-query')).map((url) => new URL(url).searchParams.get('name'));
  assert.deepEqual(names, ['default._bimi.mail.someone.github.io', 'default._bimi.someone.github.io']);
});

test('rejects logos over plain HTTP, of another type, or too large', async () => {
  const record = (location) => () => dns({ Status: 0, Answer: [{ type: 16, data: `"v=BIMI1; l=${location}"` }] });
  providers['cloudflare-dns.com'] = record('http://logo.example/logo.svg');
  assert.equal((await lookUp()).status, 204);
  assert.ok(!calls.some((url) => url.includes('logo.example/')));
  providers['cloudflare-dns.com'] = record('https://logo.example/logo.svg');
  providers['logo.example'] = () => image('<p>', 'text/html');
  assert.equal((await lookUp()).status, 204);
  providers['logo.example'] = () => image('x'.repeat(129 * 1024), 'image/svg+xml');
  assert.equal((await lookUp()).status, 204);
});

test('reports a conclusive miss apart from a provider outage', async () => {
  assert.equal((await lookUp()).status, 204);
  providers['gravatar.com'] = () => new Response('', { status: 503 });
  assert.equal((await lookUp()).status, 503);
  providers['seccdn.libravatar.org'] = () => image(png, 'image/png');
  assert.equal((await lookUp()).status, 200);
});
