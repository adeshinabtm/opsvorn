import { and, count, desc, eq, gte, inArray, isNotNull, sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { appsecAttackEvents, appsecFindings, appsecPackages, appsecSboms, appsecSignals, appsecVulns } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { activeDenylistCount } from './denylist';
import { apiInventory } from './inventory';
import { appsecSettings, getOsvState } from './settings';
import { serviceTeams } from './signals';
import { APPSEC_SEVERITIES, FINDING_KINDS, type AppsecOverview, type AppsecSeverity, type AttackRule, type FindingKind, type SeverityCounts } from './types';

// The Application Security landing page: posture, trend, per-service risk and live attack activity.

const OPEN = ['open', 'in_progress'];
const DAY = 86_400_000;
const SEV_RANK = sql`case ${appsecFindings.severity} when 'critical' then 4 when 'high' then 3 when 'medium' then 2 else 1 end`;

const zeroSeverity = (): SeverityCounts => Object.fromEntries(APPSEC_SEVERITIES.map((s) => [s, 0])) as SeverityCounts;
const asSeverity = (s: string): AppsecSeverity => ((APPSEC_SEVERITIES as readonly string[]).includes(s) ? (s as AppsecSeverity) : 'low');

export async function appsecOverview(ctx: Ctx, now = new Date()): Promise<AppsecOverview> {
  const nowMs = now.getTime();
  const week = new Date(nowMs - 7 * DAY);
  const day = new Date(nowMs - DAY);
  const firstDay = Math.floor(nowMs / DAY) - 29;
  const trendStart = new Date(firstDay * DAY);

  const [openRows, newRows, fixedRows, mttr, openedDaily, fixedDaily, openAtStart, top, pkgRows, sbomRows, signalRows, eventRows, byRule, blocked, inventory, osvState, vulnCount, settings] =
    await Promise.all([
      ctx.db
        .select({ service: appsecFindings.service, kind: appsecFindings.kind, severity: appsecFindings.severity, reachable: appsecFindings.reachable, n: count() })
        .from(appsecFindings)
        .where(inArray(appsecFindings.status, OPEN))
        .groupBy(appsecFindings.service, appsecFindings.kind, appsecFindings.severity, appsecFindings.reachable),
      ctx.db.select({ n: count() }).from(appsecFindings).where(gte(appsecFindings.firstSeen, week)),
      ctx.db.select({ n: count() }).from(appsecFindings).where(and(eq(appsecFindings.status, 'fixed'), gte(appsecFindings.fixedAt, week))),
      ctx.db
        .select({ days: sql<number | null>`avg(extract(epoch from (${appsecFindings.fixedAt} - ${appsecFindings.firstSeen})) / 86400)` })
        .from(appsecFindings)
        .where(and(eq(appsecFindings.status, 'fixed'), gte(appsecFindings.fixedAt, new Date(nowMs - 90 * DAY)))),
      ctx.db
        .select({ d: sql<number>`floor(extract(epoch from ${appsecFindings.firstSeen}) / 86400)::int`, n: count() })
        .from(appsecFindings)
        .where(and(gte(appsecFindings.firstSeen, trendStart), sql`${appsecFindings.status} <> 'false_positive'`))
        .groupBy(sql`1`),
      ctx.db
        .select({ d: sql<number>`floor(extract(epoch from ${appsecFindings.fixedAt}) / 86400)::int`, n: count() })
        .from(appsecFindings)
        .where(and(isNotNull(appsecFindings.fixedAt), gte(appsecFindings.fixedAt, trendStart), eq(appsecFindings.status, 'fixed')))
        .groupBy(sql`1`),
      ctx.db
        .select({ n: count() })
        .from(appsecFindings)
        .where(
          and(
            sql`${appsecFindings.firstSeen} < ${trendStart}`,
            sql`${appsecFindings.status} <> 'false_positive'`,
            sql`(${appsecFindings.status} <> 'fixed' or ${appsecFindings.fixedAt} is null or ${appsecFindings.fixedAt} >= ${trendStart})`,
          ),
        ),
      ctx.db
        .select({
          ruleId: appsecFindings.ruleId,
          title: sql<string>`max(${appsecFindings.title})`,
          rank: sql<number>`max(${SEV_RANK})::int`,
          score: sql<number | null>`max(${appsecFindings.score})`,
          ecosystem: sql<string | null>`max(${appsecFindings.ecosystem})`,
          packageName: sql<string | null>`max(${appsecFindings.packageName})`,
          fixedVersion: sql<string | null>`max(${appsecFindings.fixedVersion})`,
          services: sql<string[]>`array_agg(distinct ${appsecFindings.service})`,
          reachable: sql<boolean>`bool_or(${appsecFindings.reachable})`,
        })
        .from(appsecFindings)
        .where(and(eq(appsecFindings.kind, 'vulnerability'), inArray(appsecFindings.status, OPEN)))
        .groupBy(appsecFindings.ruleId)
        .orderBy(sql`max(${SEV_RANK}) desc`, sql`bool_or(${appsecFindings.reachable}) desc`, sql`max(${appsecFindings.score}) desc nulls last`, sql`count(*) desc`, appsecFindings.ruleId)
        .limit(8),
      ctx.db.select({ service: appsecPackages.service, n: sql<number>`count(distinct (${appsecPackages.ecosystem}, ${appsecPackages.name}, ${appsecPackages.version}))::int` }).from(appsecPackages).groupBy(appsecPackages.service),
      ctx.db.select({ service: appsecSboms.service, last: sql<Date>`max(${appsecSboms.createdAt})` }).from(appsecSboms).groupBy(appsecSboms.service),
      ctx.db
        .select({ service: appsecSignals.service, n: count() })
        .from(appsecSignals)
        .where(inArray(appsecSignals.status, OPEN))
        .groupBy(appsecSignals.service),
      ctx.db.select({ n: count() }).from(appsecAttackEvents).where(gte(appsecAttackEvents.ts, day)),
      ctx.db
        .select({ rule: appsecAttackEvents.rule, n: count() })
        .from(appsecAttackEvents)
        .where(gte(appsecAttackEvents.ts, day))
        .groupBy(appsecAttackEvents.rule)
        .orderBy(desc(count())),
      activeDenylistCount(ctx, now),
      apiInventory(ctx, {}, nowMs),
      getOsvState(ctx),
      ctx.db.select({ n: count() }).from(appsecVulns),
      appsecSettings(ctx),
    ]);

  // Findings totals and per-service severity.
  const severity = zeroSeverity();
  const kind = Object.fromEntries(FINDING_KINDS.map((k) => [k, 0])) as Record<FindingKind, number>;
  let reachable = 0;
  const perService = new Map<string, SeverityCounts>();
  for (const r of openRows) {
    const n = Number(r.n);
    const sev = asSeverity(r.severity);
    severity[sev] += n;
    if (r.kind in kind) kind[r.kind as FindingKind] += n;
    if (r.reachable) reachable += n;
    if (r.service) {
      const s = perService.get(r.service) ?? zeroSeverity();
      s[sev] += n;
      perService.set(r.service, s);
    }
  }
  const open = Object.values(severity).reduce((a, b) => a + b, 0);

  // 30-day trend (UTC days): walk forward from the open count at the start of the window.
  const openedBy = new Map(openedDaily.map((r) => [Number(r.d), Number(r.n)]));
  const fixedBy = new Map(fixedDaily.map((r) => [Number(r.d), Number(r.n)]));
  let running = Number(openAtStart[0]?.n ?? 0);
  const trend: AppsecOverview['trend'] = [];
  for (let d = firstDay; d < firstDay + 30; d++) {
    const opened = openedBy.get(d) ?? 0;
    const fixed = fixedBy.get(d) ?? 0;
    running = Math.max(0, running + opened - fixed);
    trend.push({ day: new Date(d * DAY).toISOString().slice(0, 10), open: running, opened, fixed });
  }
  // The walk ignores reopen and triage churn: pin the last point to the real open count.
  if (trend.length) trend[trend.length - 1]!.open = open;

  // Per-service rows.
  const endpointsBy = new Map<string, { endpoints: number; unauth: number }>();
  for (const e of inventory.endpoints) {
    if (!e.lastSeen) continue;
    const s = endpointsBy.get(e.service) ?? { endpoints: 0, unauth: 0 };
    s.endpoints++;
    if (e.tags.includes('unauthenticated')) s.unauth++;
    endpointsBy.set(e.service, s);
  }
  const pkgsBy = new Map(pkgRows.map((r) => [r.service, Number(r.n)]));
  const sbomBy = new Map(sbomRows.map((r) => [r.service, r.last ? new Date(r.last).toISOString() : null]));
  const signalsBy = new Map(signalRows.map((r) => [r.service, Number(r.n)]));
  const names = [...new Set([...perService.keys(), ...pkgsBy.keys(), ...sbomBy.keys(), ...signalsBy.keys(), ...endpointsBy.keys()])];
  const teams = await serviceTeams(ctx, names);
  const services: AppsecOverview['services'] = names
    .map((service) => ({
      service,
      team: teams.get(service) ?? null,
      severity: perService.get(service) ?? zeroSeverity(),
      packages: pkgsBy.get(service) ?? 0,
      lastSbomAt: sbomBy.get(service) ?? null,
      openSignals: signalsBy.get(service) ?? 0,
      endpoints: endpointsBy.get(service)?.endpoints ?? 0,
      unauthenticated: endpointsBy.get(service)?.unauth ?? 0,
    }))
    .sort(
      (a, b) =>
        b.severity.critical - a.severity.critical ||
        b.severity.high - a.severity.high ||
        b.openSignals - a.openSignals ||
        b.severity.medium - a.severity.medium ||
        a.service.localeCompare(b.service),
    );

  return {
    findings: {
      open,
      severity,
      kind,
      reachable,
      new7d: Number(newRows[0]?.n ?? 0),
      fixed7d: Number(fixedRows[0]?.n ?? 0),
      meanTimeToFixDays: mttr[0]?.days === null || mttr[0]?.days === undefined ? null : Math.round(Number(mttr[0].days) * 10) / 10,
    },
    trend,
    services,
    topVulnerabilities: top.map((t) => ({
      ruleId: t.ruleId,
      title: t.title,
      severity: (['low', 'low', 'medium', 'high', 'critical'] as const)[Number(t.rank)] ?? 'low',
      score: t.score === null ? null : Number(t.score),
      ecosystem: t.ecosystem,
      packageName: t.packageName,
      fixedVersion: t.fixedVersion,
      services: (t.services ?? []).filter((s): s is string => !!s).sort(),
      reachable: !!t.reachable,
    })),
    attacks: {
      openSignals: signalRows.reduce((a, r) => a + Number(r.n), 0),
      events24h: Number(eventRows[0]?.n ?? 0),
      blocked,
      byRule: byRule.map((r) => ({ rule: r.rule as AttackRule, count: Number(r.n) })),
    },
    api: {
      endpoints: inventory.counts.total,
      shadow: inventory.counts.shadow,
      zombie: inventory.counts.zombie,
      orphan: inventory.counts.orphan,
      unauthenticated: inventory.counts.unauthenticated,
      pii: inventory.counts.pii,
    },
    sbom: {
      services: sbomBy.size,
      packages: rows<{ n: number }>(await ctx.db.execute(sql`select count(*)::int as n from appsec_packages`)).map((r) => Number(r.n))[0] ?? 0,
      lastUploadAt: [...sbomBy.values()].filter((v): v is string => !!v).sort().pop() ?? null,
    },
    osv: { mode: settings.osvMode, vulns: Number(vulnCount[0]?.n ?? 0), lastSyncAt: osvState.lastSyncAt, lastError: osvState.lastError },
  };
}
