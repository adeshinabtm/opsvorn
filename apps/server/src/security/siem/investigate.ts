// The security overview, MITRE ATT&CK coverage, content packs and the entity investigator.
import { and, desc, eq, gte, isNotNull, lte, not, notInArray, sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { logs, siemRules, siemSignalEntities, siemSignals } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, notFound } from '../../lib/util';
import { formatSearchTerm, tryParseSearch } from '../../shared/search';
import {
  ENTITY_FIELDS,
  ENTITY_TYPES,
  MITRE_TACTICS,
  MITRE_TECHNIQUES,
  SIEM_PACKS,
  SIEM_SEVERITIES,
  SIGNAL_STATUSES,
  type MitreCoverage,
  type SiemContentPack,
  type SiemEntityDetail,
  type SiemEntitySummary,
  type SiemEntityType,
  type SiemOverview,
  type SiemSeverity,
  type SignalStatus,
} from '../../shared/siem';
import { logWhere, pickStep, type TimeRange } from '../../telemetry/logs/fields';
import { forwarderStatus } from './forwarder';
import { lookupIntel } from './intel';
import { countLogs, fetchLogs, logCountSeries } from './logs';
import { ensureBuiltinRules } from './rules';
import { listSignals } from './signals';

const DAY = 86_400_000;

const sevRank = sql`max(case ${siemSignals.severity} when 'critical' then 4 when 'high' then 3 when 'medium' then 2 when 'low' then 1 else 0 end)`;
const rankToSeverity = (n: number): SiemSeverity => SIEM_SEVERITIES[Math.max(0, Math.min(4, Number(n) || 0))]!;
const inRange = (r: TimeRange) => and(gte(siemSignals.lastSeen, new Date(r.from)), lte(siemSignals.firstSeen, new Date(r.to)));

function zeroSeverities(): Record<SiemSeverity, number> {
  return { info: 0, low: 0, medium: 0, high: 0, critical: 0 };
}

export async function topEntities(
  ctx: Ctx,
  range: TimeRange,
  opts: { type?: SiemEntityType; exclude?: SiemEntityType[]; q?: string; limit?: number } = {},
): Promise<SiemEntitySummary[]> {
  const cond = [inRange(range)];
  if (opts.type) cond.push(eq(siemSignalEntities.type, opts.type));
  if (opts.exclude?.length) cond.push(notInArray(siemSignalEntities.type, opts.exclude));
  if (opts.q?.trim()) cond.push(sql`${siemSignalEntities.value} ilike ${`%${opts.q.trim().replace(/[\\%_]/g, '\\$&')}%`}`);
  const list = await ctx.db
    .select({
      type: siemSignalEntities.type,
      value: siemSignalEntities.value,
      signals: sql<number>`count(*)::int`,
      open: sql<number>`count(*) filter (where ${siemSignals.status} <> 'archived')::int`,
      rank: sql<number>`${sevRank}::int`,
      lastSeen: sql<Date | string>`max(${siemSignals.lastSeen})`,
    })
    .from(siemSignalEntities)
    .innerJoin(siemSignals, eq(siemSignals.id, siemSignalEntities.signalId))
    .where(and(...cond))
    .groupBy(siemSignalEntities.type, siemSignalEntities.value)
    .orderBy(desc(sql`${sevRank}`), desc(sql`count(*)`), desc(sql`max(${siemSignals.lastSeen})`))
    .limit(Math.min(Math.max(opts.limit ?? 50, 1), 500));
  return list.map((r) => ({
    type: r.type as SiemEntityType,
    value: r.value,
    signals: Number(r.signals),
    open: Number(r.open),
    maxSeverity: rankToSeverity(r.rank),
    lastSeen: new Date(r.lastSeen).toISOString(),
  }));
}

