// Evaluates one detection rule over a time range of logs and returns what it detected.
import { and, sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { logs } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { LogEntry } from '../../shared/logs';
import { getAttribute, type SearchNode } from '../../shared/search';
import {
  groupKeyOf,
  maxSeverity,
  type AnomalyDefinition,
  type ImpossibleTravelDefinition,
  type NewValueDefinition,
  type SequenceDefinition,
  type SiemEntity,
  type SiemRuleDefinition,
  type SiemSeverity,
  type ThreatIntelDefinition,
  type ThresholdDefinition,
} from '../../shared/siem';
import { logFieldExpr, logWhere, type TimeRange } from '../../telemetry/logs/fields';
import {
  anomalyScore,
  formatBytes,
  formatMinutes,
  geoPoint,
  matchSequence,
  passes,
  severityForValue,
  slidingDistinct,
  travelCheck,
  type Detection,
  type GeoPoint,
} from './detect';
import { countryName, isPrivateIp } from './geo';
import type { IntelMatcher } from './intel';
import { entityTypeOfField, extractEntities, fetchLogs, groupSamples, logValue, mergeEntities, ruleSearch } from './logs';
import type { RuleStateStore, StateValue } from './state';

const MIN = 60_000;
const DAY = 86_400_000;
/** Firing groups examined per evaluated range (the noisiest first). */
const MAX_GROUPS = 200;
/** Logs read into memory per evaluated range by the in-memory evaluators. */
const MAX_SCAN = 20_000;
const PAGE = 5000;

export interface EvalRule {
  id: string;
  name: string;
  severity: SiemSeverity;
  definition: SiemRuleDefinition;
}

export interface Evaluation {
  ctx: Ctx;
  rule: EvalRule;
  /** Suppression queries that apply to the rule (matching logs never count). */
  suppressions: SearchNode[];
  store: RuleStateStore;
  intel: (listIds: string[]) => Promise<IntelMatcher>;
  warnings: string[];
}

export async function evaluateRange(ev: Evaluation, range: TimeRange): Promise<Detection[]> {
  const def = ev.rule.definition;
  switch (def.type) {
    case 'threshold':
      return def.measure === 'cardinality' ? evalCardinality(ev, def, range) : evalCount(ev, def, range);
    case 'new_value':
      return evalNewValue(ev, def, range);
    case 'anomaly':
      return evalAnomaly(ev, def, range);
    case 'impossible_travel':
      return evalTravel(ev, def, range);
    case 'sequence':
      return evalSequence(ev, def, range);
    case 'threat_intel':
      return evalIntel(ev, def, range);
  }
}

function warn(ev: Evaluation, message: string) {
  if (!ev.warnings.includes(message) && ev.warnings.length < 20) ev.warnings.push(message);
}

const alias = (i: number) => sql.raw(`g${i}`);

function groupExprs(fields: string[]): SQL[] {
  return fields.map((f) => logFieldExpr(f).text);
}

function rowGroupValues(row: Record<string, unknown>, fields: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  fields.forEach((f, i) => {
    out[f] = String(row[`g${i}`] ?? '');
  });
  return out;
}

function groupEntities(values: Record<string, string>, samples: LogEntry[]): SiemEntity[] {
  const typed: SiemEntity[] = [];
  for (const [field, value] of Object.entries(values)) {
    const type = entityTypeOfField(field);
    if (type && value) typed.push({ type, value });
  }
  const fromSamples = samples.slice(0, 3).flatMap((s) => extractEntities(s));
  return mergeEntities(typed, fromSamples);
}

function titleFor(rule: EvalRule, groupKey: string): string {
  return groupKey ? `${rule.name}: ${groupKey}` : rule.name;
}

const ms = (v: unknown) => (v instanceof Date ? v.getTime() : typeof v === 'string' && !/^\d+(\.\d+)?$/.test(v) ? Date.parse(v) : Number(v));

// ----------------------------------------------------------------------------------- threshold

async function evalCount(ev: Evaluation, def: ThresholdDefinition, range: TimeRange): Promise<Detection[]> {
  const node = ruleSearch(def.query, ev.suppressions);
  const W = def.windowMinutes * MIN;
  const exprs = groupExprs(def.groupBy);
  const where = and(logWhere(node, { from: range.from - W, to: range.to }), ...exprs.map((e) => sql`${e} is not null`));
  const cols = exprs.map((e, i) => sql`${e} as ${alias(i)}`);
  const groupCols = exprs.map((_, i) => alias(i));
  const partition = groupCols.length ? sql`partition by ${sql.join(groupCols, sql`, `)}` : sql``;
  const op = sql.raw(def.operator === '>=' ? '>=' : '>');
  const from = new Date(range.from);
  const res = await ev.ctx.db.execute(sql`
    with m as (
      select ${sql.join([...cols, sql`${logs.ts} as ts`], sql`, `)} from ${logs} where ${where}
    ), w as (
      select *, count(*) over (${partition} order by ts range between ${W}::float8 * interval '1 millisecond' preceding and current row) as c from m
    )
    select ${sql.join(
      [
        ...groupCols,
        sql`(max(c) filter (where ts >= ${from}))::int as peak`,
        sql`(count(*) filter (where ts >= ${from}))::int as fresh`,
        sql`(extract(epoch from min(ts)) * 1000)::float8 as first`,
        sql`(extract(epoch from min(ts) filter (where ts >= ${from} and c ${op} ${def.threshold}::float8)) * 1000)::float8 as crossed`,
        sql`(extract(epoch from max(ts)) * 1000)::float8 as last`,
      ],
      sql`, `,
    )}
    from w
    ${groupCols.length ? sql`group by ${sql.join(groupCols, sql`, `)}` : sql``}
    having max(c) filter (where ts >= ${from}) ${op} ${def.threshold}::float8
    order by peak desc
    limit ${MAX_GROUPS + 1}`);
  const list = rows<Record<string, unknown>>(res);
  if (list.length > MAX_GROUPS) warn(ev, `More than ${MAX_GROUPS} groups passed the threshold at once; only the first ${MAX_GROUPS} were reported`);
  const out: Detection[] = [];
  for (const row of list.slice(0, MAX_GROUPS)) {
    const values = rowGroupValues(row, def.groupBy);
    const peak = Number(row.peak);
    const crossed = ms(row.crossed);
    const samples = await groupSamples(ev.ctx, node, { from: crossed - W, to: range.to }, values, 5);
    const groupKey = groupKeyOf(values, def.groupBy);
    out.push({
      groupValues: values,
      groupKey,
      title: titleFor(ev.rule, groupKey),
      message: `${peak} matching log${peak === 1 ? '' : 's'} within ${formatMinutes(def.windowMinutes)} (threshold ${def.operator} ${def.threshold})`,
      severity: severityForValue(ev.rule.severity, peak, def.cases),
      entities: groupEntities(values, samples),
      matchCount: Math.max(peak, Number(row.fresh)),
      firstSeen: Math.max(ms(row.first), crossed - W),
      lastSeen: ms(row.last),
      samples,
      facts: { value: peak, threshold: def.threshold, windowMinutes: def.windowMinutes, newMatches: Number(row.fresh) },
    });
  }
  return out;
}

async function evalCardinality(ev: Evaluation, def: ThresholdDefinition, range: TimeRange): Promise<Detection[]> {
  const node = ruleSearch(def.query, ev.suppressions);
  const W = def.windowMinutes * MIN;
  const field = def.field ?? '';
  const exprs = groupExprs(def.groupBy);
  const valueExpr = logFieldExpr(field).text;
  const cols = [...exprs.map((e, i) => sql`${e} as ${alias(i)}`), sql`${valueExpr} as v`, sql`(extract(epoch from ${logs.ts}) * 1000)::float8 as t`];
  const res = await ev.ctx.db.execute(sql`
    select ${sql.join(cols, sql`, `)} from ${logs}
    where ${and(logWhere(node, { from: range.from - W, to: range.to }), sql`${valueExpr} is not null`, ...exprs.map((e) => sql`${e} is not null`))}
    order by ${logs.ts}, ${logs.id}
    limit ${MAX_SCAN + 1}`);
  const list = rows<Record<string, unknown>>(res);
  if (list.length > MAX_SCAN) warn(ev, `Only the first ${MAX_SCAN} matching logs of an evaluation window were counted`);
  const groups = new Map<string, { values: Record<string, string>; events: { t: number; v: string }[] }>();
  for (const row of list.slice(0, MAX_SCAN)) {
    const values = rowGroupValues(row, def.groupBy);
    const key = groupKeyOf(values, def.groupBy);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { values, events: [] }));
    g.events.push({ t: Number(row.t), v: String(row.v) });
  }
  const firing: { key: string; values: Record<string, string>; r: NonNullable<ReturnType<typeof slidingDistinct>> }[] = [];
  for (const [key, g] of groups) {
    const r = slidingDistinct(g.events, W, range.from, def.operator, def.threshold);
    if (r) firing.push({ key, values: g.values, r });
  }
  firing.sort((a, b) => b.r.peak - a.r.peak);
  if (firing.length > MAX_GROUPS) warn(ev, `More than ${MAX_GROUPS} groups passed the threshold at once; only the first ${MAX_GROUPS} were reported`);
  const out: Detection[] = [];
  for (const { key, values, r } of firing.slice(0, MAX_GROUPS)) {
    const samples = await groupSamples(ev.ctx, node, { from: r.crossedAt - W, to: range.to }, values, 5);
    out.push({
      groupValues: values,
      groupKey: key,
      title: titleFor(ev.rule, key),
      message: `${r.peak} distinct ${field} value${r.peak === 1 ? '' : 's'} within ${formatMinutes(def.windowMinutes)} (threshold ${def.operator} ${def.threshold})`,
      severity: severityForValue(ev.rule.severity, r.peak, def.cases),
      entities: groupEntities(values, samples),
      matchCount: r.fresh,
      firstSeen: Math.max(r.first, r.crossedAt - W),
      lastSeen: r.last,
      samples,
      facts: { value: r.peak, field, threshold: def.threshold, windowMinutes: def.windowMinutes },
    });
  }
  return out;
}

