// Read-only connections to Postgres-protocol warehouses. Shared by the server and the private
// location runner, so nothing here may use Opsvorn's own database.
import pg from 'pg';
import { errorMessage } from '../../lib/util';

const CONNECT_TIMEOUT_MS = 10_000;

/** The warehouse could not be reached or refused the sign-in (as opposed to a failing query). */
export class WarehouseConnectError extends Error {}

export interface ConnParams {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: string;
}

export interface ReadOnlyClient {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/** Runs `fn` in a READ ONLY transaction (always rolled back) on a fresh connection. */
export async function withReadOnly<T>(p: ConnParams, timeoutMs: number, fn: (client: ReadOnlyClient) => Promise<T>): Promise<T> {
  const client = new pg.Client({
    host: p.host,
    port: p.port,
    database: p.database,
    user: p.user,
    password: p.password || undefined,
    ssl: p.ssl === 'disable' ? false : p.ssl === 'require' ? { rejectUnauthorized: false } : { rejectUnauthorized: true, servername: p.host },
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: timeoutMs + 5_000,
    application_name: 'opsvorn-data-observability',
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch (err) {
    await client.end().catch(() => undefined);
    throw new WarehouseConnectError(errorMessage(err) || 'Could not connect');
  }
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${Math.max(1000, Math.floor(timeoutMs))}`);
    return await fn({ query: async (sql, params = []) => ({ rows: (await client.query(sql, params)).rows }) });
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}
