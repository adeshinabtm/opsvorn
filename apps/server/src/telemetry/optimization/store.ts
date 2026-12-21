// Rightsizing persistence: settings, row mappers and the read models behind the API (workload list
// and detail, nodes and pools, runs, changes, overview).
import { and, asc, desc, eq, inArray, ne, sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import {
  rightsizingChanges,
  rightsizingNodes,
  rightsizingRecommendations,
  rightsizingRuns,
  rightsizingSettings,
  rightsizingSnapshots,
  users,
} from '../../db/schema';
import { notFound } from '../../lib/util';
import {
  DEFAULT_OPT_SETTINGS,
  type ApplyMethod,
  type ChangeStatus,
  type NodeInfo,
  type NodePool,
  type OptChange,
  type OptMode,
  type OptOverview,
  type OptRisk,
  type OptRun,
  type OptSettings,
  type OptSnapshot,
  type RecommendationStatus,
  type UsageMarker,
  type Verification,
  type VerificationStatus,
  type WorkloadAction,
  type WorkloadDetail,
  type WorkloadKind,
  type WorkloadListResponse,
  type WorkloadRecommendation,
} from '../../shared/optimization';
import { openValue, sealValue } from '../intake/secrets';

export type RecRow = typeof rightsizingRecommendations.$inferSelect;
export type ChangeRow = typeof rightsizingChanges.$inferSelect;
export type RunRow = typeof rightsizingRuns.$inferSelect;
export type NodeRow = typeof rightsizingNodes.$inferSelect;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

// ---------------------------------------------------------------- settings

const SETTINGS_ID = 'default';

type StoredSettings = Partial<Omit<OptSettings, 'pullRequest'>> & { pullRequest?: Partial<OptSettings['pullRequest']> };
export type SettingsPatch = StoredSettings;

function mergeSettings(stored: Record<string, unknown>, tokenSet: boolean): OptSettings {
  const base = DEFAULT_OPT_SETTINGS;
  const out: Record<string, unknown> = { ...base, channelIds: [...base.channelIds] };
  for (const k of Object.keys(base)) if (k !== 'pullRequest' && stored[k] !== undefined && stored[k] !== null) out[k] = stored[k];
  // alertServiceId may be stored as null on purpose.
  if (Object.hasOwn(stored, 'alertServiceId')) out.alertServiceId = (stored.alertServiceId as string | null) ?? null;
  const pr = (stored.pullRequest ?? {}) as Record<string, unknown>;
  out.pullRequest = { ...base.pullRequest, ...pr, tokenSet };
  return out as unknown as OptSettings;
}

async function settingsRow(ctx: Ctx) {
  const [row] = await ctx.db.select().from(rightsizingSettings).where(eq(rightsizingSettings.id, SETTINGS_ID));
  return row ?? null;
}

export async function getSettings(ctx: Ctx): Promise<OptSettings> {
  const row = await settingsRow(ctx);
  return mergeSettings(row?.settings ?? {}, !!row?.githubToken);
}

/** Saves a partial update. `githubToken`: undefined keeps it, '' or null clears it. */
export async function saveSettings(ctx: Ctx, patch: SettingsPatch, githubToken: string | null | undefined, userId: string | null): Promise<OptSettings> {
  const row = await settingsRow(ctx);
  const current = mergeSettings(row?.settings ?? {}, false);
  const { pullRequest, ...rest } = patch;
  const next: Record<string, unknown> = { ...current, ...rest, pullRequest: { ...current.pullRequest, ...(pullRequest ?? {}) } };
  delete (next.pullRequest as Record<string, unknown>).tokenSet;
  const token = githubToken === undefined ? (row?.githubToken ?? null) : githubToken ? sealValue(ctx.secret, githubToken) : null;
  await ctx.db
    .insert(rightsizingSettings)
    .values({ id: SETTINGS_ID, settings: next, githubToken: token, updatedBy: userId, updatedAt: new Date() })
    .onConflictDoUpdate({ target: rightsizingSettings.id, set: { settings: next, githubToken: token, updatedBy: userId, updatedAt: new Date() } });
  return getSettings(ctx);
}

export async function githubToken(ctx: Ctx): Promise<string | null> {
  const row = await settingsRow(ctx);
  if (!row?.githubToken) return null;
  try {
    return openValue(ctx.secret, row.githubToken);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- mappers

export interface RecBody {
  containers: WorkloadRecommendation['containers'];
  scaling: WorkloadRecommendation['scaling'];
  replicas: WorkloadRecommendation['replicas'];
  idle: WorkloadRecommendation['idle'];
  cost: WorkloadRecommendation['cost'];
  riskReasons: string[];
  sparkline: number[];
}

export function toRecommendation(r: RecRow): WorkloadRecommendation {
  const b = (r.body ?? {}) as Partial<RecBody>;
  return {
    id: r.id,
    key: r.key,
    runId: r.runId,
    cluster: r.cluster,
    namespace: r.namespace,
    kind: r.kind as WorkloadKind,
    name: r.name,
    labels: r.labels ?? {},
    service: r.service,
    pool: r.pool,
    action: r.action as WorkloadAction,
    status: r.status as RecommendationStatus,
    mode: r.mode as OptMode,
    policyId: r.policyId,
    policyName: r.policyName,
    containers: b.containers ?? [],
    scaling: b.scaling ?? null,
    replicas: b.replicas ?? { current: null, recommended: null },
    idle: b.idle ?? null,
    cost: b.cost ?? { current: 0, recommended: 0, savings: r.savings },
    risk: r.risk as OptRisk,
    riskReasons: b.riskReasons ?? [],
    confidence: r.confidence,
    summary: r.summary,
    dataDays: r.dataDays,
    windowDays: r.windowDays,
    efficiency: r.efficiency,
    sparkline: b.sparkline ?? [],
    computedAt: r.computedAt.toISOString(),
    appliedAt: iso(r.appliedAt),
    dismissedAt: iso(r.dismissedAt),
    dismissReason: r.dismissReason,
  };
}

export function toVerification(r: ChangeRow): Verification {
  const v = (r.verification ?? {}) as Partial<Verification>;
  return {
    status: r.verifyStatus as VerificationStatus,
    windowHours: v.windowHours ?? 24,
    until: iso(r.verifyUntil) ?? r.appliedAt.toISOString(),
    checkedAt: v.checkedAt ?? null,
    checks: v.checks ?? [],
    verdict: v.verdict ?? null,
  };
}

export function toChange(r: ChangeRow, names: Map<string, string> = new Map()): OptChange {
  return {
    id: r.id,
    key: r.key,
    recommendationId: r.recommendationId,
    cluster: r.cluster,
    namespace: r.namespace,
    kind: r.kind as WorkloadKind,
    name: r.name,
    method: r.method as ApplyMethod,
    status: r.status as ChangeStatus,
    containers: r.containers ?? [],
    replicas: r.replicas ?? null,
    monthlySavings: r.monthlySavings,
    note: r.note,
    appliedAt: r.appliedAt.toISOString(),
    appliedBy: r.appliedBy ? (names.get(r.appliedBy) ?? 'Unknown user') : null,
    verification: toVerification(r),
    alertId: r.alertId,
    revertOf: r.revertOf,
    revertedBy: r.revertedBy,
    pullRequest: r.pullRequest ?? null,
    artifact: r.artifact,
  };
}

export function toRun(r: RunRow): OptRun {
  return {
    id: r.id,
    trigger: r.trigger as OptRun['trigger'],
    status: r.status as OptRun['status'],
    startedAt: r.startedAt.toISOString(),
    finishedAt: iso(r.finishedAt),
    windowDays: r.windowDays,
    workloads: r.workloads,
    recommendations: r.recommendations,
    nodes: r.nodes,
    savings: r.savings,
    sources: r.sources ?? [],
    warnings: r.warnings ?? [],
    error: r.error,
  };
}

export const toNode = (r: NodeRow): NodeInfo => ({ ...(r.body as unknown as Omit<NodeInfo, 'id'>), id: r.id });

export function toSnapshot(r: typeof rightsizingSnapshots.$inferSelect): OptSnapshot {
  return {
    id: r.id,
    kind: r.kind as OptSnapshot['kind'],
    name: r.name,
    cluster: r.cluster,
    objects: r.objects,
    files: r.files,
    createdAt: r.createdAt.toISOString(),
    createdBy: r.createdBy,
  };
}

async function userNames(ctx: Ctx, ids: Array<string | null>): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter((i): i is string => !!i))];
  if (!list.length) return new Map();
  const found = await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, list));
  return new Map(found.map((u) => [u.id, u.name]));
}