// ----------------------------------------------------------------------------------- new value

const MAX_VALUE_LENGTH = 500;
const valueKey = (groupKey: string, value: string) => `v:${groupKey}\u001f${value}`;
const groupStateKey = (groupKey: string) => `g:${groupKey}`;

/**
 * Learning is per group: values a group (a user, an account…) shows during its first
 * `learningDays` are learned silently, so a new employee's first sign-in is not "new".
 */
async function evalNewValue(ev: Evaluation, def: NewValueDefinition, range: TimeRange): Promise<Detection[]> {
  const node = ruleSearch(def.query, ev.suppressions);
  const fields = [...def.groupBy, def.field];
  const exprs = groupExprs(fields);
  const notNull = exprs.map((e) => sql`${e} is not null`);
  const cols = exprs.map((e, i) => sql`${e} as ${alias(i)}`);
  const groupCols = exprs.map((_, i) => alias(i));
  const pairsSql = (r: TimeRange, limit: number) => sql`
    select ${sql.join([...cols, sql`(extract(epoch from min(${logs.ts})) * 1000)::float8 as first`, sql`(extract(epoch from max(${logs.ts})) * 1000)::float8 as last`, sql`count(*)::int as n`], sql`, `)}
    from ${logs} where ${and(logWhere(node, r), ...notNull)}
    group by ${sql.join(groupCols, sql`, `)}
    order by first
    limit ${limit}`;
  const toPair = (row: Record<string, unknown>) => {
    const values = rowGroupValues(row, fields);
    const group: Record<string, string> = {};
    for (const f of def.groupBy) group[f] = values[f]!;
    return { group, groupKey: groupKeyOf(group, def.groupBy), value: values[def.field]!, first: Number(row.first), last: Number(row.last), n: Number(row.n) };
  };
  const groupSpans = (pairs: { groupKey: string; first: number; last: number }[]) => {
    const out = new Map<string, { first: number; last: number }>();
    for (const p of pairs) {
      const g = out.get(p.groupKey);
      if (!g) out.set(p.groupKey, { first: p.first, last: p.last });
      else {
        g.first = Math.min(g.first, p.first);
        g.last = Math.max(g.last, p.last);
      }
    }
    return out;
  };

  if (!(await ev.store.getMany(['meta'])).get('meta')) {
    // Learn what history already holds, so the rule does not flag every value it meets first.
    const history = { from: range.from - Math.min(def.forgetDays, 30) * DAY, to: range.from };
    const seen = rows<Record<string, unknown>>(await ev.ctx.db.execute(pairsSql(history, 50_000)))
      .map(toPair)
      .filter((p) => p.value.length <= MAX_VALUE_LENGTH);
    await ev.store.setMany([
      ...seen.map((p) => ({ key: valueKey(p.groupKey, p.value), value: { first: p.first }, at: p.last })),
      ...[...groupSpans(seen)].map(([k, g]) => ({ key: groupStateKey(k), value: { first: g.first }, at: g.last })),
      { key: 'meta', value: { seeded: seen.length }, at: range.to },
    ]);
  }
  await ev.store.pruneBefore('v:', range.to - def.forgetDays * DAY);
  await ev.store.pruneBefore('g:', range.to - def.forgetDays * DAY);

  const list = rows<Record<string, unknown>>(await ev.ctx.db.execute(pairsSql(range, PAGE + 1)));
  if (list.length > PAGE) warn(ev, `More than ${PAGE} distinct values in one evaluation window; the rest were skipped`);
  const pairs = list
    .slice(0, PAGE)
    .map(toPair)
    .filter((p) => p.value.length <= MAX_VALUE_LENGTH);
  const spans = groupSpans(pairs);
  const [known, groups] = await Promise.all([ev.store.getMany(pairs.map((p) => valueKey(p.groupKey, p.value))), ev.store.getMany([...spans.keys()].map(groupStateKey))]);
  const groupFirst = new Map<string, number>();
  for (const [k, span] of spans) {
    const stored = groups.get(groupStateKey(k))?.first;
    groupFirst.set(k, stored === undefined ? span.first : Math.min(Number(stored), span.first));
  }
  const learning = def.learningDays * DAY;
  const out: Detection[] = [];
  for (const p of pairs) {
    if (known.has(valueKey(p.groupKey, p.value)) || p.first < groupFirst.get(p.groupKey)! + learning) continue;
    if (out.length >= 50) {
      warn(ev, 'More than 50 new values in one evaluation window; the rest were learned without a signal');
      break;
    }
    const groupValues = { ...p.group, [def.field]: p.value };
    const samples = await groupSamples(ev.ctx, node, { from: p.first, to: range.to }, groupValues, 3);
    const label = groupKeyOf(p.group, def.groupBy);
    out.push({
      groupValues,
      groupKey: groupKeyOf(groupValues, fields),
      title: `${ev.rule.name}: ${p.value}${label ? ` (${label})` : ''}`,
      message: `First time ${def.field} is "${p.value}"${label ? ` for ${label}` : ''}, seen ${p.n} time${p.n === 1 ? '' : 's'}`,
      severity: ev.rule.severity,
      entities: groupEntities(groupValues, samples),
      matchCount: p.n,
      firstSeen: p.first,
      lastSeen: p.last,
      samples,
      facts: { field: def.field, value: p.value, learningDays: def.learningDays },
    });
  }
  await ev.store.setMany([
    ...pairs.map((p) => {
      const prev = known.get(valueKey(p.groupKey, p.value));
      return { key: valueKey(p.groupKey, p.value), value: { first: Number(prev?.first ?? p.first) }, at: p.last };
    }),
    ...[...spans].map(([k, span]) => ({ key: groupStateKey(k), value: { first: groupFirst.get(k)! }, at: span.last })),
  ]);
  return out;
}

