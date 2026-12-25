// Change events: deployments, config changes, feature flags and other changes, posted through the
// Datadog-compatible events API or recorded automatically (new APM versions). They are drawn as
// chart markers and correlated with insights.
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { apmServices, apmVersions, changeEvents } from '../../db/schema';
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import type { ChangeEventSink } from '../intake/changes';
import { tryParseSearch, type SearchNode } from '../../shared/search';
import { groupKey, groupLabel, type SeriesResult } from '../../shared/query';
import type { QueryRunner } from '../query';
import { compileSearchSql, type SqlSearchSchema } from '../search/sql';
import {
  CHANGE_EVENT_KINDS,
  DEFAULT_INSIGHT_SETTINGS,
  EVENT_ALERT_TYPES,
  formatEventTags,
  parseEventTags,
  type ChangeEvent,
  type ChangeEventInput,
  type ChangeEventKind,
  type ChangeEventList,
  type DatadogEvent,
  type EventAlertType,
  type InsightSettings,
} from '../../shared/insights';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const SETTINGS_KEY = 'insights.settings';
const DEPLOY_CURSOR_KEY = 'insights.deployCursor';
/** Events may be dated up to this far in the future (clock skew). */
const MAX_FUTURE_MS = HOUR;

const iso = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;

export async function insightSettings(ctx: Ctx): Promise<InsightSettings> {
  const saved = await getSetting<Partial<InsightSettings>>(ctx.db, SETTINGS_KEY, {});
  return { ...DEFAULT_INSIGHT_SETTINGS, ...saved };
}

type EventRow = typeof changeEvents.$inferSelect;

const isKind = (k: unknown): k is ChangeEventKind => typeof k === 'string' && (CHANGE_EVENT_KINDS as readonly string[]).includes(k);
const isAlertType = (k: unknown): k is EventAlertType => typeof k === 'string' && (EVENT_ALERT_TYPES as readonly string[]).includes(k);

export function toChangeEvent(r: EventRow): ChangeEvent {
  return {
    id: r.id,
    ts: r.ts.getTime(),
    kind: isKind(r.kind) ? r.kind : 'custom',
    title: r.title,
    text: r.text,
    service: r.service,
    env: r.env,
    version: r.version,
    tags: r.tags ?? {},
    source: r.source,
    url: r.url,
    author: r.author,
    aggregationKey: r.aggregationKey,
    alertType: isAlertType(r.alertType) ? r.alertType : 'info',
    priority: r.priority === 'low' ? 'low' : 'normal',
    host: r.host,
    meta: r.meta ?? {},
    createdAt: r.createdAt.getTime(),
  };
}

export interface ChangeEventWrite {
  ts: number;
  kind: ChangeEventKind;
  title: string;
  text?: string;
  service?: string | null;
  env?: string | null;
  version?: string | null;
  tags?: Record<string, string>;
  source?: string;
  url?: string | null;
  author?: string | null;
  aggregationKey?: string | null;
  alertType?: EventAlertType;
  priority?: 'normal' | 'low';
  host?: string | null;
  meta?: Record<string, unknown>;
  /** Idempotency key: a second event with the same key is ignored (returns null). */
  dedupKey?: string | null;
}

const clip = (v: string | null | undefined, max: number) => (v === null || v === undefined ? null : v.slice(0, max));

/** Stores a change event; returns null when an event with the same dedupKey already exists. */
export async function writeChangeEvent(ctx: Ctx, e: ChangeEventWrite): Promise<ChangeEvent | null> {
  const tags: Record<string, string> = { ...(e.tags ?? {}) };
  if (e.service && tags.service === undefined) tags.service = e.service;
  if (e.env && tags.env === undefined) tags.env = e.env;
  if (e.version && tags.version === undefined) tags.version = e.version;
  const values = {
    ts: new Date(e.ts),
    kind: e.kind,
    title: e.title.slice(0, 500),
    text: (e.text ?? '').slice(0, 20_000),
    service: clip(e.service, 200),
    env: clip(e.env, 200),
    version: clip(e.version, 200),
    tags,
    source: (e.source ?? 'api').slice(0, 100),
    url: clip(e.url, 2000),
    author: clip(e.author, 200),
    aggregationKey: clip(e.aggregationKey, 200),
    alertType: e.alertType ?? 'info',
    priority: e.priority ?? 'normal',
    host: clip(e.host, 300),
    meta: e.meta ?? {},
    dedupKey: clip(e.dedupKey, 400),
  };
  const insert = ctx.db.insert(changeEvents).values(values);
  const [row] = values.dedupKey ? await insert.onConflictDoNothing({ target: changeEvents.dedupKey }).returning() : await insert.returning();
  return row ? toChangeEvent(row) : null;
}

