import pg from 'pg';
import { requireDatabaseUrl } from '../../config/src/index.js';

let pool: pg.Pool | undefined;
export function getPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({ connectionString: requireDatabaseUrl(), max: 8, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000, application_name: 'saq-qurylys' });
    // pg removes the disconnected idle client itself. Listening keeps a dependency restart from killing the process.
    pool.on('error', error => console.error(JSON.stringify({ event: 'database_pool_error', message: error.message })));
  }
  return pool;
}
export async function closeDatabase(): Promise<void> {
  if (pool) { const current = pool; pool = undefined; await current.end(); }
}

const databaseConnectionCodes: Readonly<Record<string, true>> = {
  '57P01': true, '57P02': true, '57P03': true,
  ECONNREFUSED: true, ECONNRESET: true, EPIPE: true, ETIMEDOUT: true, ENOTFOUND: true, EAI_AGAIN: true,
};
const databaseConnectionMessage = /^(Connection terminated(?: unexpectedly| due to connection timeout)?|Connection ended unexpectedly|Client has encountered a connection error and is not queryable|timeout exceeded when trying to connect)$/;

export function isDatabaseConnectionError(error: unknown): boolean {
  if (error instanceof AggregateError && error.errors.some(isDatabaseConnectionError)) return true;
  if (!(error instanceof Error)) return false;
  const code = 'code' in error ? String(error.code) : '';
  return code.startsWith('08') || databaseConnectionCodes[code] === true
    || databaseConnectionMessage.test(error.message)
    || isDatabaseConnectionError(error.cause);
}
export async function transaction<T>(operation: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  let broken = false;
  const onError = () => { broken = true; };
  client.on('error', onError);
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackError) {
      broken = true;
      console.error(JSON.stringify({ event: 'database_rollback_failed', message: rollbackError instanceof Error ? rollbackError.message : 'Database rollback failed' }));
    }
    throw error;
  } finally {
    client.removeListener('error', onError);
    client.release(broken);
  }
}