// ----------------------------------------------------------------------------------- anomaly

async function evalAnomaly(ev: Evaluation, def: AnomalyDefinition, range: TimeRange): Promise<Detection[]> {
  const B = def.bucketMinutes * MIN;
  const targets: number[] = [];
  for (let b = Math.floor(range.from / B) * B - B; b + B <= range.to; b += B) if (b + B > range.from) targets.push(b);
  if (!targets.length) return [];
  const node = ruleSearch(def.query, ev.suppressions);
  const H = def.baselineHours * 3_600_000;
  const span = { from: targets[0]! - H, to: targets[targets.length - 1]! + B };
  const exprs = groupExprs(def.groupBy);
  const bucket = sql`date_bin(${B}::float8 * interval '1 millisecond', ${logs.ts}, timestamptz 'epoch')`;
  const measure = def.measure === 'sum' ? sql`coalesce(sum(${logFieldExpr(def.field ?? '').number}), 0)::float8` : sql`count(*)::float8`;
  const groupCols = exprs.map((_, i) => alias(i));
  const res = await ev.ctx.db.execute(sql`
    select ${sql.join([...exprs.map((e, i) => sql`${e} as ${alias(i)}`), sql`(extract(epoch from ${bucket}) * 1000)::float8 as b`, sql`${measure} as v`], sql`, `)}
    from ${logs} where ${and(logWhere(node, span), ...exprs.map((e) => sql`${e} is not null`))}
    group by ${sql.join([...groupCols, sql.raw(String(groupCols.length + 1))], sql`, `)}
    limit 200001`);
  const list = rows<Record<string, unknown>>(res);
  if (list.length > 200_000) warn(ev, 'Too many groups and buckets; the baseline is incomplete');
  const groups = new Map<string, { values: Record<string, string>; buckets: Map<number, number> }>();
  let earliest = Number.POSITIVE_INFINITY;
  for (const row of list) {
    const values = rowGroupValues(row, def.groupBy);
    const key = groupKeyOf(values, def.groupBy);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { values, buckets: new Map() }));
    const b = Number(row.b);
    g.buckets.set(b, Number(row.v));
    if (b < earliest) earliest = b;
  }
  const out: Detection[] = [];
  const n = Math.max(1, Math.round(H / B));
  for (const target of targets) {
    // A baseline needs history: at least a quarter of the baseline period before the bucket.
    if (earliest > target - H / 4) {
      if (groups.size) warn(ev, `Not enough history for a baseline yet (needs ${formatMinutes(def.baselineHours * 15)} of logs)`);
      continue;
    }
    const firing: { key: string; values: Record<string, string>; value: number; score: ReturnType<typeof anomalyScore> }[] = [];
    for (const [key, g] of groups) {
      const value = g.buckets.get(target);
      if (value === undefined || value < def.minValue) continue;
      const baseline: number[] = [];
      for (let i = n; i >= 1; i--) baseline.push(g.buckets.get(target - i * B) ?? 0);
      const score = anomalyScore(baseline, value, def.sensitivity, def.minValue);
      if (score.anomalous) firing.push({ key, values: g.values, value, score });
    }
    firing.sort((a, b) => b.score.z - a.score.z);
    for (const f of firing.slice(0, 50)) {
      const samples = await groupSamples(ev.ctx, node, { from: target, to: target + B }, f.values, 5);
      const fmt = (v: number) => (def.measure === 'sum' && /bytes|size/i.test(def.field ?? '') ? formatBytes(v) : String(Math.round(v * 10) / 10));
      const what = def.measure === 'sum' ? `sum of ${def.field}` : 'matching logs';
      out.push({
        groupValues: f.values,
        groupKey: f.key,
        title: titleFor(ev.rule, f.key),
        message: `${fmt(f.value)} ${what} in ${formatMinutes(def.bucketMinutes)}, usually ${fmt(f.score.mean)} ± ${fmt(f.score.stdDev)} (${f.score.z.toFixed(1)}σ above normal)`,
        severity: ev.rule.severity,
        entities: groupEntities(f.values, samples),
        matchCount: def.measure === 'count' ? f.value : samples.length,
        firstSeen: target,
        lastSeen: target + B,
        samples,
        facts: {
          value: Math.round(f.value * 100) / 100,
          baselineMean: Math.round(f.score.mean * 100) / 100,
          baselineStdDev: Math.round(f.score.stdDev * 100) / 100,
          zScore: Math.round(f.score.z * 10) / 10,
          bucketMinutes: def.bucketMinutes,
        },
      });
    }
  }
  return out;
}

