import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';

test('native ad completed constraint accepts real booleans only and preserves photo requirements',
  { skip: process.env.SAQ_IMAGES_INTEGRATION !== '1',timeout: 60_000 },async () => {
    const previousUrl = process.env.DATABASE_URL;
    const databaseName = `saq_ad_policy_${randomUUID().replaceAll('-','')}`;
    const admin = new pg.Client({ connectionString: requireDatabaseUrl() });
    let created = false;
    let closeDatabase: (() => Promise<void>) | undefined;
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE ${databaseName}`); created = true;
      const databaseUrl = new URL(requireDatabaseUrl()); databaseUrl.pathname = `/${databaseName}`;
      process.env.DATABASE_URL = databaseUrl.href;
      const { migrate } = await import('./migrate.js');
      const { getPool,closeDatabase: close } = await import('./client.js');
      closeDatabase = close;
      await migrate();
      const client = await getPool().connect();
      try {
        // Copy the actual migrated CHECKs without unrelated foreign-key fixtures or any production writes.
        await client.query('CREATE TEMP TABLE review_policy_fixture (LIKE image_reviews INCLUDING DEFAULTS INCLUDING CONSTRAINTS)');
        const insert = (policy: string,result: unknown,photo = false) => client.query(`
          INSERT INTO review_policy_fixture(project_id,asset_id,model,policy_version,status,origin_id,result,relevance,category,beauty_score,confidence)
          VALUES('synthetic-project','synthetic-image','gpt-6-luna',$1,'completed','synthetic-origin',$2,$3,$4,$5,$6)`,
        [policy,result === undefined ? null : JSON.stringify(result),photo ? 'project' : null,photo ? 'render' : null,photo ? 80 : null,photo ? 0.9 : null]);
        const photo = { verdict: { relevance: 'project',category: 'render',beautyScore: 80,confidence: 0.9,reason: 'Synthetic recorded verdict' } };
        await insert('image-review-2',photo,true);
        await insert('another-photo-policy',photo,true);
        await insert('native-ad-preview-1',{ verdict: { safeForPublicAdPreview: true } });
        await insert('native-ad-preview-1',{ verdict: { safeForPublicAdPreview: false } });
        for (const result of [undefined,null,{}, { verdict: null }, { verdict: {} },
          { verdict: { safeForPublicAdPreview: null } },{ verdict: { safeForPublicAdPreview: 'false' } },
          { verdict: { safeForPublicAdPreview: 0 } }]) {
          await assert.rejects(insert('native-ad-preview-1',result),{ code: '23514',constraint: 'image_reviews_check' });
        }
        await assert.rejects(insert('native-ad-preview-1',{ verdict: { safeForPublicAdPreview: true } },true),{ code: '23514',constraint: 'image_reviews_check' });
        for (const policy of ['image-review-2','another-photo-policy','native-ad-preview-1-extra']) {
          await assert.rejects(insert(policy,{ verdict: { safeForPublicAdPreview: true } }),{ code: '23514',constraint: 'image_reviews_check' });
        }
        assert.equal((await client.query('SELECT count(*)::integer AS count FROM review_policy_fixture')).rows[0]!.count,4);
        assert.deepEqual((await client.query("SELECT result FROM review_policy_fixture WHERE policy_version='image-review-2'")).rows[0]!.result,photo);
      } finally { client.release(); }
    } finally {
      await closeDatabase?.();
      if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
      await admin.end();
      if (previousUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousUrl;
    }
  });
