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
import { errorMessage, HttpError, type Logger } from '../lib/util';
import { cancelPgQuery, type PgQueryCancel } from './cancel';
import { EmbeddedDatabase } from './embedded';
import { currentLane, currentRead, dbScope, dbTransaction, holdsDbConnection, LaneGate, PriorityLock, QueryAbortedError, QueryBusyError, queryAborted, queryError, readStatement, readTimeout, withDbTransaction } from './lanes';
import { checkResult, databaseResultBudget, DB_RESULT_LIMIT, queryName, resultLimitError, rowBytes } from './result-budget.js';
import * as schema from './schema';

export type DB = NodePgDatabase<typeof schema>;

export interface Database {
  db: DB;
  kind: 'postgres' | 'pglite';
  pool?: pg.Pool;
  close(): Promise<void>;
}

const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));

function reportLimit(log: Logger | undefined, query: string, rows: number, bytes: number, limit: number) {
  log?.warn('db: query result exceeded memory budget', { query, rows, bytes, limit });
}

function isLimit(err: unknown): boolean { return (err as { code?: string } | null)?.code === DB_RESULT_LIMIT; }

function publicLimit(err: unknown): unknown { return isLimit(err) ? Object.assign(new HttpError(413, (err as Error).message), { code: DB_RESULT_LIMIT }) : err; }

const guarded = new WeakSet<object>();
interface ClientState {
  slot?: Awaited<ReturnType<LaneGate['acquire']>>;
  transaction: boolean;
  readOnly: boolean;
  pending?: PgQueryCancel;
  settling?: Promise<boolean>;
  fence?: () => Promise<void>;
}
const clientStates = new WeakMap<object, ClientState>();

function clientState(client: object): ClientState {
  let state = clientStates.get(client);
  if (!state) { state = { transaction: false, readOnly: false }; clientStates.set(client, state); }
  return state;
}

const canceled = (err: unknown) => (err as { code?: string } | null)?.code === '57014';
const CANCEL_FENCE_MS = 1500;

/** A cancel packet has no ACK. Wait for its socket to close, then fence the same backend before reuse. */
function settleCancel(state: ClientState, log?: Logger): Promise<boolean> {
  if (state.settling) return state.settling;
  const pending = state.pending;
  if (!pending) return Promise.resolve(true);
  const work = (async () => {
    if (!await pending.settle()) return true;
    if (state.transaction || !state.fence) return false;
    for (let i = 0; i < 3; i++) {
      try { await state.fence(); return true; }
      catch (err) {
        if (canceled(err)) continue;
        log?.warn('db: discarded a connection after a query cancellation', { error: errorMessage(err) });
        return false;
      }
    }
    log?.warn('db: discarded a connection after repeated query cancellation');
    return false;
  })();
  state.settling = work;
  void work.finally(() => {
    if (state.pending === pending) state.pending = undefined;
    if (state.settling === work) state.settling = undefined;
  });
  return work;
}

