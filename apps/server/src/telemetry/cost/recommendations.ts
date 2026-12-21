// Savings recommendations: idle and oversized hosts (bill rows matched to infrastructure hosts and
// their CPU metrics), untagged spend, commitment coverage, unallocated cost, open anomalies and
// Kubernetes rightsizing (summarised from Optimization). Kubernetes nodes are left to rightsizing's
// node consolidation: stopping a node behind a node group or autoscaler would just replace it.
import { sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import {
  addDays,
  type CostRecommendation,
  type CostRecommendationsReport,
  formatBucket,
  formatCost,
  providerLabel,
  shortResourceId,
} from '../../shared/cost';
import { unallocatedReport } from './allocation';
import { listAnomalies } from './anomalies';
import { costBounds, telemetryDaily } from './data';
import { fromSql, NO_JOINS, num } from './sqlbase';

/** Average busy CPU (user + system, percent) under which a host is idle. */
export const IDLE_CPU = 5;
/** Average busy CPU under which a host could be one size smaller, if it never peaks above UNDERUSED_PEAK. */
export const UNDERUSED_CPU = 20;
export const UNDERUSED_PEAK = 40;
/** Typical discount of a 1-year, no-upfront compute savings plan. */
export const COMMITMENT_DISCOUNT = 0.28;
const MIN_COVERAGE = 0.6;
const MIN_ON_DEMAND_MONTHLY = 1000;
const UNALLOCATED_SHARE = 0.1;
const UNTAGGED_SHARE = 0.05;
const HOST_WINDOW_DAYS = 7;

export interface HostCpu {
  avg: number;
  peak: number;
  days: number;
}

/** Daily busy CPU per host (user + system), from the infrastructure metrics. */
export async function hostCpu(ctx: Ctx, from: string, to: string): Promise<Map<string, HostCpu>> {
  const parts = await Promise.all(
    ['user', 'system'].map((k) => telemetryDaily(ctx, { source: 'metrics', query: `avg:system.cpu.${k}{*} by {host}`, limit: 500 }, from, to)),
  );
  const byHost = new Map<string, Map<string, number>>();
  for (const part of parts) {
    for (const s of part.series) {
      const host = s.group.host;
      if (!host) continue;
      let days = byHost.get(host.toLowerCase());
      if (!days) byHost.set(host.toLowerCase(), (days = new Map()));
      for (const [day, v] of s.days) days.set(day, (days.get(day) ?? 0) + v);
    }
  }
  const out = new Map<string, HostCpu>();
  for (const [host, days] of byHost) {
    const values = [...days.values()];
    if (!values.length) continue;
    out.set(host, { avg: values.reduce((a, b) => a + b, 0) / values.length, peak: Math.max(...values), days: values.length });
  }
  return out;
}

const SIZES = ['nano', 'micro', 'small', 'medium', 'large', 'xlarge', '2xlarge', '4xlarge', '8xlarge', '12xlarge', '16xlarge', '24xlarge'];

/** "BoxUsage:m6i.2xlarge" → { type: "m6i.2xlarge", smaller: "m6i.xlarge" }. */
export function instanceSize(usageType: string): { type: string; smaller: string | null } | null {
  const m = /([a-z][a-z0-9-]*\d[a-z0-9-]*)\.(nano|micro|small|medium|large|\d*xlarge)\b/i.exec(usageType);
  if (!m) return null;
  const i = SIZES.indexOf(m[2]!.toLowerCase());
  return { type: `${m[1]}.${m[2]}`, smaller: i > 0 ? `${m[1]}.${SIZES[i - 1]}` : null };
}

/** Names a bill resource may be known by in the infrastructure list. */
export function resourceNames(resourceId: string, tagName: string): string[] {
  const names = new Set<string>();
  const last = resourceId.split(/[/:]/).filter(Boolean).pop();
  if (last) names.add(last.toLowerCase());
  if (tagName) names.add(tagName.toLowerCase());
  return [...names];
}

interface ComputeRow {
  resource: string;
  provider: string;
  region: string;
  tag_name: string;
  usage_type: string;
  cost: number | string;
  days: number;
}

/** Names and instance ids (lowercase) of the Kubernetes nodes the Kubernetes integration sees. */
export async function kubernetesNodeNames(ctx: Ctx): Promise<Set<string>> {
  const out = new Set<string>();
  const nodes = rows<{ name: string; provider_id: string | null }>(
    await ctx.db.execute(sql`select name, summary->>'providerId' as provider_id from k8s_objects where kind = 'Node' and deleted_at is null limit 20000`),
  );
  for (const n of nodes) {
    out.add(n.name.toLowerCase());
    // aws:///us-east-1a/i-0abc…, gce://project/zone/name, azure:///subscriptions/…/virtualMachines/name
    const id = n.provider_id?.split('/').filter(Boolean).pop();
    if (id) out.add(id.toLowerCase());
  }
  return out;
}

/** Open Kubernetes rightsizing, as cost recommendations linking to Optimization. */
export async function rightsizingRecommendations(ctx: Ctx): Promise<CostRecommendation[]> {
  // Imported lazily: Optimization prices nodes from this module's bill data.
  const { overview } = await import('../optimization/store');
  const o = await overview(ctx);
  if (!o.lastRun) return [];
  const out: CostRecommendation[] = [];
  const over = o.overProvisioned + o.idle;
  const workloadSavings = o.potentialSavings;
  if (over > 0 && workloadSavings > 0) {
    const cpu = o.requested.cpu - o.recommended.cpu;
    const gib = (o.requested.memory - o.recommended.memory) / 2 ** 30;
    const freed = [cpu > 0 ? `${cpu.toFixed(1)} CPU cores` : '', gib > 0 ? `${gib.toFixed(1)} GiB of memory` : ''].filter(Boolean).join(' and ');
    out.push({
      id: 'rightsizing:workloads',
      kind: 'rightsizing',
      title: `Rightsize ${over} over-provisioned Kubernetes workload${over === 1 ? '' : 's'}`,
      detail: `${o.efficiency !== null ? `Workloads use ${Math.round(o.efficiency * 100)}% of what they request (cost weighted). ` : ''}Applying the recommendations${freed ? ` frees ${freed} of requests and` : ''} saves about ${formatCost(workloadSavings, o.currency)} a month across ${o.clusters.length} cluster${o.clusters.length === 1 ? '' : 's'}.`,
      savings: workloadSavings,
      severity: workloadSavings >= 500 ? 'high' : 'warning',
      href: '/optimization/workloads',
    });
  }
  const pools = o.pools.filter((p) => p.savings > 0);
  if (pools.length && o.nodeSavings > 0) {
    const fewer = pools.reduce((n, p) => n + (p.consolidation ? p.nodes - p.consolidation.nodes : p.idleNodes), 0);
    const where = pools.length === 1 ? `the ${pools[0]!.pool} node pool of ${pools[0]!.cluster}` : `${pools.length} node pools`;
    out.push({
      id: 'rightsizing:nodes',
      kind: 'rightsizing',
      title: fewer > 0 ? `Remove ${fewer} Kubernetes node${fewer === 1 ? '' : 's'} from ${where}` : `Consolidate ${where}`,
      detail: `The pods fit on fewer nodes. Scaling the node groups down (or letting the autoscaler consolidate) saves about ${formatCost(o.nodeSavings, o.currency)} a month.`,
      savings: o.nodeSavings,
      severity: o.nodeSavings >= 500 ? 'high' : 'warning',
      href: '/optimization/nodes',
    });
  }
  const risky = o.underProvisioned;
  if (risky > 0) {
    out.push({
      id: 'rightsizing:risk',
      kind: 'rightsizing',
      title: `Raise the requests of ${risky} under-provisioned Kubernetes workload${risky === 1 ? '' : 's'}`,
      detail: `They run at or above what they request, so CPU throttling, OOM kills and evictions are likely.${o.addedCost > 0 ? ` Raising them adds about ${formatCost(o.addedCost, o.currency)} a month.` : ''}`,
      savings: null,
      severity: 'high',
      href: '/optimization/workloads',
    });
  }
  return out;
}

async function hostRecommendations(ctx: Ctx, last: string, warnings: string[]): Promise<CostRecommendation[]> {
  const from = addDays(last, -(HOST_WINDOW_DAYS - 1));
  const compute = rows<ComputeRow>(
    await ctx.db.execute(sql`
      select ci.resource_id as resource, ci.provider, max(ci.region) as region,
        coalesce(max(coalesce(ci.tags->>'Name', ci.tags->>'name', ci.tags->>'host', ci.tags->>'hostname')), '') as tag_name,
        max(ci.usage_type) as usage_type, sum(ci.effective_cost) as cost, count(distinct ci.day)::int as days
      from ${fromSql(NO_JOINS)}
      where ci.day between ${from}::date and ${last}::date and ci.service_category = 'Compute'
        and ci.resource_id <> '' and ci.charge_category = 'Usage'
      group by 1, 2 having sum(ci.effective_cost) > 0 order by 6 desc limit 2000`),
  );
  if (!compute.length) return [];
  const hostRows = rows<{ name: string; tags: Record<string, string> | null }>(
    await ctx.db.execute(sql`select name, tags from hosts where last_seen_at >= now() - interval '14 days'`),
  );
  const hostByName = new Map<string, string>();
  for (const h of hostRows) {
    hostByName.set(h.name.toLowerCase(), h.name);
    for (const key of ['instance-id', 'instance_id', 'instanceid']) {
      const id = h.tags?.[key];
      if (id) hostByName.set(id.toLowerCase(), h.name);
    }
  }
  let k8sNodes = new Set<string>();
  try {
    k8sNodes = await kubernetesNodeNames(ctx);
  } catch (err) {
    warnings.push(`Kubernetes nodes could not be read: ${errorMessage(err)}`);
  }
  const matched = compute
    .map((r) => {
      const names = resourceNames(r.resource, r.tag_name);
      const host = names.map((n) => hostByName.get(n)).find(Boolean);
      if (!host || k8sNodes.has(host.toLowerCase()) || names.some((n) => k8sNodes.has(n))) return null;
      return { ...r, host };
    })
    .filter((r): r is ComputeRow & { host: string } => r !== null);
  if (!matched.length) return [];

  let cpu: Map<string, HostCpu>;
  try {
    cpu = await hostCpu(ctx, from, last);
  } catch (err) {
    warnings.push(`Host CPU could not be read: ${errorMessage(err)}`);
    return [];
  }
  const out: CostRecommendation[] = [];
  for (const r of matched) {
    const usage = cpu.get(r.host.toLowerCase());
    if (!usage || usage.days < 3) continue;
    const monthly = (num(r.cost) / Math.max(1, r.days)) * 30;
    const size = instanceSize(r.usage_type);
    const where = `${providerLabel(r.provider)}${r.region ? ` ${r.region}` : ''}`;
    if (usage.avg < IDLE_CPU) {
      out.push({
        id: `idle:${r.resource}`,
        kind: 'idle_host',
        title: `Stop or remove idle host ${r.host}`,
        detail: `${usage.avg.toFixed(1)}% average CPU over the last ${usage.days} days (peak day ${usage.peak.toFixed(1)}%). It costs about ${formatCost(monthly)} a month (${where}${size ? `, ${size.type}` : ''}).`,
        savings: monthly,
        severity: monthly >= 500 ? 'high' : 'warning',
        href: `/infrastructure/hosts/${encodeURIComponent(r.host)}`,
        resource: r.resource,
      });
    } else if (usage.avg < UNDERUSED_CPU && usage.peak < UNDERUSED_PEAK && size?.smaller) {
      out.push({
        id: `rightsize:${r.resource}`,
        kind: 'idle_host',
        title: `Downsize ${r.host} from ${size.type} to ${size.smaller}`,
        detail: `${usage.avg.toFixed(1)}% average CPU over the last ${usage.days} days, never above ${usage.peak.toFixed(1)}% on a day. One size smaller halves the ${formatCost(monthly)} monthly cost.`,
        savings: monthly / 2,
        severity: 'info',
        href: `/infrastructure/hosts/${encodeURIComponent(r.host)}`,
        resource: r.resource,
      });
    }
  }
  return out;
}

export async function costRecommendations(ctx: Ctx): Promise<CostRecommendationsReport> {
  const warnings: string[] = [];
  const out: CostRecommendation[] = [];
  try {
    out.push(...(await rightsizingRecommendations(ctx)));
  } catch (err) {
    warnings.push(`Kubernetes rightsizing could not be read: ${errorMessage(err)}`);
  }
  const { last } = await costBounds(ctx);
  if (!last) {
    if (warnings.length) ctx.log.warn('cost: recommendations incomplete', { warnings });
    return { recommendations: sortRecommendations(out), coverage: { committedShare: null, committedCost: 0, onDemandCost: 0, savings: 0 } };
  }
  const from = addDays(last, -29);

  const [coverageRow] = rows<{ committed: number | string; on_demand: number | string; savings: number | string; usage: number | string; untagged: number | string }>(
    await ctx.db.execute(sql`
      select
        sum(case when ci.service_category = 'Compute' and ci.pricing_category = 'Committed' then ci.effective_cost else 0 end) as committed,
        sum(case when ci.service_category = 'Compute' and ci.pricing_category in ('Standard', '') then ci.effective_cost else 0 end) as on_demand,
        sum(ci.list_cost - ci.effective_cost) as savings,
        sum(ci.effective_cost) as usage,
        sum(case when ci.tags = '{}'::jsonb then ci.effective_cost else 0 end) as untagged
      from ${fromSql(NO_JOINS)}
      where ci.day between ${from}::date and ${last}::date and ci.charge_category = 'Usage'`),
  );
  const committed = num(coverageRow?.committed);
  const onDemand = num(coverageRow?.on_demand);
  const usage = num(coverageRow?.usage);
  const coverage = {
    committedShare: committed + onDemand > 0 ? committed / (committed + onDemand) : null,
    committedCost: committed,
    onDemandCost: onDemand,
    savings: num(coverageRow?.savings),
  };

  // Commitments: sized to the lowest days of on-demand compute, a commitment is always fully used.
  if (coverage.committedShare !== null && coverage.committedShare < MIN_COVERAGE && onDemand >= MIN_ON_DEMAND_MONTHLY) {
    const daily = rows<{ cost: number | string }>(
      await ctx.db.execute(sql`
        select sum(ci.effective_cost) as cost from ${fromSql(NO_JOINS)}
        where ci.day between ${from}::date and ${addDays(last, -1)}::date and ci.charge_category = 'Usage'
          and ci.service_category = 'Compute' and ci.pricing_category in ('Standard', '')
        group by ci.day order by 1`),
    ).map((r) => num(r.cost));
    const floor = daily.length ? daily[Math.floor(daily.length * 0.1)]! : 0;
    if (floor > 0) {
      out.push({
        id: 'commitment',
        kind: 'commitment',
        title: 'Cover steady compute with a savings plan',
        detail: `Commitments cover ${Math.round(coverage.committedShare * 100)}% of compute. At least ${formatCost(floor)} a day of on-demand compute runs every day; a 1-year commitment of about ${formatCost(floor / 24)} per hour would be fully used (estimate at a ${Math.round(COMMITMENT_DISCOUNT * 100)}% discount).`,
        savings: floor * 30 * COMMITMENT_DISCOUNT,
        severity: 'warning',
        href: '/cost/explorer?group=pricing_category',
      });
    }
  }

  const untagged = num(coverageRow?.untagged);
  if (usage > 0 && untagged / usage >= UNTAGGED_SHARE) {
    const top = rows<{ provider: string; service: string; cost: number | string }>(
      await ctx.db.execute(sql`
        select ci.provider, ci.service, sum(ci.effective_cost) as cost from ${fromSql(NO_JOINS)}
        where ci.day between ${from}::date and ${last}::date and ci.charge_category = 'Usage' and ci.tags = '{}'::jsonb
        group by 1, 2 order by 3 desc limit 3`),
    );
    out.push({
      id: 'untagged',
      kind: 'untagged',
      title: `Tag ${formatCost(untagged)} of untagged spend`,
      detail: `${Math.round((untagged / usage) * 100)}% of the last 30 days of usage has no tags, so it can only be allocated by account or rule. Largest: ${top
        .map((t) => `${t.service || 'unknown service'} (${providerLabel(t.provider)}) ${formatCost(num(t.cost))}`)
        .join(', ')}.`,
      savings: null,
      severity: untagged / usage >= 0.2 ? 'warning' : 'info',
      href: '/cost/allocation',
    });
  }

  try {
    const report = await unallocatedReport(ctx, { from, to: last });
    if (report.total > 0 && report.unallocatedTeam / report.total >= UNALLOCATED_SHARE) {
      out.push({
        id: 'unallocated',
        kind: 'unallocated',
        title: `Allocate ${formatCost(report.unallocatedTeam)} of spend to teams`,
        detail: `${Math.round((report.unallocatedTeam / report.total) * 100)}% of the last 30 days is not owned by a team, so budgets and showback miss it. The unallocated report lists the accounts and tag keys to write rules for.`,
        savings: null,
        severity: report.unallocatedTeam / report.total >= 0.3 ? 'warning' : 'info',
        href: '/cost/allocation',
      });
    }
  } catch (err) {
    warnings.push(`Unallocated cost could not be read: ${errorMessage(err)}`);
  }

  for (const a of await listAnomalies(ctx, { status: 'open', limit: 20 })) {
    out.push({
      id: `anomaly:${a.id}`,
      kind: 'anomaly',
      title: `Investigate the ${a.service || 'cost'} increase${a.accountName || a.billingAccountId ? ` in ${a.accountName || a.billingAccountId}` : ''}`,
      detail: `${formatCost(a.actual)} on ${formatBucket(a.day, 'day')} against ${formatCost(a.expected)} expected${a.contributors[0] ? `; the largest contributor is ${a.contributors[0].resourceId ? shortResourceId(a.contributors[0].resourceId) : a.contributors[0].usageType}` : ''}. If it continues it adds about ${formatCost(a.delta * 30)} a month.`,
      savings: a.delta > 0 ? a.delta * 30 : null,
      severity: 'high',
      href: `/cost/anomalies/${a.id}`,
    });
  }

  try {
    out.push(...(await hostRecommendations(ctx, last, warnings)));
  } catch (err) {
    warnings.push(`Host recommendations failed: ${errorMessage(err)}`);
  }

  if (warnings.length) ctx.log.warn('cost: recommendations incomplete', { warnings });
  return { recommendations: sortRecommendations(out), coverage };
}

function sortRecommendations(out: CostRecommendation[]): CostRecommendation[] {
  const rank = { high: 0, warning: 1, info: 2 };
  return out.sort((a, b) => (b.savings ?? -1) - (a.savings ?? -1) || rank[a.severity] - rank[b.severity]);
}
