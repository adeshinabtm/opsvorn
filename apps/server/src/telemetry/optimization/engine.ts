// Rightsizing runs: inventory, then usage, then prices, then a recommendation per workload (with
// its policy), node and pool analysis, all persisted with history. Runs are single-flight per
// instance and never throw: failures end in a failed run row.
import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { rightsizingChanges, rightsizingNodes, rightsizingRecommendations, rightsizingRuns } from '../../db/schema';
import { errorMessage } from '../../lib/util';
import {
  workloadKey,
  type ContainerProfile,
  type OptPolicy,
  type OptRun,
  type OptSettings,
  type RecommendationStatus,
  type Resources,
  type UsageMarker,
  type WorkloadDetail,
} from '../../shared/optimization';
import { proposeChange } from './apply';
import { currentInventorySource } from './inventory';
import { analyzeNodes, priceNodeOf, type NodeInput } from './nodes';
import { listPolicies, policyFor } from './policies';
import { currentPriceSource, type Pricer } from './pricing';
import { recommendWorkload, resolveConfig, type UnitPrice, type WorkloadDraft } from './recommend';
import { hourly, round } from './stats';
import { getSettings, toRecommendation, toRun, type RecBody } from './store';
import { nodeKey, type Inventory, type InvNode, type InvWorkload, type NodeUsage, type UsageRange, type WorkloadUsage } from './types';
import { currentUsageSource } from './usage';

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Usage resolution of a run. */
export const STEP_MS = 15 * 60_000;
const MAX_WARNINGS = 50;
const HISTORY = 30;
const ACTIONABLE = new Set(['downsize', 'upsize', 'resize', 'idle']);

export interface RunOptions {
  trigger: OptRun['trigger'];
  /** Evaluation time (tests and the demo pin it). */
  now?: number;
}

interface Started {
  id: string;
  done: Promise<OptRun>;
}

const inflight = new WeakMap<Ctx, Promise<Started>>();

/** Starts a run unless one is already going in this instance; `done` settles when it finishes. */
export function startRun(ctx: Ctx, opts: RunOptions): Promise<Started> {
  const current = inflight.get(ctx);
  if (current) return current;
  const started = (async (): Promise<Started> => {
    const settings = await getSettings(ctx);
    const now = opts.now ?? Date.now();
    await ctx.db
      .update(rightsizingRuns)
      .set({ status: 'failed', error: 'Interrupted', finishedAt: new Date() })
      .where(and(eq(rightsizingRuns.status, 'running'), lt(rightsizingRuns.startedAt, new Date(Date.now() - 2 * HOUR))));
    const [row] = await ctx.db.insert(rightsizingRuns).values({ trigger: opts.trigger, status: 'running', windowDays: settings.windowDays }).returning();
    const done = execute(ctx, row!.id, settings, now).finally(() => inflight.delete(ctx));
    return { id: row!.id, done };
  })();
  inflight.set(ctx, started);
  started.catch(() => inflight.delete(ctx));
  return started;
}

/** Runs the whole analysis and resolves with the finished run. */
export async function runRightsizing(ctx: Ctx, opts: RunOptions): Promise<OptRun> {
  return (await startRun(ctx, opts)).done;
}

export const runInProgress = (ctx: Ctx) => inflight.has(ctx);

