import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';

const [release, endpoint] = process.argv.slice(2);
assert(release && endpoint, 'Usage: deploy-demo-smoke.mjs RELEASE files|auth|extractor|PORT|https://ORIGIN');
if (endpoint === 'auth') {
  assert(process.env.INTERNAL_DB_PATH, 'Set INTERNAL_DB_PATH to the existing demo auth store; deployment never initializes it');
  const db = new DatabaseSync(process.env.INTERNAL_DB_PATH, { readOnly: true });
  try {
    const version = db.prepare('PRAGMA user_version').get().user_version;
    assert.equal(version, 4, `Auth SQLite schema ${version} is incompatible: back up the existing store and explicitly run the accepted auth migration to schema 4 before deployment; do not bootstrap or replace existing accounts`);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal', 'Auth SQLite must already use WAL; deployment does not modify it');
    const account = db.prepare("SELECT 1 FROM users u JOIN credentials c ON c.user_id=u.id WHERE u.role='admin' AND u.disabled_at IS NULL AND c.revoked_at IS NULL LIMIT 1").get();
    if (!account) console.log('Auth enrollment pending: operator must issue the domain registration link and enroll a real administrator after private deployment; authenticated routes remain fail-closed');
  } finally { db.close(); }
  console.log('Auth prerequisite: existing schema 4 WAL store; read-only, no migration or account creation');
  process.exit(0);
}
if (endpoint === 'extractor') {
  const python = process.env.HTML_PYTHON_EXECUTABLE || resolve(release, '.eve/html-venv/bin/python');
  let result;
  try {
    result = JSON.parse(execFileSync(python, ['-I', '-B', resolve(release, 'packages/connectors/html_extract.py'), 'https://example.org/deployment-readiness'], {
      input: '<html><head><title>Deployment readiness</title></head><body><article><h1>Deployment readiness</h1><p>The dedicated demo extractor reads acquired public material without network access.</p></article></body></html>',
      encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024,
    }));
  } catch {
    throw new Error('Python HTML extractor unavailable: install the release packages/connectors/requirements.txt in .eve/html-venv or configure HTML_PYTHON_EXECUTABLE for saq-demo');
  }
  assert.equal(result.version, '2.3.1', 'Python HTML extractor must match pinned Trafilatura 2.3.1');
  assert(result.blocks?.some(block => block.text.includes('dedicated demo extractor')), 'Python HTML extractor did not return the acquired material');
  const imagePython = process.env.IMAGE_PYTHON_EXECUTABLE || resolve(release, '.eve/images-venv/bin/python');
  try {
    execFileSync(imagePython, ['-I', '-B', '-c', 'import cv2, numpy; from PIL import Image'], { timeout: 15_000, stdio: 'pipe' });
  } catch {
    throw new Error('Python image runtime unavailable: install packages/images/requirements.txt in .eve/images-venv or configure IMAGE_PYTHON_EXECUTABLE');
  }
  console.log('Python HTML extractor: pinned runtime executed on in-memory HTML; no source collection');
  process.exit(0);
}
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