// ----------------------------------------------------------------------------------- impossible travel

interface LastLogin extends GeoPoint {
  t: number;
  ip: string;
  logId: string;
}

function placeName(p: GeoPoint): string {
  return p.country ? countryName(p.country) : `${p.lat.toFixed(1)}, ${p.lon.toFixed(1)}`;
}

function loginOf(def: ImpossibleTravelDefinition, log: LogEntry): (LastLogin & { user: string }) | null {
  const user = logValue(log, def.userField)?.toLowerCase();
  const ip = logValue(log, def.ipField);
  if (!user || !ip || isPrivateIp(ip)) return null;
  const point = geoPoint(
    def.countryField ? logValue(log, def.countryField) : null,
    def.latitudeField ? logValue(log, def.latitudeField) : null,
    def.longitudeField ? logValue(log, def.longitudeField) : null,
  );
  if (!point) return null;
  return { ...point, user, ip, t: Date.parse(log.timestamp), logId: log.id };
}

async function scanLogs(ev: Evaluation, node: SearchNode, range: TimeRange, extra: SQL[] = []): Promise<LogEntry[]> {
  const out: LogEntry[] = [];
  let after: { ts: number; id: string } | null = null;
  while (out.length < MAX_SCAN) {
    const page = await fetchLogs(ev.ctx, node, range, { limit: PAGE, order: 'asc', extra, after });
    out.push(...page);
    if (page.length < PAGE) return out;
    const last = page[page.length - 1]!;
    after = { ts: Date.parse(last.timestamp), id: last.id };
  }
  warn(ev, `Only the first ${MAX_SCAN} matching logs of an evaluation window were examined`);
  return out;
}