export async function siemOverview(ctx: Ctx, range: TimeRange): Promise<SiemOverview> {
  await ensureBuiltinRules(ctx);
  const [bySev, byStatus, ruleCounts, top, entities, forwarder] = await Promise.all([
    ctx.db
      .select({ severity: siemSignals.severity, n: sql<number>`count(*)::int` })
      .from(siemSignals)
      .where(inRange(range))
      .groupBy(siemSignals.severity),
    ctx.db
      .select({ status: siemSignals.status, n: sql<number>`count(*)::int` })
      .from(siemSignals)
      .where(inRange(range))
      .groupBy(siemSignals.status),
    ctx.db
      .select({
        total: sql<number>`count(*)::int`,
        enabled: sql<number>`count(*) filter (where ${siemRules.enabled})::int`,
        failing: sql<number>`count(*) filter (where ${siemRules.enabled} and ${siemRules.lastError} is not null and ${siemRules.lastError} not like 'Warning:%')::int`,
        // Raw names: drizzle drops table qualifiers from single-table selections, which would turn the
        // correlation into siem_signals.rule_id = siem_signals.id.
        firing: sql<number>`count(*) filter (where exists (select 1 from siem_signals s where s.rule_id = siem_rules.id and s.status <> 'archived' and s.last_seen >= ${new Date(range.from)}))::int`,
      })
      .from(siemRules),
    ctx.db
      .select({ id: siemSignals.ruleId, name: sql<string>`max(${siemSignals.ruleName})`, n: sql<number>`count(*)::int`, rank: sql<number>`${sevRank}::int` })
      .from(siemSignals)
      .where(inRange(range))
      .groupBy(siemSignals.ruleId)
      .orderBy(desc(sql`count(*)`))
      .limit(8),
    // Services (okta, sshd) are where the logs come from rather than who did something.
    topEntities(ctx, range, { limit: 10, exclude: ['service'] }),
    forwarderStatus(ctx),
  ]);
  const severityCounts = zeroSeverities();
  for (const r of bySev) if (r.severity in severityCounts) severityCounts[r.severity as SiemSeverity] = Number(r.n);
  const statusCounts = Object.fromEntries(SIGNAL_STATUSES.map((s) => [s, 0])) as Record<SignalStatus, number>;
  for (const r of byStatus) if (r.status in statusCounts) statusCounts[r.status as SignalStatus] = Number(r.n);
  const rc = ruleCounts[0];
  return {
    from: range.from,
    to: range.to,
    severityCounts,
    statusCounts,
    rules: { total: Number(rc?.total ?? 0), enabled: Number(rc?.enabled ?? 0), firing: Number(rc?.firing ?? 0), failing: Number(rc?.failing ?? 0) },
    topRules: top.map((r) => ({ id: r.id, name: r.name, count: Number(r.n), severity: rankToSeverity(r.rank) })),
    topEntities: entities,
    forwarder,
  };
}

// ------------------------------------------------------------------------------------- MITRE

export async function mitreCoverage(ctx: Ctx, range: TimeRange): Promise<MitreCoverage> {
  await ensureBuiltinRules(ctx);
  const [rules, signals] = await Promise.all([
    ctx.db
      .select({ name: siemRules.name, enabled: siemRules.enabled, tactic: siemRules.tactic, technique: siemRules.technique })
      .from(siemRules)
      .where(isNotNull(siemRules.technique)),
    ctx.db
      .select({ tactic: siemSignals.tactic, technique: siemSignals.technique, n: sql<number>`count(*)::int` })
      .from(siemSignals)
      .where(and(inRange(range), isNotNull(siemSignals.technique)))
      .groupBy(siemSignals.tactic, siemSignals.technique),
  ]);
  const covered = new Set<string>();
  const tactics = MITRE_TACTICS.map((tactic) => {
    const techniques = MITRE_TECHNIQUES.filter((t) => t.tactics.includes(tactic.id)).map((t) => {
      const mine = rules.filter((r) => r.technique === t.id && (r.tactic === tactic.id || !r.tactic));
      const enabledRules = mine.filter((r) => r.enabled).length;
      if (enabledRules) covered.add(t.id);
      return {
        id: t.id,
        name: t.name,
        rules: mine.length,
        enabledRules,
        signals: signals.filter((s) => s.technique === t.id && (s.tactic === tactic.id || !s.tactic)).reduce((n, s) => n + Number(s.n), 0),
        ruleNames: mine.map((r) => r.name).sort(),
      };
    });
    return {
      id: tactic.id,
      name: tactic.name,
      techniques,
      rules: techniques.reduce((n, t) => n + t.rules, 0),
      signals: techniques.reduce((n, t) => n + t.signals, 0),
    };
  });
  return { from: range.from, to: range.to, tactics, coveredTechniques: covered.size, totalTechniques: MITRE_TECHNIQUES.length };
}

// ------------------------------------------------------------------------------------- packs

export async function listPacks(ctx: Ctx): Promise<SiemContentPack[]> {
  await ensureBuiltinRules(ctx);
  const counts = await ctx.db
    .select({ pack: siemRules.pack, total: sql<number>`count(*)::int`, enabled: sql<number>`count(*) filter (where ${siemRules.enabled})::int` })
    .from(siemRules)
    .where(isNotNull(siemRules.pack))
    .groupBy(siemRules.pack);
  const now = Date.now();
  const out: SiemContentPack[] = [];
  for (const p of SIEM_PACKS) {
    const c = counts.find((r) => r.pack === p.id);
    const parsed = tryParseSearch(p.sourceQuery);
    const logs24h = parsed.node ? await countLogs(ctx, parsed.node, { from: now - DAY, to: now }).catch(() => 0) : 0;
    out.push({ ...p, rules: Number(c?.total ?? 0), enabledRules: Number(c?.enabled ?? 0), logs24h });
  }
  return out;
}

