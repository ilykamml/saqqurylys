import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { request } from 'node:http';
import { Readable } from 'node:stream';

const [release, endpoint] = process.argv.slice(2);
assert(release && endpoint, 'Usage: deploy-demo-smoke.mjs RELEASE files|PORT|https://ORIGIN');
const { DEMO_ASSET_SETS: sets } = await import(pathToFileURL(resolve(release, 'packages/domain/src/demo-assets.ts')).href);
assert.equal(sets.length, 8, 'Reference must contain eight fictional projects');
assert.equal(new Set(sets.map(set => set.projectId)).size, 8);
const photos = sets.flatMap(set => set.photos);
assert.equal(photos.length, 28, 'Reference must contain all 28 photos');
assert.equal(new Set(photos.map(photo => photo.imageUrl)).size, 28);
for (const set of sets) {
  assert(set.synthetic === true && set.dataset === 'demo');
  for (const photo of set.photos) {
    assert(photo.synthetic === true && photo.dataset === 'demo');
    assert.match(photo.imageUrl, /^\/demo-assets\/zhk-\d{2}\/photos\/[\w-]+\.jpg$/);
    const bytes = await readFile(resolve(release, `apps/web/public${photo.imageUrl}`));
    assert.equal(bytes.length, photo.bytes, photo.imageUrl);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), photo.sha256, photo.imageUrl);
  }
}
console.log('Reference: 8 fictional projects, 28 unique photos, all bytes and SHA-256 hashes match');
if (endpoint === 'files') process.exit(0);
const { webOrigins } = await import(pathToFileURL(resolve(release, 'apps/web/lib/host-policy.ts')).href);
const origins = webOrigins();
const external = endpoint.startsWith('https://');
if (external) assert.equal(new URL(endpoint).href, origins.public.href, 'External endpoint must be the configured entry origin');
else assert(/^\d+$/.test(endpoint) && Number(endpoint) > 0 && Number(endpoint) <= 65535, 'Invalid loopback port');
const base = external ? origins.public.origin : `http://127.0.0.1:${endpoint}`;
const { computeCacheBustingSearchParam } = await import(pathToFileURL(resolve(release, 'node_modules/next/dist/shared/lib/router/utils/cache-busting-search-param.js')).href);
const prefetchHash = await computeCacheBustingSearchParam('1', undefined, undefined, undefined);
async function check(path, admin = false, expected = 200, init = {}) {
  const origin = admin ? origins.admin : origins.public;
  const url = new URL(path, external ? origin : base);
  const signal = AbortSignal.timeout(10_000);
  // Node 24 fetch ignores a custom Host; loopback must exercise the real virtual-host boundary.
  const response = external
    ? await fetch(url, { ...init, redirect: 'manual', signal })
    : await new Promise((resolve, reject) => {
      const req = request(url, {
        method: init.method ?? 'GET',
        headers: { Host: origin.host, ...init.headers },
        signal,
      }, incoming => resolve(new Response(Readable.toWeb(incoming), {
        status: incoming.statusCode, headers: incoming.headers,
      })));
      req.once('error', reject);
      req.end(init.body);
    });
  const body = await response.text();
  assert.equal(response.status, expected, `${origin.host} ${init.method ?? 'GET'} ${path} status`);
  assert.match(response.headers.get('x-robots-tag') ?? '', /\bnoindex\b/i, `${path} indexing`);
  if (expected !== 200 || url.pathname === '/login' || url.pathname === '/invite' || url.pathname.startsWith('/api/')) {
    const cache = response.headers.get('cache-control') ?? '';
    assert.match(cache, /\bprivate\b/i, `${path} private cache`);
    assert.match(cache, /\bno-store\b/i, `${path} no-store`);
  }
  return { response, body };
}