// ---------------------------------------------------------------- reads

export interface RecommendationFilters {
  cluster?: string;
  namespace?: string;
  kind?: string;
  action?: string[];
  status?: string;
  risk?: string;
  q?: string;
  sort?: 'savings' | 'cost' | 'risk' | 'name' | 'efficiency' | 'confidence';
  limit?: number;
  offset?: number;
}

const t = rightsizingRecommendations;

/** Recommendation columns without the heavy profile. */
const listColumns = {
  id: t.id,
  key: t.key,
  runId: t.runId,
  cluster: t.cluster,
  namespace: t.namespace,
  kind: t.kind,
  name: t.name,
  labels: t.labels,
  service: t.service,
  pool: t.pool,
  action: t.action,
  status: t.status,
  mode: t.mode,
  policyId: t.policyId,
  policyName: t.policyName,
  risk: t.risk,
  confidence: t.confidence,
  savings: t.savings,
  efficiency: t.efficiency,
  dataDays: t.dataDays,
  windowDays: t.windowDays,
  summary: t.summary,
  body: t.body,
  history: t.history,
  computedAt: t.computedAt,
  appliedAt: t.appliedAt,
  dismissedAt: t.dismissedAt,
  dismissedBy: t.dismissedBy,
  dismissReason: t.dismissReason,
};

