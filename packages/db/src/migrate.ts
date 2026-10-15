import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { closeDatabase, transaction } from './client.js';

export async function migrate(): Promise<void> {
  const directory = fileURLToPath(new URL('../migrations/', import.meta.url));
  const names = (await readdir(directory)).filter(name => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
  await transaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('saq-schema-migrations'))");
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, hash text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of names) {
      const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
      const hash = createHash('sha256').update(sql).digest('hex');
      const existing = await client.query<{ hash: string }>('SELECT hash FROM schema_migrations WHERE name=$1', [name]);
      if (existing.rowCount) {
        if (existing.rows[0]!.hash !== hash) throw new Error(`Примененная миграция ${name} изменена. Создайте следующую миграцию.`);
        continue;
      }
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name,hash) VALUES($1,$2)', [name, hash]);
      console.info(`Применена миграция ${name}`);
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fileURLToPath(new URL(`file://${process.argv[1]}`))) {
  migrate().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }).finally(closeDatabase);
}
