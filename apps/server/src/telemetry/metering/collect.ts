// Usage collectors: turn what Opsvorn stored into hourly usage per product (usage_hourly), attributed
// to ingest key, service, env, team and the configured attribution tags. Three write modes:
// - replace: recount whole hours (spans, RUM sessions, LLM spans, profiles, bytes, registered sources);
// - add: cursor-based counts of new rows (logs, check runs) and the write hook's metric points;
// - max: running maxima (available to callers of writeUsage).
// Hosts and custom metric series are recounted per hour from first/last-seen times, which makes
// their hourly counts high-water marks.
// Collectors are independent: one failing never stops the others. Everything runs on the leader.
import { and, eq, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';
import { catalogEntities, serviceDefinitions, usageCursors, usageHourly, usageMonthly } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { allocate, DAY_MS, HOUR_MS, monthOf, monthStart, nextMonthStart, STANDARD_METRIC_PREFIXES, usageTagsKey } from '../../shared/metering';
import { usageMeter } from '../intake/usage';
import { chunk, num, query } from '../metrics/db';
import { getSettings } from './config';
import { registeredTeamResolvers, usageSources, type UsageSourceRow } from './sources';

/** Hours recounted on the first run (and after a long pause). */
export const BACKFILL_HOURS = 24;
/** Rows counted per cursor collector and run, at most. */
const CURSOR_BATCH = 500_000;
const MAX_DIM = 200;

export interface UsageRowInput {
  hour: number;
  product: string;
  ingestKey?: string | null;
  service?: string | null;
  env?: string | null;
  team?: string | null;
  tags?: Record<string, string>;
  quantity: number;
}

interface NormalRow {
  hour: number;
  product: string;
  ingestKey: string;
  service: string;
  env: string;
  team: string;
  tags: Record<string, string>;
  tagsKey: string;
  quantity: number;
}

type Mode = 'add' | 'max' | 'replace';

export interface CollectReport {
  collectors: Array<{ name: string; ok: boolean; rows: number; error?: string }>;
}

const dim = (v: string | null | undefined) => (typeof v === 'string' ? v.trim().slice(0, MAX_DIM) : '');

/** Hour bucket (epoch milliseconds) of a timestamp column, independent of the session time zone. */
const hourOf = (col: SQL) => sql`(floor(extract(epoch from ${col}) / 3600) * 3600000)::bigint`;

function hourStart(t: number): number {
  return Math.floor(t / HOUR_MS) * HOUR_MS;
}

// ---------------------------------------------------------------- attribution

/** Service -> team, from service definitions, the catalog's service owners and registered resolvers. */
export class TeamMap {
  private constructor(
    private readonly ctx: Ctx,
    private readonly known: Map<string, string>,
  ) {}

  static async load(ctx: Ctx): Promise<TeamMap> {
    const known = new Map<string, string>();
    const [defs, entities] = await Promise.all([
      ctx.db.select({ service: serviceDefinitions.service, team: serviceDefinitions.team }).from(serviceDefinitions),
      ctx.db.select({ name: catalogEntities.name, owner: catalogEntities.owner }).from(catalogEntities).where(eq(catalogEntities.kind, 'service')),
    ]);
    for (const e of entities) {
      const owner = cleanTeam(e.owner);
      if (owner) known.set(e.name, owner);
    }
    for (const d of defs) {
      const team = cleanTeam(d.team);
      if (team) known.set(d.service, team);
    }
    return new TeamMap(ctx, known);
  }

  /** Fills `team` on rows that have a service but no team tag. */
  async resolve(rows: Array<{ service?: string | null; team?: string | null }>): Promise<void> {
    const missing = new Set<string>();
    for (const r of rows) if (!r.team && r.service && !this.known.has(r.service)) missing.add(r.service);
    const resolvers = registeredTeamResolvers();
    if (missing.size && resolvers.length) {
      for (const service of missing) {
        let team = '';
        for (const resolver of resolvers) {
          try {
            team = cleanTeam(await resolver(this.ctx, service));
          } catch (err) {
            this.ctx.log.warn(`metering: team resolver failed for ${service}: ${errorMessage(err)}`);
          }
          if (team) break;
        }
        this.known.set(service, team);
      }
    }
    for (const r of rows) if (!r.team && r.service) r.team = this.known.get(r.service) || '';
  }
}

function cleanTeam(v: string | null | undefined): string {
  if (!v) return '';
  return v
    .trim()
    .replace(/^(team|group):(default\/)?/i, '')
    .slice(0, MAX_DIM);
}

function attrSelect(col: SQL, tags: string[]): SQL[] {
  return tags.map((t, i) => sql`coalesce(${col}->>${t}, '') as ${sql.raw(`a${i}`)}`);
}

function attrValues(row: Record<string, unknown>, tags: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  tags.forEach((t, i) => {
    const v = row[`a${i}`];
    if (typeof v === 'string' && v) out[t] = v.slice(0, MAX_DIM);
  });
  return out;
}

/** `select <cols> ... group by 1..n` helper: the positions of `cols`. */
function positions(n: number): SQL {
  return sql.raw(Array.from({ length: n }, (_, i) => String(i + 1)).join(', '));
}

// ---------------------------------------------------------------- writing

function normalize(rows: UsageRowInput[], attrTags: string[]): NormalRow[] {
  const merged = new Map<string, NormalRow>();
  for (const r of rows) {
    if (!(Number.isFinite(r.quantity) && r.quantity > 0) || !Number.isFinite(r.hour)) continue;
    const tags: Record<string, string> = {};
    for (const t of attrTags) {
      const v = r.tags?.[t];
      if (typeof v === 'string' && v.trim()) tags[t] = v.trim().slice(0, MAX_DIM);
    }
    const n: NormalRow = {
      hour: hourStart(r.hour),
      product: r.product,
      ingestKey: dim(r.ingestKey),
      service: dim(r.service),
      env: dim(r.env),
      team: dim(r.team),
      tags,
      tagsKey: usageTagsKey(tags),
      quantity: r.quantity,
    };
    const key = [n.hour, n.product, n.ingestKey, n.service, n.env, n.team, n.tagsKey].join('\u0001');
    const prev = merged.get(key);
    if (prev) prev.quantity += n.quantity;
    else merged.set(key, n);
  }
  return [...merged.values()];
}

const KEY_COLS = [usageHourly.hour, usageHourly.product, usageHourly.ingestKey, usageHourly.service, usageHourly.env, usageHourly.team, usageHourly.tagsKey];

function values(rows: NormalRow[], now: Date) {
  return rows.map((r) => ({
    hour: new Date(r.hour),
    product: r.product,
    ingestKey: r.ingestKey,
    service: r.service,
    env: r.env,
    team: r.team,
    tags: r.tags,
    tagsKey: r.tagsKey,
    quantity: r.quantity,
    updatedAt: now,
  }));
}

/**
 * Writes usage rows. `replace` deletes what is stored for the products and hours in `scope` first
 * (hours with no rows end up empty).
 */
export async function writeUsage(ctx: Pick<Ctx, 'db'>, input: UsageRowInput[], mode: Mode, attrTags: string[], scope?: { products: string[]; hours: number[] }): Promise<number> {
  const rows = normalize(input, attrTags);
  const now = new Date();
  if (mode === 'replace') {
    const products = scope?.products ?? [...new Set(rows.map((r) => r.product))];
    const hours = scope?.hours ?? [...new Set(rows.map((r) => r.hour))];
    if (!products.length || !hours.length) return 0;
    await ctx.db.transaction(async (tx) => {
      await tx.delete(usageHourly).where(
        and(
          inArray(usageHourly.product, products),
          inArray(
            usageHourly.hour,
            hours.map((h) => new Date(hourStart(h))),
          ),
        ),
      );
      for (const part of chunk(rows, 500)) await tx.insert(usageHourly).values(values(part, now));
    });
    return rows.length;
  }
  const quantity = mode === 'add' ? sql`${usageHourly.quantity} + excluded.quantity` : sql`greatest(${usageHourly.quantity}, excluded.quantity)`;
  for (const part of chunk(rows, 500)) {
    await ctx.db
      .insert(usageHourly)
      .values(values(part, now))
      .onConflictDoUpdate({ target: KEY_COLS, set: { quantity, updatedAt: now } });
  }
  return rows.length;
}

// ---------------------------------------------------------------- cursors

export async function readCursor<T>(ctx: Pick<Ctx, 'db'>, name: string): Promise<T | null> {
  const [row] = await ctx.db.select({ value: usageCursors.value }).from(usageCursors).where(eq(usageCursors.name, name));
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

export async function writeCursor(ctx: Pick<Ctx, 'db'>, name: string, value: unknown): Promise<void> {
  const text = JSON.stringify(value);
  await ctx.db
    .insert(usageCursors)
    .values({ name, value: text, updatedAt: new Date() })
    .onConflictDoUpdate({ target: usageCursors.name, set: { value: text, updatedAt: new Date() } });
}

/** Hours to recount: the current and previous hour, or the last day on a first run or after a pause. */
async function recountHours(ctx: Ctx, name: string, now: number): Promise<number[]> {
  const cur = hourStart(now);
  const last = await readCursor<{ hour: number }>(ctx, `recount:${name}`);
  const from = last && cur - last.hour <= BACKFILL_HOURS * HOUR_MS ? Math.min(last.hour, cur - HOUR_MS) : cur - (BACKFILL_HOURS - 1) * HOUR_MS;
  const hours: number[] = [];
  for (let h = from; h <= cur; h += HOUR_MS) hours.push(h);
  return hours;
}

/**
 * Row-id cursor that lags one run behind the newest id, so rows of transactions still in flight
 * when an id was read are not skipped. Returns the id range to count, or null when there is none.
 */
async function idRange(ctx: Ctx, name: string, table: SQL, backfillFrom: SQL): Promise<{ from: number; to: number; seen: number } | null> {
  const [maxRow] = await query<{ hi: unknown }>(ctx, sql`select max(id) as hi from ${table}`);
  const hi = num(maxRow?.hi);
  let cursor = await readCursor<{ done: number; seen: number }>(ctx, `id:${name}`);
  if (!cursor) {
    const [first] = await query<{ lo: unknown }>(ctx, sql`select min(id) as lo from ${table} where ${backfillFrom}`);
    const lo = first?.lo === null || first?.lo === undefined ? hi + 1 : num(first.lo);
    cursor = { done: lo - 1, seen: hi };
  }
  if (hi < cursor.done) cursor = { done: hi, seen: hi };
  const to = Math.min(cursor.seen, cursor.done + CURSOR_BATCH);
  if (to <= cursor.done) {
    await writeCursor(ctx, `id:${name}`, { done: cursor.done, seen: hi });
    return null;
  }
  return { from: cursor.done, to, seen: hi };
}

// ---------------------------------------------------------------- collectors

interface CollectCtx {
  ctx: Ctx;
  now: number;
  attrTags: string[];
  teams: TeamMap;
}

/**
 * Hours to count for gauge products: the current hour, plus every hour since the last finalized
 * one (the previous hour is counted one last time after it ends; the first run backfills a day).
 */
async function gaugeHours(c: CollectCtx, name: string): Promise<number[]> {
  const cur = hourStart(c.now);
  const done = await readCursor<{ hour: number }>(c.ctx, `final:${name}`);
  const from = done && cur - done.hour <= BACKFILL_HOURS * HOUR_MS ? Math.min(done.hour + HOUR_MS, cur) : cur - (BACKFILL_HOURS - 1) * HOUR_MS;
  const hours: number[] = [];
  for (let h = from; h <= cur; h += HOUR_MS) hours.push(h);
  return hours;
}

async function markFinal(c: CollectCtx, name: string): Promise<void> {
  await writeCursor(c.ctx, `final:${name}`, { hour: hourStart(c.now) - HOUR_MS });
}

/**
 * Infrastructure hosts: distinct hosts that reported at any time in the hour. `last_seen_at` only
 * moves forward, so the count of an hour never goes down as hosts stop reporting (a high-water
 * mark); the previous hour is recounted once more after it ends.
 */
async function collectHosts(c: CollectCtx): Promise<number> {
  const hours = await gaugeHours(c, 'infra_hosts');
  const out: UsageRowInput[] = [];
  for (const h of hours) {
    const cols = [sql`coalesce(tags->>'service', '') as service`, sql`coalesce(tags->>'env', '') as env`, sql`coalesce(tags->>'team', '') as team`, ...attrSelect(sql`tags`, c.attrTags)];
    const rows = await query<Record<string, unknown>>(
      c.ctx,
      sql`select ${sql.join(cols, sql`, `)}, count(*)::bigint as n from hosts
          where last_seen_at >= ${new Date(h)} and first_seen_at < ${new Date(h + HOUR_MS)}
          group by ${positions(cols.length)}`,
    );
    for (const r of rows) out.push({ hour: h, product: 'infra_hosts', service: r.service as string, env: r.env as string, team: r.team as string, tags: attrValues(r, c.attrTags), quantity: num(r.n) });
  }
  await c.teams.resolve(out);
  const written = await writeUsage(c.ctx, out, 'replace', c.attrTags, { products: ['infra_hosts'], hours });
  await markFinal(c, 'infra_hosts');
  return written;
}

/**
 * On-call and incident users: people who can respond (everyone except viewers and service accounts)
 * and were active in the hour. Not attributed, because a person can be in several teams.
 */
async function collectSeats(c: CollectCtx): Promise<number> {
  const hours = await gaugeHours(c, 'seats');
  const out: UsageRowInput[] = [];
  for (const h of hours) {
    const [r] = await query<{ n: unknown }>(
      c.ctx,
      sql`select count(*)::bigint as n from users
          where kind = 'human' and role <> 'viewer' and created_at < ${new Date(h + HOUR_MS)}
            and (deactivated_at is null or deactivated_at >= ${new Date(h)})`,
    );
    if (num(r?.n) > 0) out.push({ hour: h, product: 'seats', quantity: num(r?.n) });
  }
  const written = await writeUsage(c.ctx, out, 'replace', c.attrTags, { products: ['seats'], hours });
  await markFinal(c, 'seats');
  return written;
}

function customFilter(): SQL {
  return sql`not (${sql.join(
    STANDARD_METRIC_PREFIXES.map((p) => sql`starts_with(name, ${p})`),
    sql` or `,
  )})`;
}

/** Share of each ingest key in the points of each metric, over the last two days. */
async function keySharesByMetric(ctx: Ctx, now: number): Promise<Map<string, Array<{ key: string; share: number }>>> {
  const since = new Date(now - DAY_MS).toISOString().slice(0, 10);
  const rows = await query<{ metric: string; ingest_key: string; points: unknown }>(
    ctx,
    sql`select metric, ingest_key, sum(points)::bigint as points from metric_key_usage where day >= ${since} group by 1, 2`,
  );
  const byMetric = new Map<string, Array<{ key: string; points: number }>>();
  for (const r of rows) {
    const list = byMetric.get(r.metric) ?? [];
    list.push({ key: r.ingest_key, points: num(r.points) });
    byMetric.set(r.metric, list);
  }
  const out = new Map<string, Array<{ key: string; share: number }>>();
  for (const [metric, list] of byMetric) {
    const total = list.reduce((a, b) => a + b.points, 0);
    if (total > 0) out.set(metric, list.map((l) => ({ key: l.key, share: l.points / total })));
  }
  return out;
}

/**
 * Custom metrics: distinct custom series active in the hour (same high-water semantics as hosts),
 * split across the ingest keys sending each metric.
 */
async function collectCustomMetrics(c: CollectCtx): Promise<number> {
  const shares = await keySharesByMetric(c.ctx, c.now);
  const hours = await gaugeHours(c, 'custom_metrics');
  const out: UsageRowInput[] = [];
  for (const h of hours) {
    const cols = [sql`name`, sql`coalesce(tags->>'service', '') as service`, sql`coalesce(tags->>'env', '') as env`, sql`coalesce(tags->>'team', '') as team`, ...attrSelect(sql`tags`, c.attrTags)];
    const rows = await query<Record<string, unknown>>(
      c.ctx,
      sql`select ${sql.join(cols, sql`, `)}, count(*)::bigint as n from metric_series
          where last_seen_at >= ${new Date(h)} and created_at < ${new Date(h + HOUR_MS)} and ${customFilter()}
          group by ${positions(cols.length)}`,
    );
    for (const r of rows) {
      const base = { hour: h, product: 'custom_metrics', service: r.service as string, env: r.env as string, team: r.team as string, tags: attrValues(r, c.attrTags) };
      const n = num(r.n);
      const split = shares.get(r.name as string);
      if (!split) out.push({ ...base, quantity: n });
      else for (const s of split) out.push({ ...base, ingestKey: s.key, quantity: n * s.share });
    }
  }
  await c.teams.resolve(out);
  const written = await writeUsage(c.ctx, out, 'replace', c.attrTags, { products: ['custom_metrics'], hours });
  await markFinal(c, 'custom_metrics');
  return written;
}

/** Indexed log events: new rows since the cursor, bucketed by the hour they were received. */
async function collectLogs(c: CollectCtx): Promise<number> {
  const range = await idRange(c.ctx, 'logs', sql`logs`, sql`ts >= ${new Date(c.now - BACKFILL_HOURS * HOUR_MS)}`);
  if (!range) return 0;
  const cols = [
    sql`${hourOf(sql`observed_at`)} as h`,
    sql`coalesce(service, '') as service`,
    sql`coalesce(env, '') as env`,
    sql`coalesce(tags->>'team', '') as team`,
    ...attrSelect(sql`tags`, c.attrTags),
  ];
  const rows = await query<Record<string, unknown>>(
    c.ctx,
    sql`select ${sql.join(cols, sql`, `)}, count(*)::bigint as n from logs where id > ${range.from} and id <= ${range.to} group by ${positions(cols.length)}`,
  );
  const out = rows.map((r) => ({ hour: num(r.h), product: 'logs_indexed', service: r.service as string, env: r.env as string, team: r.team as string, tags: attrValues(r, c.attrTags), quantity: num(r.n) }));
  await c.teams.resolve(out);
  const written = await writeUsage(c.ctx, out, 'add', c.attrTags);
  await writeCursor(c.ctx, 'id:logs', { done: range.to, seen: range.seen });
  return written;
}

/** Spans: indexed spans and traces per service, and APM hosts (each host counted under its busiest service). */
async function collectSpans(c: CollectCtx): Promise<number> {
  const hours = await recountHours(c.ctx, 'spans', c.now);
  const from = new Date(hours[0]);
  const to = new Date(hours[hours.length - 1] + HOUR_MS);
  const rows = await query<{ h: unknown; service: string; env: string; host: string; n: unknown; roots: unknown }>(
    c.ctx,
    sql`select ${hourOf(sql`start_time`)} as h, service, coalesce(env, '') as env, coalesce(host, '') as host,
          count(*)::bigint as n, count(*) filter (where parent_span_id is null)::bigint as roots
        from spans where start_time >= ${from} and start_time < ${to} group by 1, 2, 3, 4`,
  );
  const spans: UsageRowInput[] = [];
  const traces: UsageRowInput[] = [];
  const top = new Map<string, { hour: number; service: string; env: string; n: number }>();
  for (const r of rows) {
    const hour = num(r.h);
    const n = num(r.n);
    spans.push({ hour, product: 'spans_indexed', service: r.service, env: r.env, quantity: n });
    traces.push({ hour, product: 'traces', service: r.service, env: r.env, quantity: num(r.roots) });
    if (!r.host) continue;
    const k = `${hour}\u0001${r.host}`;
    const best = top.get(k);
    if (!best || n > best.n) top.set(k, { hour, service: r.service, env: r.env, n });
  }
  const hosts: UsageRowInput[] = [...top.values()].map((t) => ({ hour: t.hour, product: 'apm_hosts', service: t.service, env: t.env, quantity: 1 }));
  const all = [...spans, ...traces, ...hosts];
  await c.teams.resolve(all);
  const written = await writeUsage(c.ctx, all, 'replace', c.attrTags, { products: ['spans_indexed', 'traces', 'apm_hosts'], hours });
  await writeCursor(c.ctx, 'recount:spans', { hour: hourStart(c.now) });
  return written;
}

/** Ingested bytes (logs or spans) from intake accounting, split like the indexed volume of the hour. */
async function collectBytes(c: CollectCtx, signal: 'logs' | 'spans', product: string, weightsFrom: string): Promise<number> {
  const hours = await recountHours(c.ctx, product, c.now);
  const from = new Date(hours[0]);
  const totals = await query<{ h: unknown; bytes: unknown }>(
    c.ctx,
    sql`select ${hourOf(sql`hour`)} as h, sum(bytes)::bigint as bytes from telemetry_usage where signal = ${signal} and hour >= ${from} group by 1`,
  );
  const weights = await c.ctx.db
    .select()
    .from(usageHourly)
    .where(and(eq(usageHourly.product, weightsFrom), gte(usageHourly.hour, from)));
  const byHour = new Map<number, typeof weights>();
  for (const w of weights) {
    const h = w.hour.getTime();
    const list = byHour.get(h) ?? [];
    list.push(w);
    byHour.set(h, list);
  }
  const out: UsageRowInput[] = [];
  for (const t of totals) {
    const hour = num(t.h);
    const bytes = num(t.bytes);
    const ws = byHour.get(hour) ?? [];
    if (!ws.length) {
      out.push({ hour, product, quantity: bytes });
      continue;
    }
    const parts = allocate(
      bytes,
      ws.map((w) => w.quantity),
    );
    ws.forEach((w, i) => out.push({ hour, product, ingestKey: w.ingestKey, service: w.service, env: w.env, team: w.team, tags: w.tags, quantity: parts[i] }));
  }
  const written = await writeUsage(c.ctx, out, 'replace', c.attrTags, { products: [product], hours });
  await writeCursor(c.ctx, `recount:${product}`, { hour: hourStart(c.now) });
  return written;
}

/** Recounts a simple per-(hour, service, env) count over a timestamp column. */
async function collectRecount(c: CollectCtx, product: string, statement: (from: Date, to: Date) => SQL): Promise<number> {
  const hours = await recountHours(c.ctx, product, c.now);
  const rows = await query<{ h: unknown; service: string | null; env: string | null; n: unknown }>(c.ctx, statement(new Date(hours[0]), new Date(hours[hours.length - 1] + HOUR_MS)));
  const out = rows.map((r) => ({ hour: num(r.h), product, service: r.service, env: r.env, quantity: num(r.n) }));
  await c.teams.resolve(out);
  const written = await writeUsage(c.ctx, out, 'replace', c.attrTags, { products: [product], hours });
  await writeCursor(c.ctx, `recount:${product}`, { hour: hourStart(c.now) });
  return written;
}

const CHECK_PRODUCTS: Record<string, string> = {
  http: 'check_runs',
  tcp: 'check_runs',
  dns: 'check_runs',
  ping: 'check_runs',
  tls: 'check_runs',
  api: 'synthetics_api',
  browser: 'synthetics_browser',
};

/** Parses monitor tags (`team:payments`, `service:checkout`, `cost-center:cc-1`). */
function monitorTags(tags: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(tags)) return out;
  for (const t of tags) {
    if (typeof t !== 'string') continue;
    const at = t.indexOf(':');
    if (at > 0 && at < t.length - 1 && !(t.slice(0, at) in out)) out[t.slice(0, at)] = t.slice(at + 1);
  }
  return out;
}

/** Uptime check runs and synthetic test runs, from new check results. */
async function collectChecks(c: CollectCtx): Promise<number> {
  const range = await idRange(c.ctx, 'check_results', sql`check_results`, sql`created_at >= ${new Date(c.now - BACKFILL_HOURS * HOUR_MS)}`);
  if (!range) return 0;
  const types = Object.keys(CHECK_PRODUCTS);
  const rows = await query<{ h: unknown; type: string; tags: unknown; oncall: string | null; n: unknown }>(
    c.ctx,
    sql`select ${hourOf(sql`cr.created_at`)} as h, m.type, m.tags, s.name as oncall, count(*)::bigint as n
        from check_results cr join monitors m on m.id = cr.monitor_id left join services s on s.id = m.service_id
        where cr.id > ${range.from} and cr.id <= ${range.to} and m.type in (${sql.join(
          types.map((t) => sql`${t}`),
          sql`, `,
        )})
        group by 1, 2, 3, 4`,
  );
  const out = rows.map((r) => {
    const tags = monitorTags(typeof r.tags === 'string' ? JSON.parse(r.tags) : r.tags);
    return { hour: num(r.h), product: CHECK_PRODUCTS[r.type], service: tags.service ?? r.oncall ?? '', env: tags.env ?? '', team: tags.team ?? '', tags, quantity: num(r.n) };
  });
  await c.teams.resolve(out);
  const written = await writeUsage(c.ctx, out, 'add', c.attrTags);
  await writeCursor(c.ctx, 'id:check_results', { done: range.to, seen: range.seen });
  return written;
}

/** Products reported by other modules through registerUsageSource (current and previous hour). */
async function collectSources(c: CollectCtx, report: CollectReport): Promise<void> {
  const cur = hourStart(c.now);
  for (const source of usageSources()) {
    try {
      const out: UsageRowInput[] = [];
      for (const h of [cur - HOUR_MS, cur]) {
        const res = await source.collect(c.ctx, new Date(h), new Date(h + HOUR_MS));
        const rows: UsageSourceRow[] = typeof res === 'number' ? [{ quantity: res }] : Array.isArray(res) ? res : [];
        for (const r of rows) {
          if (!r || typeof r.quantity !== 'number') continue;
          out.push({ hour: h, product: source.product, ingestKey: r.ingestKey, service: r.service, env: r.env, team: r.team, tags: r.tags, quantity: r.quantity });
        }
      }
      await c.teams.resolve(out);
      const n = await writeUsage(c.ctx, out, 'replace', c.attrTags, { products: [source.product], hours: [cur - HOUR_MS, cur] });
      report.collectors.push({ name: `source:${source.product}`, ok: true, rows: n });
    } catch (err) {
      report.collectors.push({ name: `source:${source.product}`, ok: false, rows: 0, error: errorMessage(err) });
      c.ctx.log.warn(`metering: usage source ${source.product} failed: ${errorMessage(err)}`);
    }
  }
}

/** Runs every collector once. Safe to call concurrently (runs are serialized). */
export async function collectUsage(ctx: Ctx, now = Date.now()): Promise<CollectReport> {
  return ctx.mutex.run('metering:collect', async () => {
    const report: CollectReport = { collectors: [] };
    const settings = await getSettings(ctx);
    await usageMeter(ctx)
      .flush()
      .catch(() => undefined);
    const c: CollectCtx = { ctx, now, attrTags: settings.attributionTags, teams: await TeamMap.load(ctx) };
    const steps: Array<[string, () => Promise<number>]> = [
      ['seats', () => collectSeats(c)],
      ['infra_hosts', () => collectHosts(c)],
      ['custom_metrics', () => collectCustomMetrics(c)],
      ['logs_indexed', () => collectLogs(c)],
      ['logs_ingested', () => collectBytes(c, 'logs', 'logs_ingested', 'logs_indexed')],
      ['spans', () => collectSpans(c)],
      ['spans_ingested', () => collectBytes(c, 'spans', 'spans_ingested', 'spans_indexed')],
      [
        'rum_sessions',
        () =>
          collectRecount(
            c,
            'rum_sessions',
            (from, to) =>
              sql`select ${hourOf(sql`started_at`)} as h, service, env, count(*)::bigint as n from rum_sessions
                  where started_at >= ${from} and started_at < ${to} and not synthetic group by 1, 2, 3`,
          ),
      ],
      [
        'llm_spans',
        () =>
          collectRecount(
            c,
            'llm_spans',
            (from, to) =>
              sql`select ${hourOf(sql`ingested_at`)} as h, service, env, count(*)::bigint as n from llm_spans
                  where ingested_at >= ${from} and ingested_at < ${to} group by 1, 2, 3`,
          ),
      ],
      [
        'profiles',
        () =>
          collectRecount(
            c,
            'profiles',
            (from, to) =>
              sql`select ${hourOf(sql`start`)} as h, service, env, count(distinct upload_id)::bigint as n from profiles
                  where start >= ${from} and start < ${to} group by 1, 2, 3`,
          ),
      ],
      ['checks', () => collectChecks(c)],
    ];
    for (const [name, fn] of steps) {
      try {
        report.collectors.push({ name, ok: true, rows: await fn() });
      } catch (err) {
        report.collectors.push({ name, ok: false, rows: 0, error: errorMessage(err) });
        ctx.log.warn(`metering: ${name} collector failed: ${errorMessage(err)}`);
      }
    }
    await collectSources(c, report);
    return report;
  });
}

// ---------------------------------------------------------------- rollup and retention

/** Recomputes the monthly rollup of a month from its hourly rows. */
export async function rollupMonth(ctx: Pick<Ctx, 'db'>, month: string, start: number): Promise<void> {
  const end = nextMonthStart(start);
  await ctx.db.transaction(async (tx) => {
    await tx.delete(usageMonthly).where(eq(usageMonthly.month, month));
    await tx.execute(sql`
      insert into usage_monthly (month, product, ingest_key, service, env, team, tags, tags_key, total, peak, hours, updated_at)
      select ${month}, product, ingest_key, service, env, team, (array_agg(tags))[1], tags_key,
             sum(quantity), max(quantity), count(*) filter (where quantity > 0)::int, now()
      from usage_hourly where hour >= ${new Date(start)} and hour < ${new Date(end)}
      group by product, ingest_key, service, env, team, tags_key`);
  });
}

/** Rolls up the current month (and the previous one during the first two days of a month). */
export async function rollupUsage(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<void> {
  const start = monthStart(now);
  if (now - start < 2 * DAY_MS) {
    const prev = monthStart(start - 1);
    await rollupMonth(ctx, monthOf(prev), prev);
  }
  await rollupMonth(ctx, monthOf(start), start);
}

/** Deletes expired hourly usage, rollups, events and Metrics without Limits bookkeeping. */
export async function pruneMetering(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<void> {
  const settings = await getSettings(ctx);
  const day = (n: number) => new Date(now - n * DAY_MS);
  const dayStr = (n: number) => day(n).toISOString().slice(0, 10);
  await ctx.db.delete(usageHourly).where(lt(usageHourly.hour, day(settings.hourlyRetentionDays)));
  await ctx.db.delete(usageMonthly).where(lt(usageMonthly.month, monthOf(Date.UTC(new Date(now).getUTCFullYear() - 1, new Date(now).getUTCMonth() - 1, 1))));
  await ctx.db.execute(sql`delete from usage_events where created_at < ${day(180)}`);
  await ctx.db.execute(sql`delete from metric_query_usage where day < ${dayStr(100)}`);
  await ctx.db.execute(sql`delete from metric_key_usage where day < ${dayStr(35)}`);
  await ctx.db.execute(sql`delete from metric_cardinality_daily where day < ${dayStr(100)}`);
  await ctx.db.execute(sql`delete from metric_cap_hits where hour < ${day(35)}`);
}
