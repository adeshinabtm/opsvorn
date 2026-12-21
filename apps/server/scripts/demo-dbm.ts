/**
 * Demo data for Database Monitoring: the Acme shop's two PostgreSQL 16 servers with hours of history,
 * collected by the real collectors (scripts/demo-dbm.ts walks their clock through the past), data
 * monitors that tell the Stripe outage from the database's side, and the PostgreSQL on this machine,
 * monitored for real when one answers.
 *
 *   shop-primary    pg-primary.shop.internal/shop: orders, payments, carts and the ledger. The
 *                   checkout 2.15.0 deploy (about 3 hours ago) adds products.discount_pct, drops
 *                   orders_created_at_idx (the daily sales report flips to a sequential scan) and
 *                   starts locking inventory rows; while Stripe is down (since 34 minutes ago)
 *                   checkout keeps those locks and its payment transactions open, sessions pile up
 *                   idle in transaction and on lock waits, and the ledger stops posting.
 *   shop-replica    pg-replica.shop.internal/shop: catalog search, recommendations and the storefront.
 *   local-postgres  postgres:///postgres?host=/tmp when it answers (VIGIL_DEMO_DBM_LOCAL=0 skips it,
 *                   a postgres:// URL picks another server). Read-only: catalog views and EXPLAIN.
 *
 * The demo shop's APM spans name the same hosts (server.address), so a span's "Query performance"
 * link opens these statements.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { dbmInstances, dbmMonitors } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import type { DbmInstanceOptions, DbmMonitorInput, DbmServerInfo } from '../src/shared/dbm';
import { batchSize, collectActivity, collectStatements, flushBatch, getLive, loadInstances, markSuccess, newBatch, refreshInfo, type Live, type Tick } from '../src/telemetry/dbm/collect';
import { normalizeOptions, testConnection, withTimeout, type InstanceRow } from '../src/telemetry/dbm/instances';
import { createInstance, createMonitor } from '../src/telemetry/dbm/manage';
import { raiseMonitorAlert, runMonitor, type MonitorRow } from '../src/telemetry/dbm/monitors';
import { runRecommendations } from '../src/telemetry/dbm/recommend';
import { setDbmSourceFactory } from '../src/telemetry/dbm/source';
import { SYNTHETIC_HOSTS, SyntheticSource, type SyntheticRole } from '../src/telemetry/dbm/synthetic';
import type { DemoPillar, DemoSeed } from './demo-kit';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
/** The backfill clock advances 10 seconds at a time (the live sample interval). */
const STEP = 10 * SEC;
const FLUSH_EVERY = 30 * MIN;
const FLUSH_ROWS = 20_000;
const RECOMMEND_EVERY = 30 * MIN;
const LOCAL_URL = 'postgres:///postgres?host=/tmp';
const LOCAL_PROBE_MS = 2500;

export interface DbmDemoOptions {
  ctx: Ctx;
  /** When the story started (ms): the Stripe outage began 34 minutes before it. */
  start: number;
  services: { checkout: string; payments: string; search?: string | null };
  /** Channel told about the ledger and schema monitors. */
  opsChannelId?: string | null;
  /** Hours of history (default 6, 1 to 24). */
  hours?: number;
  /** Also monitor a real PostgreSQL: true for postgres:///postgres?host=/tmp, or a connection string. */
  local?: boolean | string;
  log: (message: string) => void;
}

interface Tracked {
  row: InstanceRow;
  service: string | null;
  live: Live;
  options: DbmInstanceOptions;
  info: DbmServerInfo | null;
  statementsError: string | null | undefined;
}

function syntheticUrl(role: SyntheticRole): string {
  const host = Object.keys(SYNTHETIC_HOSTS).find((h) => SYNTHETIC_HOSTS[h] === role)!;
  return `postgres://vigil@${host}:5432/shop?sslmode=require`;
}

/** Reuses an instance by name (seeding twice keeps one of each). */
async function ensureInstance(ctx: Ctx, input: Parameters<typeof createInstance>[1]): Promise<{ row: InstanceRow; created: boolean }> {
  const [existing] = await ctx.db.select().from(dbmInstances).where(eq(dbmInstances.name, input.name));
  if (existing) return { row: existing, created: false };
  return { row: await createInstance(ctx, input), created: true };
}

async function ensureMonitor(ctx: Ctx, input: DbmMonitorInput & { name: string }): Promise<MonitorRow> {
  const [existing] = await ctx.db
    .select()
    .from(dbmMonitors)
    .where(and(eq(dbmMonitors.instanceId, input.instanceId), eq(dbmMonitors.name, input.name)));
  return existing ?? createMonitor(ctx, input);
}

