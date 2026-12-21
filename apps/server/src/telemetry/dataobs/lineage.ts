// Lineage reads: the job ↔ dataset graph around a node (or the whole estate), column lineage, and
// downstream impact (what breaks, and who owns it, when a job fails or a dataset goes bad).
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { dataobsColumnLineage, dataobsDatasets, dataobsIssues, dataobsJobs, dataobsLineageEdges } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { datasetShortName, globMatch, jobShortName, type DataRunState, type ImpactEntry, type ImpactResult, type LineageEdge, type LineageGraph, type LineageNode } from '../../shared/dataobs';
import { DAY } from './util';

type JobRow = typeof dataobsJobs.$inferSelect;
type DatasetRow = typeof dataobsDatasets.$inferSelect;

export const jobNode = (id: string) => `job:${id}`;
export const datasetNode = (id: string) => `dataset:${id}`;

export function parseNodeId(nodeId: string): { kind: 'job' | 'dataset'; id: string } | null {
  const m = /^(job|dataset):([0-9a-f-]{36})$/i.exec(nodeId.trim());
  return m ? { kind: m[1]!.toLowerCase() as 'job' | 'dataset', id: m[2]!.toLowerCase() } : null;
}

async function openIssueEntities(ctx: Ctx): Promise<Set<string>> {
  const list = await ctx.db.select({ entityId: dataobsIssues.entityId }).from(dataobsIssues).where(eq(dataobsIssues.status, 'open'));
  return new Set(list.map((r) => r.entityId).filter((x): x is string => Boolean(x)));
}

export function jobToNode(j: JobRow, parentName: string | null, issues: Set<string>): LineageNode {
  const state = (j.lastState as DataRunState | null) ?? null;
  return {
    id: jobNode(j.id),
    kind: 'job',
    entityId: j.id,
    namespace: j.namespace,
    name: j.name,
    label: jobShortName(j.name, parentName),
    type: j.integration,
    state,
    health: issues.has(j.id) || state === 'failed' ? 'failing' : state ? 'ok' : 'unknown',
    owner: j.owner,
    fields: [],
  };
}

export function datasetHealth(d: Pick<DatasetRow, 'id' | 'lastUpdatedAt'>, issues: Set<string>, now = Date.now()): LineageNode['health'] {
  if (issues.has(d.id)) return 'failing';
  if (!d.lastUpdatedAt) return 'unknown';
  return now - d.lastUpdatedAt.getTime() > DAY + 6 * 3_600_000 ? 'stale' : 'ok';
}

export function datasetToNode(d: DatasetRow, issues: Set<string>, now = Date.now()): LineageNode {
  return {
    id: datasetNode(d.id),
    kind: 'dataset',
    entityId: d.id,
    namespace: d.namespace,
    name: d.name,
    label: datasetShortName(d.name),
    type: d.platform,
    state: null,
    health: datasetHealth(d, issues, now),
    owner: d.owner,
    fields: d.fields.map((f) => f.name).slice(0, 200),
  };
}

interface EdgeRow {
  jobId: string;
  datasetId: string;
  direction: string;
}

/** One BFS step from a set of nodes along lineage edges (downstream: job→outputs, dataset→consumers). */
async function step(ctx: Ctx, jobs: string[], datasets: string[], dir: 'down' | 'up'): Promise<EdgeRow[]> {
  const out: EdgeRow[] = [];
  const E = dataobsLineageEdges;
  const cols = { jobId: E.jobId, datasetId: E.datasetId, direction: E.direction };
  if (jobs.length) out.push(...(await ctx.db.select(cols).from(E).where(and(inArray(E.jobId, jobs), eq(E.direction, dir === 'down' ? 'output' : 'input')))));
  if (datasets.length) out.push(...(await ctx.db.select(cols).from(E).where(and(inArray(E.datasetId, datasets), eq(E.direction, dir === 'down' ? 'input' : 'output')))));
  return out;
}

interface Walk {
  /** nodeId → depth */
  depth: Map<string, number>;
  edges: EdgeRow[];
  truncated: boolean;
}

async function walk(ctx: Ctx, start: string[], dir: 'down' | 'up', maxDepth: number, maxNodes: number): Promise<Walk> {
  const depth = new Map<string, number>(start.map((s) => [s, 0]));
  const edges: EdgeRow[] = [];
  let frontier = start;
  let truncated = false;
  for (let d = 1; d <= maxDepth * 2 && frontier.length; d++) {
    const jobs = frontier.filter((n) => n.startsWith('job:')).map((n) => n.slice(4));
    const datasets = frontier.filter((n) => n.startsWith('dataset:')).map((n) => n.slice(8));
    const found = await step(ctx, jobs, datasets, dir);
    const next: string[] = [];
    for (const e of found) {
      edges.push(e);
      // Going down, output edges lead from a job to a dataset and input edges from a dataset to a job.
      const fromJob = dir === 'down' ? e.direction === 'output' : e.direction === 'input';
      const target = fromJob ? datasetNode(e.datasetId) : jobNode(e.jobId);
      if (depth.has(target)) continue;
      if (depth.size >= maxNodes) {
        truncated = true;
        continue;
      }
      depth.set(target, Math.ceil(d / 2));
      next.push(target);
    }
    frontier = next;
  }
  if (frontier.length) truncated = true;
  return { depth, edges, truncated };
}

