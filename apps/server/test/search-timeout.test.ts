import { expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { readTimeout } from '../src/db/lanes';
import { chartTimeout, searchTimeout } from '../src/telemetry/search/timeout';

it('uses the first nonempty timeout setting and rejects invalid values', () => {
  const keys = ['OPSVORN_QUERY_TIMEOUT_MS', 'OPSVORN_READ_TIMEOUT_MS', 'OPSVORN_SEARCH_TIMEOUT_MS'] as const;
  const previous = keys.map((key) => process.env[key]);
  try {
    for (const key of keys) delete process.env[key];
    expect(readTimeout()).toBe(120_000);
    process.env.OPSVORN_QUERY_TIMEOUT_MS = ' ';
    process.env.OPSVORN_READ_TIMEOUT_MS = '';
    process.env.OPSVORN_SEARCH_TIMEOUT_MS = '42000';
    expect(readTimeout()).toBe(42_000);
    process.env.OPSVORN_READ_TIMEOUT_MS = '30000';
    expect(readTimeout()).toBe(30_000);
    process.env.OPSVORN_QUERY_TIMEOUT_MS = '0';
    expect(readTimeout()).toBe(0);
    process.env.OPSVORN_QUERY_TIMEOUT_MS = '120001';
    expect(() => readTimeout()).toThrow('between 0 and 120000');
  } finally {
    keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; });
  }
});

it('limits PostgreSQL searches by default and explains query and temporary disk limits', async () => {
  const worker = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'silent' });
  try {
    const ctx = worker.ctx;
    const tx = new Proxy(ctx.db, { get(target, key) {
      if (key === 'execute') return async () => ({ rows: [] });
      return Reflect.get(target, key);
    } });
    const db = new Proxy(ctx.db, { get(target, key) {
      if (key === 'transaction') return async (run: (db: typeof ctx.db) => Promise<unknown>) => run(tx);
      return Reflect.get(target, key);
    } });
    const postgres = { ...ctx, dbKind: 'postgres' as const, db };
    const fail = (code: string) => searchTimeout(postgres, async () => { throw Object.assign(new Error('query failed'), { code }); });
    await expect(fail('57014')).rejects.toMatchObject({ statusCode: 503, message: expect.stringContaining('Narrow the time range') });
    await expect(fail('53400')).rejects.toMatchObject({ statusCode: 503, message: expect.stringContaining('temporary storage limit') });
    const shared = () => { throw new Error('Failed query: private SQL', { cause: Object.assign(new Error('could not resize shared memory segment "/PostgreSQL.123" to 8388608 bytes: No space left on device'), { code: '53100' }) }); };
    await expect(chartTimeout(postgres, async () => shared())).rejects.toMatchObject({ statusCode: 503, message: 'The database ran out of shared memory for this query. Narrow the time range or retry; paging and uptime checks are unaffected.' });
    await expect(searchTimeout(postgres, async () => shared())).rejects.toMatchObject({ statusCode: 503, message: expect.stringContaining('shared memory') });
    await expect(fail('53100')).rejects.toMatchObject({ statusCode: 503, message: expect.stringContaining('disk space') });
    await expect(searchTimeout(postgres, async () => 'read')).resolves.toBe('read');
    await expect(searchTimeout({ ...postgres, dbKind: 'pglite' }, async () => 'embedded')).resolves.toBe('embedded');
    await expect(chartTimeout(postgres, async () => 'chart')).resolves.toBe('chart');
    const old = process.env.OPSVORN_QUERY_TIMEOUT_MS;
    process.env.OPSVORN_QUERY_TIMEOUT_MS = '0';
    try {
      await expect(searchTimeout({ ...postgres, db: ctx.db }, async () => 'disabled')).resolves.toBe('disabled');
      expect(readTimeout()).toBe(0);
    } finally { if (old === undefined) delete process.env.OPSVORN_QUERY_TIMEOUT_MS; else process.env.OPSVORN_QUERY_TIMEOUT_MS = old; }
  } finally { await worker.close(); }
});
