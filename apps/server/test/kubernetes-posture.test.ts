// Kubernetes posture from the k8sobjects intake: the specs the cluster collector pulls are kept
// sanitized in k8s_manifests (top-level objects only, env values and secret flags redacted), go
// stale like the inventory, and feed Cloud Security scans of `k8s:<cluster>` accounts.
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postureAccounts } from '../src/db/schema';
import { postureKubernetesSource } from '../src/security/posture/cloudapi';
import { runScan, syncAccounts } from '../src/security/posture/scan';
import type { K8sClustersResponse } from '../src/shared/kubernetes';
import type { PostureFindingsResponse } from '../src/shared/posture';
import { ingestK8sLogs } from '../src/telemetry/kubernetes/ingest';
import { kubernetesPostureSource, markStaleManifests, purgeManifests } from '../src/telemetry/kubernetes/manifests';
import { query } from '../src/telemetry/metrics/db';
import { bootIntake } from './intake-helpers';
import { HOUR, k8sLogsModel, MIN, rawDeployment, rawPod, watch, type K8sRecord } from './kubernetes-helpers';

let h: Awaited<ReturnType<typeof bootIntake>>;
const ctx = () => h.opsvorn.ctx;
const T0 = Math.floor(Date.now() / 1000) * 1000;

beforeAll(async () => {
  h = await bootIntake();
});
afterAll(async () => {
  await h?.close();
});

type Json = Record<string, any>;

const meta = (name: string, namespace?: string, extra: Json = {}) => ({ name, ...(namespace ? { namespace } : {}), uid: `uid-${namespace ?? ''}-${name}`, resourceVersion: '1', ...extra });
const clusterRole = (name: string, rules: Json[]) => ({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: meta(name), rules });
const role = (name: string, namespace: string, rules: Json[]) => ({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: meta(name, namespace), rules });
const clusterRoleBinding = (name: string, roleName: string, subjects: Json[]) => ({
  apiVersion: 'rbac.authorization.k8s.io/v1',
  kind: 'ClusterRoleBinding',
  metadata: meta(name),
  roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: roleName },
  subjects,
});
const serviceAccount = (name: string, namespace: string, extra: Json = {}) => ({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta(name, namespace), ...extra });
const namespace = (name: string) => ({ apiVersion: 'v1', kind: 'Namespace', metadata: meta(name), spec: { finalizers: ['kubernetes'] }, status: { phase: 'Active' } });
const networkPolicy = (name: string, ns: string) => ({
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: meta(name, ns),
  spec: { podSelector: {}, policyTypes: ['Ingress'] },
});

/** A Deployment whose container is privileged and carries secrets in env vars and flags. */
function riskyDeployment(): Json {
  const d = rawDeployment({ name: 'checkout', namespace: 'shop' }) as Json;
  d.metadata.managedFields = [{ manager: 'kubectl', operation: 'Update' }];
  d.metadata.annotations['kubectl.kubernetes.io/last-applied-configuration'] = '{"secret":"applied-9c1d"}';
  const c = d.spec.template.spec.containers[0];
  c.securityContext = { privileged: true };
  c.env = [
    { name: 'DB_PASSWORD', value: 'hunter2-4b7e' },
    { name: 'LOG_LEVEL', value: 'debug' },
    { name: 'EMPTY_TOKEN', value: '' },
    { name: 'VAULT_SECRET', value: 'vault:secret/data/checkout' },
    { name: 'API_TOKEN', valueFrom: { secretKeyRef: { name: 'checkout', key: 'token' } } },
  ];
  c.args = ['--password=flag-5d2a', '--token', 'flag-8e3f', '--port=8080', '--verbose'];
  return d;
}

