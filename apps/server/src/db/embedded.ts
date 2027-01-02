// The embedded database (PGlite) on a thread of its own. It answers one query at a time and works in the thread
// that asked, so on the main thread a slow query would hold up every request, check and notification.
import { Worker } from 'node:worker_threads';
import { currentLane, currentRead, dbScope, PriorityLock } from './lanes';

interface QueryResult {
  rows: unknown[];
  fields: Array<{ name: string; dataTypeID: number }>;
  affectedRows?: number;
}

interface QueryOptions {
  rowMode?: 'array' | 'object';
}

interface Pending {
  resolve(result: unknown): void;
  reject(err: Error): void;
}

type Reply = { id: number; result?: unknown; error?: { message: string; name?: string } };

/** What Drizzle's PGlite driver uses of a client. */
export class EmbeddedDatabase {
  private readonly worker: Worker;
  private readonly pending = new Map<number, Pending>();
  private lastId = 0;
  private lock = new PriorityLock();
  private gone: Error | null = null;
  private closing = false;
  readonly waitReady: Promise<void>;

  /** Without a directory the data lives in memory. */
  constructor(dir?: string) {
    this.worker = new Worker(new URL('./embedded-worker.mjs', import.meta.url), { workerData: { dir }, execArgv: [] });
    this.worker.on('message', ({ id, result, error }: Reply) => {
      const call = this.pending.get(id);
      this.pending.delete(id);
      if (!this.pending.size && !this.closing) this.worker.unref();
      if (error) call?.reject(Object.assign(new Error(error.message), error));
      else call?.resolve(result);
    });
    this.worker.on('error', (err) => this.end(err instanceof Error ? err : new Error(String(err))));
    this.worker.on('exit', () => this.end(new Error('The embedded database is closed')));
    this.waitReady = this.send<void>({ kind: 'ready' });
    this.waitReady.catch(() => undefined);
  }

  query(sql: string, params?: unknown[], options?: QueryOptions): Promise<QueryResult> {
    return this.exclusive(() => this.send<QueryResult>({ kind: 'query', sql, params, rowMode: options?.rowMode }));
  }

  exec(sql: string): Promise<void> {
    return this.exclusive(() => this.send<void>({ kind: 'exec', sql }));
  }

  transaction<T>(fn: (tx: Pick<EmbeddedDatabase, 'query' | 'exec'>) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      await this.send({ kind: 'exec', sql: 'BEGIN' });
      try {
        const result = await fn({
          query: (sql, params, options) => this.send<QueryResult>({ kind: 'query', sql, params, rowMode: options?.rowMode }),
          exec: (sql) => this.send<void>({ kind: 'exec', sql }),
        });
        await this.send({ kind: 'exec', sql: 'COMMIT' });
        return result;
      } catch (err) {
        await this.send({ kind: 'exec', sql: 'ROLLBACK' }).catch(() => undefined);
        throw err;
      }
    });
  }

  async close(): Promise<void> {
    if (this.gone) return;
    this.closing = true;
    const exited = new Promise<void>((resolve) => this.worker.once('exit', () => resolve()));
    await this.exclusive(() => this.send({ kind: 'close' })).catch(() => undefined);
    await exited;
  }

  /** Core work jumps queued reads, but never interrupts the single query already running. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.lock.run(fn, currentLane(), currentRead() ? dbScope()?.signal : undefined);
  }

  private send<T>(message: Record<string, unknown>): Promise<T> {
    if (this.gone) return Promise.reject(this.gone);
    const id = ++this.lastId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as Pending['resolve'], reject });
      this.worker.ref();
      this.worker.postMessage({ ...message, id });
    });
  }

  private end(err: Error): void {
    this.gone ??= err;
    for (const call of this.pending.values()) call.reject(this.gone);
    this.pending.clear();
  }
}