/**
 * Sink for change events detected by integrations (cloud audit logs, platform drains, Kubernetes,
 * CI/CD webhooks): installed with `setChangeEventSink` when the server starts.
 */
export const storeChangeEvents: ChangeEventSink = async (ctx, events) => {
  for (const e of events) {
    await writeChangeEvent(ctx, {
      ts: e.timestamp,
      kind: e.kind,
      title: e.title,
      text: e.text,
      service: e.service ?? null,
      env: e.env ?? null,
      version: e.version ?? null,
      tags: e.tags,
      source: e.source,
      url: e.url ?? null,
      author: e.author ?? null,
      alertType: e.alertType,
      aggregationKey: e.aggregationKey ?? null,
      dedupKey: e.dedupKey ? `${e.source}:${e.dedupKey}` : null,
    });
  }
};

const DEPLOY_WORDS = /\b(deploy(ed|ing|ment)?|release[ds]?|releasing|roll(ed|ing)?[ -]?(out|back)|rollout|rollback|promot(ed|e|ing)|ship(ped)?)\b/i;
const FLAG_WORDS = /\b(feature[ -]?flags?|flags?|toggled?|experiment)\b/i;
const CONFIG_WORDS = /\b(config(uration)?|settings?|env(ironment)? var(iable)?s?)\b/i;
const INFRA_WORDS = /\b(scal(ed|ing|e)|autoscal\w*|nodes?|instances?|clusters?|failover|maintenance|migrat\w*|restart(ed)?|reboot(ed)?|outage|degraded)\b/i;
const ALERT_SOURCES = new Set(['monitor', 'monitor alert', 'alert', 'nagios', 'pagerduty', 'opsgenie', 'opsvorn monitor']);

/** Kind of a Datadog-style event without an explicit kind: from tags, the source or the title. */
export function guessEventKind(title: string, tags: Record<string, string>, sourceTypeName?: string | null): ChangeEventKind {
  for (const key of ['kind', 'event_type', 'change_type']) if (isKind(tags[key])) return tags[key] as ChangeEventKind;
  if (sourceTypeName && ALERT_SOURCES.has(sourceTypeName.toLowerCase())) return 'alert';
  if (tags.version !== undefined || DEPLOY_WORDS.test(title)) return 'deployment';
  if (FLAG_WORDS.test(title)) return 'feature_flag';
  if (CONFIG_WORDS.test(title)) return 'config';
  if (INFRA_WORDS.test(title)) return 'infrastructure';
  return 'custom';
}

