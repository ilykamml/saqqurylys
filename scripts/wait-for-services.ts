import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import Redis from 'ioredis';
import { getConfig, requireDatabaseUrl, requireRedisUrl } from '../packages/config/src/index.js';

const dependencies = [...new Set((process.env.SAQ_WAIT_FOR || '').split(',').map(value => value.trim()).filter(Boolean))];
const supported = new Set(['database', 'redis', 'analysis']);
if (dependencies.some(value => !supported.has(value))) throw new Error('SAQ_WAIT_FOR accepts database, redis and analysis only');
const once = process.argv.includes('--check');
const timeout = Number(process.env.SAQ_STARTUP_TIMEOUT_MS || 120_000);
if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 900_000) throw new Error('Invalid SAQ_STARTUP_TIMEOUT_MS');
const runtime = getConfig();
const databaseUrl = dependencies.includes('database') && !runtime.demoMode ? requireDatabaseUrl() : undefined;
const redisUrl = dependencies.includes('redis') ? requireRedisUrl() : undefined;

async function check(service: string): Promise<boolean> {
  if (service === 'database') {
    if (!databaseUrl) return true;
    const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2_000, query_timeout: 2_000 });
    let failed = false;
    client.on('error', () => { failed = true; });
    try { await client.connect(); await client.query('SELECT 1'); return !failed; }
    finally { await client.end(); }
  }
  if (service === 'redis') {
    const client = new Redis(redisUrl!, { lazyConnect: true, connectTimeout: 2_000, commandTimeout: 2_000, maxRetriesPerRequest: 0, retryStrategy: () => null, enableOfflineQueue: false });
    let failed = false;
    client.on('error', () => { failed = true; });
    try { await client.connect(); return await client.ping() === 'PONG' && !failed; }
    finally { client.disconnect(); }
  }
  const { checkAnalysisReadiness } = await import('../apps/analysis/src/config.js');
  const readiness = await checkAnalysisReadiness();
  if (readiness.status !== 'ready') throw Object.assign(new Error('Analysis service is not ready'), { code: readiness.code });
  return true;
}

const deadline = Date.now() + timeout;
let previous = '';
for (;;) {
  const unavailable: string[] = [];
  for (const service of dependencies) {
    try { if (!await check(service)) unavailable.push(service); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      unavailable.push(typeof code === 'string' && /^[a-zA-Z0-9_]+$/.test(code) ? `${service}:${code}` : service);
    }
  }
  if (!unavailable.length) break;
  const state = unavailable.join(',');
  if (state !== previous) console.error(`Waiting for services: ${state}`);
  previous = state;
  if (once || Date.now() >= deadline) {
    if (!once) console.error(`Startup timed out waiting for services: ${state}`);
    process.exitCode = 1;
    break;
  }
  await delay(Math.min(1_000, Math.max(0, deadline - Date.now())));
}

if (!process.exitCode && !once && databaseUrl && process.argv.includes('--migrate')) {
  const [{ migrate }, { closeDatabase }] = await Promise.all([
    import('../packages/db/src/migrate.js'),
    import('../packages/db/src/client.js'),
  ]);
  try { await migrate(); }
  finally { await closeDatabase(); }
}