async function loadNodes(ctx: Ctx, nodeIds: Iterable<string>, issues: Set<string>, now = Date.now()): Promise<Map<string, LineageNode>> {
  const ids = [...nodeIds];
  const jobIds = ids.filter((n) => n.startsWith('job:')).map((n) => n.slice(4));
  const datasetIds = ids.filter((n) => n.startsWith('dataset:')).map((n) => n.slice(8));
  const out = new Map<string, LineageNode>();
  if (jobIds.length) {
    const jobs = await ctx.db.select().from(dataobsJobs).where(inArray(dataobsJobs.id, jobIds));
    const parents = await parentNames(ctx, jobs);
    for (const j of jobs) out.set(jobNode(j.id), jobToNode(j, j.parentJobId ? (parents.get(j.parentJobId) ?? null) : null, issues));
  }
  if (datasetIds.length) {
    const ds = await ctx.db.select().from(dataobsDatasets).where(inArray(dataobsDatasets.id, datasetIds));
    for (const d of ds) out.set(datasetNode(d.id), datasetToNode(d, issues, now));
  }
  return out;
}

export async function parentNames(ctx: Ctx, jobs: Array<{ parentJobId: string | null }>): Promise<Map<string, string>> {
  const ids = [...new Set(jobs.map((j) => j.parentJobId).filter((x): x is string => Boolean(x)))];
  if (!ids.length) return new Map();
  const rows = await ctx.db.select({ id: dataobsJobs.id, name: dataobsJobs.name }).from(dataobsJobs).where(inArray(dataobsJobs.id, ids));
  return new Map(rows.map((r) => [r.id, r.name]));
}

function edgeOf(e: EdgeRow): LineageEdge {
  return e.direction === 'output' ? { from: jobNode(e.jobId), to: datasetNode(e.datasetId) } : { from: datasetNode(e.datasetId), to: jobNode(e.jobId) };
}

/** Downstream impact of a node: datasets and jobs that depend on it (BFS, bounded) and their owners. */
export async function impactOf(ctx: Ctx, nodeId: string, opts: { maxDepth?: number; maxNodes?: number } = {}): Promise<ImpactResult | null> {
  const parsed = parseNodeId(nodeId);
  if (!parsed) return null;
  const issues = await openIssueEntities(ctx);
  // A pipeline (DAG, dbt invocation, Spark app) has no edges itself: its tasks read and write.
  const start = [nodeId];
  if (parsed.kind === 'job') {
    const children = await ctx.db.select({ id: dataobsJobs.id }).from(dataobsJobs).where(eq(dataobsJobs.parentJobId, parsed.id)).limit(500);
    start.push(...children.map((c) => jobNode(c.id)));
  }
  const own = new Set(start);
  const w = await walk(ctx, start, 'down', opts.maxDepth ?? 10, opts.maxNodes ?? 200);
  const nodes = await loadNodes(ctx, [nodeId, ...[...w.depth.keys()].filter((k) => !own.has(k))], issues);
  const root = nodes.get(nodeId);
  if (!root) return null;
  const entries: ImpactEntry[] = [];
  for (const [id, depth] of w.depth) {
    if (own.has(id)) continue;
    const n = nodes.get(id);
    if (n) entries.push({ ...n, depth });
  }
  entries.sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name));
  const owners = [...new Set(entries.flatMap((e) => e.owner.split(',').map((o) => o.trim())).filter(Boolean))].sort();
  return {
    root,
    datasets: entries.filter((e) => e.kind === 'dataset'),
    jobs: entries.filter((e) => e.kind === 'job'),
    owners,
    truncated: w.truncated,
  };
}

export interface GraphQuery {
  focus?: string | null;
  depth?: number;
  q?: string;
  integration?: string;
  /** Show pipelines instead of their tasks: task edges are attributed to the top-level job. */
  collapse?: boolean;
  limit?: number;
}

