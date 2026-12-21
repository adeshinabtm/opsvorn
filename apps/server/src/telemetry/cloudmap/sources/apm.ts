// Services and their dependencies from traces (the APM service map), and where services run: the
// hosts, Kubernetes pods, deployments, namespaces and clusters (or cloud resources) named by the
// resource attributes of their spans.
import { sql } from 'drizzle-orm';
import { rows } from '../../../api/helpers';
import { spans } from '../../../db/schema';
import type { ApmServiceType } from '../../../shared/apm';
import type { EdgeInput, ResourceInput } from '../../../shared/cloudmap';
import { serviceMap } from '../../traces/stats';
import type { ResourceSource } from '../registry';
import { hostId } from './hosts';

/** Services and dependencies seen in this window exist. */
export const APM_WINDOW_MS = 6 * 3_600_000;
/** Placement (service → pod/host) from spans this recent. */
export const PLACEMENT_WINDOW_MS = 15 * 60_000;
const MAX_PLACEMENTS = 5000;

export const serviceId = (name: string) => `apm:service:${name}`;
export const clusterId = (cluster: string) => `k8s:cluster:${cluster}`;
export const namespaceId = (cluster: string, ns: string) => `k8s:ns:${cluster}/${ns}`;
export const deploymentId = (cluster: string, ns: string, name: string) => `k8s:deploy:${cluster}/${ns}/${name}`;
export const podId = (cluster: string, ns: string, pod: string) => `k8s:pod:${cluster}/${ns}/${pod}`;

const INFERRED: Partial<Record<ApmServiceType, { kind: string; type: string }>> = {
  db: { kind: 'database', type: 'apm.database' },
  cache: { kind: 'cache', type: 'apm.cache' },
  queue: { kind: 'queue', type: 'apm.queue' },
};

/** The resource id of a service-map node (instrumented service or inferred dependency). */
export function apmNodeId(node: { id: string; type: ApmServiceType; inferred: boolean }): string {
  if (!node.inferred) return serviceId(node.id);
  return `apm:${INFERRED[node.type]?.kind ?? 'external'}:${node.id}`;
}

interface PlacementRow {
  service: string;
  host: string | null;
  pod: string | null;
  namespace: string | null;
  cluster: string | null;
  deployment: string | null;
  node: string | null;
  zone: string | null;
  region: string | null;
  provider: string | null;
  account: string | null;
  cloud_resource: string | null;
  env: string | null;
}

const ra = (key: string) => sql`nullif(${spans.resourceAttributes} ->> ${key}, '')`;

export async function loadPlacements(ctx: Parameters<ResourceSource['collect']>[0], now: number): Promise<PlacementRow[]> {
  const res = await ctx.db.execute(sql`
    select ${spans.service} as service, ${spans.host} as host,
      ${ra('k8s.pod.name')} as pod, ${ra('k8s.namespace.name')} as namespace, ${ra('k8s.cluster.name')} as cluster,
      coalesce(${ra('k8s.deployment.name')}, ${ra('k8s.statefulset.name')}, ${ra('k8s.daemonset.name')}) as deployment,
      ${ra('k8s.node.name')} as node, ${ra('cloud.availability_zone')} as zone, ${ra('cloud.region')} as region,
      ${ra('cloud.provider')} as provider, ${ra('cloud.account.id')} as account, ${ra('cloud.resource_id')} as cloud_resource,
      max(${spans.env}) as env
    from ${spans}
    where ${spans.startTime} >= ${new Date(now - PLACEMENT_WINDOW_MS).toISOString()}::timestamptz and ${spans.isEntry}
    group by 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12
    limit ${MAX_PLACEMENTS}`);
  return rows<PlacementRow>(res);
}

export const apmSource: ResourceSource = {
  id: 'apm',
  label: 'APM (traces)',
  priority: 60,
  derived: true,
  async collect(ctx, { now }) {
    const [map, placements] = await Promise.all([serviceMap(ctx, { from: now - APM_WINDOW_MS, to: now }), loadPlacements(ctx, now)]);
    const resources = new Map<string, ResourceInput>();
    const edges: EdgeInput[] = [];
    const add = (r: ResourceInput) => {
      if (!resources.has(r.id)) resources.set(r.id, r);
    };
    const ids = new Map<string, string>();
    for (const node of map.nodes) {
      const id = apmNodeId(node);
      ids.set(node.id, id);
      if (!node.inferred) add({ id, provider: 'apm', type: 'apm.service', name: node.id, service: node.id });
      else add({ id, provider: 'apm', type: INFERRED[node.type]?.type ?? 'apm.external', name: node.id, aliases: [node.id] });
    }
    for (const e of map.edges) {
      const from = ids.get(e.source);
      const to = ids.get(e.target);
      if (from && to) edges.push({ from, to, kind: 'calls', ...(e.mode === 'async' ? { attrs: { mode: 'async' } } : {}) });
    }

    for (const p of placements) {
      const svc = serviceId(p.service);
      add({ id: svc, provider: 'apm', type: 'apm.service', name: p.service, service: p.service });
      const provider = p.provider?.toLowerCase().replace(/^google_cloud_platform$|^gcp$/, 'gcp') ?? null;
      const cluster = p.cluster;
      if (cluster) {
        add({ id: clusterId(cluster), provider: 'k8s', type: 'k8s.cluster', name: cluster, region: p.region, account: p.account, aliases: [cluster] });
      }
      if (cluster && p.namespace) {
        add({ id: namespaceId(cluster, p.namespace), provider: 'k8s', type: 'k8s.namespace', name: p.namespace, cluster: clusterId(cluster), region: p.region, account: p.account });
      }
      const ns = p.namespace ?? 'default';
      const c = cluster ?? '-';
      const deploy = p.deployment ? deploymentId(c, ns, p.deployment) : null;
      if (deploy) {
        add({
          id: deploy,
          provider: 'k8s',
          type: 'k8s.deployment',
          name: p.deployment!,
          cluster: cluster ? clusterId(cluster) : null,
          namespace: cluster && p.namespace ? namespaceId(cluster, p.namespace) : null,
          region: p.region,
          account: p.account,
          service: p.service,
        });
        edges.push({ from: svc, to: deploy, kind: 'runs_on' });
      }
      const nodeHost = p.node ?? p.host;
      if (nodeHost) add({ id: hostId(nodeHost), provider: provider ?? 'onprem', type: 'host', name: nodeHost, region: p.region, zone: p.zone, cluster: cluster ? clusterId(cluster) : null });
      if (p.pod) {
        const pod = podId(c, ns, p.pod);
        add({
          id: pod,
          provider: 'k8s',
          type: 'k8s.pod',
          name: p.pod,
          cluster: cluster ? clusterId(cluster) : null,
          namespace: cluster && p.namespace ? namespaceId(cluster, p.namespace) : null,
          parentId: deploy,
          region: p.region,
          zone: p.zone,
          account: p.account,
          service: p.service,
          tags: p.env ? { env: p.env } : {},
        });
        if (!deploy) edges.push({ from: svc, to: pod, kind: 'runs_on' });
        if (deploy) edges.push({ from: deploy, to: pod, kind: 'runs_on' });
        if (nodeHost) edges.push({ from: pod, to: hostId(nodeHost), kind: 'runs_on' });
      } else if (nodeHost && !deploy) {
        edges.push({ from: svc, to: hostId(nodeHost), kind: 'runs_on' });
      }
      if (p.cloud_resource) edges.push({ from: svc, to: p.cloud_resource, kind: 'runs_on' });
    }
    return { resources: [...resources.values()], edges };
  },
};
