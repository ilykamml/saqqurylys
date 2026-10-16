import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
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
const external = endpoint.startsWith('https://');
const base = external ? endpoint : `http://127.0.0.1:${endpoint}`;
async function get(path, admin = false, expected = 200) {
  const url = external && admin ? `https://ozek.saqurylys.help${path}` : `${base}${path}`;
  // Node 24 fetch ignores a custom Host; loopback must exercise the real virtual-host boundary.
  const response = external
    ? await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
    : await new Promise((resolve, reject) => {
      const req = request(url, {
        headers: { Host: admin ? 'ozek.saqurylys.help' : 'saqurylys.help' },
        signal: AbortSignal.timeout(10_000),
      }, incoming => resolve(new Response(Readable.toWeb(incoming), {
        status: incoming.statusCode, headers: incoming.headers,
      })));
      req.once('error', reject);
      req.end();
    });
  assert.equal(response.status, expected, `${url} status`);
  return response;
}
const home = await (await get('/')).text();
const links = new Set([...home.matchAll(/href="\/projects\/(demo-[a-z]+)(?:[?"/])/g)].map(match => match[1]));
assert.equal(links.size, 8, 'Public catalogue must render all eight cards');
for (const set of sets) assert(links.has(set.projectId), set.projectId);
for (const set of sets) {
  const html = await (await get(`/projects/${set.projectId}`)).text();
  assert(html.includes(set.name), `Project ${set.projectId} name`);
  assert(html.includes(set.photos[0].imageUrl), `Project ${set.projectId} gallery`);
}
for (const photo of photos) {
  const bytes = Buffer.from(await (await get(photo.imageUrl)).arrayBuffer());
  assert.equal(createHash('sha256').update(bytes).digest('hex'), photo.sha256, `HTTP ${photo.imageUrl}`);
}
assert((await (await get('/?view=map')).text()).includes('map-catalogue'));
const robots = await (await get('/robots.txt')).text();
assert(robots.includes('Disallow: /admin') && robots.includes('Sitemap: https://saqurylys.help/sitemap.xml'));
const sitemap = await (await get('/sitemap.xml')).text();
assert.equal((sitemap.match(/<loc>/g) ?? []).length, 9);
for (const set of sets) assert(sitemap.includes(`/projects/${set.projectId}`));
for (const path of ['/admin', '/login', '/api/admin/jobs']) await get(path, false, 404);
const admin = await get('/admin', true, 307);
assert(new URL(admin.headers.get('location'), 'https://ozek.saqurylys.help').pathname === '/login');
await get('/login', true);
const adminRobots = await (await get('/robots.txt', true)).text();
assert(adminRobots.includes('Disallow: /'));
assert(!(await (await get('/sitemap.xml', true)).text()).includes('<loc>'));
console.log(`${base}: 8 cards, 8 galleries, 28 served photo hashes, map HTML, robots/sitemap and public/admin isolation passed`);