async function evalTravel(ev: Evaluation, def: ImpossibleTravelDefinition, range: TimeRange): Promise<Detection[]> {
  const node = ruleSearch(def.query, ev.suppressions);
  const meta = (await ev.store.getMany(['meta'])).get('meta');
  if (!meta) {
    // Seed each user's last login (and the countries they used) from the week before.
    const history = (await fetchLogs(ev.ctx, node, { from: range.from - 7 * DAY, to: range.from }, { limit: MAX_SCAN, order: 'desc' })).reverse();
    const last = new Map<string, LastLogin>();
    const countries = new Map<string, Set<string>>();
    for (const log of history) {
      const l = loginOf(def, log);
      if (!l) continue;
      last.set(l.user, l);
      if (l.country) countries.set(l.user, (countries.get(l.user) ?? new Set()).add(l.country));
    }
    await ev.store.setMany([
      ...[...last].map(([user, l]) => ({ key: `u:${user}`, value: { ...l } as StateValue, at: l.t })),
      ...[...countries].map(([user, set]) => ({ key: `c:${user}`, value: { countries: [...set].slice(-50) }, at: last.get(user)?.t ?? range.from })),
      { key: 'meta', value: { seeded: last.size }, at: range.to },
    ]);
  }
  await ev.store.pruneBefore('u:', range.to - 90 * DAY);
  await ev.store.pruneBefore('c:', range.to - 90 * DAY);

  const logins = (await scanLogs(ev, node, range)).map((log) => ({ log, l: loginOf(def, log) })).filter((x) => x.l !== null) as { log: LogEntry; l: LastLogin & { user: string } }[];
  if (!logins.length) return [];
  const users = [...new Set(logins.map((x) => x.l.user))];
  const state = await ev.store.getMany(users.flatMap((u) => [`u:${u}`, `c:${u}`]));
  const last = new Map<string, LastLogin>();
  const countries = new Map<string, Set<string>>();
  for (const u of users) {
    const s = state.get(`u:${u}`);
    if (s) last.set(u, s as unknown as LastLogin);
    countries.set(u, new Set((state.get(`c:${u}`)?.countries as string[] | undefined) ?? []));
  }
  const out: Detection[] = [];
  for (const { log, l } of logins) {
    const prev = last.get(l.user);
    const known = countries.get(l.user)!;
    if (prev && prev.ip !== l.ip) {
      const check = travelCheck(prev, l, def.maxSpeedKmh, def.minDistanceKm);
      const familiar = def.baselineLocations && l.country !== null && known.has(l.country);
      if (check.impossible && !familiar && out.length < 100) {
        const values = { [def.userField]: l.user };
        const ipType: SiemEntity[] = [
          { type: 'user', value: l.user },
          { type: 'ip', value: l.ip },
          { type: 'ip', value: prev.ip },
        ];
        out.push({
          groupValues: values,
          groupKey: l.user,
          title: titleFor(ev.rule, l.user),
          message: `Signed in from ${placeName(prev)} (${prev.ip}) then ${placeName(l)} (${l.ip}) ${formatMinutes(check.minutes)} later: ${Math.round(check.distanceKm)} km at ${Math.round(Math.min(check.speedKmh, 99_999))} km/h`,
          severity: ev.rule.severity,
          entities: mergeEntities(ipType, extractEntities(log)),
          matchCount: 2,
          firstSeen: prev.t,
          lastSeen: l.t,
          samples: [log],
          facts: {
            fromIp: prev.ip,
            fromLocation: placeName(prev),
            toIp: l.ip,
            toLocation: placeName(l),
            distanceKm: Math.round(check.distanceKm),
            speedKmh: Math.round(Math.min(check.speedKmh, 99_999)),
            minutes: Math.round(check.minutes * 10) / 10,
          },
        });
      }
    }
    last.set(l.user, l);
    if (l.country) known.add(l.country);
  }
  await ev.store.setMany([
    ...[...last].filter(([u]) => users.includes(u)).map(([u, l]) => ({ key: `u:${u}`, value: { lat: l.lat, lon: l.lon, country: l.country, t: l.t, ip: l.ip, logId: l.logId } as StateValue, at: l.t })),
    ...users.map((u) => ({ key: `c:${u}`, value: { countries: [...countries.get(u)!].slice(-50) }, at: last.get(u)?.t ?? range.to })),
  ]);
  return out;
}