/** pg parses a row before emitting it. Drop excess rows as they arrive, and drain normally so the pool stays usable. */
function guardPgClient(client: pg.Client, log?: Logger, gate?: LaneGate, timeout = 0): void {
  if (guarded.has(client)) return;
  guarded.add(client);
  const state = clientState(client);
  const original = client.query.bind(client) as (config: string | pg.QueryConfig | pg.Query, values?: unknown, callback?: (err: Error | null, res?: unknown) => void) => unknown;
  state.fence = () => new Promise<void>((resolve, reject) => {
    let done = false;
    const finish = (err?: Error | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve();
    };
    const timer = setTimeout(() => finish(new Error('PostgreSQL cancel fence timed out')), CANCEL_FENCE_MS);
    timer.unref();
    try { original({ text: '/* opsvorn cancel fence */ select 1' }, undefined, finish); }
    catch (err) { finish(err instanceof Error ? err : new Error(String(err))); }
  });
  client.query = ((config: string | pg.QueryConfig | pg.Query, values?: unknown, callback?: (err: Error | null, res?: unknown) => void) => {
    if (config instanceof pg.Query || !config) return original(config, values, callback);
    if (typeof config === 'string') config = { text: config };
    let cb = typeof values === 'function' ? values as (err: Error | null, res?: unknown) => void : callback;
    const args = typeof values === 'function' ? undefined : values;
    const name = queryName(config.text, config.name);
    const limit = databaseResultBudget();
    const scope = dbScope();
    const text = config.text;
    const timing = scope?.timing;
    const begin = /^\s*begin\b/i.test(text);
    const end = /^\s*(?:commit|rollback)\b/i.test(text);
    if (begin) { state.transaction = true; state.readOnly = /\bread only\b/i.test(text); }
    if (/^\s*set\s+transaction\s+read\s+only\b/i.test(text)) state.readOnly = true;
    const read = Boolean(gate && currentRead() && readStatement(text) && (!state.transaction || state.readOnly));
    const signal = read ? scope?.signal : undefined;
    if (signal?.aborted) {
      if (cb) { cb(new QueryAbortedError()); return undefined; }
      return Promise.reject(new QueryAbortedError());
    }
    let bytes = 0, count = 0, exceeded = false, aborted = false, preempted = false, timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let endQuery: (() => void) | undefined;
    let canceling: PgQueryCancel | undefined;
    let queryAt: number | undefined;
    const cancel = (why: 'aborted' | 'preempted' | 'timedOut') => {
      if (!read && why !== 'preempted') return;
      if (why === 'aborted') aborted = true;
      if (why === 'preempted') preempted = true;
      if (why === 'timedOut') timedOut = true;
      if (!canceling) canceling = cancelPgQuery(client);
    };
    const abort = () => cancel('aborted');
    if (read && signal) signal.addEventListener('abort', abort, { once: true });
    const maxTime = scope?.timeout ?? timeout;
    if (read && maxTime > 0) {
      timer = setTimeout(() => cancel('timedOut'), maxTime);
      timer.unref();
    }
    if (state.slot && gate) endQuery = gate.query(state.slot, read, () => cancel('preempted'));
    const done = (err: Error | undefined, result?: { rows?: unknown[] }) => {
      if (queryAt !== undefined) timing?.query(queryAt);
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abort);
      endQuery?.();
      if (canceling) { canceling.stop(); state.pending = canceling; }
      if (end) { state.transaction = false; state.readOnly = false; }
      if (exceeded) {
        if (result?.rows) result.rows.length = 0;
        return cb?.(publicLimit(resultLimitError()) as Error);
      }
      if (aborted) return cb?.(new QueryAbortedError());
      if (preempted) return cb?.(new QueryBusyError());
      if (timedOut && !err) return cb?.(queryError(Object.assign(new Error('statement timeout'), { code: '57014' })) as Error);
      if (err) return cb?.(queryError(err) as Error);
      return cb?.(null, result);
    };
    const query = new pg.Query(config, args as unknown[], done);
    if ((config as pg.QueryConfig & { query_timeout?: number }).query_timeout !== undefined) Object.assign(query, { query_timeout: (config as pg.QueryConfig & { query_timeout?: number }).query_timeout });
    query.on('row', (row, result) => {
      if (exceeded) { if (result?.rows) result.rows.length = 0; return; }
      bytes += rowBytes(row, limit - bytes + 1);
      count++;
      if (bytes > limit) {
        exceeded = true;
        if (result?.rows) result.rows.length = 0;
        reportLimit(log, name, count, bytes, limit);
      }
    });
    const start = () => {
      if (timing && readStatement(text)) queryAt = Date.now();
      if (cb) return original(query);
      return new Promise((resolve, reject) => {
        cb = (err, result) => err ? reject(err) : resolve(result);
        original(query);
      });
    };
    if (state.pending && !state.transaction && !begin && !end) {
      const waitAt = Date.now();
      const settled = settleCancel(state, log).then((safe) => { timing?.wait(waitAt); return safe; }, (err) => { timing?.wait(waitAt); throw err; });
      if (cb) {
        void settled.then((safe) => { if (safe) start(); else cb?.(new QueryBusyError()); }, (err) => cb?.(err as Error));
        return undefined;
      }
      return settled.then((safe) => { if (safe) return start(); throw new QueryBusyError(); });
    }
    return start();
  }) as typeof client.query;
}

