import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePg, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import pg from 'pg';
import { trustedSocket } from '../lib/outbound-guard';
import { errorMessage, type Logger } from '../lib/util';
import { EmbeddedDatabase } from './embedded';
import * as schema from './schema';

export type DB = NodePgDatabase<typeof schema>;

export interface Database {
  db: DB;
  kind: 'postgres' | 'pglite';
  pool?: pg.Pool;
  close(): Promise<void>;
}

const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));

export async function openDatabase(opts: { databaseUrl?: string; dataDir: string; databaseThread?: boolean; log?: Logger }): Promise<Database> {
  if (opts.databaseUrl) {
    const pool = new pg.Pool({ connectionString: opts.databaseUrl, max: 10, stream: trustedSocket });
    // Without these, a connection that PostgreSQL drops while no query runs (a restart, a failover) ends the process.
    // The pool opens new connections when they are needed, and the next query of an open transaction fails.
    pool.on('error', (err) => opts.log?.warn(`lost a connection to PostgreSQL: ${errorMessage(err)}`));
    pool.on('connect', (client) => client.on('error', () => undefined));
    const db = drizzlePg(pool, { schema });
    await migratePg(db, { migrationsFolder });
    return { db, kind: 'postgres', pool, close: () => pool.end() };
  }
  let dir: string | undefined;
  if (opts.dataDir !== ':memory:') {
    dir = path.join(opts.dataDir, 'pgdata');
    fs.mkdirSync(dir, { recursive: true });
  }
  const client = dir || opts.databaseThread ? (new EmbeddedDatabase(dir) as unknown as PGlite) : new PGlite();
  await client.waitReady;
  const db = drizzlePglite(client, { schema });
  await migratePglite(db, { migrationsFolder });
  return {
    db: db as unknown as DB,
    kind: 'pglite',
    close: async () => {
      await client.close();
    },
  };
}

/** Extracts the Postgres error code from driver or Drizzle-wrapped errors. */
export function pgErrorCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
}