/** Maps a Datadog v1 event body (plus Opsvorn's optional fields) to a change event. */
export function eventFromInput(
  body: ChangeEventInput,
  opts: { now: number; author: string | null; viaSession: boolean; retentionDays: number },
): ChangeEventWrite {
  const tags = parseEventTags(body.tags);
  const ts = body.date_happened !== undefined ? Math.round(Number(body.date_happened) * 1000) : opts.now;
  if (!Number.isFinite(ts)) throw badRequest('"date_happened" must be epoch seconds');
  if (ts > opts.now + MAX_FUTURE_MS) throw badRequest('"date_happened" is too far in the future');
  if (ts < opts.now - opts.retentionDays * DAY) throw badRequest(`"date_happened" is older than the event retention (${opts.retentionDays} days)`);
  const sourceTypeName = body.source_type_name?.trim() || null;
  const service = body.service?.trim() || tags.service || null;
  const env = body.env?.trim() || tags.env || null;
  const version = body.version?.trim() || tags.version || null;
  const meta: Record<string, unknown> = {};
  if (body.related_event_id !== undefined) meta.related_event_id = String(body.related_event_id);
  if (body.device_name) meta.device_name = body.device_name;
  if (sourceTypeName) meta.source_type_name = sourceTypeName;
  return {
    ts,
    kind: body.kind ?? guessEventKind(body.title, version ? { ...tags, version } : tags, sourceTypeName),
    title: body.title.trim(),
    text: body.text ?? '',
    service,
    env,
    version,
    tags,
    source: (body.source?.trim() || sourceTypeName?.toLowerCase() || (opts.viaSession ? 'manual' : 'api')).slice(0, 100),
    url: body.url?.trim() || null,
    author: opts.author,
    aggregationKey: body.aggregation_key?.trim() || null,
    alertType: body.alert_type ?? 'info',
    priority: body.priority ?? 'normal',
    host: body.host?.trim() || null,
    meta,
  };
}

/** Datadog v1 representation of an event (POST/GET responses). */
export function toDatadogEvent(e: ChangeEvent, baseUrl: string): DatadogEvent {
  return {
    id: e.id,
    id_str: e.id,
    title: e.title,
    text: e.text,
    date_happened: Math.floor(e.ts / 1000),
    priority: e.priority,
    host: e.host,
    tags: formatEventTags(e.tags),
    alert_type: e.alertType,
    aggregation_key: e.aggregationKey,
    source_type_name: typeof e.meta.source_type_name === 'string' ? e.meta.source_type_name : e.source,
    url: `${baseUrl}/events?event=${e.id}`,
  };
}

// ------------------------------------------------------------------------------------------ queries

export interface ChangeEventQuery {
  from: number;
  to: number;
  /** A search like those of logs and spans; `field:value` terms name a column (service, kind…) or a tag. */
  q?: string | null;
  kinds?: ChangeEventKind[] | null;
  service?: string | null;
  env?: string | null;
  limit?: number;
  cursor?: string | null;
}

const COLUMNS: Record<string, SQL> = {
  kind: sql`${changeEvents.kind}`,
  service: sql`${changeEvents.service}`,
  env: sql`${changeEvents.env}`,
  version: sql`${changeEvents.version}`,
  source: sql`${changeEvents.source}`,
  author: sql`${changeEvents.author}`,
  host: sql`${changeEvents.host}`,
  alert_type: sql`${changeEvents.alertType}`,
  priority: sql`${changeEvents.priority}`,
  aggregation_key: sql`${changeEvents.aggregationKey}`,
};

/** Search fields of events: their columns, then their tags. */
const EVENT_SEARCH: SqlSearchSchema = {
  fields: Object.fromEntries(Object.entries(COLUMNS).map(([name, column]) => [name, { sql: column, type: 'text' }])),
  tags: sql`${changeEvents.tags}`,
  attributes: [sql`${changeEvents.tags}`],
  text: { columns: [sql`${changeEvents.title}`, sql`${changeEvents.text}`] },
  ignoreCase: true,
};

const TAG_PREFIX = /^tags\./;

/** `tags.region` is another way to write the tag `region`. */
function withTagNames(node: SearchNode): SearchNode {
  if (node.type === 'and' || node.type === 'or') return { ...node, children: node.children.map(withTagNames) };
  if (node.type === 'not') return { ...node, child: withTagNames(node.child) };
  return 'field' in node ? { ...node, field: node.field.replace(TAG_PREFIX, '') } : node;
}

/** The kinds of a `kind:config` or `kind:(config OR deployment)` term. */
function kindsOf(node: SearchNode): ChangeEventKind[] | null {
  const kinds: ChangeEventKind[] = [];
  for (const term of node.type === 'or' ? node.children : [node]) {
    if (term.type !== 'term' || term.field !== 'kind' || term.wildcard || !isKind(term.value)) return null;
    kinds.push(term.value);
  }
  return kinds;
}

