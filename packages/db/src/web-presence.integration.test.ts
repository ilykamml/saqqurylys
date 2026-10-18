import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';
import { HomeportalAdapter } from '../../connectors/src/adapters/homeportal.js';
import { publicWebSearchAdapter } from '../../connectors/src/adapters/public-web.js';
import { sourceAccess } from '../../connectors/src/common.js';
import { extractSocialProfiles } from '../../connectors/src/social-profiles.js';
import type { ConnectorContext, FetchedDocument, NormalizedSourceRecord, SourceTarget } from '../../connectors/src/types.js';
import { createSources } from '../../domain/src/sources.js';

const nativeUrl = 'https://api.homeportal.kz/api/v1/objects-detail/900001';
function document(body: Buffer, url = nativeUrl): FetchedDocument {
  return { body, url, requestedUrl: url, contentType: 'application/json', status: 200, headers: {}, fetchedAt: '2026-10-18T00:00:00Z' };
}
async function normalize(doc: FetchedDocument) {
  return new HomeportalAdapter('homeportal-detail').normalize({ access: sourceAccess('available', 'Retained bytes'),
    document: doc, record: { externalId: new URL(doc.url).pathname.split('/').at(-1)!, url: doc.url, kind: 'project' } });
}
function synthetic(website: string) {
  return document(Buffer.from(JSON.stringify({ data: { basicData: { name: 'Cedar Meadow', address: 'Test Street 20',
    city: { id: 73 }, region: { id: 16 }, website_of_residential_complex: website, developerData: { phone: '+7 700 000 0000' } } } })));
}

test('Homeportal preserves safe website and post destinations without manufacturing a social profile', async () => {
  for (const url of ['https://builder.example.org/projects/cedar', 'https://www.instagram.com/reel/example/?stkn=original']) {
    const native = await normalize(synthetic(url));
    assert.deepEqual(native.metadata.nativeProjectWebsite, { url, provenance: { sourceUrl: nativeUrl,
      locator: 'json:$.data.basicData.website_of_residential_complex', quote: url } });
    assert.equal(native.metadata.websitePresence, undefined);
    assert.equal(native.metadata.socialProfiles, undefined);
    assert.ok(!native.text.includes(url), 'A traversal clue is not a public project fact');
    assert.deepEqual(extractSocialProfiles([{ url, text: 'Reported website', locator: 'json:website' }], nativeUrl), []);
  }
  for (const url of ['http://127.0.0.1/private', 'http://169.254.169.254/latest', 'https://user:secret@builder.example.org/', 'file:///etc/passwd', 'javascript:alert(1)']) {
    assert.equal((await normalize(synthetic(url))).metadata.nativeProjectWebsite, undefined, url);
  }
});

