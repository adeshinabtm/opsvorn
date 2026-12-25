import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { genmetricDefinitions, genmetricRumClaims, genmetricSeries, genmetricUsage } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { cancelBackfill, genMetricsMaintenance, runBackfillTick, startBackfill } from '../src/telemetry/genmetrics/backfill';
import type { DefinitionRow } from '../src/telemetry/genmetrics/definitions';
import { startGenMetrics, stopGenMetrics } from '../src/telemetry/genmetrics/live';
import { previewGenMetric } from '../src/telemetry/genmetrics/preview';
import { writeLogs } from '../src/telemetry/logs/store';
import { writeSpans } from '../src/telemetry/traces/store';
import { span } from './apm-fixtures';
import { define, flush, HOUR, logRec, MIN, single, totals } from './genmetrics-helpers';

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let ctx: Ctx;

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  ctx = opsvorn.ctx;
  await startGenMetrics(ctx);
});

afterAll(async () => {
  if (ctx) await stopGenMetrics(ctx);
  await opsvorn?.close();
});

const STATUSES = ['info', 'info', 'warn', 'error', 'info', 'debug'] as const;

/** One log per minute (status cycling) from `fromAgo` to `toAgo` minutes before `t0`. */
function minuteLogs(service: string, t0: number, fromAgo: number, toAgo: number) {
  const out = [];
  for (let m = fromAgo; m >= toAgo; m--) out.push(logRec({ service, timestamp: t0 - m * MIN, status: STATUSES[m % STATUSES.length]! }));
  return out;
}

async function row(id: string): Promise<DefinitionRow> {
  const [r] = await ctx.db.select().from(genmetricDefinitions).where(eq(genmetricDefinitions.id, id));
  return r!;
}

/** Runs backfill ticks until the definition's backfill stops. */
async function backfill(id: string, opts: { chunkRows?: number } = {}): Promise<DefinitionRow> {
  for (let i = 0; i < 200; i++) {
    await runBackfillTick(ctx, { chunkRows: opts.chunkRows, maxChunks: 5 });
    const r = await row(id);
    if (r.backfillState !== 'pending' && r.backfillState !== 'running') return r;
  }
  throw new Error('backfill did not finish');
}

const sumOf = (t: Record<string, number>) => Object.values(t).reduce((a, b) => a + b, 0);

describe('previews', () => {
  it('show what live counting produces on the same data', async () => {
    const t0 = Date.now();
    await define(ctx, { name: 'gm.pv.logs', source: 'logs', query: 'service:pv -status:debug', groupBy: ['status'] }, { now: t0 - 30 * MIN });
    await writeLogs(ctx, minuteLogs('pv', t0, 25, 1));
    await flush(ctx);

    const live = await totals(ctx, 'sum:gm.pv.logs{*} by {status}.as_count()');
    const preview = await previewGenMetric(ctx, { source: 'logs', query: 'service:pv -status:debug', measure: { type: 'count' }, groupBy: ['status'] }, { from: t0 - 30 * MIN, to: t0 });

    expect(sumOf(live)).toBe(21);
    expect(preview.events).toBe(21);
    expect(Object.fromEntries(preview.topGroups.map((g) => [`status:${g.tags.status}`, g.events]))).toEqual(live);
    expect(preview.topGroups.map((g) => g.value)).toEqual(preview.topGroups.map((g) => g.events));
    expect(preview.estimatedSeries).toBe(3);
    expect(preview.overLimit).toBe(false);
    expect(preview.partial).toBe(false);
    expect(preview.points.reduce((a, p) => a + p.events, 0)).toBe(21);
  });

  it('match live distributions and weight sampled-out spans', async () => {
    const t0 = Date.now();
    await define(ctx, { name: 'gm.pv.latency', source: 'spans', query: 'service:pv-dist', measure: { type: 'distribution', field: 'duration' } }, { now: t0 - 30 * MIN });
    const startUs = (t0 - 3 * MIN) * 1000;
    await writeSpans(ctx, Array.from({ length: 40 }, (_, i) => span({ service: 'pv-dist', kind: 'server', startUs, durationUs: (i + 1) * 1000 })));
    await writeSpans(ctx, [span({ service: 'pv-dist', kind: 'server', startUs, durationUs: 500_000 })], { weight: 10 });
    await flush(ctx);

    const preview = await previewGenMetric(ctx, { source: 'spans', query: 'service:pv-dist', measure: { type: 'distribution', field: 'duration' }, groupBy: [] }, { from: t0 - 30 * MIN, to: t0 });
    expect(await single(ctx, 'count:gm.pv.latency{*}')).toBe(50);
    expect(preview.summary).toMatchObject({ count: 50, min: 1, max: 500 });
    expect(preview.summary!.sum).toBeCloseTo(await single(ctx, 'sum:gm.pv.latency{*}'), 6);
    expect(preview.summary!.sum).toBeCloseTo(820 + 5000, 6);
    expect(preview.events).toBe(50);
  });

  it('estimate cardinality and fold the smallest groups beyond the limit', async () => {
    const t0 = Date.now();
    const users = ['ana', 'ben', 'cat', 'dan', 'eve'];
    await writeLogs(
      ctx,
      users.flatMap((user, i) => Array.from({ length: (i + 1) * 2 }, () => logRec({ service: 'pv-card', timestamp: t0 - 2 * MIN, attributes: { user } }))),
    );

    const preview = await previewGenMetric(ctx, { source: 'logs', query: 'service:pv-card', groupBy: ['@user'], cardinalityLimit: 2, measure: { type: 'count' } }, { from: t0 - 10 * MIN, to: t0 });
    expect(preview.estimatedSeries).toBe(5);
    expect(preview.overLimit).toBe(true);
    expect(preview.topGroups.map((g) => [g.tags.user, g.events])).toEqual([
      ['other', 12],
      ['eve', 10],
      ['dan', 8],
    ]);
  });

  it('report a partial scan at the row cap, keeping the newest rows', async () => {
    const t0 = Date.now();
    await writeLogs(ctx, minuteLogs('pv-cap', t0, 20, 1));
    const preview = await previewGenMetric(ctx, { source: 'logs', query: 'service:pv-cap', measure: { type: 'count' }, groupBy: [] }, { from: t0 - 30 * MIN, to: t0, rowCap: 5 });
    expect(preview.partial).toBe(true);
    expect(preview.scanned).toBe(5);
    expect(preview.events).toBe(5);
    expect(preview.from).toBeGreaterThan(t0 - 6 * MIN);
  });

  it('reject bad definitions with a readable message', async () => {
    await expect(previewGenMetric(ctx, { source: 'logs', query: 'service:(web', measure: { type: 'count' }, groupBy: [] })).rejects.toThrow(/Invalid filter query/);
    await expect(previewGenMetric(ctx, { source: 'logs', query: '', measure: { type: 'errors' }, groupBy: [] })).rejects.toThrow(/error count measure applies to spans/);
    await expect(previewGenMetric(ctx, { source: 'rum', query: '', measure: { type: 'count', rumEvent: 'view' }, groupBy: ['lcp'] })).rejects.toThrow(/Cannot group views by "lcp"/);
  });
});

