// Demo data for Cloud Cost Management: 90 days of Acme cloud bills (the built-in FOCUS sample: AWS
// prod, staging and shared accounts, Google Cloud and OpenAI) with
//   - allocation rules: team and service tags, staging on Infrastructure, the shared NAT and VPC
//     split 50/30/20 between web, payments and search, CloudWatch in proportion to each team's spend
//     (GuardDuty, KMS and prod data transfer stay unallocated on purpose);
//   - budgets around each team's forecast: Search is heading over because of the anomaly below;
//   - the anomaly: 12 c6i.12xlarge search-reindex instances left running for 5 days (~$590/day);
//   - unit economics: cloud cost per order and AI cost per conversation, from daily business counts
//     written as metrics (acme.finance.orders, acme.ai.conversations);
//   - Vigil's own servers (tag app:vigil) priced next to the observability bill on /cost/vigil.
// The history notifies and pages nobody; new anomalies and budget notices go to the ops channel.
import type { Ctx } from '../src/engine/context';
import { addDays, COST_DAY_MS, dayMs, dayOf, dayRange, formatCost, type CostBudgetStatus, type CostImport, type CostUnitSeries } from '../src/shared/cost';
import { evaluateBudgets } from '../src/telemetry/cost/budgets';
import { SAMPLE_IMPORT_NAME } from '../src/telemetry/cost/sample';
import { computeMetricRollups } from '../src/telemetry/metrics/rollups';
import { ingestMetrics } from '../src/telemetry/metrics/store';
import type { MetricSample } from '../src/telemetry/types';
import type { DemoSeed } from './demo-kit';
import type { DemoApi } from './demo-observability';

type Json = Record<string, any>;

const DAYS = 90;
const HOUR = 3_600_000;
const STAGING = '345678901234';
const SHARED = '456789012345';
export const ORDERS_METRIC = 'acme.finance.orders';
export const CONVERSATIONS_METRIC = 'acme.ai.conversations';

export interface CostSeedOptions {
  ctx: Ctx;
  /** Signed in as an admin; paths without /api/ get the /api/v1 prefix. */
  api: DemoApi;
  /** Told about new anomalies and budget thresholds (the seeded history notifies nobody). */
  channelId?: string;
  log?: (message: string) => void;
}

export interface CostSeedResult {
  days: number;
  total: number;
  rules: number;
  budgets: { name: string; state: CostBudgetStatus['state'] }[];
  anomalies: number;
  unitMetrics: number;
  ms: number;
}

/** Two significant digits: 12,345 → 12,000; 0.4137 → 0.41. */
const nice = (n: number) => Number(n.toPrecision(2));

/** Deterministic noise in [-1, 1] so every demo shows the same curves. */
const noise = (i: number) => {
  const x = Math.sin(i * 12.9898 + 78.233) * 43_758.5453;
  return (x - Math.floor(x)) * 2 - 1;
};

/** Daily business counts written as metrics (finance ETL and assistant analytics), one point per day. */
async function seedBusinessMetrics(ctx: Ctx, first: string, last: string): Promise<void> {
  const samples: MetricSample[] = [];
  dayRange(first, last).forEach((day, i) => {
    const weekday = new Date(dayMs(day)).getUTCDay();
    const weekend = weekday === 0 || weekday === 6;
    const timestamp = dayMs(day) + 23 * HOUR;
    samples.push({
      name: ORDERS_METRIC,
      kind: 'count',
      timestamp,
      value: Math.round(2_800 * 1.003 ** i * (weekend ? 1.18 : 1) * (1 + 0.05 * noise(i))),
      tags: { env: 'prod', source: 'finance-etl' },
      unit: 'order',
    });
    samples.push({
      name: CONVERSATIONS_METRIC,
      kind: 'count',
      timestamp,
      value: Math.round(9_000 * 1.012 ** i * (weekend ? 0.8 : 1) * (1 + 0.06 * noise(i + 1_000))),
      tags: { env: 'prod', source: 'assistant-analytics' },
      unit: 'conversation',
    });
  });
  await ingestMetrics(ctx, samples, { maxPastMs: (DAYS + 2) * COST_DAY_MS });
  for (let i = 0; i < 50; i++) if ((await computeMetricRollups(ctx, { maxWindows: 1_000 })).windows < 1_000) break;
}