/** Tries a real PostgreSQL briefly; null when nothing answers. */
async function probeLocal(url: string): Promise<DbmServerInfo | null> {
  try {
    const result = await withTimeout(testConnection(url, { name: 'local-postgres' }), LOCAL_PROBE_MS, 'Connecting');
    return result.ok ? result.info : null;
  } catch {
    return null;
  }
}

/** Seeds the instances and monitors now; `start()` backfills their history in the background. */
export async function seedDbm(opts: DbmDemoOptions): Promise<DemoPillar> {
  const { ctx, start, services, log } = opts;
  const hours = Math.min(24, Math.max(1, Number.isFinite(opts.hours) ? opts.hours! : 6));
  const sources: Record<SyntheticRole, SyntheticSource> = { primary: new SyntheticSource('primary', start), replica: new SyntheticSource('replica', start) };
  const setClocks = (clock: () => number) => Object.values(sources).forEach((s) => (s.clock = clock));
  setDbmSourceFactory((target) => {
    const role = SYNTHETIC_HOSTS[target.host];
    return role ? sources[role] : null;
  });

  const primary = await ensureInstance(ctx, {
    name: 'shop-primary',
    connectionString: syntheticUrl('primary'),
    env: 'production',
    tags: { team: 'checkout', role: 'primary', region: 'us-east-1' },
    serviceId: services.checkout,
  });
  const replica = await ensureInstance(ctx, {
    name: 'shop-replica',
    connectionString: syntheticUrl('replica'),
    env: 'production',
    tags: { team: 'search', role: 'replica', region: 'us-east-1' },
    serviceId: services.search ?? services.checkout,
  });

  const ops = opts.opsChannelId ? [opts.opsChannelId] : [];
  const instanceId = primary.row.id;
  const monitors = [
    { name: 'Orders are arriving', table: 'orders', kind: 'freshness', column: 'created_at', config: { maxAgeMinutes: 10 }, serviceId: services.checkout },
    {
      name: 'Ledger is posting',
      table: 'ledger_entries',
      kind: 'freshness',
      column: 'posted_at',
      config: { maxAgeMinutes: 15 },
      intervalSec: 120,
      severity: 'high',
      serviceId: services.payments,
      channelIds: ops,
    },
    { name: 'Orders per 5 minutes', table: 'orders', kind: 'volume', config: { windowColumn: 'created_at', windowMinutes: 5, sensitivity: 3 }, serviceId: services.checkout },
    { name: 'Products schema', table: 'products', kind: 'schema', config: { alertOnChange: false }, intervalSec: 600, channelIds: ops },
    {
      name: 'Payments without a processor reference',
      table: 'payments',
      kind: 'null_rate',
      column: 'processor_ref',
      config: { maxNullPct: 5, windowColumn: 'created_at', windowMinutes: 30 },
      severity: 'high',
      serviceId: services.payments,
    },
  ] satisfies Array<Omit<DbmMonitorInput, 'instanceId'> & { name: string }>;
  for (const m of monitors) await ensureMonitor(ctx, { instanceId, database: 'shop', schema: 'public', ...m });

  // The live loops leave the shop's servers alone until their history is in (backfill() clears this).
  const fresh = [primary, replica].filter((i) => i.created).map((i) => i.row);
  const hold = new Date(Date.now() + 2 * HOUR);
  if (fresh.length) await ctx.db.update(dbmInstances).set({ backoffUntil: hold }).where(inArray(dbmInstances.id, fresh.map((r) => r.id)));

  const lines = [`Databases:    shop-primary and shop-replica (PostgreSQL 16) with ${hours} h of query metrics, samples and plans; ${monitors.length} data monitors (/databases)`];
  if (opts.local) {
    const url = typeof opts.local === 'string' ? opts.local : LOCAL_URL;
    const info = await probeLocal(url);
    if (info) {
      await ensureInstance(ctx, { name: 'local-postgres', connectionString: url, env: 'development', tags: { source: 'demo' } }).catch((err: unknown) =>
        log(`Databases: could not add local-postgres (${errorMessage(err)})`),
      );
      lines.push(
        `              local-postgres: the PostgreSQL ${info.version} at ${url.replace(/^postgres:\/\/[^@/]*@/, 'postgres://')}, monitored live${info.statementsEnabled ? '' : ' (no pg_stat_statements: Setup shows how to enable it)'}`,
      );
    }
  }

  let stopping = false;
  let running: Promise<void> | null = null;

  async function backfill(rows: InstanceRow[]): Promise<void> {
    const began = Date.now();
    const from = Math.floor((began - hours * HOUR) / MIN) * MIN;
    let simNow = from;
    setClocks(() => simNow);
    const flushOpts = () => ({ maxPastMs: hours * HOUR + 2 * HOUR, now: Date.now() });
    const batch = newBatch();
    const tracked: Tracked[] = [];
    for (const r of rows) {
      const [item] = await loadInstances(ctx, { id: r.id });
      if (!item) continue;
      const options = normalizeOptions(item.row.options);
      tracked.push({ row: item.row, service: item.service, live: getLive(ctx, item.row), options, info: null, statementsError: undefined });
    }
    if (!tracked.length) return;
    const watched = await ctx.db
      .select()
      .from(dbmMonitors)
      .where(inArray(dbmMonitors.instanceId, tracked.map((x) => x.row.id)));
    const checks = watched.map((m) => ({ m, x: tracked.find((x) => x.row.id === m.instanceId)!, last: -Infinity }));

    let lastFlush = from;
    let lastRecommend = from;
    let end = from;
    let steps = 0;
    for (let t = from; t <= Date.now(); t += STEP) {
      if (stopping) return;
      simNow = t;
      end = t;
      // Session samples every 30 seconds (enough for smooth load charts), every 10 in the last 15 minutes.
      const every = Date.now() - t > 15 * MIN ? 30 * SEC : STEP;
      for (const x of tracked) {
        const { info } = await refreshInfo(x.live, t);
        x.info = info;
        const tick: Tick = { ctx, row: x.row, live: x.live, info, options: x.options, now: t, batch, service: x.service };
        if (x.options.collectSamples && (t - from) % every === 0) await collectActivity(tick);
        if ((t - from) % MIN === 0) x.statementsError = (await collectStatements(tick)).error;
      }
      for (const c of checks) {
        if (!c.m.enabled || t - c.last < c.m.intervalSec * SEC) continue;
        c.last = t;
        await runMonitor(ctx, c.m, { now: t, live: c.x.live, instance: c.x.row, quiet: true });
        // runMonitor updates the row, not the object: its state and columns drive the next check.
        const [reloaded] = await ctx.db.select().from(dbmMonitors).where(eq(dbmMonitors.id, c.m.id));
        if (reloaded) c.m = reloaded;
      }
      if (t - lastRecommend >= RECOMMEND_EVERY) {
        // The rules read stored stats, samples and plans: flush first.
        await flushBatch(ctx, batch, flushOpts());
        lastFlush = lastRecommend = t;
        for (const x of tracked) if (x.options.recommendations) await runRecommendations(ctx, x.row, { now: t, live: x.live });
      } else if (t - lastFlush >= FLUSH_EVERY || batchSize(batch) > FLUSH_ROWS) {
        await flushBatch(ctx, batch, flushOpts());
        lastFlush = t;
      }
      // Let HTTP requests in between (PGlite runs one statement at a time).
      if (++steps % 30 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    await flushBatch(ctx, batch, flushOpts());
    for (const x of tracked) if (x.options.recommendations) await runRecommendations(ctx, x.row, { now: end, live: x.live });
    setClocks(() => Date.now());
    for (const x of tracked) if (x.info) await markSuccess(ctx, x.row, x.info, end, { refreshed: true, statementsError: x.statementsError });

    // The backfill never pages: page now for what is still failing.
    const failing = checks.filter((c) => c.m.enabled && c.m.state === 'alert');
    let paged = 0;
    for (const c of failing) {
      const ok = await raiseMonitorAlert(ctx, c.m, c.x.row, c.m.lastMessage ?? 'Check failed').catch((err: unknown) => {
        log(`Databases: could not page for ${c.m.name} (${errorMessage(err)})`);
        return false;
      });
      if (ok) paged++;
    }
    const took = ((Date.now() - began) / 1000).toFixed(1);
    log(`Databases: ${hours} h of history for ${tracked.map((x) => x.row.name).join(' and ')} in ${took} s${paged ? `; ${paged} data monitor${paged === 1 ? '' : 's'} paging (${failing.map((c) => c.m.name).join(', ')})` : ''}`);
  }

  return {
    lines,
    start() {
      if (running || !fresh.length) return;
      running = backfill(fresh).catch(async (err: unknown) => {
        setClocks(() => Date.now());
        if (stopping) return;
        log(`Databases: the history backfill failed (${errorMessage(err)}); live collection takes over`);
        await ctx.db
          .update(dbmInstances)
          .set({ backoffUntil: null })
          .where(inArray(dbmInstances.id, fresh.map((r) => r.id)))
          .catch(() => undefined);
      });
    },
    async stop() {
      stopping = true;
      await running?.catch(() => undefined);
      setClocks(() => Date.now());
      setDbmSourceFactory(null);
    },
  };
}

export const seed: DemoSeed = (kit) => {
  const local = process.env.VIGIL_DEMO_DBM_LOCAL?.trim();
  return seedDbm({
    ctx: kit.ctx,
    start: kit.start,
    services: kit.story.services,
    opsChannelId: kit.story.opsChannelId,
    local: local === '0' || local === 'false' ? false : local && /^postgres(ql)?:\/\//i.test(local) ? local : true,
    log: kit.log,
  });
};