async function execute(ctx: Ctx, runId: string, settings: OptSettings, now: number): Promise<OptRun> {
  const warnings: string[] = [];
  const warn = (w: string) => {
    if (warnings.length < MAX_WARNINGS) warnings.push(w);
  };
  try {
    const inventorySource = currentInventorySource();
    const usageSource = currentUsageSource();
    const priceSource = currentPriceSource();
    const from = now - settings.windowDays * DAY;
    const policies = await listPolicies(ctx);

    const inv = await inventorySource.inventory(ctx, { from, to: now });
    inv.warnings.forEach(warn);
    const seen = new Set<string>();
    const plans = inv.workloads
      .filter((w) => {
        const key = workloadKey(w);
        if (seen.has(key)) return false;
        seen.add(key);
        return w.containers.length > 0;
      })
      .map((w) => ({ w, key: workloadKey(w), policy: policyFor(policies, w) }));

    const range: UsageRange = { from, to: now, stepMs: STEP_MS, idleFrom: now - settings.idleDays * DAY };
    const analysed = plans.filter((p) => !p.policy?.exclude).map((p) => p.w);
    let usage = new Map<string, WorkloadUsage>();
    if (analysed.length) {
      const res = await usageSource.workloads(ctx, analysed, range);
      usage = res.usage;
      res.warnings.forEach(warn);
    }
    let nodeUsage = new Map<string, NodeUsage>();
    if (inv.nodes.length) {
      try {
        nodeUsage = await usageSource.nodes(ctx, inv.nodes, range);
      } catch (err) {
        warn(`nodes: ${errorMessage(err)}`);
      }
    }
    const pricer = await priceSource.prepare(ctx, inv.nodes.map(priceNodeOf));
    const unitFor = poolPricing(inv.nodes, pricer);

    // ---- workloads
    const r = rightsizingRecommendations;
    const existing = new Map(
      (
        await ctx.db
          .select({ id: r.id, key: r.key, cluster: r.cluster, status: r.status, action: r.action, body: r.body, history: r.history, appliedAt: r.appliedAt })
          .from(r)
      ).map((e) => [e.key, e]),
    );
    const appliedChanges = await ctx.db
      .select({ key: rightsizingChanges.key, containers: rightsizingChanges.containers, appliedAt: rightsizingChanges.appliedAt })
      .from(rightsizingChanges)
      .where(and(eq(rightsizingChanges.status, 'applied'), gte(rightsizingChanges.appliedAt, new Date(from))));
    const computedAt = new Date(now);
    let recommendations = 0;
    let savings = 0;
    const proposals: Array<{ id: string; policy: OptPolicy | null }> = [];
    for (const plan of plans) {
      const { w, key, policy } = plan;
      const cfg = resolveConfig(settings, policy, w.labels);
      const u = policy?.exclude ? null : (usage.get(key) ?? null);
      const batch = w.kind === 'CronJob' || w.kind === 'Job';
      let draft = recommendWorkload(w, u, cfg, { from, to: now, stepMs: STEP_MS, batch }, unitFor(w), {
        idleCpuCores: settings.idleCpuCores,
        idleDays: settings.idleDays,
      });
      if (policy?.exclude) draft = excludedDraft(draft, policy);
      const prev = existing.get(key);
      const prevBody = (prev?.body ?? {}) as Partial<RecBody>;
      let status: RecommendationStatus = 'open';
      let appliedAt: Date | null = null;
      let keepDismissal = false;
      if (prev?.status === 'dismissed' && prev.action === draft.action) {
        status = 'dismissed';
        keepDismissal = true;
      } else if (prev?.status === 'applied' && (draft.action === 'none' || sameTargets(prevBody, draft))) {
        status = 'applied';
        appliedAt = prev.appliedAt;
      }
      const body: RecBody = {
        containers: draft.containers,
        scaling: draft.scaling,
        replicas: draft.replicas,
        idle: draft.idle,
        cost: draft.cost,
        riskReasons: draft.riskReasons,
        sparkline: draft.sparkline,
      };
      const history = [...(prev?.history ?? []), { computedAt: computedAt.toISOString(), savings: draft.cost.savings, action: draft.action, runId }].slice(-HISTORY);
      const profile = buildProfile(w, u, from, now, cfg.throttlingThreshold, appliedChanges.filter((c) => c.key === key));
      const values = {
        key,
        runId,
        cluster: w.cluster,
        namespace: w.namespace,
        kind: w.kind,
        name: w.name,
        labels: w.labels,
        service: w.service,
        pool: w.pool,
        action: draft.action,
        status,
        mode: cfg.mode,
        policyId: policy?.id ?? null,
        policyName: policy?.name ?? null,
        risk: draft.risk,
        confidence: draft.confidence,
        savings: draft.cost.savings,
        efficiency: draft.efficiency,
        dataDays: draft.dataDays,
        windowDays: settings.windowDays,
        summary: draft.summary,
        body: body as unknown as Record<string, unknown>,
        profile: profile as unknown as Record<string, unknown>,
        history,
        computedAt,
        appliedAt,
      };
      const dismissal = keepDismissal ? {} : { dismissedAt: null, dismissedBy: null, dismissReason: null };
      const [row] = await ctx.db
        .insert(r)
        .values({ ...values, ...dismissal })
        .onConflictDoUpdate({ target: r.key, set: { ...values, ...dismissal } })
        .returning({ id: r.id });
      if (status === 'open' && ACTIONABLE.has(draft.action)) {
        recommendations++;
        savings += Math.max(0, draft.cost.savings);
      }
      const autoApply = policy ? policy.autoApply : settings.autoApply;
      if (autoApply === 'dry_run' && status === 'open' && draft.action === 'downsize' && draft.risk === 'low' && draft.confidence >= 0.6) {
        proposals.push({ id: row!.id, policy });
      }
    }
    // Workloads gone from a cluster that is still reported, and clusters silent for long, drop out.
    const clusters = new Set(plans.map((p) => p.w.cluster));
    const stale = [...existing.values()].filter((e) => clusters.has(e.cluster) && !seen.has(e.key)).map((e) => e.id);
    for (let i = 0; i < stale.length; i += 500) await ctx.db.delete(r).where(inArray(r.id, stale.slice(i, i + 500)));
    await ctx.db.delete(r).where(lt(r.computedAt, new Date(now - Math.max(30, 2 * settings.windowDays) * DAY)));

    // ---- nodes and pools
    const inputs = nodeInputs(inv, usage, nodeUsage, now);
    const { nodes, pools } = analyzeNodes(inputs, pricer, settings);
    const n = rightsizingNodes;
    for (const d of nodes) {
      const values = { runId, cluster: d.cluster, pool: d.pool, name: d.name, state: d.state, savings: d.suggestion?.monthlySavings ?? 0, body: d as unknown as Record<string, unknown>, computedAt };
      await ctx.db.insert(n).values(values).onConflictDoUpdate({ target: [n.cluster, n.name], set: values });
    }
    const nodeClusters = [...new Set(inv.nodes.map((x) => x.cluster))];
    if (nodeClusters.length) {
      const keep = new Set(nodes.map((x) => nodeKey(x)));
      const old = await ctx.db.select({ id: n.id, cluster: n.cluster, name: n.name }).from(n).where(inArray(n.cluster, nodeClusters));
      const gone = old.filter((o) => !keep.has(nodeKey(o))).map((o) => o.id);
      for (let i = 0; i < gone.length; i += 500) await ctx.db.delete(n).where(inArray(n.id, gone.slice(i, i + 500)));
    }
    await ctx.db.delete(n).where(lt(n.computedAt, new Date(now - Math.max(30, 2 * settings.windowDays) * DAY)));

    // ---- dry-run auto-apply: record what would be applied, change nothing
    for (const p of proposals) {
      try {
        const [row] = await ctx.db.select().from(r).where(eq(r.id, p.id));
        if (row) await proposeChange(ctx, toRecommendation(row), now);
      } catch (err) {
        warn(`auto-apply dry run: ${errorMessage(err)}`);
      }
    }

    const [done] = await ctx.db
      .update(rightsizingRuns)
      .set({
        status: 'ok',
        finishedAt: new Date(),
        workloads: plans.length,
        recommendations,
        nodes: nodes.length,
        savings: round(savings),
        currency: pricer.currency,
        sources: [...new Set([...inv.sources, usageSource.name, priceSource.name])],
        warnings,
        pools,
      })
      .where(eq(rightsizingRuns.id, runId))
      .returning();
    ctx.log.info(`rightsizing: run ${runId} analysed ${plans.length} workloads and ${nodes.length} nodes, ${recommendations} recommendations`);
    return toRun(done!);
  } catch (err) {
    ctx.log.warn(`rightsizing: run ${runId} failed: ${errorMessage(err)}`);
    const [failed] = await ctx.db
      .update(rightsizingRuns)
      .set({ status: 'failed', finishedAt: new Date(), error: errorMessage(err).slice(0, 2000), warnings })
      .where(eq(rightsizingRuns.id, runId))
      .returning();
    return toRun(failed!);
  }
}