/** The pool normally discards a client on any callback error; a memory refusal is not a broken connection. */
function guardPool(pool: pg.Pool, log?: Logger, gate?: LaneGate, timeout = 0): void {
  pool.on('connect', (client) => { guardPgClient(client, log, gate, timeout); client.on('error', () => undefined); });
  const rawConnect = pool.connect.bind(pool) as (callback: (err: Error | null, client?: pg.PoolClient, release?: (err?: Error | boolean) => void) => void) => void;
  pool.connect = ((callback?: (err: Error | null, client?: pg.PoolClient, release?: (err?: Error | boolean) => void) => void) => {
    const lane = currentLane();
    const scope = dbScope();
    const execute = (done: (err: Error | null, client?: pg.PoolClient, release?: (err?: Error | boolean) => void) => void) => {
      const waitAt = Date.now();
      const waited = () => scope?.timing?.wait(waitAt);
      const acquire = gate ? gate.acquire(lane, currentRead() ? scope?.signal : undefined, holdsDbConnection()) : Promise.resolve(undefined);
      acquire.then((slot) => rawConnect((err, client, release) => {
        waited();
        if (err || !client || !release) { if (slot && gate) gate.release(slot); done(err ?? new Error('Could not connect to PostgreSQL')); return; }
        guardPgClient(client, log, gate, timeout);
        const state = clientState(client);
        state.slot = slot;
        let freed = false;
        const finish = (error?: Error | boolean) => {
          if (freed) return;
          freed = true;
          const done = (discard = false) => {
            state.slot = undefined;
            if (slot && gate) gate.release(slot);
            release(discard || error);
          };
          if (state.pending) void settleCancel(state, log).then((safe) => done(!safe));
          else done();
        };
        client.release = finish;
        done(null, client, finish);
      }), (err) => { waited(); done(err); });
    };
    if (callback) { execute(callback); return undefined; }
    return new Promise<pg.PoolClient>((resolve, reject) => execute((err, client) => err ? reject(err) : resolve(client!)));
  }) as typeof pool.connect;
  const original = pool.query.bind(pool) as (config: string | pg.QueryConfig | pg.Query, values?: unknown, callback?: (err: Error | null, res?: unknown) => void) => unknown;
  pool.query = ((config: string | pg.QueryConfig | pg.Query, values?: unknown, callback?: (err: Error | null, res?: unknown) => void) => {
    if (config instanceof pg.Query || !config) return original(config, values, callback);
    const cb = typeof values === 'function' ? values as (err: Error | null, res?: unknown) => void : callback;
    const args = typeof values === 'function' ? undefined : values;
    const execute = (done: (err: Error | null, res?: unknown) => void) => {
      pool.connect((err, client, release) => {
        if (err || !client) return done(err ?? new Error('Could not connect to PostgreSQL'));
        const call = client.query as (config: string | pg.QueryConfig, args?: unknown, cb?: (err: Error | null, result?: unknown) => void) => unknown;
        call.call(client, config, args, (error, result) => {
          const safe = isLimit(error) || queryAborted(error) || error instanceof QueryBusyError || (error as { code?: string } | null)?.code === '57014' || (error as { statusCode?: number } | null)?.statusCode === 503;
          release(safe ? undefined : error);
          done(error ? (queryAborted(error) ? error : publicLimit(error) as Error) : null, result);
        });
      });
    };
    if (cb) { execute(cb); return undefined; }
    return new Promise((resolve, reject) => execute((err, result) => err ? reject(err) : resolve(result)));
  }) as typeof pool.query;
}

/** A transaction marks that its async descendants hold a connection, never that they share it. */
function guardTransactions(db: DB): void {
  const original = db.transaction.bind(db);
  db.transaction = ((fn, options) => withDbTransaction(async () => {
    const scope = dbTransaction();
    try { return await original((tx) => { if (scope) scope.active = true; return fn(tx); }, options); }
    finally { if (scope) scope.active = false; }
  })) as typeof db.transaction;
}

function guardPglite(client: PGlite, log?: Logger): void {
  const wrapped = new WeakSet<object>();
  const lock = client instanceof EmbeddedDatabase ? undefined : new PriorityLock();
  const wrap = (target: Pick<PGlite, 'query'>) => {
    if (wrapped.has(target)) return;
    wrapped.add(target);
    const original = target.query.bind(target);
    target.query = (async (statement, params, options) => {
      const timing = dbScope()?.timing;
      const at = Date.now();
      try {
        const query = () => original(statement, params, options);
        const result = await (lock && target === client ? lock.run(query, currentLane(), currentRead() ? dbScope()?.signal : undefined) : query());
        checkResult(result.rows, statement, undefined, (query, rows, bytes, limit) => reportLimit(log, query, rows, bytes, limit));
        return result;
      } catch (err) { throw publicLimit(queryError(err)); }
      finally { if (timing && readStatement(statement)) timing.query(at); }
    }) as typeof target.query;
  };
  wrap(client);
  if (lock) {
    const exec = client.exec.bind(client);
    client.exec = ((statement, options) => lock.run(() => exec(statement, options), currentLane(), currentRead() ? dbScope()?.signal : undefined)) as typeof client.exec;
  }
  const original = client.transaction.bind(client);
  client.transaction = ((fn) => (lock ? lock.run(() => original((tx) => { wrap(tx); return fn(tx); }), currentLane()) : original((tx) => { wrap(tx); return fn(tx); }))) as typeof client.transaction;
}

export async function openDatabase(opts: { databaseUrl?: string; dataDir: string; databaseThread?: boolean; readTimeoutMs?: number; log?: Logger }): Promise<Database> {
  if (opts.databaseUrl) {
    const configured = process.env.OPSVORN_DB_POOL_MAX?.trim();
    const max = !configured ? 10 : Number(configured);
    if (!Number.isInteger(max) || max < 1 || max > 100) throw new Error('OPSVORN_DB_POOL_MAX must be between 1 and 100.');
    const pool = new pg.Pool({ connectionString: opts.databaseUrl, max, stream: trustedSocket });
    const gate = new LaneGate(max);
    // Without these, a connection that PostgreSQL drops while no query runs (a restart, a failover) ends the process.
    // The pool opens new connections when they are needed, and the next query of an open transaction fails.
    pool.on('error', (err) => opts.log?.warn(`lost a connection to PostgreSQL: ${errorMessage(err)}`));
    guardPool(pool, opts.log, gate, opts.readTimeoutMs ?? readTimeout());
    const db = drizzlePg(pool, { schema });
    guardTransactions(db);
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
  guardPglite(client, opts.log);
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
