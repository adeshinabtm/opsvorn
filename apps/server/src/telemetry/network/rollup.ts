// Flow rollups and retention. Minute rows are summed into hourly rows (the largest conversations of
// each hour, the rest folded into "other" rows) one hour at a time by a leader-only loop; the
// `network.rollup` setting records how far the hourly tables are complete, so queries know where
// to switch from hourly to minute rows. Retention trims every network table in bounded batches.
import { sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { getSetting } from '../../engine/context';
import { settings } from '../../db/schema';
import { query, num } from '../metrics/db';
import { failStaleDiscoveries } from './discovery';
import { loadNetworkSettings } from './settings';

export const ROLLUP_MARKER_KEY = 'network.rollup';
export const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Minute rows of an hour can still arrive for a short while (flush retries); roll up after this. */
const ROLLUP_GRACE_MS = 5 * 60_000;
const MAX_HOURS_PER_RUN = 24;
const DELETE_BATCH = 10_000;
const MAX_DELETE_BATCHES = 50;
const DISCOVERY_KEEP_MS = 7 * DAY;

interface RollupMarker {
  /** Hourly rows are complete for every hour before this (epoch ms). */
  hourlyTo: number | null;
}

export async function rollupMarker(ctx: Pick<Ctx, 'db'>): Promise<number | null> {
  const m = await getSetting<RollupMarker>(ctx.db, ROLLUP_MARKER_KEY, { hourlyTo: null });
  return typeof m.hourlyTo === 'number' ? m.hourlyTo : null;
}

export async function setRollupMarker(ctx: Pick<Ctx, 'db'>, hourlyTo: number | null): Promise<void> {
  const value: RollupMarker = { hourlyTo };
  await ctx.db.insert(settings).values({ key: ROLLUP_MARKER_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
}

const FLOW_COLUMNS = sql.raw('ts, exporter, src_ip, dst_ip, protocol, port, src_name, src_kind, src_service, dst_name, dst_kind, dst_service, bytes, packets, flows, tcp_flags');

function rollupHourStatements(hour: Date, next: Date, top: number): SQL[] {
  return [
    sql`delete from network_flows_hourly where ts = ${hour}`,
    sql`delete from network_flow_interfaces_hourly where ts = ${hour}`,
    sql`
      with agg as (
        select exporter, src_ip, dst_ip, protocol, port,
          max(src_name) as src_name, max(src_kind) as src_kind, max(src_service) as src_service,
          max(dst_name) as dst_name, max(dst_kind) as dst_kind, max(dst_service) as dst_service,
          sum(bytes) as bytes, sum(packets) as packets, sum(flows) as flows, bit_or(tcp_flags) as tcp_flags
        from network_flows
        where ts >= ${hour} and ts < ${next}
        group by exporter, src_ip, dst_ip, protocol, port
      ), ranked as (
        select agg.*, case when src_ip = 'other' then ${top} + 1 else row_number() over (order by (src_ip = 'other'), bytes desc) end as rn
        from agg
      )
      insert into network_flows_hourly (${FLOW_COLUMNS})
      select ${hour}::timestamptz, exporter, src_ip, dst_ip, protocol, port, src_name, src_kind, src_service, dst_name, dst_kind, dst_service, bytes, packets, flows, tcp_flags
      from ranked where rn <= ${top}
      union all
      select ${hour}::timestamptz, exporter, 'other', 'other', -1, -1, null,
        case when src_kind = 'external' then 'external' else 'internal' end, null, null,
        case when dst_kind = 'external' then 'external' else 'internal' end, null,
        sum(bytes), sum(packets), sum(flows), bit_or(tcp_flags)
      from ranked where rn > ${top}
      group by exporter, case when src_kind = 'external' then 'external' else 'internal' end, case when dst_kind = 'external' then 'external' else 'internal' end`,
    sql`
      insert into network_flow_interfaces_hourly (ts, exporter, if_index, direction, bytes, packets, flows)
      select ${hour}::timestamptz, exporter, if_index, direction, sum(bytes), sum(packets), sum(flows)
      from network_flow_interfaces
      where ts >= ${hour} and ts < ${next}
      group by exporter, if_index, direction`,
  ];
}

/** Rolls up one hour again (after minute rows were added to it late, e.g. by an import); leaves the marker alone. */
export async function rollupHour(ctx: Ctx, hour: number): Promise<void> {
  const h = Math.floor(hour / HOUR) * HOUR;
  const { topConversations } = await loadNetworkSettings(ctx);
  await ctx.db.transaction(async (tx) => {
    for (const statement of rollupHourStatements(new Date(h), new Date(h + HOUR), topConversations)) await tx.execute(statement);
  });
}

export interface RollupRun {
  hours: number;
  hourlyTo: number | null;
}

/** Rolls up every complete hour after the marker (at most a day per run); idempotent per hour. */
export async function rollupNetworkFlows(ctx: Ctx, opts: { now?: number; maxHours?: number } = {}): Promise<RollupRun> {
  const now = opts.now ?? Date.now();
  const target = Math.floor((now - ROLLUP_GRACE_MS) / HOUR) * HOUR;
  const marker = await rollupMarker(ctx);
  if (marker !== null && marker >= target) return { hours: 0, hourlyTo: marker };
  // Skip hours without minute rows (a fresh install, or a server that was down).
  const since = marker === null ? sql`true` : sql`ts >= ${new Date(marker)}`;
  const [first] = await query<{ t: unknown }>(
    ctx,
    sql`select (extract(epoch from least(
      (select min(ts) from network_flows where ${since}),
      (select min(ts) from network_flow_interfaces where ${since}))) * 1000)::float8 as t`,
  );
  const firstTs = first?.t === null || first?.t === undefined ? null : num(first.t);
  const start = firstTs === null ? target : Math.min(target, Math.max(marker ?? -Infinity, Math.floor(firstTs / HOUR) * HOUR));
  if (marker === null || start > marker) await setRollupMarker(ctx, start);
  const { topConversations } = await loadNetworkSettings(ctx);
  const max = opts.maxHours ?? MAX_HOURS_PER_RUN;
  let hours = 0;
  let hourlyTo = start;
  for (let h = start; h < target && hours < max; h += HOUR) {
    const hour = new Date(h);
    const next = new Date(h + HOUR);
    await ctx.db.transaction(async (tx) => {
      for (const statement of rollupHourStatements(hour, next, topConversations)) await tx.execute(statement);
      const value: RollupMarker = { hourlyTo: h + HOUR };
      await tx.insert(settings).values({ key: ROLLUP_MARKER_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    });
    hours++;
    hourlyTo = h + HOUR;
  }
  return { hours, hourlyTo };
}

export interface NetworkRetentionRun {
  flows: number;
  flowsHourly: number;
  interfaces: number;
  traps: number;
  pathRuns: number;
  discoveries: number;
  exporters: number;
  staleDiscoveries: number;
}

async function drain(ctx: Ctx, statement: () => SQL): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_DELETE_BATCHES; i++) {
    const [r] = await query<{ n: unknown }>(ctx, statement());
    const n = num(r?.n);
    total += n;
    if (n < DELETE_BATCH) break;
  }
  return total;
}

const deleteOlder = (table: string, column: string, cut: Date) => () =>
  sql`with d as (delete from ${sql.raw(table)} where ctid in (select ctid from ${sql.raw(table)} where ${sql.raw(column)} < ${cut} limit ${DELETE_BATCH}) returning 1) select count(*) as n from d`;

/** Deletes flows, traps, path runs and discoveries past their retention (minute rows only once rolled up). */
export async function applyNetworkRetention(ctx: Ctx, opts: { now?: number } = {}): Promise<NetworkRetentionRun> {
  const now = opts.now ?? Date.now();
  const { retention } = await loadNetworkSettings(ctx);
  const marker = await rollupMarker(ctx);
  const minuteCut = new Date(Math.min(now - retention.flowsMinuteHours * HOUR, marker ?? 0));
  const hourlyCut = new Date(now - retention.flowsHourlyDays * DAY);
  const flows = await drain(ctx, deleteOlder('network_flows', 'ts', minuteCut));
  const interfaces =
    (await drain(ctx, deleteOlder('network_flow_interfaces', 'ts', minuteCut))) + (await drain(ctx, deleteOlder('network_flow_interfaces_hourly', 'ts', hourlyCut)));
  const flowsHourly = await drain(ctx, deleteOlder('network_flows_hourly', 'ts', hourlyCut));
  const traps = await drain(ctx, deleteOlder('network_traps', 'received_at', new Date(now - retention.trapsDays * DAY)));
  const pathRuns = await drain(ctx, deleteOlder('network_path_runs', 'ts', new Date(now - retention.pathRunsDays * DAY)));
  const [d] = await query<{ n: unknown }>(
    ctx,
    sql`with d as (delete from network_discoveries where status <> 'running' and started_at < ${new Date(now - DISCOVERY_KEEP_MS)} returning 1) select count(*) as n from d`,
  );
  // Exporters that have been silent for longer than the flows are kept have nothing left to show.
  const [e] = await query<{ n: unknown }>(
    ctx,
    sql`with d as (delete from network_exporters where last_seen_at < ${new Date(now - Math.max(retention.flowsHourlyDays, 7) * DAY)} returning 1) select count(*) as n from d`,
  );
  const staleDiscoveries = await failStaleDiscoveries(ctx);
  return { flows, flowsHourly, interfaces, traps, pathRuns, discoveries: num(d?.n), exporters: num(e?.n), staleDiscoveries };
}