// ----------------------------------------------------------------------------------- sequence

const norm = (v: string | null) => (v ? v.trim().toLowerCase() : '');

async function evalSequence(ev: Evaluation, def: SequenceDefinition, range: TimeRange): Promise<Detection[]> {
  const T = def.withinMinutes * MIN;
  const steps = def.steps;
  const last = steps.length - 1;
  const nodes = steps.map((s) => ruleSearch(s.query, ev.suppressions));
  const finals = await scanLogs(ev, nodes[last]!, range);
  if (!finals.length) return [];
  const entities = [...new Set(finals.map((f) => norm(logValue(f, steps[last]!.entityField))).filter(Boolean))];
  if (!entities.length) return [];

  // Events of every step for those entities, in time order (the final step also before the range).
  const times: Map<string, number[]>[] = [];
  const logsByStep: Map<string, LogEntry[]>[] = [];
  for (let i = 0; i <= last; i++) {
    const expr = logFieldExpr(steps[i]!.entityField).text;
    const byEntity = new Map<string, number[]>();
    const samples = new Map<string, LogEntry[]>();
    for (let c = 0; c < entities.length; c += 500) {
      const chunk = entities.slice(c, c + 500);
      const filter = sql`lower(${expr}) in (${sql.join(
        chunk.map((e) => sql`${e}`),
        sql`, `,
      )})`;
      const found = i === last ? [...(await scanLogs(ev, nodes[i]!, { from: range.from - T, to: range.from }, [filter])), ...finals] : await scanLogs(ev, nodes[i]!, { from: range.from - T, to: range.to }, [filter]);
      for (const log of found) {
        const e = norm(logValue(log, steps[i]!.entityField));
        if (!e) continue;
        const list = byEntity.get(e) ?? [];
        list.push(Date.parse(log.timestamp));
        byEntity.set(e, list);
        const s = samples.get(e) ?? [];
        s.push(log);
        samples.set(e, s);
      }
    }
    for (const list of byEntity.values()) list.sort((a, b) => a - b);
    times.push(byEntity);
    logsByStep.push(samples);
  }

  const out: Detection[] = [];
  const done = new Set<string>();
  for (const f of finals) {
    const e = norm(logValue(f, steps[last]!.entityField));
    if (!e || done.has(e)) continue;
    const at = Date.parse(f.timestamp);
    const match = matchSequence(
      times.map((m) => m.get(e) ?? []),
      at,
      steps.map((s) => s.minCount),
      T,
    );
    if (!match) continue;
    done.add(e);
    const samples: LogEntry[] = [];
    for (let i = last; i >= 0; i--) {
      const inWindow = (logsByStep[i]!.get(e) ?? []).filter((l) => {
        const t = Date.parse(l.timestamp);
        return t >= match.start && t <= at;
      });
      samples.push(...inWindow.slice(-3).reverse());
    }
    const field = steps[last]!.entityField;
    const value = logValue(f, field) ?? e;
    const values = { [field]: value };
    out.push({
      groupValues: values,
      groupKey: value,
      title: titleFor(ev.rule, value),
      message: `${steps.map((s, i) => `${match.counts[i]} × ${s.name}`).join(' → ')} within ${formatMinutes((at - match.start) / MIN)}`,
      severity: ev.rule.severity,
      entities: groupEntities(values, samples),
      matchCount: match.counts.reduce((a, b) => a + b, 0),
      firstSeen: match.start,
      lastSeen: at,
      samples,
      facts: Object.fromEntries([...steps.map((s, i) => [s.name, match.counts[i]!] as const), ['minutes', Math.round(((at - match.start) / MIN) * 10) / 10] as const]),
    });
    if (out.length >= 100) break;
  }
  return out;
}

