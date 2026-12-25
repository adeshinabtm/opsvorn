// Event correlation: two rules, four problems that reached several services (one still open) and alerts that keep
// firing together, which the daily look at the history turns into a suggestion.
import { eq } from 'drizzle-orm';
import { learn } from '../src/aiops/learn';
import { forgetTopology } from '../src/aiops/subjects';
import { alertLogs, alerts, changeEvents, correlationGroups, correlationMembers, correlationRules, pagingAlertState, services } from '../src/db/schema';
import type { CorrelationRule, CorrelationRuleInput } from '../src/shared/correlation';
import type { Severity } from '../src/shared/types';
import type { DemoSeed } from './demo-kit';

const SECOND = 1000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

interface Member {
  service: string;
  /** Name in the traces: what the dependency map knows the service by. */
  apm: string;
  summary: string;
  severity: Severity;
  /** Seconds after the first alert. */
  after: number;
  why?: string;
  tags?: string[];
}

interface Problem {
  rule: 'dependencies' | 'cluster';
  daysAgo: number;
  /** Minutes until everything recovered; null = still open. */
  lasted: number | null;
  change?: { kind: string; title: string; service: string; version?: string; before: number };
  members: Member[];
}

const PROBLEMS: Problem[] = [
  {
    rule: 'dependencies',
    daysAgo: 24 / (24 * 60),
    lasted: null,
    change: { kind: 'config', title: 'max_connections lowered from 400 to 200 on pg-primary', service: 'postgresql:shop', before: 7 * 60 },
    members: [
      { service: 'Postgres cluster', apm: 'postgresql:shop', summary: 'Connection pool above 95% on pg-primary', severity: 'critical', after: 0 },
      { service: 'Checkout', apm: 'checkout', summary: 'Checkout API p99 above 2 s', severity: 'high', after: 74, why: 'checkout depends on postgresql:shop' },
      { service: 'Payments', apm: 'payments', summary: 'Ledger writes time out', severity: 'critical', after: 128, why: 'payments depends on postgresql:shop' },
      { service: 'Storefront', apm: 'web-frontend', summary: 'Product pages answer slower than 1.5 s', severity: 'warning', after: 201, why: 'web-frontend depends on checkout' },
    ],
  },
  {
    rule: 'dependencies',
    daysAgo: 2.3,
    lasted: 41,
    change: { kind: 'deployment', title: 'search 4.18.0 deployed', service: 'search', version: '4.18.0', before: 6 * 60 },
    members: [
      { service: 'Search', apm: 'search', summary: 'Search API 5xx rate above 2%', severity: 'high', after: 0 },
      { service: 'Storefront', apm: 'web-frontend', summary: 'Storefront search box returns errors', severity: 'critical', after: 96, why: 'web-frontend depends on search' },
    ],
  },
  {
    rule: 'cluster',
    daysAgo: 6.6,
    lasted: 58,
    members: [
      { service: 'Infrastructure', apm: '', summary: 'Node ip-10-0-3-17 is not ready', severity: 'high', after: 0, tags: ['cluster:prod-eu-1'] },
      { service: 'Checkout', apm: 'checkout', summary: 'Cart service restarting', severity: 'warning', after: 48, why: 'same cluster prod-eu-1', tags: ['cluster:prod-eu-1'] },
      { service: 'Search', apm: 'search', summary: 'Search indexer has 0 of 2 replicas ready', severity: 'high', after: 63, why: 'same cluster prod-eu-1', tags: ['cluster:prod-eu-1'] },
      { service: 'Batch jobs', apm: '', summary: 'Nightly export job evicted', severity: 'warning', after: 142, why: 'same cluster prod-eu-1', tags: ['cluster:prod-eu-1'] },
    ],
  },
  {
    rule: 'dependencies',
    daysAgo: 15.4,
    lasted: 27,
    members: [
      { service: 'Postgres cluster', apm: 'postgresql:shop', summary: 'Replica lag above 30 s on pg-replica-2', severity: 'high', after: 0 },
      { service: 'Checkout', apm: 'checkout', summary: 'Order history returns stale orders', severity: 'warning', after: 185, why: 'checkout depends on postgresql:shop' },
      { service: 'Payments', apm: 'payments', summary: 'Refund queue older than 30 minutes', severity: 'warning', after: 260, why: 'payments depends on postgresql:shop' },
    ],
  },
];