/** Enables or disables every rule of a content pack. */
export async function setPackEnabled(ctx: Ctx, packId: string, enabled: boolean): Promise<number> {
  if (!SIEM_PACKS.some((p) => p.id === packId)) throw notFound('Content pack');
  await ensureBuiltinRules(ctx);
  const res = await ctx.db
    .update(siemRules)
    .set(enabled ? { enabled, cursorAt: null, activeSince: new Date(), updatedAt: new Date() } : { enabled, updatedAt: new Date() })
    .where(and(eq(siemRules.pack, packId), not(eq(siemRules.enabled, enabled))))
    .returning({ id: siemRules.id });
  return res.length;
}

// ------------------------------------------------------------------------------------- investigator

/** Search for an entity's logs: any field that can hold it. */
export function entityLogsQuery(type: SiemEntityType, value: string): string {
  return ENTITY_FIELDS[type].map((f) => formatSearchTerm(f, value)).join(' OR ');
}

export async function entityDetail(ctx: Ctx, type: string, value: string, range: TimeRange): Promise<SiemEntityDetail> {
  if (!(ENTITY_TYPES as readonly string[]).includes(type)) throw badRequest(`Unknown entity type "${type}"`);
  const t = type as SiemEntityType;
  if (!value.trim()) throw badRequest('Entity value is required');
  const logsQuery = entityLogsQuery(t, value);
  const parsed = tryParseSearch(logsQuery);
  if (!parsed.node) throw badRequest(parsed.error?.message ?? 'Invalid entity value');
  const node = parsed.node;
  const step = pickStep(range, undefined, 48);
  const [list, logCount, bounds, series, recentLogs, related, intel, sigBuckets] = await Promise.all([
    listSignals(ctx, { from: range.from, to: range.to, entity: `${t}:${value}` }, { limit: 100 }),
    countLogs(ctx, node, range),
    ctx.db
      .select({ first: sql<Date | string | null>`min(${logs.ts})`, last: sql<Date | string | null>`max(${logs.ts})` })
      .from(logs)
      .where(logWhere(node, range)),
    logCountSeries(ctx, node, range, step),
    fetchLogs(ctx, node, range, { limit: 25, order: 'desc' }),
    ctx.db.execute(sql`
      select e2.type, e2.value, count(distinct e2.signal_id)::int as n
      from ${siemSignalEntities} e1
      join ${siemSignalEntities} e2 on e2.signal_id = e1.signal_id and not (e2.type = e1.type and e2.value = e1.value)
      join ${siemSignals} s on s.id = e1.signal_id
      where e1.type = ${t} and e1.value = ${value} and s.last_seen >= ${new Date(range.from)} and s.first_seen <= ${new Date(range.to)}
      group by 1, 2 order by 3 desc, 2 limit 20`),
    t === 'ip' || t === 'host' || t === 'resource' ? lookupIntel(ctx, [value]).catch(() => []) : Promise.resolve([]),
    ctx.db.execute(sql`
      select (extract(epoch from date_bin(${step}::float8 * interval '1 millisecond', s.last_seen, timestamptz 'epoch')) * 1000)::float8 as t, count(*)::int as n
      from ${siemSignals} s
      where s.last_seen >= ${new Date(range.from)} and s.last_seen < ${new Date(range.to)}
        and exists (select 1 from ${siemSignalEntities} e where e.signal_id = s.id and e.type = ${t} and e.value = ${value})
      group by 1`),
  ]);
  const severityCounts = zeroSeverities();
  for (const s of list.signals) severityCounts[s.severity]++;
  const sigs = new Map(rows<{ t: number; n: number }>(sigBuckets).map((r) => [Number(r.t), Number(r.n)]));
  const histogram: SiemEntityDetail['histogram'] = [];
  for (let b = Math.floor(range.from / step) * step; b < range.to; b += step) histogram.push({ t: b, count: series.get(b) ?? 0, signals: sigs.get(b) ?? 0 });
  const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);
  return {
    type: t,
    value,
    firstSeen: iso(bounds[0]?.first),
    lastSeen: iso(bounds[0]?.last),
    logCount,
    logsQuery,
    signals: list.signals,
    severityCounts,
    histogram,
    step,
    recentLogs,
    related: rows<{ type: SiemEntityType; value: string; n: number }>(related).map((r) => ({ type: r.type, value: r.value, signals: Number(r.n) })),
    intel,
  };
}