/**
 * Price of requests per workload: the most common instance type of its pool (else of its cluster),
 * averaged over its priced nodes so committed, spot and on-demand nodes blend.
 */
function poolPricing(nodes: InvNode[], pricer: Pricer): (w: InvWorkload) => UnitPrice {
  const pick = (list: InvNode[]): UnitPrice | null => {
    const groups = new Map<string, InvNode[]>();
    for (const node of list) {
      const k = node.instanceType ?? `${node.capacity.cpu}/${node.capacity.memory}`;
      groups.set(k, [...(groups.get(k) ?? []), node]);
    }
    const best = [...groups.values()].sort((a, b) => b.length - a.length)[0];
    if (!best) return null;
    const units = best.map(priceNodeOf).filter((n) => pricer.node(n)).map((n) => pricer.unit(n));
    if (!units.length) return pricer.unit(priceNodeOf(best[0]!));
    const origins = new Set(units.map((u) => u.origin));
    return {
      cpuHour: units.reduce((s, u) => s + u.cpuHour, 0) / units.length,
      gibHour: units.reduce((s, u) => s + u.gibHour, 0) / units.length,
      origin: origins.size === 1 ? units[0]!.origin : 'estimate',
    };
  };
  const cache = new Map<string, UnitPrice>();
  return (w) => {
    const k = `${w.cluster}\u0000${w.pool ?? ''}`;
    let price = cache.get(k);
    if (!price) {
      const inCluster = nodes.filter((x) => x.cluster === w.cluster);
      price = (w.pool ? pick(inCluster.filter((x) => x.pool === w.pool)) : null) ?? pick(inCluster) ?? pricer.unit(null);
      cache.set(k, price);
    }
    return price;
  };
}