// ----------------------------------------------------------------------------------- threat intel

function rawValues(log: LogEntry, field: string): string[] {
  if (!field.startsWith('@')) {
    const v = logValue(log, field);
    return v ? [v] : [];
  }
  const raw = getAttribute(log.attributes, field.slice(1));
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((v): v is string | number => typeof v === 'string' || typeof v === 'number').map(String);
}

async function evalIntel(ev: Evaluation, def: ThreatIntelDefinition, range: TimeRange): Promise<Detection[]> {
  const matcher = await ev.intel(def.listIds);
  if (matcher.size === 0) return [];
  const node = ruleSearch(def.query, ev.suppressions);
  const present = sql`(${sql.join(
    def.fields.map((f) => sql`${logFieldExpr(f).text} is not null`),
    sql` or `,
  )})`;
  const scanned = await scanLogs(ev, node, range, [present]);
  const hits = new Map<string, { indicator: string; kind: string; threat: string; lists: Set<string>; severity: SiemSeverity; field: string; value: string; logs: LogEntry[]; count: number; first: number; last: number }>();
  for (const log of scanned) {
    for (const field of def.fields) {
      for (const value of rawValues(log, field)) {
        const refs = matcher.match(value);
        if (!refs.length) continue;
        const ref = refs[0]!;
        const t = Date.parse(log.timestamp);
        let h = hits.get(ref.value);
        if (!h) {
          h = { indicator: ref.value, kind: ref.kind, threat: ref.threat, lists: new Set(), severity: ev.rule.severity, field, value, logs: [], count: 0, first: t, last: t };
          hits.set(ref.value, h);
        }
        for (const r of refs) {
          h.lists.add(r.listName);
          h.severity = maxSeverity(h.severity, r.severity);
          if (!h.threat && r.threat) h.threat = r.threat;
        }
        h.count++;
        h.last = Math.max(h.last, t);
        h.first = Math.min(h.first, t);
        h.logs.push(log);
      }
    }
  }
  return [...hits.values()].slice(0, 100).map((h) => {
    const samples = h.logs.slice(-5).reverse();
    const lists = [...h.lists].join(', ');
    const entityType = h.kind === 'domain' ? 'resource' : 'ip';
    return {
      groupValues: { indicator: h.indicator },
      groupKey: h.indicator,
      title: `${ev.rule.name}: ${h.value}${h.threat ? ` (${h.threat})` : ''}`,
      message: `${h.count} log${h.count === 1 ? '' : 's'} with ${h.field} = ${h.value}, listed as ${h.kind === 'cidr' ? `part of ${h.indicator}` : h.indicator} in ${lists}`,
      severity: h.severity,
      entities: mergeEntities([{ type: entityType, value: h.value }], samples.slice(0, 3).flatMap((s) => extractEntities(s))),
      matchCount: h.count,
      firstSeen: h.first,
      lastSeen: h.last,
      samples,
      facts: { indicator: h.indicator, kind: h.kind, threat: h.threat || '—', lists, field: h.field, value: h.value },
    } satisfies Detection;
  });
}