for (const path of ['/', '/?view=map', '/compare', '/methodology', '/demo', '/admin', '/admin/jobs', '/account/passkeys', '/admin/access', ...sets.map(set => `/projects/${set.projectId}`)]) {
  const entry = await check(path, false, 307);
  assert.equal(new URL(entry.response.headers.get('location'), origins.public).href, new URL(path, origins.admin).href);
  const locked = await check(path, true, 307);
  const login = new URL(locked.response.headers.get('location'), origins.admin);
  assert.equal(login.origin, origins.admin.origin);
  assert.equal(login.pathname, '/login');
  assert.equal(login.searchParams.get('next'), path);
}
for (const path of ['/login', '/invite']) {
  const entry = await check(path, false, 307);
  assert.equal(new URL(entry.response.headers.get('location'), origins.public).href, new URL(path, origins.admin).href);
  const login = await check(path, true);
  assert.equal(login.response.headers.get('referrer-policy'), 'same-origin');
  // Match Next's real router request; missing _rsc is a protocol-normalization redirect, not an auth denial.
  const prefetch = await check(`${path}?_rsc=${prefetchHash}`, true, 200, { headers: { RSC: '1', 'Next-Router-Prefetch': '1' } });
  assert.match(prefetch.response.headers.get('content-type') ?? '', /^text\/x-component(?:;|$)/i);
  assert.match(prefetch.response.headers.get('vary') ?? '', /\brsc\b/i);
}
const login = await check('/login', true);
const nextAssets = [...login.body.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+)"/g)].map(match => match[1].replaceAll('&amp;', '&'));
assert(nextAssets.length > 0, 'Login must expose its technical build assets');
for (const path of new Set(['/identity/saq-qurylys-crest.svg', '/fonts/fonts.css', '/fonts/font-02.woff2', ...nextAssets])) {
  await check(path, true);
  await check(path, false, 404);
}
const assetRoot = resolve(release, 'apps/web/public/demo-assets');
const assets = (await readdir(assetRoot, { recursive: true, withFileTypes: true }))
  .filter(entry => entry.isFile())
  .map(entry => `/demo-assets/${relative(assetRoot, resolve(entry.parentPath, entry.name))}`);
const protectedPaths = [
  '/api/public/catalogue', '/api/auth/session', '/api/admin/jobs', '/api/admin/access/users',
  `/api/public/projects?id=${sets[0].projectId}`, '/api/account/passkeys', '/api/account/profile',
  `/api/images/${sets[0].projectId}`, `/api/images/${sets[0].projectId}/image`,
  '/api/materials/material/file', '/api/materials/material/document-pages/version/1',
  '/api/materials/material/advertisement-images/version/image', `/api/projects/${sets[0].projectId}/neighborhood`,
  '/api/demo/search', '/map-assets/maplibre-gl-worker.mjs', '/map-assets/maplibre-gl-shared.mjs',
  '/_next/image?url=%2Fdemo-assets%2Fphoto.jpg&w=640&q=75', '/_next/static/chunks/private.js.map',
  '/sitemap.xml', ...assets,
];
for (const path of protectedPaths) {
  for (const method of ['GET', 'HEAD']) {
    await check(path, false, 404, { method });
    await check(path, true, 401, { method });
  }
}
for (const path of ['/api/public/catalogue', assets[0]]) {
  await check(`${path}?_rsc=${prefetchHash}`, true, 401, { headers: { RSC: '1', 'Next-Router-Prefetch': '1', purpose: 'prefetch', Range: 'bytes=0-99' } });
}
for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
  await check('/api/public/catalogue', false, 404, { method });
  await check('/api/public/catalogue', true, 401, { method });
}
for (const admin of [false, true]) {
  const robots = await check('/robots.txt', admin);
  assert.match(robots.body, /^Disallow:\s*\/\s*$/m);
  assert.doesNotMatch(robots.body, /^Sitemap:/mi);
}
if (!external) {
  for (const path of ['/', '/login', '/robots.txt', '/api/public/catalogue', assets[0]]) {
    await check(path, false, 404, { headers: { Host: 'unknown.invalid', 'X-Forwarded-Host': origins.admin.host } });
  }
}
const authHeaders = { Origin: origins.admin.origin, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' };
for (const path of ['/api/admin/access/invitations', '/api/admin/access/invitations/revoke', '/api/admin/access/users/revoke', '/api/account/passkeys/revoke', '/api/account/profile', '/api/auth/logout']) {
  const init = { method: 'POST', headers: authHeaders, body: '{}' };
  await check(path, false, 404, init);
  await check(path, true, 401, init);
}
// This is the ordinary guest ceremony: one expiring challenge, no user, credential or session is created.
const authentication = await check('/api/auth/authentication/options', true, 200, { method: 'POST', headers: authHeaders, body: '{}' });
const options = JSON.parse(authentication.body);
assert.equal(typeof options.challengeId, 'string');
assert.equal(typeof options.options?.challenge, 'string');
assert.equal(options.options?.rpId, origins.admin.hostname);
assert.equal(options.options?.userVerification, 'required');
for (const path of ['/api/auth/authentication/options', '/api/auth/authentication/verify', '/api/auth/registration/options', '/api/auth/registration/verify']) {
  await check(path, true, 403, { method: 'POST', headers: { ...authHeaders, Origin: origins.public.origin }, body: '{}' });
}
console.log(`${base}: private entry/admin boundary, ${assets.length} protected demo assets, APIs/media/RSC/methods, login assets, robots and guest WebAuthn readiness passed; no account was registered`);