function excludedDraft(d: WorkloadDraft, policy: OptPolicy): WorkloadDraft {
  return {
    ...d,
    action: 'excluded',
    containers: d.containers.map((c) => ({ ...c, recommended: c.current, guardrails: [{ kind: 'policy', resource: null, message: `Excluded by policy "${policy.name}".` }] })),
    scaling: null,
    idle: null,
    cost: { current: d.cost.current, recommended: d.cost.current, savings: 0 },
    risk: 'low',
    riskReasons: [],
    summary: `Excluded by policy "${policy.name}".`,
    replicas: { current: d.replicas.current, recommended: d.replicas.current },
  };
}

const specKey = (r: { requests: Resources; limits: Resources }) => `${r.requests.cpu}/${r.requests.memory}/${r.limits.cpu}/${r.limits.memory}`;

/** Same recommended requests, limits and replicas as the stored recommendation. */
function sameTargets(prev: Partial<RecBody>, draft: WorkloadDraft): boolean {
  if (!prev.containers || prev.containers.length !== draft.containers.length) return false;
  const before = new Map(prev.containers.map((c) => [c.name, specKey(c.recommended)]));
  if (!draft.containers.every((c) => before.get(c.name) === specKey(c.recommended))) return false;
  return (prev.replicas?.recommended ?? null) === (draft.replicas.recommended ?? null);
}

const r4 = (v: number | null) => (v === null ? null : round(v, 4));
const r0 = (v: number | null) => (v === null ? null : Math.round(v));

/** Hourly per-pod profile of each container with OOM, restart and throttling markers. */
export function buildProfile(
  w: InvWorkload,
  u: WorkloadUsage | null,
  from: number,
  to: number,
  throttlingThreshold: number,
  changes: Array<{ containers: Array<{ name: string; before: { requests: Resources; limits: Resources }; after: { requests: Resources; limits: Resources } }>; appliedAt: Date }> = [],
): WorkloadDetail['profile'] {
  const markers: UsageMarker[] = [];
  const multi = w.containers.length > 1;
  const sortedChanges = [...changes].sort((a, b) => a.appliedAt.getTime() - b.appliedAt.getTime());
  const containers = w.containers.map((c): ContainerProfile => {
    const cu = u?.containers.find((x) => x.name === c.name);
    const tag = multi ? `${c.name}: ` : '';
    const cpu = cu ? hourly(cu.pods.flatMap((p) => p.cpu), from, to).map(([t, a, m]): [number, number | null, number | null] => [t, r4(a), r4(m)]) : [];
    const memory = cu ? hourly(cu.pods.flatMap((p) => p.memory), from, to).map(([t, a, m]): [number, number | null, number | null] => [t, r0(a), r0(m)]) : [];
    const throttling = cu?.throttlingSeries.length ? hourly(cu.throttlingSeries, from, to).map(([t, a]): [number, number | null] => [t, r4(a)]) : [];
    if (cu) {
      const ooms = new Set(cu.oomTimes);
      for (const t of cu.oomTimes.slice(-30)) markers.push({ at: t, kind: 'oom', container: c.name, label: `${tag}OOM killed` });
      for (const t of cu.restartTimes.filter((x) => !ooms.has(x)).slice(-30)) markers.push({ at: t, kind: 'restart', container: c.name, label: `${tag}restarted` });
      let over = false;
      let episodes = 0;
      for (const [t, v] of throttling) {
        const now = v !== null && v > throttlingThreshold;
        if (now && !over && episodes < 20) {
          markers.push({ at: t, kind: 'throttle', container: c.name, label: `${tag}throttled ${Math.round((v ?? 0) * 100)}%` });
          episodes++;
        }
        over = now;
      }
    }
    // Requests and limits over the window: before the first applied change, then after each one.
    const specs: ContainerProfile['specs'] = [];
    const own = sortedChanges.map((ch) => ({ at: ch.appliedAt.getTime(), c: ch.containers.find((x) => x.name === c.name) })).filter((x) => x.c);
    if (own.length) {
      specs.push({ at: from, requests: own[0]!.c!.before.requests, limits: own[0]!.c!.before.limits });
      for (const o of own) specs.push({ at: o.at, requests: o.c!.after.requests, limits: o.c!.after.limits });
    } else {
      specs.push({ at: from, requests: c.requests, limits: c.limits });
    }
    return { name: c.name, cpu, memory, throttling, specs };
  });
  return { from, to, containers, markers: markers.sort((a, b) => a.at - b.at) };
}

