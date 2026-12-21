import { z } from 'zod';
import { requireRole } from '../auth';
import { badRequest, notFound } from '../lib/util';
import {
  K8S_DELETED_FILTERS,
  K8S_HEALTHS,
  K8S_LIMITS,
  K8S_PROBLEM_TYPES,
  K8S_SEVERITIES,
  K8S_SORTS,
  type K8sClustersResponse,
  type K8sKind,
  type K8sNamespacesResponse,
  type K8sProblemsResponse,
  type K8sUsageResponse,
  parseK8sKind,
  splitK8sStatuses,
} from '../shared/kubernetes';
import { countProblems } from '../telemetry/kubernetes/problems';
import { clusterSummaries, isObjectId, listObjects, namespaceSummaries, objectDetail, problemsFor, usageFor } from '../telemetry/kubernetes/query';
import { deleteCluster } from '../telemetry/kubernetes/store';
import { audit, clampInt, parse, type Routes } from './helpers';

const NAME_MAX = K8S_LIMITS.maxNameLength;
const text = (max: number) => z.string().max(max).optional();
/** A query parameter that may repeat (`status=a&status=b`) or carry a comma-separated list. */
const list = z.union([z.string().max(2000), z.array(z.string().max(500)).max(100)]).optional();

const listQuery = z.object({
  cluster: text(NAME_MAX),
  kind: list,
  namespace: text(NAME_MAX),
  node: text(NAME_MAX),
  workload: text(NAME_MAX + 64),
  q: text(2000),
  status: list,
  health: list,
  deleted: z.enum(K8S_DELETED_FILTERS).optional(),
  sort: z.enum(K8S_SORTS).optional(),
  order: z.enum(['asc', 'desc']).optional(),
  limit: z.string().optional(),
  cursor: text(200),
});

const locatorQuery = z.object({
  cluster: z.string().trim().min(1).max(NAME_MAX),
  kind: z.string().trim().min(1).max(64),
  namespace: z.string().trim().max(NAME_MAX).optional(),
  name: z.string().trim().min(1).max(NAME_MAX),
});

const problemsQuery = z.object({
  cluster: text(NAME_MAX),
  namespace: text(NAME_MAX),
  node: text(NAME_MAX),
  severity: list,
  type: list,
});

const usageQuery = z.object({ cluster: text(NAME_MAX), kind: text(64), ids: list });
const clusterQuery = z.object({ cluster: text(NAME_MAX) });
const idParams = z.object({ id: z.string().max(64) });
const nameParams = z.object({ name: z.string().min(1).max(NAME_MAX) });

const blank = (v: string | undefined): string | null => {
  const s = v?.trim();
  return s ? s : null;
};

/** Repeated or comma-separated values, trimmed and de-duplicated. */
function values(raw: string | string[] | undefined): string[] {
  if (raw === undefined) return [];
  const parts = Array.isArray(raw) ? raw.flatMap((r) => r.split(',')) : raw.split(',');
  return [...new Set(parts.map((p) => p.trim()).filter(Boolean))];
}

function oneOf<T extends string>(raw: string | string[] | undefined, allowed: readonly T[], what: string): T[] {
  return values(raw).map((v) => {
    if (!(allowed as readonly string[]).includes(v)) throw badRequest(`Unknown ${what} "${v}" (expected ${allowed.join(', ')})`);
    return v as T;
  });
}

function kinds(raw: string | string[] | undefined): K8sKind[] {
  return [
    ...new Set(
      values(raw).map((v) => {
        const kind = parseK8sKind(v);
        if (!kind) throw badRequest(`Unknown kind "${v}"`);
        return kind;
      }),
    ),
  ];
}

/** Statuses: repeated values are taken as they are; a single value is a comma-separated list. */
function statuses(raw: string | string[] | undefined): string[] {
  if (raw === undefined) return [];
  if (Array.isArray(raw)) return [...new Set(raw.map((s) => s.trim()).filter(Boolean))];
  return splitK8sStatuses(raw);
}

/** Kubernetes inventory under /api/v1/kubernetes. Reads: viewer; deleting a cluster: admin. */
export const kubernetesRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  app.get('/kubernetes/clusters', viewer, async (): Promise<K8sClustersResponse> => ({ clusters: await clusterSummaries(ctx) }));

  app.get('/kubernetes/objects', viewer, async (req) => {
    const q = parse(listQuery, req.query);
    return listObjects(ctx, {
      cluster: blank(q.cluster),
      kinds: kinds(q.kind),
      namespace: blank(q.namespace),
      node: blank(q.node),
      workload: blank(q.workload),
      q: blank(q.q),
      status: statuses(q.status),
      health: oneOf(q.health, K8S_HEALTHS, 'health'),
      deleted: q.deleted,
      sort: q.sort,
      order: q.order,
      limit: clampInt(q.limit, K8S_LIMITS.defaultListLimit, 1, K8S_LIMITS.maxListLimit),
      cursor: blank(q.cursor),
    });
  });

  app.get('/kubernetes/objects/:id', viewer, async (req) => {
    const { id } = parse(idParams, req.params);
    const found = isObjectId(id) ? await objectDetail(ctx, id) : null;
    if (!found) throw notFound('Kubernetes object');
    return found;
  });

  app.get('/kubernetes/object', viewer, async (req) => {
    const q = parse(locatorQuery, req.query);
    const kind = parseK8sKind(q.kind);
    if (!kind) throw badRequest(`Unknown kind "${q.kind}"`);
    const found = await objectDetail(ctx, { cluster: q.cluster, kind, namespace: q.namespace ?? '', name: q.name });
    if (!found) throw notFound('Kubernetes object');
    return found;
  });

  app.get('/kubernetes/problems', viewer, async (req): Promise<K8sProblemsResponse> => {
    const q = parse(problemsQuery, req.query);
    const problems = await problemsFor(ctx, {
      cluster: blank(q.cluster),
      namespace: blank(q.namespace),
      node: blank(q.node),
      severity: oneOf(q.severity, K8S_SEVERITIES, 'severity'),
      type: oneOf(q.type, K8S_PROBLEM_TYPES, 'problem type'),
    });
    return { problems, counts: countProblems(problems) };
  });

  app.get('/kubernetes/usage', viewer, async (req): Promise<K8sUsageResponse> => {
    const q = parse(usageQuery, req.query);
    const ids = values(q.ids);
    if (ids.length > K8S_LIMITS.maxUsageIds) throw badRequest(`At most ${K8S_LIMITS.maxUsageIds} ids per request`);
    const bad = ids.find((id): boolean => !isObjectId(id));
    if (bad !== undefined) throw badRequest(`"${bad.slice(0, 64)}" is not an object id`);
    let kind: K8sKind | null = null;
    if (blank(q.kind)) {
      kind = parseK8sKind(q.kind);
      if (!kind) throw badRequest(`Unknown kind "${q.kind}"`);
    }
    return usageFor(ctx, { cluster: blank(q.cluster), kind, ids });
  });

  app.get('/kubernetes/namespaces', viewer, async (req): Promise<K8sNamespacesResponse> => {
    const q = parse(clusterQuery, req.query);
    return { namespaces: await namespaceSummaries(ctx, blank(q.cluster)) };
  });

  app.delete('/kubernetes/clusters/:name', admin, async (req) => {
    const { name } = parse(nameParams, req.params);
    if (!(await deleteCluster(ctx, name))) throw notFound('Cluster');
    await audit(ctx, req, 'delete', 'k8s_cluster', name);
    return { ok: true };
  });
};