/** The same three alerts, minutes apart, again and again: what the history is searched for. */
const RECURRING: Member[] = [
  { service: 'Infrastructure', apm: 'redis', summary: 'Redis evicts more than 100 keys/s on cache-2', severity: 'warning', after: 0 },
  { service: 'Storefront', apm: 'catalog', summary: 'Catalog cache hit rate below 80%', severity: 'warning', after: 65 },
  { service: 'Search', apm: 'search', summary: 'Search p95 latency above 800 ms', severity: 'high', after: 140 },
];
const RECURRED_DAYS_AGO = [27.2, 22.6, 17.9, 12.1, 8.4, 3.7];

const RULES: Record<Problem['rule'], CorrelationRuleInput> = {
  dependencies: {
    name: 'Services that depend on each other',
    description: 'When the database or search fails, everything that calls it raises an alert too.',
    enabled: true,
    matchMode: 'all',
    conditions: [{ field: 'meta.env', op: 'equals', value: 'production' }],
    link: 'dependencies',
    fields: [],
    members: [],
    windowMinutes: 10,
    paging: 'first',
  },
  cluster: {
    name: 'Same Kubernetes cluster',
    description: 'A failing node takes pods of several teams with it.',
    enabled: true,
    matchMode: 'all',
    conditions: [{ field: 'meta.env', op: 'equals', value: 'production' }],
    link: 'fields',
    fields: ['tag:cluster'],
    members: [],
    windowMinutes: 15,
    paging: 'service',
  },
};