/**
 * Node inputs: requests and pods from the inventory when it knows the placement, else estimated
 * from the node each workload pod reported at the end of the window.
 */
function nodeInputs(inv: Inventory, usage: Map<string, WorkloadUsage>, nodeUsage: Map<string, NodeUsage>, now: number): NodeInput[] {
  const byKey = new Map(inv.workloads.map((w) => [workloadKey(w), w]));
  const est = new Map<string, { requested: { cpu: number; memory: number }; pods: number; daemonOnly: boolean; workloads: Set<InvWorkload> }>();
  const placed = new Set<string>();
  for (const [key, u] of usage) {
    const w = byKey.get(key);
    if (!w) continue;
    const podCpu = w.containers.reduce((s, c) => s + (c.requests.cpu ?? 0), 0);
    const podMem = w.containers.reduce((s, c) => s + (c.requests.memory ?? 0), 0);
    const podNode = new Map<string, string>();
    for (const c of u.containers) {
      for (const p of c.pods) {
        if (!p.node) continue;
        const last = Math.max(p.cpu.at(-1)?.[0] ?? -Infinity, p.memory.at(-1)?.[0] ?? -Infinity);
        if (last < now - 2 * HOUR) continue;
        podNode.set(p.pod, p.node);
      }
    }
    for (const node of podNode.values()) {
      placed.add(w.cluster);
      const k = nodeKey({ cluster: w.cluster, name: node });
      const e = est.get(k) ?? { requested: { cpu: 0, memory: 0 }, pods: 0, daemonOnly: true, workloads: new Set<InvWorkload>() };
      e.requested.cpu += podCpu;
      e.requested.memory += podMem;
      e.pods++;
      if (w.kind !== 'DaemonSet') e.daemonOnly = false;
      e.workloads.add(w);
      est.set(k, e);
    }
  }
  return inv.nodes.map((node) => {
    const k = nodeKey(node);
    const e = est.get(k) ?? (placed.has(node.cluster) ? { requested: { cpu: 0, memory: 0 }, pods: 0, daemonOnly: true, workloads: new Set<InvWorkload>() } : null);
    const onNode = e?.workloads.size ? [...e.workloads] : inv.workloads.filter((w) => w.cluster === node.cluster && w.pool === node.pool);
    return {
      node,
      usage: nodeUsage.get(k) ?? null,
      requested: node.requested ?? (e ? { cpu: round(e.requested.cpu, 3), memory: e.requested.memory } : { cpu: null, memory: null }),
      pods: node.pods ?? e?.pods ?? 0,
      daemonOnly: node.daemonOnly ?? e?.daemonOnly ?? false,
      multiArch: onNode.length > 0 && onNode.every((w) => w.multiArch === true),
    };
  });
}

/** Run once the last successful run is older than `recomputeHours`. */
export async function runIfDue(ctx: Ctx, now = Date.now()): Promise<OptRun | null> {
  const settings = await getSettings(ctx);
  const [last] = await ctx.db
    .select({ startedAt: rightsizingRuns.startedAt, status: rightsizingRuns.status })
    .from(rightsizingRuns)
    .where(sql`${rightsizingRuns.status} <> 'failed' or ${rightsizingRuns.startedAt} > ${new Date(now - HOUR)}`)
    .orderBy(sql`${rightsizingRuns.startedAt} desc`)
    .limit(1);
  if (last && now - last.startedAt.getTime() < settings.recomputeHours * HOUR) return null;
  if (inflight.has(ctx)) return null;
  return runRightsizing(ctx, { trigger: 'schedule', now });
}