test('native project destinations traverse ordinary acquisition without granting ownership', {
  skip: process.env.SAQ_WEB_PRESENCE_INTEGRATION !== '1', timeout: 120_000,
}, async t => {
  const environment = { ...process.env };
  const databaseName = `saq_web_presence_${randomUUID().replaceAll('-', '')}`;
  const adminUrl = new URL(requireDatabaseUrl());
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.href });
  let created = false;
  let close: (() => Promise<void>) | undefined;
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${databaseName}`);
    created = true;
    const isolatedUrl = new URL(adminUrl);
    isolatedUrl.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = isolatedUrl.href;
    process.env.DEMO_MODE = 'false';
    // Test initialization boundary: connector context dependencies capture environment on import.
    const { migrate } = await import('./migrate.js');
    const { getPool, closeDatabase } = await import('./client.js');
    const { loadTargetWebPresence } = await import('./web-presence.js');
    const { withTargetWebPresence } = await import('../../../apps/collector/src/context.js');
    close = closeDatabase;
    await migrate();
    const db = getPool();
    await db.query(`INSERT INTO regions(id,parent_id,kind,name,name_kk,timezone,payload) VALUES
      ('region',NULL,'region','Region','Region','Asia/Almaty','{"externalIds":{"homeportal-search":"16"}}'),
      ('city','region','city','City','City','Asia/Almaty','{"externalIds":{"homeportal-search":"73"}}')`);
    await db.query(`INSERT INTO sources(id,adapter_id,name,transport,enabled,access_state,rights,"authorization",payload)
      VALUES ('homeportal-detail','homeportal-detail','Native','http',true,'available','unknown','none','{}')`);
    await db.query(`INSERT INTO projects(id,dataset,name,address,region_id,city_id,stage,identity_status,payload,created_at,updated_at)
      VALUES ('project','production','Cedar Meadow','Test Street 20','region','city','unknown','confirmed','{}',now(),now())`);
    const target: SourceTarget = { projectId: 'project', projectName: 'Cedar Meadow', city: 'City', address: 'Test Street 20' };
    let sequence = 0;
    async function seed(native: NormalizedSourceRecord, sourceVersionId = `retained-version-${sequence + 1}`) {
      const key = `fixture-${++sequence}`;
      await db.query('UPDATE material_links SET confirmed=false');
      await db.query(`INSERT INTO source_records(id,dataset,source_id,external_id,normalized_url,first_seen_at,last_seen_at,payload)
        VALUES ($1,'production','homeportal-detail',$2,$3,now(),now(),'{}')`, [key, `${native.externalId}:${sequence}`, native.url]);
      await db.query(`INSERT INTO source_versions(id,source_record_id,source_id,raw_hash,significant_hash,normalized_hash,content_type,byte_length,
        fetched_at,source_created_precision,published_precision,status,payload)
        VALUES ($1,$2,'homeportal-detail',$3,$4,$5,'application/json',0,now(),'unknown','unknown','available',$6)`,
      [sourceVersionId, key, native.rawHash, native.significantHash, native.normalizedHash, JSON.stringify({ metadata: { provenance: native.provenance } })]);
      await db.query(`INSERT INTO materials(id,dataset,title,kind,source_id,url,language,rights,payload)
        VALUES ($1,'production',$2,'project','homeportal-detail',$3,'ru','unknown','{}')`, [key, native.title, native.url]);
      await db.query(`INSERT INTO material_versions(id,material_id,source_version_id,version,extraction_version,extraction_status,content_hash,text_content,created_at,payload)
        VALUES ($1,$1,$2,1,$3,'ready',$4,$5,now(),$6)`, [key, sourceVersionId, native.parserVersion, native.normalizedHash, native.text,
        JSON.stringify({ extractionVersion: native.parserVersion, rawHash: native.rawHash, metadata: native.metadata })]);
      await db.query(`UPDATE materials SET current_version_id=$1 WHERE id=$1`, [key]);
      await db.query(`INSERT INTO material_links(id,material_id,subject_type,subject_id,basis,confirmed,payload)
        VALUES ($1,$1,'project','project','Isolated confirmed source fixture',true,'{}')`, [key]);
    }
    const source = createSources().find(value => value.id === 'public-web-search')!;
    const requested: string[] = [];
    const offline: ConnectorContext = { permissions: { automatedCollection: true, aiUse: false, publicDisplay: false },
      settings: { maxQueries: 1, maxLandingPages: 1, maxLinkedPages: 0 }, http: { async request(url) {
        requested.push(url);
        if (url.startsWith('https://builder.example.org/')) return { access: sourceAccess('available', 'Acquired candidate fixture'),
          document: { ...document(Buffer.from('<html><title>Unrelated supplier</title><body>Unrelated supplier</body></html>'), url), contentType: 'text/html' } };
        return { access: sourceAccess('forbidden', 'No index network in isolated smoke') };
      } } };
    await seed(await normalize(synthetic('https://builder.example.org/projects/cedar')));
    const presence = await loadTargetWebPresence(target);
    assert.equal(presence.websiteCandidates?.length, 1);
    assert.equal(presence.nativeProjectContacts?.length, 1, 'Parser migration retains native contact consumers');
    assert.deepEqual(presence.domains, []);
    assert.deepEqual(presence.websiteUrls, []);
    assert.deepEqual(presence.socialProfiles, []);
    const context = await withTargetWebPresence(offline, source, target);
    assert.deepEqual(context.confirmedDomains, []);
    const result = await publicWebSearchAdapter.discover({ target, limit: 10 }, context);
    const record = result.records.find(value => value.url === presence.websiteCandidates![0]!.url)!;
    assert.ok(record?.document, JSON.stringify(result));
    assert.ok(requested.includes(record.url));
    assert.equal(record.data?.knownTargetWebsite, undefined);
    assert.equal(record.data?.projectWebsiteOrigin, undefined);
    const parsed = await publicWebSearchAdapter.normalize({ access: sourceAccess('available', 'Fixture'), record, document: record.document }, context);
    assert.equal(parsed.metadata.websitePresence, undefined);
    assert.equal(parsed.metadata.sourceDomainStatus, 'not_verified_official');
    assert.equal((parsed.metadata.discoveryChain as { status: string; sourceVersionId: string }[])[0]!.status, 'candidate');
    assert.equal((parsed.metadata.discoveryChain as { sourceVersionId: string }[])[0]!.sourceVersionId, 'retained-version-1');
    assert.notEqual(parsed.identity?.status, 'matched');
    await t.test('unrelated project, unconfirmed link and disabled source cannot supply a candidate or owner', async () => {
      assert.equal((await loadTargetWebPresence({ ...target, projectId: 'unrelated' })).websiteCandidates, undefined);
      await db.query('UPDATE material_links SET confirmed=false');
      assert.equal((await loadTargetWebPresence(target)).websiteCandidates, undefined);
      await db.query('UPDATE material_links SET confirmed=true');
      await db.query('UPDATE sources SET enabled=false');
      assert.equal((await loadTargetWebPresence(target)).websiteCandidates, undefined);
      await db.query('UPDATE sources SET enabled=true');
    });
    await t.test('unsafe stored destination cannot bypass producer validation', async () => {
      const unsafeNative = await normalize(synthetic('http://127.0.0.1/private'));
      unsafeNative.metadata.nativeProjectWebsite = { url: 'http://127.0.0.1/private', provenance: { sourceUrl: nativeUrl,
        locator: 'json:$.data.basicData.website_of_residential_complex', quote: 'http://127.0.0.1/private' } };
      await seed(unsafeNative);
      const unsafe = await loadTargetWebPresence(target);
      assert.equal(unsafe.websiteCandidates, undefined);
      assert.deepEqual(unsafe.domains, []);
    });
  } finally {
    await close?.();
    if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end();
    process.env = environment;
  }
});