/** SQL conditions for a search (kinds are returned separately). */
function queryConditions(q: string | null | undefined): { where: SQL[]; kinds: ChangeEventKind[] } {
  const parsed = tryParseSearch(q ?? '');
  if (parsed.error) throw badRequest(`Invalid query: ${parsed.error.message}`);
  const where: SQL[] = [];
  const kinds: ChangeEventKind[] = [];
  for (const node of parsed.node.type === 'and' ? parsed.node.children : [parsed.node]) {
    const named = kindsOf(node);
    if (named) kinds.push(...named);
    else if (node.type !== 'all') where.push(compileSearchSql(withTagNames(node), EVENT_SEARCH));
  }
  return { where, kinds };
}

/** Count all matching events, not just the first page of the Events explorer. */
export const queryEventSeries: QueryRunner = async (ctx, q, { from, to, step }) => {
  if ((q.measure && (q.measure.agg !== 'count' || q.measure.field)) || q.entryOnly) throw badRequest('Events support counts only.');
  const { where, kinds } = queryConditions(q.query);
  where.push(sql`${changeEvents.ts} >= ${iso(from)}`, sql`${changeEvents.ts} < ${iso(to)}`);
  if (kinds.length) where.push(inArray(changeEvents.kind, kinds));
  const fields = [...new Set(q.groupBy ?? [])].map((key) => {
    const value = Object.hasOwn(COLUMNS, key) ? COLUMNS[key]! : sql`(${changeEvents.tags} ->> ${key.replace(TAG_PREFIX, '')})`;
    return sql`${key}::text, coalesce(${value}, '')`;
  });
  const limit = Math.min(q.limit ?? 10, 100);
  const result = rows<{ bucket: number; tags: Record<string, string>; n: number }>(
    await ctx.db.execute(sql`
      with buckets as (
        select floor((extract(epoch from ${changeEvents.ts}) * 1000 - ${from}::numeric) / ${step}::numeric)::int as bucket,
          jsonb_build_object(${sql.join(fields, sql`, `)}) as tags, count(*)::int as n
        from ${changeEvents} where ${sql.join(where, sql` and `)} group by 1, 2
      ), top_groups as (
        select tags, sum(n) as total from buckets group by tags order by total desc, tags limit ${limit}
      )
      select bucket, tags, n from buckets join top_groups using (tags) order by total desc, tags, bucket
    `),
  );
  const groups = new Map<string, SeriesResult>();
  for (const r of result) {
    const key = groupKey(r.tags);
    let series = groups.get(key);
    if (!series) {
      series = { group: r.tags, label: groupLabel(r.tags) || 'Events', points: [] };
      for (let t = from; t < to; t += step) series.points.push([t, 0]);
      groups.set(key, series);
    }
    series.points[r.bucket]![1] = r.n;
    series.overall = (series.overall ?? 0) + r.n;
  }
  return { series: [...groups.values()], warnings: (q.limit ?? 0) > 100 ? ['Event queries return at most 100 groups'] : [] };
};

const HIST_STEPS = [1, 5, 10, 15, 30, 60, 180, 360, 720, 1440].map((m) => m * MINUTE);

function encodeCursor(ts: number, id: string): string {
  return Buffer.from(`${ts}|${id}`).toString('base64url');
}

function decodeCursor(raw: string): { ts: number; id: string } {
  const [ts, id] = Buffer.from(raw, 'base64url').toString('utf8').split('|');
  if (!ts || !id || !Number.isFinite(Number(ts)) || !/^[0-9a-f-]{36}$/i.test(id)) throw badRequest('Invalid cursor');
  return { ts: Number(ts), id };
}

