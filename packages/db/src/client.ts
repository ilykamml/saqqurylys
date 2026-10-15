import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';

let pool: pg.Pool | undefined;
export function getPool(): pg.Pool {
  pool ??= new pg.Pool({ connectionString: requireDatabaseUrl(), max: 8, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000, application_name: 'saq-qurylys' });
  return pool;
}
export async function closeDatabase(): Promise<void> {
  if (pool) { const current = pool; pool = undefined; await current.end(); }
}
export async function transaction<T>(operation: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}