describe('backfill', () => {
  it('equals live counting, with nothing counted twice at the creation boundary', async () => {
    const t0 = Date.now();
    const shape = { source: 'logs' as const, query: 'service:bf-edge', groupBy: ['status'] };
    const reference = await define(ctx, { name: 'gm.bf.reference', ...shape }, { now: t0 - 55 * MIN });
    await writeLogs(ctx, minuteLogs('bf-edge', t0, 50, 15));

    const tB = t0 - 12 * MIN;
    const late = await define(ctx, { name: 'gm.bf.late', ...shape }, { now: tB, backfillMs: 2 * HOUR });
    expect(late.backfillState).toBe('pending');
    expect(new Date(late.backfillTo!).getTime()).toBe(tB);
    await writeLogs(ctx, [logRec({ service: 'bf-edge', timestamp: tB - 1, status: 'warn' }), logRec({ service: 'bf-edge', timestamp: tB, status: 'error' })]);
    await flush(ctx);

    const done = await backfill(late.id, { chunkRows: 7 });
    expect(done.backfillState).toBe('done');
    expect(done.backfillRows).toBe(37);

    await writeLogs(ctx, minuteLogs('bf-edge', t0, 5, 1));
    await flush(ctx);

    const want = await totals(ctx, 'sum:gm.bf.reference{*} by {status}.as_count()');
    expect(sumOf(want)).toBe(36 + 2 + 5);
    expect(await totals(ctx, 'sum:gm.bf.late{*} by {status}.as_count()')).toEqual(want);
    expect(reference.backfillState).toBe('none');
  });

  it('resumes from its cursor after a cancel', async () => {
    const t0 = Date.now();
    await writeLogs(ctx, minuteLogs('bf-resume', t0, 150, 1));
    const def = await define(ctx, { name: 'gm.bf.resume', source: 'logs', query: 'service:bf-resume' }, { now: t0, backfillMs: 3 * HOUR });

    await runBackfillTick(ctx, { chunkRows: 20, maxChunks: 2 });
    const partway = await row(def.id);
    expect(partway.backfillState).toBe('running');
    expect(partway.backfillRows).toBeGreaterThan(0);
    expect(partway.backfillRows).toBeLessThan(150);

    await cancelBackfill(ctx, partway);
    await expect(cancelBackfill(ctx, await row(def.id))).rejects.toThrow(/No backfill is running/);
    expect((await runBackfillTick(ctx, { chunkRows: 20 })).chunks).toBe(0);
    const cancelled = await row(def.id);
    expect(cancelled.backfillState).toBe('cancelled');
    expect(cancelled.backfillRows).toBe(partway.backfillRows);

    const resumed = await startBackfill(ctx, cancelled, 3 * HOUR);
    expect(resumed.backfillCursor).toEqual(cancelled.backfillCursor);
    await expect(startBackfill(ctx, resumed, 3 * HOUR)).rejects.toThrow(/already running/);
    const done = await backfill(def.id, { chunkRows: 20 });

    expect(done.backfillState).toBe('done');
    expect(done.backfillRows).toBe(150);
    expect(await totals(ctx, 'sum:gm.bf.resume{*}.as_count()')).toEqual({ '*': 150 });
  });

  it('extends further back after a finished backfill', async () => {
    const t0 = Date.now();
    await writeLogs(ctx, [...minuteLogs('bf-extend', t0, 300, 241), ...minuteLogs('bf-extend', t0, 60, 31)]);
    const def = await define(ctx, { name: 'gm.bf.extend', source: 'logs', query: 'service:bf-extend' }, { now: t0, backfillMs: 2 * HOUR });
    const first = await backfill(def.id);
    expect(first.backfillState).toBe('done');
    expect(await totals(ctx, 'sum:gm.bf.extend{*}.as_count()', { from: t0 - 6 * HOUR })).toEqual({ '*': 30 });
    await expect(startBackfill(ctx, first, HOUR)).rejects.toThrow(/Already backfilled/);

    const extended = await startBackfill(ctx, first, 6 * HOUR);
    expect(new Date(extended.backfillTo!).getTime()).toBe(new Date(first.backfillFrom!).getTime());
    expect((await backfill(def.id)).backfillState).toBe('done');
    expect(await totals(ctx, 'sum:gm.bf.extend{*}.as_count()', { from: t0 - 6 * HOUR })).toEqual({ '*': 90 });
  });

  it('respects the cardinality limit shared with live counting', async () => {
    const t0 = Date.now();
    const users = ['ana', 'ben', 'cat', 'dan'];
    await writeLogs(ctx, users.map((user) => logRec({ service: 'bf-card', timestamp: t0 - 20 * MIN, attributes: { user } })));
    const def = await define(ctx, { name: 'gm.bf.card', source: 'logs', query: 'service:bf-card', groupBy: ['@user'], cardinalityLimit: 2 }, { now: t0, backfillMs: HOUR });
    await backfill(def.id);

    const got = await totals(ctx, 'sum:gm.bf.card{*} by {user}.as_count()');
    expect(Object.keys(got)).toHaveLength(3);
    expect(got['user:other']).toBe(2);
    expect(sumOf(got)).toBe(4);
    expect((await row(def.id)).overLimitAt).not.toBeNull();
  });

  it('cannot start on a disabled metric or while one runs', async () => {
    const def = await define(ctx, { name: 'gm.bf.guarded', source: 'logs', query: 'service:bf-guarded' }, { now: Date.now(), backfillMs: HOUR });
    await expect(startBackfill(ctx, def, HOUR)).rejects.toThrow(/already running/);
    await cancelBackfill(ctx, def);
    await ctx.db.update(genmetricDefinitions).set({ enabled: false }).where(eq(genmetricDefinitions.id, def.id));
    await expect(startBackfill(ctx, await row(def.id), HOUR)).rejects.toThrow(/Enable the metric/);
  });
});