/** The lineage graph around a node, or the most recently active part of the whole estate. */
export async function lineageGraph(ctx: Ctx, query: GraphQuery = {}): Promise<LineageGraph> {
  const limit = Math.min(500, Math.max(10, query.limit ?? 250));
  const issues = await openIssueEntities(ctx);
  let edges: EdgeRow[];
  let truncated = false;
  const focus = query.focus && parseNodeId(query.focus) ? query.focus : null;
  if (focus) {
    const depth = Math.min(10, Math.max(1, query.depth ?? 3));
    // A pipeline has no edges of its own, so walk from its tasks as well.
    const start = [focus];
    const parsed = parseNodeId(focus);
    if (parsed?.kind === 'job') {
      const children = await ctx.db.select({ id: dataobsJobs.id }).from(dataobsJobs).where(eq(dataobsJobs.parentJobId, parsed.id)).limit(200);
      start.push(...children.map((c) => jobNode(c.id)));
    }
    const down = await walk(ctx, start, 'down', depth, limit);
    const up = await walk(ctx, start, 'up', depth, limit);
    edges = [...down.edges, ...up.edges];
    truncated = down.truncated || up.truncated;
  } else {
    edges = await ctx.db
      .select({ jobId: dataobsLineageEdges.jobId, datasetId: dataobsLineageEdges.datasetId, direction: dataobsLineageEdges.direction })
      .from(dataobsLineageEdges)
      .orderBy(desc(dataobsLineageEdges.lastSeenAt))
      .limit(limit * 3);
    truncated = edges.length >= limit * 3;
  }
  // Optionally fold tasks into their pipeline (Airflow DAG, dbt invocation, Spark application).
  if (query.collapse) {
    const jobIds = [...new Set(edges.map((e) => e.jobId))];
    const parents = jobIds.length
      ? await ctx.db.select({ id: dataobsJobs.id, parentJobId: dataobsJobs.parentJobId }).from(dataobsJobs).where(inArray(dataobsJobs.id, jobIds))
      : [];
    const top = new Map(parents.map((p) => [p.id, p.parentJobId ?? p.id]));
    edges = edges.map((e) => ({ ...e, jobId: top.get(e.jobId) ?? e.jobId }));
  }
  const seen = new Set<string>();
  const unique: LineageEdge[] = [];
  const nodeIds = new Set<string>(focus ? [focus] : []);
  for (const e of edges) {
    const edge = edgeOf(e);
    const key = `${edge.from}>${edge.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (nodeIds.size >= limit && !(nodeIds.has(edge.from) && nodeIds.has(edge.to))) {
      truncated = true;
      continue;
    }
    unique.push(edge);
    nodeIds.add(edge.from);
    nodeIds.add(edge.to);
  }
  const nodes = await loadNodes(ctx, nodeIds, issues);
  let list = [...nodes.values()];
  let finalEdges = unique.filter((e) => nodes.has(e.from) && nodes.has(e.to));
  if (query.integration) {
    const keep = new Set(list.filter((n) => n.kind === 'dataset' || n.type === query.integration).map((n) => n.id));
    finalEdges = finalEdges.filter((e) => keep.has(e.from) && keep.has(e.to));
    const linked = new Set(finalEdges.flatMap((e) => [e.from, e.to]));
    list = list.filter((n) => linked.has(n.id) || n.id === focus);
  }
  if (query.q?.trim()) {
    const pattern = query.q.includes('*') ? query.q.trim() : `*${query.q.trim()}*`;
    const hits = new Set(list.filter((n) => globMatch(pattern, n.name) || globMatch(pattern, n.namespace)).map((n) => n.id));
    // Keep matches and their direct neighbours.
    const keep = new Set(hits);
    for (const e of finalEdges) {
      if (hits.has(e.from)) keep.add(e.to);
      if (hits.has(e.to)) keep.add(e.from);
    }
    list = list.filter((n) => keep.has(n.id));
    finalEdges = finalEdges.filter((e) => keep.has(e.from) && keep.has(e.to));
  }
  const datasetIds = list.filter((n) => n.kind === 'dataset').map((n) => n.entityId);
  const columns = datasetIds.length ? await columnEdges(ctx, datasetIds) : [];
  if (!focus && !query.q && !query.integration) {
    // Datasets and jobs without edges (e.g. only profiled) are not part of the estate view.
    const linked = new Set(finalEdges.flatMap((e) => [e.from, e.to]));
    list = list.filter((n) => linked.has(n.id));
  }
  return { nodes: list, edges: finalEdges, columns, focus, truncated };
}

/** Column-lineage edges between the given datasets (both ends in the set). */
export async function columnEdges(ctx: Ctx, datasetIds: string[]): Promise<LineageGraph['columns']> {
  const C = dataobsColumnLineage;
  const rows = await ctx.db
    .select({ datasetId: C.datasetId, field: C.field, inputDatasetId: C.inputDatasetId, inputField: C.inputField, transformation: C.transformation })
    .from(C)
    .where(and(inArray(C.datasetId, datasetIds), inArray(C.inputDatasetId, datasetIds)))
    .limit(5000);
  return rows.map((r) => ({
    fromDataset: datasetNode(r.inputDatasetId),
    fromField: r.inputField,
    toDataset: datasetNode(r.datasetId),
    toField: r.field,
    transformation: r.transformation,
  }));
}

/** Column lineage touching one dataset (its inputs and its consumers), for the dataset page. */
export async function datasetColumnLineage(ctx: Ctx, datasetId: string): Promise<LineageGraph['columns']> {
  const C = dataobsColumnLineage;
  const rows = await ctx.db
    .select({ datasetId: C.datasetId, field: C.field, inputDatasetId: C.inputDatasetId, inputField: C.inputField, transformation: C.transformation })
    .from(C)
    .where(sql`${C.datasetId} = ${datasetId} OR ${C.inputDatasetId} = ${datasetId}`)
    .limit(2000);
  return rows.map((r) => ({
    fromDataset: datasetNode(r.inputDatasetId),
    fromField: r.inputField,
    toDataset: datasetNode(r.datasetId),
    toField: r.field,
    transformation: r.transformation,
  }));
}