for (const admin of [false, true]) {
  const origin = admin ? origins.admin : origins.public;
  for (const path of ['/', '/?view=map', '/compare', '/methodology', '/demo', '/research', '/work/materials', '/work/signals', '/account/passkeys', ...sets.map(set => `/projects/${set.projectId}`), '/admin', '/admin/jobs', '/admin/access']) {
    if (!admin && path.startsWith('/admin')) {
      await check(path, admin, 404);
      continue;
    }
    const locked = await check(path, admin, 307);
    const login = new URL(locked.response.headers.get('location'), origin);
    assert.equal(login.origin, origin.origin, 'Private login must stay on the requested browser origin');
    assert.equal(login.pathname, '/login');
    assert.equal(login.searchParams.get('next'), path);
  }
  for (const path of ['/login', '/invite']) {
    const login = await check(path, admin);
    assert.equal(login.response.headers.get('referrer-policy'), 'same-origin');
    // Match Next's real router request; missing _rsc is a protocol-normalization redirect, not an auth denial.
    const prefetch = await check(`${path}?_rsc=${prefetchHash}`, admin, 200, { headers: { RSC: '1', 'Next-Router-Prefetch': '1' } });
    assert.match(prefetch.response.headers.get('content-type') ?? '', /^text\/x-component(?:;|$)/i);
    assert.match(prefetch.response.headers.get('vary') ?? '', /\brsc\b/i);
  }
  const login = await check('/login', admin);
  const nextAssets = [...login.body.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+)"/g)].map(match => match[1].replaceAll('&amp;', '&'));
  assert(nextAssets.length > 0, 'Login must expose its technical build assets');
  for (const path of new Set(['/identity/saq-qurylys-crest.svg', '/fonts/fonts.css', '/fonts/font-02.woff2', ...nextAssets])) {
    await check(path, admin);
  }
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
    await check(path, false, path.startsWith('/api/admin/') ? 404 : 401, { method });
    await check(path, true, 401, { method });
  }
}
for (const admin of [false, true]) {
  for (const path of ['/api/public/catalogue', assets[0]]) {
    await check(`${path}?_rsc=${prefetchHash}`, admin, 401, { headers: { RSC: '1', 'Next-Router-Prefetch': '1', purpose: 'prefetch', Range: 'bytes=0-99' } });
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    await check('/api/public/catalogue', admin, 401, { method });
  }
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
for (const admin of [false, true]) {
  const origin = admin ? origins.admin : origins.public;
  const otherOrigin = admin ? origins.public : origins.admin;
  const authHeaders = { Origin: origin.origin, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' };
  for (const path of ['/api/admin/access/invitations', '/api/admin/access/invitations/revoke', '/api/admin/access/users/revoke', '/api/account/passkeys/revoke', '/api/account/profile', '/api/auth/logout']) {
    await check(path, admin, !admin && path.startsWith('/api/admin/') ? 404 : 401, { method: 'POST', headers: authHeaders, body: '{}' });
  }
  // Ordinary guest ceremony on each origin: expiring challenge only, no user, credential or session.
  const authentication = await check('/api/auth/authentication/options', admin, 200, { method: 'POST', headers: authHeaders, body: '{}' });
  const options = JSON.parse(authentication.body);
  assert.equal(typeof options.challengeId, 'string');
  assert.equal(typeof options.options?.challenge, 'string');
  assert.equal(options.options?.rpId, origin.hostname);
  assert.equal(options.options?.userVerification, 'required');
  const cookie = authentication.response.headers.get('set-cookie') ?? '';
  const secure = origin.protocol === 'https:';
  assert.match(cookie, new RegExp(`^${secure ? '__Host-' : ''}saq_challenge=[A-Za-z0-9_-]{43};`));
  assert.match(cookie, /;\s*Path=\//i);
  assert.match(cookie, /;\s*HttpOnly\b/i);
  assert.match(cookie, /;\s*SameSite=Lax\b/i);
  assert.equal(/;\s*Secure\b/i.test(cookie), secure);
  assert.doesNotMatch(cookie, /(?:Domain|Max-Age|Expires)=|saq_session=/i, 'Challenge cookie must be host-only and must not create a session');
  for (const path of ['/api/auth/authentication/options', '/api/auth/authentication/verify', '/api/auth/registration/options', '/api/auth/registration/verify']) {
    await check(path, admin, 403, { method: 'POST', headers: { ...authHeaders, Origin: otherOrigin.origin }, body: '{}' });
  }
}
console.log(`${base}: both origin-local private logins, admin-only management boundary, ${assets.length} protected demo assets, APIs/media/RSC/methods, login assets, robots and origin-scoped guest WebAuthn cookies passed; no account was registered`);