/** One pull of everything the posture scan reads, as the chart's cluster collector sends it. */
function postureRecords(at: number, opts: { networkPolicy?: boolean } = {}): K8sRecord[] {
  const owned = { owner: { kind: 'ReplicaSet', name: 'checkout-6d9f7c' }, labels: { app: 'checkout' } };
  const rs = { apiVersion: 'apps/v1', kind: 'ReplicaSet', metadata: { ...meta('checkout-6d9f7c', 'shop'), ownerReferences: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: 'checkout', uid: 'x', controller: true }] }, spec: { replicas: 1, template: { spec: { containers: [{ name: 'checkout', image: 'checkout:1' }] } } } };
  const debugPod = rawPod({ name: 'debug', namespace: 'shop' }) as Json;
  debugPod.spec.hostNetwork = true;
  const records: K8sRecord[] = [
    { body: namespace('shop'), resource: 'namespaces' },
    { body: namespace('ci'), resource: 'namespaces' },
    { body: clusterRole('cluster-admin', [{ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }]), resource: 'clusterroles' },
    { body: clusterRole('view', [{ apiGroups: [''], resources: ['pods'], verbs: ['get', 'list'] }]), resource: 'clusterroles' },
    { body: role('reader', 'ci', [{ apiGroups: [''], resources: ['configmaps'], verbs: ['get'] }]), resource: 'roles' },
    { body: clusterRoleBinding('ci-admin', 'cluster-admin', [{ kind: 'ServiceAccount', name: 'deployer', namespace: 'ci' }]), resource: 'clusterrolebindings' },
    { body: serviceAccount('deployer', 'ci'), resource: 'serviceaccounts' },
    { body: serviceAccount('default', 'shop', { automountServiceAccountToken: false }), resource: 'serviceaccounts' },
    { body: riskyDeployment(), resource: 'deployments' },
    { body: rs, resource: 'replicasets' },
    { body: rawPod({ name: 'checkout-6d9f7c-abcde', namespace: 'shop', ...owned }), resource: 'pods' },
    { body: debugPod, resource: 'pods' },
  ];
  if (opts.networkPolicy !== false) records.push({ body: networkPolicy('default-deny', 'ci'), resource: 'networkpolicies' });
  return records.map((r) => ({ ...r, at }));
}

const ingest = (cluster: string, records: K8sRecord[], now: number) => ingestK8sLogs(ctx(), k8sLogsModel(cluster, records, now), { bytes: 0, now });

interface ManifestRow {
  kind: string;
  namespace: string;
  name: string;
  object: Json;
  source: string;
  deleted: boolean;
}
const manifests = (cluster: string) =>
  query<ManifestRow>(ctx(), sql`select kind, namespace, name, object, source, deleted_at is not null as deleted from k8s_manifests where cluster = ${cluster} order by kind, namespace, name`);
const live = async (cluster: string) => (await manifests(cluster)).filter((m) => !m.deleted).map((m) => `${m.kind}/${m.namespace}/${m.name}`);