export const seed: DemoSeed = async (kit) => {
  const { ctx, api, story } = kit;
  const now = Date.now();
  const rules = {
    dependencies: await api<CorrelationRule>('POST', '/correlations/rules', RULES.dependencies),
    cluster: await api<CorrelationRule>('POST', '/correlations/rules', RULES.cluster),
  };
  const idOf = new Map((await ctx.db.select({ id: services.id, name: services.name }).from(services)).map((s) => [s.name, s.id]));
  const responder = story.people.grace.id;

  const insert = async (key: string, m: Member, at: number, end: number | null) => {
    const createdAt = new Date(at + m.after * SECOND);
    const ackedAt = new Date(at + (m.after > 300 ? m.after + 60 : 300) * SECOND);
    const resolvedAt = end === null ? null : new Date(end);
    const [row] = await ctx.db
      .insert(alerts)
      .values({
        serviceId: idOf.get(m.service)!,
        dedupKey: `correlation-${key}-${m.service.toLowerCase().replaceAll(' ', '-')}`,
        summary: m.summary,
        severity: m.severity,
        source: 'prometheus',
        status: resolvedAt ? 'resolved' : 'acknowledged',
        acknowledgedBy: responder,
        acknowledgedAt: ackedAt,
        resolvedAt,
        lastEventAt: resolvedAt ?? createdAt,
        createdAt,
        updatedAt: resolvedAt ?? ackedAt,
        meta: { env: 'production', tags: ['env:production', ...(m.apm ? [`service:${m.apm}`] : []), ...(m.tags ?? [])] },
      })
      .returning({ id: alerts.id });
    const id = row!.id;
    await ctx.db.insert(alertLogs).values([
      { alertId: id, event: 'created', message: 'Alert created (prometheus)', createdAt },
      { alertId: id, event: 'acknowledged', message: `Acknowledged by ${story.people.grace.name ?? 'Grace Hopper'}`, userId: responder, createdAt: ackedAt },
      ...(resolvedAt ? [{ alertId: id, event: 'resolved', message: 'Resolved by the sending system', createdAt: resolvedAt }] : []),
    ]);
    return { id, at: createdAt };
  };

  for (const [i, p] of PROBLEMS.entries()) {
    if (p.members.some((m) => !idOf.has(m.service))) continue;
    const rule = rules[p.rule];
    const at = now - p.daysAgo * DAY;
    const end = p.lasted === null ? null : at + p.lasted * MINUTE;
    if (p.change) {
      const { before, version, ...change } = p.change;
      await ctx.db.insert(changeEvents).values({ ...change, version: version ?? null, env: 'production', ts: new Date(at - before * SECOND), source: 'api', author: 'katherine' });
    }
    const rows: Array<{ id: number; at: Date }> = [];
    for (const [n, m] of p.members.entries()) rows.push(await insert(`group-${i}`, m, at, end === null ? null : end + n * 40 * SECOND));
    const lead = rows[0]!;
    const last = p.members.length - 1;
    const [group] = await ctx.db
      .insert(correlationGroups)
      .values({
        ruleId: rule.id,
        ruleName: rule.name,
        title: p.members[0]!.summary,
        startedAt: lead.at,
        lastAlertAt: rows[last]!.at,
        resolvedAt: end === null ? null : new Date(end + last * 40 * SECOND),
        createdAt: rows[1]!.at,
      })
      .returning({ id: correlationGroups.id });
    await ctx.db.insert(correlationMembers).values(p.members.map((m, n) => ({ alertId: rows[n]!.id, groupId: group!.id, why: m.why ?? 'came first', createdAt: rows[n]!.at })));
    await ctx.db.insert(pagingAlertState).values(rows.map((r, n) => ({ alertId: r.id, parentAlertId: n > 0 && p.rule === 'dependencies' ? lead.id : null, gatedAt: r.at, createdAt: r.at })));
    const logs: Array<typeof alertLogs.$inferInsert> = [];
    for (const [n, m] of p.members.entries()) {
      if (!n) continue;
      const { id, at: createdAt } = rows[n]!;
      const reason = `by the correlation rule "${rule.name}" (${m.why})`;
      if (p.rule === 'dependencies') {
        logs.push({ alertId: id, event: 'grouped', message: `Grouped into alert #${lead.id} ${reason}; not paged separately`, meta: { parentAlertId: lead.id, correlationGroupId: group!.id }, createdAt });
        logs.push({ alertId: lead.id, event: 'group_child', message: `Alert #${id} grouped into this alert: ${m.summary}`, meta: { childAlertId: id }, createdAt });
      } else logs.push({ alertId: id, event: 'correlated', message: `Related to alert #${lead.id} ${reason}`, meta: { correlationGroupId: group!.id }, createdAt });
    }
    await ctx.db.insert(alertLogs).values(logs);
  }

  for (const [i, daysAgo] of RECURRED_DAYS_AGO.entries()) {
    if (RECURRING.some((m) => !idOf.has(m.service))) break;
    const at = now - daysAgo * DAY;
    for (const m of RECURRING) await insert(`recurring-${i}`, m, at, at + (18 + i * 3) * MINUTE + m.after * SECOND);
  }
  for (const [key, rule] of Object.entries(rules)) {
    const mine = PROBLEMS.filter((p) => p.rule === key);
    await ctx.db
      .update(correlationRules)
      .set({ hits: mine.reduce((n, p) => n + p.members.length - 1, 0), lastMatchedAt: new Date(now - Math.min(...mine.map((p) => p.daysAgo)) * DAY) })
      .where(eq(correlationRules.id, rule.id));
  }
  const { patterns } = await learn(ctx, new Date(now));
  // The catalog with its dependencies is filled in later.
  forgetTopology(ctx);

  return { lines: [`Correlation:  ${PROBLEMS.length} groups across services, ${patterns} pattern${patterns === 1 ? '' : 's'} found in the history (/correlations)`] };
};