/** Events in a range, newest first, with per-kind counts and a histogram stacked by kind. */
export async function listChangeEvents(ctx: Ctx, query: ChangeEventQuery): Promise<ChangeEventList> {
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 1000);
  const parsed = queryConditions(query.q);
  const base: SQL[] = [sql`${changeEvents.ts} >= ${iso(query.from)}`, sql`${changeEvents.ts} < ${iso(query.to)}`, ...parsed.where];
  if (query.service) base.push(sql`${changeEvents.service} = ${query.service}`);
  if (query.env) base.push(sql`${changeEvents.env} = ${query.env}`);
  const kinds = [...new Set([...(query.kinds ?? []), ...parsed.kinds])];
  const kindCond = kinds.length ? sql`${changeEvents.kind} in (${sql.join(kinds.map((k) => sql`${k}`), sql`, `)})` : sql`true`;

  const range = Math.max(MINUTE, query.to - query.from);
  const step = HIST_STEPS.find((s) => range / s <= 90) ?? Math.ceil(range / 90 / DAY) * DAY;
  const hist = rows<{ b: number; kind: string; n: number }>(
    await ctx.db.execute(sql`
      select (floor(extract(epoch from ${changeEvents.ts}) * 1000 / ${step}::float8) * ${step}::float8)::float8 as b, ${changeEvents.kind} as kind, count(*)::int as n
      from ${changeEvents} where ${sql.join(base, sql` and `)} group by 1, 2`),
  );
  const counts = Object.fromEntries(CHANGE_EVENT_KINDS.map((k) => [k, 0])) as Record<ChangeEventKind, number>;
  const byBucket = new Map<number, Partial<Record<ChangeEventKind, number>>>();
  let total = 0;
  for (const r of hist) {
    const kind = isKind(r.kind) ? r.kind : 'custom';
    const n = Number(r.n);
    counts[kind] += n;
    if (kinds.length && !kinds.includes(kind)) continue;
    total += n;
    const b = Number(r.b);
    const m = byBucket.get(b) ?? {};
    m[kind] = (m[kind] ?? 0) + n;
    byBucket.set(b, m);
  }
  const buckets: ChangeEventList['histogram']['buckets'] = [];
  for (let t = Math.floor(query.from / step) * step; t < query.to; t += step) buckets.push({ ts: t, counts: byBucket.get(t) ?? {} });

  const page = [...base, kindCond];
  if (query.cursor) {
    const c = decodeCursor(query.cursor);
    page.push(sql`(${changeEvents.ts} < ${iso(c.ts)} or (${changeEvents.ts} = ${iso(c.ts)} and ${changeEvents.id} < ${c.id}::uuid))`);
  }
  const list = await ctx.db
    .select()
    .from(changeEvents)
    .where(sql.join(page, sql` and `))
    .orderBy(sql`${changeEvents.ts} desc, ${changeEvents.id} desc`)
    .limit(limit + 1);
  const events = list.slice(0, limit).map(toChangeEvent);
  const last = events[events.length - 1];
  return { events, total, counts, histogram: { step, buckets }, nextCursor: list.length > limit && last ? encodeCursor(last.ts, last.id) : null };
}

/** Events in [from, to) for chart markers and change correlation (optionally limited to services). */
export async function eventsInRange(
  ctx: Ctx,
  opts: { from: number; to: number; services?: string[] | null; includeGlobal?: boolean; env?: string | null; kinds?: ChangeEventKind[] | null; limit?: number },
): Promise<ChangeEvent[]> {
  const conds: SQL[] = [sql`${changeEvents.ts} >= ${iso(opts.from)}`, sql`${changeEvents.ts} < ${iso(opts.to)}`];
  if (opts.services) {
    const svc = opts.services.length ? inArray(changeEvents.service, opts.services) : sql`false`;
    conds.push(opts.includeGlobal ? sql`(${svc} or ${changeEvents.service} is null)` : svc);
  }
  if (opts.env) conds.push(sql`(${changeEvents.env} = ${opts.env} or ${changeEvents.env} is null)`);
  if (opts.kinds?.length) conds.push(inArray(changeEvents.kind, opts.kinds));
  const list = await ctx.db
    .select()
    .from(changeEvents)
    .where(and(...conds))
    .orderBy(sql`${changeEvents.ts} desc`)
    .limit(Math.min(opts.limit ?? 500, 2000));
  return list.map(toChangeEvent);
}

export async function getChangeEvent(ctx: Ctx, id: string): Promise<ChangeEvent | null> {
  const [row] = await ctx.db.select().from(changeEvents).where(eq(changeEvents.id, id));
  return row ? toChangeEvent(row) : null;
}