const asRow = (r: Omit<RecRow, 'profile'>): RecRow => ({ ...r, profile: null });

const riskRank = sql`case ${t.risk} when 'high' then 3 when 'medium' then 2 else 1 end`;

export async function listRecommendations(ctx: Ctx, f: RecommendationFilters = {}): Promise<WorkloadListResponse> {
  const where: SQL[] = [];
  if (f.cluster) where.push(eq(t.cluster, f.cluster));
  if (f.namespace) where.push(eq(t.namespace, f.namespace));
  if (f.kind) where.push(eq(t.kind, f.kind));
  if (f.action?.length) where.push(inArray(t.action, f.action));
  if (f.status && f.status !== 'all') where.push(eq(t.status, f.status));
  if (f.risk) where.push(eq(t.risk, f.risk));
  if (f.q?.trim()) {
    const like = `%${f.q.trim().toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(sql`(lower(${t.name}) like ${like} or lower(${t.namespace}) like ${like} or lower(coalesce(${t.service}, '')) like ${like})`);
  }
  const cond = where.length ? and(...where) : undefined;
  const order =
    f.sort === 'name'
      ? [asc(t.namespace), asc(t.name)]
      : f.sort === 'risk'
        ? [desc(riskRank), desc(t.savings)]
        : f.sort === 'efficiency'
          ? [sql`${t.efficiency} asc nulls last`, desc(t.savings)]
          : f.sort === 'confidence'
            ? [desc(t.confidence), desc(t.savings)]
            : f.sort === 'cost'
              ? [sql`coalesce((${t.body}->'cost'->>'current')::float8, 0) desc`, asc(t.name)]
              : [desc(t.savings), asc(t.name)];
  const limit = Math.min(Math.max(f.limit ?? 100, 1), 500);
  const [list, [{ total } = { total: 0 }], clusters, namespaces] = await Promise.all([
    ctx.db
      .select(listColumns)
      .from(t)
      .where(cond)
      .orderBy(...order)
      .limit(limit)
      .offset(Math.max(f.offset ?? 0, 0)),
    ctx.db.select({ total: sql<number>`count(*)::int` }).from(t).where(cond),
    ctx.db.selectDistinct({ v: t.cluster }).from(t).orderBy(asc(t.cluster)),
    ctx.db
      .selectDistinct({ v: t.namespace })
      .from(t)
      .where(f.cluster ? eq(t.cluster, f.cluster) : undefined)
      .orderBy(asc(t.namespace)),
  ]);
  return {
    workloads: list.map((r) => toRecommendation(asRow(r))),
    total: Number(total),
    clusters: clusters.map((c) => c.v),
    namespaces: namespaces.map((n) => n.v),
  };
}

export async function recommendationRow(ctx: Ctx, id: string): Promise<RecRow> {
  const [row] = await ctx.db.select().from(t).where(eq(t.id, id));
  if (!row) throw notFound('Recommendation');
  return row;
}

export const getRecommendation = async (ctx: Ctx, id: string) => toRecommendation(await recommendationRow(ctx, id));

export async function changesFor(ctx: Ctx, key: string, limit = 20): Promise<OptChange[]> {
  const list = await ctx.db.select().from(rightsizingChanges).where(eq(rightsizingChanges.key, key)).orderBy(desc(rightsizingChanges.appliedAt)).limit(limit);
  const names = await userNames(ctx, list.map((c) => c.appliedBy));
  return list.map((c) => toChange(c, names));
}

export async function getWorkloadDetail(ctx: Ctx, id: string): Promise<WorkloadDetail> {
  const row = await recommendationRow(ctx, id);
  const changes = await changesFor(ctx, row.key);
  const stored = (row.profile ?? {}) as Partial<WorkloadDetail['profile']>;
  const profile: WorkloadDetail['profile'] = {
    from: stored.from ?? Date.now() - row.windowDays * 86_400_000,
    to: stored.to ?? row.computedAt.getTime(),
    containers: stored.containers ?? [],
    markers: [...(stored.markers ?? [])],
  };
  for (const c of changes) {
    const at = Date.parse(c.appliedAt);
    if (at < profile.from || at > profile.to || c.status === 'proposed') continue;
    if (profile.markers.some((m) => m.kind === 'change' && m.at === at)) continue;
    profile.markers.push({ at, kind: 'change', container: null, label: c.revertOf ? 'Reverted' : `Applied (${c.method.replace('_', ' ')})` } satisfies UsageMarker);
  }
  profile.markers.sort((a, b) => a.at - b.at);
  return {
    recommendation: toRecommendation(row),
    profile,
    changes,
    history: (row.history ?? []).map((h) => ({ ...h, action: h.action as WorkloadAction })),
  };
}

export interface ChangeFilters {
  status?: string;
  verify?: string;
  cluster?: string;
  key?: string;
  limit?: number;
}

export async function listChanges(ctx: Ctx, f: ChangeFilters = {}): Promise<OptChange[]> {
  const c = rightsizingChanges;
  const where: SQL[] = [];
  if (f.status) where.push(eq(c.status, f.status));
  if (f.verify) where.push(eq(c.verifyStatus, f.verify));
  if (f.cluster) where.push(eq(c.cluster, f.cluster));
  if (f.key) where.push(eq(c.key, f.key));
  const list = await ctx.db
    .select()
    .from(c)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(c.appliedAt))
    .limit(Math.min(Math.max(f.limit ?? 100, 1), 500));
  const names = await userNames(ctx, list.map((x) => x.appliedBy));
  return list.map((x) => toChange(x, names));
}

export async function changeRow(ctx: Ctx, id: string): Promise<ChangeRow> {
  const [row] = await ctx.db.select().from(rightsizingChanges).where(eq(rightsizingChanges.id, id));
  if (!row) throw notFound('Change');
  return row;
}

export async function getChange(ctx: Ctx, id: string): Promise<OptChange> {
  const row = await changeRow(ctx, id);
  return toChange(row, await userNames(ctx, [row.appliedBy]));
}

export async function listRuns(ctx: Ctx, limit = 20): Promise<OptRun[]> {
  const list = await ctx.db.select().from(rightsizingRuns).orderBy(desc(rightsizingRuns.startedAt)).limit(Math.min(Math.max(limit, 1), 200));
  return list.map(toRun);
}

export async function getRun(ctx: Ctx, id: string): Promise<OptRun> {
  const [row] = await ctx.db.select().from(rightsizingRuns).where(eq(rightsizingRuns.id, id));
  if (!row) throw notFound('Run');
  return toRun(row);
}

export async function latestRunRow(ctx: Ctx, okOnly = false): Promise<RunRow | null> {
  const [row] = await ctx.db
    .select()
    .from(rightsizingRuns)
    .where(okOnly ? eq(rightsizingRuns.status, 'ok') : undefined)
    .orderBy(desc(rightsizingRuns.startedAt))
    .limit(1);
  return row ?? null;
}

export async function listNodes(ctx: Ctx, f: { cluster?: string; pool?: string; state?: string } = {}): Promise<{ nodes: NodeInfo[]; pools: NodePool[]; currency: string }> {
  const n = rightsizingNodes;
  const where: SQL[] = [];
  if (f.cluster) where.push(eq(n.cluster, f.cluster));
  if (f.pool) where.push(eq(n.pool, f.pool));
  if (f.state) where.push(eq(n.state, f.state));
  const [list, run] = await Promise.all([
    ctx.db
      .select()
      .from(n)
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(n.savings), asc(n.cluster), asc(n.pool), asc(n.name))
      .limit(2000),
    latestRunRow(ctx, true),
  ]);
  const pools = (run?.pools ?? []).filter((p) => (!f.cluster || p.cluster === f.cluster) && (!f.pool || p.pool === f.pool));
  return { nodes: list.map(toNode), pools, currency: run?.currency ?? 'USD' };
}

export async function listSnapshots(ctx: Ctx, kind?: string): Promise<OptSnapshot[]> {
  const s = rightsizingSnapshots;
  const list = await ctx.db
    .select({
      id: s.id,
      kind: s.kind,
      name: s.name,
      cluster: s.cluster,
      objects: s.objects,
      files: s.files,
      createdBy: s.createdBy,
      createdAt: s.createdAt,
    })
    .from(s)
    .where(kind ? eq(s.kind, kind) : undefined)
    .orderBy(desc(s.createdAt))
    .limit(100);
  return list.map((r) => toSnapshot({ ...r, content: {} }));
}

const OVER: WorkloadAction[] = ['downsize'];
const UNDER: WorkloadAction[] = ['upsize'];

export async function overview(ctx: Ctx): Promise<OptOverview> {
  const [runRow, okRun, recRows, nodeStates, changeRows] = await Promise.all([
    latestRunRow(ctx),
    latestRunRow(ctx, true),
    ctx.db.select(listColumns).from(t).where(ne(t.status, 'dismissed')),
    ctx.db.select({ cluster: rightsizingNodes.cluster, state: rightsizingNodes.state }).from(rightsizingNodes),
    ctx.db
      .select({ status: rightsizingChanges.status, verify: rightsizingChanges.verifyStatus, savings: rightsizingChanges.monthlySavings, revertOf: rightsizingChanges.revertOf })
      .from(rightsizingChanges),
  ]);
  const recs = recRows.map((r) => toRecommendation(asRow(r)));
  const analysed = recs.filter((r) => r.action !== 'excluded');
  const open = analysed.filter((r) => r.status === 'open');
  const requested = { cpu: 0, memory: 0, monthly: 0 };
  const recommended = { cpu: 0, memory: 0, monthly: 0 };
  let effNum = 0;
  let effDen = 0;
  for (const r of analysed) {
    const cur = r.replicas.current ?? 1;
    const next = r.status === 'open' ? (r.replicas.recommended ?? cur) : cur;
    for (const c of r.containers) {
      requested.cpu += (c.current.requests.cpu ?? 0) * cur;
      requested.memory += (c.current.requests.memory ?? 0) * cur;
      const target = r.status === 'open' && r.action !== 'insufficient_data' && r.action !== 'none' ? c.recommended.requests : c.current.requests;
      recommended.cpu += (target.cpu ?? 0) * next;
      recommended.memory += (target.memory ?? 0) * next;
    }
    requested.monthly += r.cost.current;
    recommended.monthly += r.status === 'open' ? r.cost.recommended : r.cost.current;
    if (r.efficiency !== null && r.cost.current > 0) {
      effNum += r.efficiency * r.cost.current;
      effDen += r.cost.current;
    }
  }
  const round2 = (v: number) => Math.round(v * 100) / 100;
  const isOver = (r: WorkloadRecommendation) => OVER.includes(r.action) || (r.action === 'resize' && r.cost.savings >= 0);
  const isUnder = (r: WorkloadRecommendation) => UNDER.includes(r.action) || (r.action === 'resize' && r.cost.savings < 0);
  const pools = okRun?.pools ?? [];
  const rank = { high: 3, medium: 2, low: 1 } as const;
  const verified = changeRows.filter((c) => c.status === 'applied' && !c.revertOf);
  return {
    lastRun: runRow ? toRun(runRow) : null,
    currency: okRun?.currency ?? runRow?.currency ?? 'USD',
    potentialSavings: round2(open.reduce((s, r) => s + Math.max(0, r.cost.savings), 0)),
    addedCost: round2(open.reduce((s, r) => s + Math.max(0, -r.cost.savings), 0)),
    efficiency: effDen > 0 ? Math.round((effNum / effDen) * 1000) / 1000 : null,
    workloads: analysed.length,
    overProvisioned: open.filter(isOver).length,
    underProvisioned: open.filter(isUnder).length,
    idle: open.filter((r) => r.action === 'idle').length,
    insufficientData: analysed.filter((r) => r.action === 'insufficient_data').length,
    highRisk: open.filter((r) => r.risk === 'high' && r.action !== 'none').length,
    nodeSavings: round2(pools.reduce((s, p) => s + p.savings, 0)),
    idleNodes: nodeStates.filter((n) => n.state === 'idle').length,
    requested: { cpu: round2(requested.cpu), memory: Math.round(requested.memory), monthly: round2(requested.monthly) },
    recommended: { cpu: round2(recommended.cpu), memory: Math.round(recommended.memory), monthly: round2(recommended.monthly) },
    top: open
      .filter((r) => r.cost.savings > 0)
      .sort((a, b) => b.cost.savings - a.cost.savings)
      .slice(0, 6),
    atRisk: open
      .filter((r) => isUnder(r) || (r.risk === 'high' && r.action !== 'downsize' && r.action !== 'none'))
      .sort((a, b) => rank[b.risk] - rank[a.risk] || a.cost.savings - b.cost.savings)
      .slice(0, 6),
    pools,
    changes: {
      applied: verified.length,
      watching: verified.filter((c) => c.verify === 'watching').length,
      ok: verified.filter((c) => c.verify === 'ok').length,
      regressed: verified.filter((c) => c.verify === 'regressed').length,
      savings: round2(verified.reduce((s, c) => s + c.savings, 0)),
    },
    clusters: [...new Set([...recs.map((r) => r.cluster), ...nodeStates.map((n) => n.cluster)])].sort(),
  };
}