describe('maintenance', () => {
  it('prunes old registry hours, RUM claims and usage, keeping running backfills', async () => {
    const now = Date.now();
    const idle = await define(ctx, { name: 'gm.mt.idle', source: 'logs', query: 'service:mt' });
    const busy = await define(ctx, { name: 'gm.mt.busy', source: 'logs', query: 'service:mt-busy' }, { now, backfillMs: HOUR });
    const old = new Date(Math.floor(now / HOUR) * HOUR - 6 * HOUR);
    const recent = new Date(Math.floor(now / HOUR) * HOUR);
    await ctx.db.insert(genmetricSeries).values([
      { definitionId: idle.id, version: 1, hour: old, groupHash: 'a' },
      { definitionId: idle.id, version: 1, hour: recent, groupHash: 'a' },
      { definitionId: busy.id, version: 1, hour: old, groupHash: 'a' },
    ]);
    const app = '00000000-0000-4000-8000-000000000001';
    await ctx.db.insert(genmetricRumClaims).values([
      { appId: app, key: 'old', what: 'view', createdAt: new Date(now - 3 * 86_400_000) },
      { appId: app, key: 'new', what: 'view' },
    ]);
    await ctx.db.insert(genmetricUsage).values([
      { definitionId: idle.id, hour: new Date(now - 40 * 86_400_000), events: 1 },
      { definitionId: idle.id, hour: recent, events: 1 },
    ]);

    expect(await genMetricsMaintenance(ctx, now)).toEqual({ series: 1, claims: 1, usage: 1 });
    const series = await ctx.db.select().from(genmetricSeries).where(inArray(genmetricSeries.definitionId, [idle.id, busy.id]));
    expect(series.map((s) => [s.definitionId === busy.id ? 'busy' : 'idle', new Date(s.hour).getTime()]).sort()).toEqual(
      [
        ['busy', old.getTime()],
        ['idle', recent.getTime()],
      ].sort(),
    );
    expect((await ctx.db.select().from(genmetricRumClaims)).map((c) => c.key)).toEqual(['new']);
    expect(await ctx.db.select().from(genmetricUsage).where(eq(genmetricUsage.definitionId, idle.id))).toHaveLength(1);
  });
});