export async function deleteChangeEvent(ctx: Ctx, id: string): Promise<boolean> {
  const res = await ctx.db.delete(changeEvents).where(eq(changeEvents.id, id)).returning({ id: changeEvents.id });
  return res.length > 0;
}

// ------------------------------------------------------------------------------------------ automatic deployment events

/**
 * Records a deployment event for every new service version APM has seen since the last scan (the
 * first version of a service is not a deployment). Idempotent: events are keyed by
 * service/env/version, and versions already announced through the events API are skipped.
 */
export async function scanDeployEvents(ctx: Ctx, now = Date.now()): Promise<number> {
  const settings = await insightSettings(ctx);
  if (!settings.autoDeployEvents) return 0;
  const cursor = await getSetting<number>(ctx.db, DEPLOY_CURSOR_KEY, 0);
  const since = cursor ? cursor - 5 * MINUTE : now - DAY;
  const found = rows<{ service: string; env: string; version: string; first: number; svc_first: number | null }>(
    await ctx.db.execute(sql`
      select v.service, v.env, v.version, (extract(epoch from v.first_seen_at) * 1000)::float8 as first,
        (extract(epoch from s.first_seen_at) * 1000)::float8 as svc_first
      from ${apmVersions} v left join ${apmServices} s on s.service = v.service and s.env = v.env
      where v.first_seen_at > ${iso(since)} and v.version <> ''
      order by v.first_seen_at asc limit 500`),
  );
  let written = 0;
  let maxSeen = cursor;
  for (const r of found) {
    const first = Number(r.first);
    maxSeen = Math.max(maxSeen, first);
    if (r.svc_first !== null && first - Number(r.svc_first) < 2 * MINUTE) continue;
    const env = r.env || null;
    const announced = rows<{ n: number }>(
      await ctx.db.execute(sql`
        select count(*)::int as n from ${changeEvents}
        where ${changeEvents.kind} = 'deployment' and ${changeEvents.service} = ${r.service} and ${changeEvents.version} = ${r.version}
          and ${changeEvents.ts} >= ${iso(first - 6 * HOUR)} and ${changeEvents.ts} <= ${iso(first + HOUR)}`),
    );
    if (Number(announced[0]?.n ?? 0) > 0) continue;
    const prev = rows<{ version: string }>(
      await ctx.db.execute(sql`
        select ${apmVersions.version} as version from ${apmVersions}
        where ${apmVersions.service} = ${r.service} and ${apmVersions.env} = ${r.env} and ${apmVersions.version} <> ${r.version}
          and ${apmVersions.firstSeenAt} < ${iso(first)}
        order by ${apmVersions.firstSeenAt} desc limit 1`),
    )[0]?.version;
    const where = env ? ` in **${env}**` : '';
    const ev = await writeChangeEvent(ctx, {
      ts: first,
      kind: 'deployment',
      title: `Deployed ${r.service} ${r.version}`,
      text: prev
        ? `APM saw **${r.service}** version \`${r.version}\` for the first time${where}, replacing \`${prev}\`.`
        : `APM saw **${r.service}** version \`${r.version}\` for the first time${where}.`,
      service: r.service,
      env,
      version: r.version,
      tags: { service: r.service, ...(env ? { env } : {}), version: r.version, ...(prev ? { previous_version: prev } : {}) },
      source: 'apm',
      author: 'Opsvorn APM',
      alertType: 'info',
      dedupKey: `apm:deploy:${r.service}:${r.env}:${r.version}`,
    });
    if (ev) written++;
  }
  if (maxSeen > cursor) await setSetting(ctx.db, DEPLOY_CURSOR_KEY, maxSeen);
  return written;
}

/** Deletes events older than the events retention. */
export async function applyEventRetention(ctx: Ctx, now = Date.now()): Promise<number> {
  const settings = await insightSettings(ctx);
  const res = await ctx.db
    .delete(changeEvents)
    .where(sql`${changeEvents.ts} < ${iso(now - settings.eventsRetentionDays * DAY)}`)
    .returning({ id: changeEvents.id });
  return res.length;
}