describe('object specs from the k8sobjects intake', () => {
  it('keeps sanitized specs of the top-level objects, next to the inventory', async () => {
    const res = await ingest('posture-a', postureRecords(T0), T0);
    expect(res.objects).toBeGreaterThan(0);
    expect(await live('posture-a')).toEqual([
      'ClusterRole//cluster-admin',
      'ClusterRole//view',
      'ClusterRoleBinding//ci-admin',
      'Deployment/shop/checkout',
      'Namespace//ci',
      'Namespace//shop',
      'NetworkPolicy/ci/default-deny',
      // The ReplicaSet and the pod it owns are the Deployment's: only the bare pod is kept.
      'Pod/shop/debug',
      'Role/ci/reader',
      'ServiceAccount/ci/deployer',
      'ServiceAccount/shop/default',
    ]);

    const rows = await manifests('posture-a');
    const text = JSON.stringify(rows.map((r) => r.object));
    for (const secret of ['hunter2-4b7e', 'flag-5d2a', 'flag-8e3f', 'applied-9c1d', 'managedFields', '"status"']) expect(text).not.toContain(secret);

    const checkout = rows.find((r) => r.name === 'checkout')!.object;
    expect(checkout.kind).toBe('Deployment');
    const c = checkout.spec.template.spec.containers[0];
    expect(c.securityContext).toEqual({ privileged: true });
    expect(c.env).toEqual([
      { name: 'DB_PASSWORD', value: '[redacted]' },
      { name: 'LOG_LEVEL', value: '[redacted]' },
      { name: 'EMPTY_TOKEN', value: '' },
      { name: 'VAULT_SECRET', value: 'vault:secret/data/checkout' },
      { name: 'API_TOKEN', valueFrom: { secretKeyRef: { name: 'checkout', key: 'token' } } },
    ]);
    expect(c.args).toEqual(['--password=[redacted]', '--token', '[redacted]', '--port=8080', '--verbose']);
    expect(rows.find((r) => r.kind === 'ClusterRoleBinding')!.object.roleRef.name).toBe('cluster-admin');

    // The explorer inventory is unaffected, and the posture kinds' pulls are tracked per kind.
    const clusters = await h.api<K8sClustersResponse>('GET', '/kubernetes/clusters');
    expect(clusters.clusters.map((x) => x.name)).toContain('posture-a');
    const [cluster] = await query<{ pulls: Json }>(ctx(), sql`select meta->'pulls' as pulls from k8s_clusters where name = 'posture-a'`);
    expect(Object.keys(cluster!.pulls)).toEqual(expect.arrayContaining(['ClusterRole', 'ClusterRoleBinding', 'ServiceAccount', 'NetworkPolicy', 'Deployment', 'Pod']));
  });

  it('only touches unchanged specs on the next pull', async () => {
    const before = await query<{ name: string; updated: string }>(ctx(), sql`select name, last_seen_at::text as updated from k8s_manifests where cluster = 'posture-a' and name = 'ci-admin'`);
    await ingest('posture-a', postureRecords(T0 + 5 * MIN), T0 + 5 * MIN);
    const after = await query<{ name: string; updated: string }>(ctx(), sql`select name, last_seen_at::text as updated from k8s_manifests where cluster = 'posture-a' and name = 'ci-admin'`);
    expect(after[0]!.updated).not.toBe(before[0]!.updated);
    expect((await live('posture-a')).length).toBe(11);
  });

  it('applies watched changes and deletions', async () => {
    const at = T0 + 6 * MIN;
    await ingest(
      'posture-a',
      [
        { body: watch('ADDED', role('deployer', 'ci', [{ apiGroups: [''], resources: ['secrets'], verbs: ['get'] }])), resource: 'roles', at },
        { body: watch('DELETED', clusterRole('view', [])), resource: 'clusterroles', at },
      ],
      at,
    );
    const rows = await manifests('posture-a');
    expect(rows.find((r) => r.name === 'deployer' && r.kind === 'Role')).toMatchObject({ source: 'watch', deleted: false });
    expect(rows.find((r) => r.name === 'view')).toMatchObject({ deleted: true });
  });

  it('marks specs missing from later pulls deleted, only once a newer pull arrived', async () => {
    // Pulled every 5 minutes; the network policy is gone from the pulls after T0 + 5 min. The
    // ClusterRole deleted by the watch above is in them again: it was re-created.
    for (const i of [2, 3, 4, 5]) await ingest('posture-a', postureRecords(T0 + i * 5 * MIN, { networkPolicy: false }), T0 + i * 5 * MIN);
    expect(await markStaleManifests(ctx(), T0 + 26 * MIN)).toBe(1);
    const live1 = await live('posture-a');
    expect(live1).not.toContain('NetworkPolicy/ci/default-deny');
    expect(live1).toContain('ClusterRole//view');
    // Watched objects are only deleted by the watch.
    expect(live1).toContain('Role/ci/deployer');

    // The collector went away: however long, nothing else is marked deleted.
    expect(await markStaleManifests(ctx(), T0 + 5 * HOUR)).toBe(0);
    expect(await live('posture-a')).toEqual(live1);

    // Deleted specs are purged after the inventory's retention.
    expect(await purgeManifests(ctx(), T0 + 2 * HOUR)).toBe(0);
    expect(await purgeManifests(ctx(), T0 + 26 * HOUR)).toBe(1);
    expect((await manifests('posture-a')).filter((m) => m.deleted)).toEqual([]);
  });
});

