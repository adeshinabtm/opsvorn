// Rightsizing policies: per cluster, namespace, label or workload overrides of the settings (mode,
// percentiles, headroom, minimums, CPU limit policy), exclusions and dry-run auto-apply. The
// enabled policy with the lowest priority number that matches a workload wins.
import { asc } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { rightsizingPolicies } from '../../db/schema';
import type { OptPolicy, OptPolicyInput, PolicyMatch, WorkloadRef } from '../../shared/optimization';

type PolicyRow = typeof rightsizingPolicies.$inferSelect;

export const OVERRIDE_KEYS = [
  'mode',
  'cpuPercentile',
  'memoryPercentile',
  'cpuHeadroomPct',
  'memoryHeadroomPct',
  'minCpu',
  'minMemory',
  'cpuLimitPolicy',
  'cpuLimitRatio',
] as const;

export function toPolicy(r: PolicyRow): OptPolicy {
  const o = r.overrides ?? {};
  const val = <K extends (typeof OVERRIDE_KEYS)[number]>(k: K) => (o[k] ?? null) as OptPolicy[K];
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    priority: r.priority,
    match: r.match ?? {},
    exclude: r.exclude,
    mode: val('mode'),
    cpuPercentile: val('cpuPercentile'),
    memoryPercentile: val('memoryPercentile'),
    cpuHeadroomPct: val('cpuHeadroomPct'),
    memoryHeadroomPct: val('memoryHeadroomPct'),
    minCpu: val('minCpu'),
    minMemory: val('minMemory'),
    cpuLimitPolicy: val('cpuLimitPolicy'),
    cpuLimitRatio: val('cpuLimitRatio'),
    autoApply: r.autoApply === 'dry_run' ? 'dry_run' : 'off',
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

const cleanList = (v: string[] | undefined) => {
  const out = (v ?? []).map((s) => s.trim()).filter(Boolean);
  return out.length ? out : undefined;
};

export function cleanMatch(m: PolicyMatch): PolicyMatch {
  const out: PolicyMatch = {};
  const clusters = cleanList(m.clusters);
  const namespaces = cleanList(m.namespaces);
  const workloads = cleanList(m.workloads);
  if (clusters) out.clusters = clusters;
  if (namespaces) out.namespaces = namespaces;
  if (workloads) out.workloads = workloads;
  const labels = Object.entries(m.labels ?? {}).filter(([k]) => k.trim());
  if (labels.length) out.labels = Object.fromEntries(labels.map(([k, v]) => [k.trim(), String(v).trim()]));
  return out;
}

/** Column values for an insert or update. */
export function policyValues(input: OptPolicyInput) {
  const overrides: Record<string, unknown> = {};
  for (const k of OVERRIDE_KEYS) if (input[k] !== null && input[k] !== undefined) overrides[k] = input[k];
  return {
    name: input.name.trim(),
    enabled: input.enabled,
    priority: input.priority,
    match: cleanMatch(input.match),
    exclude: input.exclude,
    overrides,
    autoApply: input.autoApply,
  };
}

const globCache = new Map<string, RegExp>();

/** `*` matches any run of characters, `?` one character; everything else is literal. */
export function globMatch(glob: string, value: string): boolean {
  let re = globCache.get(glob);
  if (!re) {
    re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
    if (globCache.size > 500) globCache.clear();
    globCache.set(glob, re);
  }
  return re.test(value);
}

export function policyMatches(match: PolicyMatch, w: WorkloadRef & { labels: Record<string, string> }): boolean {
  if (match.clusters?.length && !match.clusters.some((g) => globMatch(g, w.cluster))) return false;
  if (match.namespaces?.length && !match.namespaces.some((g) => globMatch(g, w.namespace))) return false;
  if (match.workloads?.length && !match.workloads.some((g) => globMatch(g, w.name))) return false;
  for (const [k, v] of Object.entries(match.labels ?? {})) if (w.labels[k] !== v) return false;
  return true;
}

export async function listPolicies(ctx: Ctx): Promise<OptPolicy[]> {
  const list = await ctx.db.select().from(rightsizingPolicies).orderBy(asc(rightsizingPolicies.priority), asc(rightsizingPolicies.createdAt));
  return list.map(toPolicy);
}

/** The first enabled policy (by priority) that matches. */
export const policyFor = (policies: OptPolicy[], w: WorkloadRef & { labels: Record<string, string> }) =>
  policies.find((p) => p.enabled && policyMatches(p.match, w)) ?? null;
