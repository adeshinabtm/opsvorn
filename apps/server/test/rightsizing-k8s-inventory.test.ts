// Rightsizing inventory from clusters the Kubernetes integration watches (k8s_objects).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rightsizingSnapshots } from '../src/db/schema';
import { normalizeObject, type K8sObjectInput } from '../src/telemetry/kubernetes/normalize';
import { upsertObjects } from '../src/telemetry/kubernetes/store';
import { kubernetesNodeNames } from '../src/telemetry/cost/recommendations';
import { defaultInventorySource, hpaCpuTarget } from '../src/telemetry/optimization/inventory';
import { bootIntake, type Harness } from './intake-helpers';
import { rawDeployment, rawHpa, rawNode, rawPod } from './kubernetes-helpers';

let h: Harness;
const MI = 2 ** 20;
const GI = 2 ** 30;

beforeAll(async () => {
  h = await bootIntake();
});
afterAll(async () => {
  await h?.close();
});

const norm = (raw: unknown): K8sObjectInput => {
  const out = normalizeObject(raw);
  if (!out) throw new Error('not normalized');
  return out;
};

describe('rightsizing inventory from watched clusters', () => {
  it('reads the HPA CPU target from normalized metrics', () => {
    expect(hpaCpuTarget(['memory 1Gi/2Gi', 'cpu 91%/70%'])).toBe(70);
    expect(hpaCpuTarget(['cpu ?%/55%'])).toBe(55);
    expect(hpaCpuTarget(['requests_per_second 10/20'])).toBeNull();
    expect(hpaCpuTarget(undefined)).toBeNull();
  });

  it('builds workloads, autoscalers and nodes from live objects ahead of uploaded snapshots', async () => {
    const now = Date.now();
    const owned = { owner: { kind: 'ReplicaSet', name: 'api-7d9f8b6c5' }, labels: { app: 'api', 'pod-template-hash': '7d9f8b6c5' } };
    const pool = { 'eks.amazonaws.com/nodegroup': 'general' };
    const objects = [
      rawDeployment({ name: 'api', namespace: 'shop', replicas: 2 }),
      rawPod({ name: 'api-1', namespace: 'shop', node: 'node-a', ...owned }),
      rawPod({ name: 'api-2', namespace: 'shop', node: 'node-a', ...owned }),
      rawPod({ name: 'debug', namespace: 'shop', node: 'node-b', containers: [{ name: 'shell', requests: { cpu: '50m', memory: '64Mi' } }] }),
      rawHpa({ name: 'api', namespace: 'shop', target: 'api', min: 2, max: 6, current: 2 }),
      rawNode({ name: 'node-a', labels: pool }),
      rawNode({ name: 'node-b', labels: pool }),
      rawNode({ name: 'node-c', labels: pool }),
    ].map(norm);
    await upsertObjects(h.opsvorn.ctx, 'live', objects, { source: 'snapshot', now });
    // An older upload for the watched cluster is ignored; one for another cluster is still used.
    const deployment = (name: string) => ({
      kind: 'Deployment',
      metadata: { name, namespace: 'erp' },
      spec: { replicas: 1, template: { spec: { containers: [{ name, image: `${name}:1`, resources: { requests: { cpu: '1', memory: '1Gi' } } }] } } },
    });
    await h.opsvorn.ctx.db.insert(rightsizingSnapshots).values([
      { kind: 'manifests', name: 'old', cluster: 'live', objects: 1, content: { items: [deployment('stale')] } },
      { kind: 'manifests', name: 'erp', cluster: 'uploaded', objects: 1, content: { items: [deployment('billing')] } },
    ]);

    const inv = await defaultInventorySource.inventory(h.opsvorn.ctx, { from: now - 3_600_000, to: now });
    expect(defaultInventorySource.name).toBe('kubernetes+snapshots+metrics');
    expect(inv.sources).toEqual(expect.arrayContaining(['kubernetes:live', 'snapshot:uploaded']));
    expect(inv.sources).not.toContain('snapshot:live');
    expect(inv.workloads.map((w) => `${w.cluster}/${w.kind}/${w.namespace}/${w.name}`).sort()).toEqual([
      'live/Deployment/shop/api',
      'live/Pod/shop/debug',
      'uploaded/Deployment/erp/billing',
    ]);

    const api = inv.workloads.find((w) => w.name === 'api')!;
    expect(api).toMatchObject({ replicas: 2, pool: 'general', service: 'api', multiArch: null, source: 'kubernetes:live' });
    expect(api.hpa).toEqual({ name: 'api', min: 2, max: 6, targetCpu: 70 });
    // Per-container requests and limits come from the pod template, not the pods' sums.
    expect(api.containers).toEqual([{ name: 'api', image: 'registry.example.com/api:1.0.0', requests: { cpu: 0.1, memory: null }, limits: { cpu: null, memory: 256 * MI } }]);
    const debug = inv.workloads.find((w) => w.name === 'debug')!;
    expect(debug).toMatchObject({ replicas: 1, pool: 'general', hpa: null });
    expect(debug.containers).toEqual([{ name: 'shell', image: 'registry.example.com/shell:1.0.0', requests: { cpu: 0.05, memory: 64 * MI }, limits: { cpu: null, memory: null } }]);

    const nodes = Object.fromEntries(inv.nodes.filter((n) => n.cluster === 'live').map((n) => [n.name, n]));
    expect(Object.keys(nodes).sort()).toEqual(['node-a', 'node-b', 'node-c']);
    expect(nodes['node-a']).toMatchObject({ pool: 'general', instanceType: 'm6i.xlarge', provider: 'aws', region: 'us-east-1', zone: 'us-east-1a', arch: 'amd64', pods: 2, daemonOnly: false });
    expect(nodes['node-a']!.capacity).toEqual({ cpu: 4, memory: 16 * GI });
    expect(nodes['node-a']!.allocatable.cpu).toBeCloseTo(3.92);
    expect(nodes['node-a']!.requested!.cpu).toBeCloseTo(0.2);
    expect(nodes['node-a']!.requested!.memory).toBe(256 * MI);
    expect(nodes['node-c']).toMatchObject({ pods: 0, daemonOnly: true, requested: { cpu: 0, memory: 0 } });
  });

  it('names Kubernetes nodes by node name and cloud instance id, so cost leaves them to node consolidation', async () => {
    const names = await kubernetesNodeNames(h.opsvorn.ctx);
    expect(names.has('node-a')).toBe(true);
    expect(names.has('i-0nodea')).toBe(true);
  });
});