describe('posture scans of reporting clusters', () => {
  it('serves only clusters whose collector reports RBAC', async () => {
    await ingest('workloads-only', [{ body: rawDeployment({ name: 'web', namespace: 'shop' }), resource: 'deployments', at: T0 }], T0);
    expect(await live('workloads-only')).toEqual(['Deployment/shop/web']);
    expect(postureKubernetesSource()).toBe(kubernetesPostureSource);
    const clusters = (await kubernetesPostureSource.clusters(ctx())).map((c) => c.name);
    expect(clusters).toContain('posture-a');
    expect(clusters).not.toContain('workloads-only');
    await expect(kubernetesPostureSource.objects(ctx(), 'workloads-only')).rejects.toThrow(/objects\.posture/);
  });

  it('scans a cluster from its specs', async () => {
    await syncAccounts(ctx());
    const [account] = await ctx().db.select().from(postureAccounts).where(eq(postureAccounts.key, 'k8s:posture-a'));
    expect(account).toMatchObject({ kind: 'kubernetes', provider: 'kubernetes', name: 'posture-a', enabled: false });
    expect(await ctx().db.select().from(postureAccounts).where(eq(postureAccounts.key, 'k8s:workloads-only'))).toEqual([]);

    const scan = await runScan(ctx(), account!.id, { trigger: 'manual', alerts: false });
    expect(scan).toMatchObject({ status: 'ok', errors: [] });
    expect(scan.resources).toBeGreaterThanOrEqual(8);

    const failing = await h.api<PostureFindingsResponse>('GET', `/posture/findings?account=${account!.id}&limit=500`);
    const open = new Set(failing.findings.map((f) => `${f.ruleId} ${f.resource.resourceId}`));
    for (const expected of [
      'k8s-privileged k8s://posture-a/Deployment/shop/checkout',
      // Still flagged with the value redacted: only the value is hidden, not that there is one.
      'k8s-plaintext-secret-env k8s://posture-a/Deployment/shop/checkout',
      'k8s-host-network k8s://posture-a/Pod/shop/debug',
      'k8s-binding-cluster-admin k8s://posture-a/ClusterRoleBinding/ci-admin',
      'k8s-role-secrets k8s://posture-a/Role/ci/deployer',
      'k8s-namespace-network-policy k8s://posture-a/Namespace/shop',
    ])
      expect(open).toContain(expected);
    expect(open).not.toContain('k8s-privileged k8s://posture-a/Pod/shop/checkout-6d9f7c-abcde');
  });

  it('fails the scan of a cluster that stopped reporting RBAC', async () => {
    await ctx().db.insert(postureAccounts).values({ key: 'k8s:workloads-only', kind: 'kubernetes', provider: 'kubernetes', name: 'workloads-only', enabled: false, status: 'disabled' });
    const [account] = await ctx().db.select().from(postureAccounts).where(eq(postureAccounts.key, 'k8s:workloads-only'));
    const scan = await runScan(ctx(), account!.id, { trigger: 'manual', alerts: false });
    expect(scan.status).toBe('error');
    expect(scan.errors[0]!.message).toMatch(/objects\.posture/);
  });

  it('drops the specs with the cluster', async () => {
    expect((await h.apiRaw('DELETE', '/kubernetes/clusters/posture-a')).statusCode).toBeLessThan(300);
    expect(await manifests('posture-a')).toEqual([]);
    expect((await kubernetesPostureSource.clusters(ctx())).map((c) => c.name)).not.toContain('posture-a');
  });
});