/** Loads the cost demo through the API (safe to run twice: existing pieces are kept). */
export async function seedCost(opts: CostSeedOptions): Promise<CostSeedResult> {
  const { ctx, api } = opts;
  const log = opts.log ?? (() => undefined);
  const started = Date.now();
  const channelIds = opts.channelId ? [opts.channelId] : [];
  const services = await api<Json[]>('GET', '/services');
  const serviceId = (name: string): string | undefined => services.find((s) => s.name === name)?.id;
  const optional = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      log(`Cost demo: ${what} skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  await optional('settings', async () => {
    await api('PUT', '/cost/settings', { vigilInfraFilter: { 'tag:app': ['vigil'] }, anomaly: { channelIds } });
  });

  // Rules come before the bills so that the import allocates once. The first rule that sets a
  // dimension wins, so the tag rule goes first and the shared-cost splits catch what is untagged.
  const infra = serviceId('Infrastructure');
  const rules: Json[] = [
    { name: 'Team and service from tags', action: { type: 'from_tag', teamTag: 'team', serviceTag: 'service' } },
    {
      name: 'Staging runs on Infrastructure',
      match: { accounts: [STAGING] },
      action: infra ? { type: 'assign', team: 'platform', serviceId: infra } : { type: 'assign', team: 'platform' },
    },
    {
      name: 'Shared networking by traffic',
      match: { accounts: [SHARED], categories: ['Networking'] },
      action: { type: 'split', dimension: 'team', mode: 'fixed', targets: ['web', 'payments', 'search'], weights: [50, 30, 20] },
    },
    {
      name: 'CloudWatch in proportion to spend',
      match: { services: ['AmazonCloudWatch'] },
      action: { type: 'split', dimension: 'team', mode: 'proportional_cost', targets: ['web', 'payments', 'search', 'platform', 'data', 'ai'] },
    },
  ];
  const ruleNames = new Set((await api<{ rules: Json[] }>('GET', '/cost/rules')).rules.map((r) => r.name as string));
  for (const rule of rules) if (!ruleNames.has(rule.name)) await api('POST', '/cost/rules', rule);

  const imports = (await api<{ imports: CostImport[] }>('GET', '/cost/imports')).imports;
  const sample = imports.find((i) => i.name === SAMPLE_IMPORT_NAME && i.status === 'ok') ?? (await api<CostImport>('POST', '/cost/sample', { days: DAYS }));
  const last = sample.lastDay ?? dayOf(Date.now() - COST_DAY_MS);

  const budgets: CostSeedResult['budgets'] = [];
  await optional('budgets', async () => {
    const existing = new Set((await api<{ budgets: Json[] }>('GET', '/cost/budgets')).budgets.map((b) => b.name as string));
    // Amounts follow each forecast so that the states hold whatever the day of the month.
    const plan = [
      { name: 'Search team', filter: { team: ['search'] }, factor: 0.8 },
      { name: 'Payments team', filter: { team: ['payments'] }, factor: 1.25 },
      { name: 'AI assistants', filter: { team: ['ai'] }, factor: 0.97 },
      { name: 'Platform and staging', filter: { team: ['platform'] }, factor: 1.1 },
      { name: 'All cloud spend', filter: {}, factor: 1.05, period: 'quarterly' },
    ];
    for (const b of plan) {
      if (existing.has(b.name)) continue;
      const period = b.period ?? 'monthly';
      const preview = await api<CostBudgetStatus>('POST', '/cost/budgets/preview', { filter: b.filter, period, amount: 1 });
      const basis = preview.forecast > 0 ? preview.forecast : (preview.previous ?? 0);
      if (!(basis > 0)) continue;
      await api('POST', '/cost/budgets', { name: b.name, filter: b.filter, period, amount: nice(basis * b.factor), channelIds });
    }
    // Thresholds the history already crossed are recorded as sent, so nobody hears about them.
    await evaluateBudgets(ctx, { notify: false });
    for (const b of (await api<{ budgets: Json[] }>('GET', '/cost/budgets')).budgets) budgets.push({ name: b.name, state: b.status.state });
  });

  let unitMetrics = 0;
  await optional('unit metrics', async () => {
    const existing = new Set((await api<{ metrics: Json[] }>('GET', '/cost/unit-metrics')).metrics.map((m) => m.name as string));
    const plan = [
      { name: 'Cloud cost per order', metric: ORDERS_METRIC, unit: 'order', filter: {}, slack: 1.15 },
      { name: 'AI cost per conversation', metric: CONVERSATIONS_METRIC, unit: 'conversation', filter: { team: ['ai'] }, slack: 1 },
    ].filter((m) => !existing.has(m.name));
    unitMetrics = existing.size;
    if (!plan.length) return;
    await seedBusinessMetrics(ctx, addDays(last, -(DAYS - 1)), last);
    for (const m of plan) {
      const query = { source: 'metrics', query: `sum:${m.metric}{env:prod}.as_count()` };
      const preview = await api<CostUnitSeries>('POST', '/cost/unit-metrics/preview', { query, filter: m.filter });
      // Targets sit just above last month's figure: the reindex pushes cost per order over it.
      const basis = preview.previous.perUnit ?? preview.totals.perUnit;
      await api('POST', '/cost/unit-metrics', { name: m.name, query, unit: m.unit, filter: m.filter, target: basis ? nice(basis * m.slack) : null });
      unitMetrics++;
    }
  });

  const anomalies = (await api<{ anomalies: Json[] }>('GET', '/cost/anomalies?status=active')).anomalies.length;
  return {
    days: sample.firstDay && sample.lastDay ? Math.round((dayMs(sample.lastDay) - dayMs(sample.firstDay)) / COST_DAY_MS) + 1 : DAYS,
    total: sample.total,
    rules: rules.length,
    budgets,
    anomalies,
    unitMetrics,
    ms: Date.now() - started,
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Two banner lines (the caller indents the second one). */
export function describeCostSeed(r: CostSeedResult, url: string): [string, string] {
  const off = r.budgets.filter((b) => b.state !== 'ok').length;
  const budgets = off ? `${off} of ${plural(r.budgets.length, 'budget')} off track` : plural(r.budgets.length, 'budget');
  return [
    `${r.days} days of Acme bills (${formatCost(r.total)}) from AWS, Google Cloud and OpenAI, split by team;`,
    `${plural(r.anomalies, 'open anomaly', 'open anomalies')}, ${budgets}, ${plural(r.unitMetrics, 'unit metric')} (${url})`,
  ];
}

export const seed: DemoSeed = async (kit) => {
  const result = await seedCost({ ctx: kit.ctx, api: kit.api, channelId: kit.story.opsChannelId, log: kit.log });
  const [first, second] = describeCostSeed(result, `${kit.baseUrl}/cost`);
  return { lines: [`Cloud cost:   ${first}`, `              ${second}`] };
};
