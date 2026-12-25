import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { K8S_LIMITS } from '../src/shared/kubernetes';
import { ingestK8sLogs } from '../src/telemetry/kubernetes/ingest';
import { normalizeObject, type K8sObjectInput } from '../src/telemetry/kubernetes/normalize';
import { listObjects } from '../src/telemetry/kubernetes/query';
import { runK8sRetention } from '../src/telemetry/kubernetes/runtime';
import { deleteCluster, markStale, notePull, purgeKubernetes, resetKubernetesCaches, touchCluster, upsertObjects } from '../src/telemetry/kubernetes/store';
import { query } from '../src/telemetry/metrics/db';
import { bootIntake } from './intake-helpers';
import { HOUR, iso, k8sLogsModel, MIN, rawDeployment, rawNode, rawPod, uid, type K8sRecord } from './kubernetes-helpers';

let h: Awaited<ReturnType<typeof bootIntake>>;
const ctx = () => h.opsvorn.ctx;
const T0 = Math.floor(Date.now() / 1000) * 1000;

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
const list = (cluster: string, extra: Parameters<typeof listObjects>[1] = {}, now = T0) => listObjects(ctx(), { cluster, limit: 500, ...extra }, now);
const byName = async (cluster: string, name: string, now = T0) => (await list(cluster, { q: name, deleted: 'include' }, now)).items.find((o) => o.name === name);

describe('object store', () => {
  it('writes a snapshot, then only touches unchanged objects', async () => {
    const owned = { owner: { kind: 'ReplicaSet', name: 'api-7d9f8b6c5' }, labels: { app: 'api', 'pod-template-hash': '7d9f8b6c5' } };
    const pods = [1, 2, 3].map((i) => rawPod({ name: `api-${i}`, namespace: 'shop', uid: uid(), rv: 100, ...owned }));
    const objects = [...pods.map(norm), norm(rawDeployment({ name: 'api', namespace: 'shop' })), norm(rawNode({ name: 'node-a' }))];
    const first = await upsertObjects(ctx(), 'snap', objects, { source: 'snapshot', now: T0 });
    expect(first).toMatchObject({ written: 5, touched: 0, skipped: 0, dropped: 0 });
    expect(first.transitions.map((t) => [t.input.kind, t.prev])).toEqual([
      ['Deployment', null],
      ['Node', null],
    ]);

    const again = await upsertObjects(ctx(), 'snap', objects, { source: 'snapshot', now: T0 + MIN });
    expect(again).toMatchObject({ written: 0, touched: 5, transitions: [] });

    const crashing = norm(
      rawPod({
        name: 'api-2',
        namespace: 'shop',
        uid: pods[1]!.metadata.uid,
        rv: 101,
        ...owned,
        containers: [{ name: 'app', restarts: 3, state: { waiting: { reason: 'CrashLoopBackOff' } } }],
      }),
    );
    const changed = await upsertObjects(ctx(), 'snap', [...objects.filter((o) => o.name !== 'api-2'), crashing], { source: 'snapshot', now: T0 + 2 * MIN });
    expect(changed).toMatchObject({ written: 1, touched: 4 });

    const res = await list('snap', {}, T0 + 2 * MIN);
    expect(res.counts.total).toBe(5);
    expect(res.items[0]).toMatchObject({ name: 'api-2', status: 'CrashLoopBackOff', health: 'critical', workloadKind: 'Deployment', workloadName: 'api', lastSeenAt: iso(T0 + 2 * MIN) });
    expect(res.items.find((o) => o.name === 'api-1')!.lastSeenAt).toBe(iso(T0 + 2 * MIN));
  });

  it('applies watch events in order and keeps deleted objects for a while', async () => {
    const id = uid();
    const pod = (rv: number, extra: Partial<Parameters<typeof rawPod>[0]> = {}) => norm(rawPod({ name: 'web-0', namespace: 'shop', uid: id, rv, ...extra }));
    await upsertObjects(ctx(), 'watch', [pod(100)], { source: 'snapshot', now: T0 });
    const modified = await upsertObjects(ctx(), 'watch', [pod(105, { containers: [{ name: 'app', ready: false }] })], { source: 'watch', now: T0 + MIN });
    expect(modified.written).toBe(1);
    expect((await byName('watch', 'web-0'))!.status).toBe('NotReady');

    const late = await upsertObjects(ctx(), 'watch', [pod(103)], { source: 'watch', now: T0 + 2 * MIN });
    expect(late).toMatchObject({ written: 0, skipped: 1 });
    expect((await byName('watch', 'web-0'))!.status).toBe('NotReady');

    await upsertObjects(ctx(), 'watch', [pod(106)], { source: 'watch', deleted: true, now: T0 + 3 * MIN });
    expect((await list('watch')).items).toEqual([]);
    const gone = await list('watch', { deleted: 'only' });
    expect(gone.items.map((o) => [o.name, o.deletedAt])).toEqual([['web-0', iso(T0 + 3 * MIN)]]);

    // The StatefulSet recreates its pod under the same name with a new uid.
    const recreated = norm(rawPod({ name: 'web-0', namespace: 'shop', uid: uid(), rv: 2, createdAt: T0 + 4 * MIN }));
    expect((await upsertObjects(ctx(), 'watch', [recreated], { source: 'watch', now: T0 + 4 * MIN })).written).toBe(1);
    expect(await byName('watch', 'web-0', T0 + 4 * MIN)).toMatchObject({ deletedAt: null, uid: recreated.uid, firstSeenAt: iso(T0 + 4 * MIN) });
  });

  it('counts recent restarts from the first sighting and carries unhealthy-since', async () => {
    const id = uid();
    const old = (rv: number, restarts: number, readyFalse: number) =>
      norm(
        rawPod({
          name: 'worker-1',
          namespace: 'jobs',
          uid: id,
          rv,
          createdAt: T0 - 3 * HOUR,
          containers: [{ name: 'app', restarts, state: { waiting: { reason: 'CrashLoopBackOff' } } }],
          conditions: [{ type: 'Ready', status: 'False', lastTransitionTime: iso(readyFalse) }],
        }),
      );
    await upsertObjects(ctx(), 'restarts', [old(1, 10, T0 - 30 * MIN)], { source: 'snapshot', now: T0 });
    expect(await byName('restarts', 'worker-1')).toMatchObject({ restarts: 10, recentRestarts: 0, unhealthySince: iso(T0 - 30 * MIN) });
    await upsertObjects(ctx(), 'restarts', [old(2, 14, T0 - 2 * MIN)], { source: 'snapshot', now: T0 + 5 * MIN });
    expect(await byName('restarts', 'worker-1', T0 + 5 * MIN)).toMatchObject({ restarts: 14, recentRestarts: 4, unhealthySince: iso(T0 - 30 * MIN) });

    const young = norm(rawPod({ name: 'worker-2', namespace: 'jobs', createdAt: T0 - 10 * MIN, containers: [{ name: 'app', restarts: 3 }] }));
    await upsertObjects(ctx(), 'restarts', [young], { source: 'snapshot', now: T0 });
    expect(await byName('restarts', 'worker-2')).toMatchObject({ restarts: 3, recentRestarts: 3 });
  });

  it('never lets metric-derived state overwrite a fresh snapshot', async () => {
    const snap = norm(rawPod({ name: 'cart-1', namespace: 'shop', labels: { app: 'cart' } }));
    await upsertObjects(ctx(), 'mixed', [snap], { source: 'snapshot', now: T0 });
    const fromMetrics: K8sObjectInput = { ...snap, uid: null, resourceVersion: null, status: 'Pending', health: 'warning', labels: {}, annotations: {} };
    expect(await upsertObjects(ctx(), 'mixed', [fromMetrics], { source: 'metrics', scheme: 'otel', now: T0 + MIN })).toMatchObject({ written: 0, skipped: 1 });
    expect(await byName('mixed', 'cart-1', T0 + MIN)).toMatchObject({ status: 'Running', source: 'snapshot' });

    const later = T0 + K8S_LIMITS.snapshotFreshMs + MIN;
    expect(await upsertObjects(ctx(), 'mixed', [fromMetrics], { source: 'metrics', scheme: 'otel', now: later })).toMatchObject({ written: 1, skipped: 0 });
    const row = await byName('mixed', 'cart-1', later);
    // Metrics keep what they cannot know (uid, labels) from the snapshot.
    expect(row).toMatchObject({ status: 'Pending', source: 'metrics', uid: snap.uid, labels: snap.labels });
  });

  it('marks objects missing from later pulls deleted, reports removed nodes and purges after a day', async () => {
    const cluster = 'stale';
    const pull = async (at: number, objects: K8sObjectInput[]) => {
      const pod = await notePull(ctx(), cluster, 'Pod', at, at);
      const node = await notePull(ctx(), cluster, 'Node', at, at);
      await touchCluster(ctx(), cluster, { source: 'snapshot', pulls: { Pod: pod.info, Node: node.info } }, at);
      await upsertObjects(ctx(), cluster, objects, { source: 'snapshot', now: at });
    };
    const a = norm(rawPod({ name: 'a', namespace: 'shop' }));
    const b = norm(rawPod({ name: 'b', namespace: 'shop' }));
    const n1 = norm(rawNode({ name: 'node-1' }));
    const n2 = norm(rawNode({ name: 'node-2' }));
    await pull(T0, [a, b, n1, n2]);
    await pull(T0 + MIN, [a, n1]);

    // Not yet three pull intervals without them.
    expect((await markStale(ctx(), T0 + 2 * MIN)).filter((r) => r.cluster === cluster)).toEqual([]);
    const res = await runK8sRetention(ctx(), T0 + 4 * MIN, false);
    expect(res.removed).toBeGreaterThanOrEqual(2);
    expect((await list(cluster, { deleted: 'only' }, T0 + 4 * MIN)).items.map((o) => o.name).sort()).toEqual(['b', 'node-2']);
    const changes = await query<{ title: string; kind: string; source: string }>(ctx(), sql`select title, kind, source from change_events where source = 'kubernetes' and title like ${'%left stale'}`);
    expect(changes).toEqual([{ title: 'Node node-2 left stale', kind: 'infrastructure', source: 'kubernetes' }]);

    // The collector stopped: no newer pull, so nothing else is marked deleted however long it stays away.
    expect((await markStale(ctx(), T0 + 3 * HOUR)).filter((r) => r.cluster === cluster)).toEqual([]);
    expect((await list(cluster, {}, T0 + 3 * HOUR)).items.map((o) => o.name).sort()).toEqual(['a', 'node-1']);

    expect((await purgeKubernetes(ctx(), T0 + 23 * HOUR)).objects).toBe(0);
    expect((await purgeKubernetes(ctx(), T0 + 25 * HOUR)).objects).toBeGreaterThanOrEqual(2);
    expect((await list(cluster, { deleted: 'include' }, T0 + 25 * HOUR)).items.map((o) => o.name).sort()).toEqual(['a', 'node-1']);
  });

  it('caps the objects of a cluster, purging deleted ones first', async () => {
    const limits = K8S_LIMITS as { maxObjectsPerCluster: number };
    const saved = limits.maxObjectsPerCluster;
    limits.maxObjectsPerCluster = 5;
    resetKubernetesCaches(ctx());
    try {
      const cluster = 'capped';
      await touchCluster(ctx(), cluster, { source: 'snapshot' }, T0);
      const pods = (names: string[]) => names.map((name) => norm(rawPod({ name, namespace: 'shop' })));
      const first = pods(['p1', 'p2', 'p3', 'p4']);
      await upsertObjects(ctx(), cluster, first, { source: 'snapshot', now: T0 });
      await upsertObjects(ctx(), cluster, [first[0]!], { source: 'watch', deleted: true, now: T0 + MIN });
      const res = await upsertObjects(ctx(), cluster, pods(['p5', 'p6', 'p7']), { source: 'snapshot', now: T0 + 2 * MIN });
      expect(res).toMatchObject({ written: 2, dropped: 1 });
      const all = await list(cluster, { deleted: 'include' }, T0 + 2 * MIN);
      expect(all.items.map((o) => o.name).sort()).toEqual(['p2', 'p3', 'p4', 'p5', 'p6']);
      const [meta] = await query<{ dropped: string }>(ctx(), sql`select meta->>'dropped' as dropped from k8s_clusters where name = ${cluster}`);
      expect(meta!.dropped).toBe('1');
      // Known objects are still updated at the cap.
      const updated = norm(rawPod({ name: 'p2', namespace: 'shop', uid: first[1]!.uid!, rv: 2000, phase: 'Failed', containers: [{ name: 'app', state: { terminated: { reason: 'Error', exitCode: 1 } } }] }));
      expect((await upsertObjects(ctx(), cluster, [updated], { source: 'watch', now: T0 + 3 * MIN })).written).toBe(1);
    } finally {
      limits.maxObjectsPerCluster = saved;
      resetKubernetesCaches(ctx());
    }
  });

  it('deletes a cluster with its objects', async () => {
    await touchCluster(ctx(), 'doomed', { source: 'snapshot' }, T0);
    await upsertObjects(ctx(), 'doomed', [norm(rawPod({ name: 'x', namespace: 'shop' }))], { source: 'snapshot', now: T0 });
    expect(await deleteCluster(ctx(), 'doomed')).toBe(true);
    expect((await list('doomed', { deleted: 'include' })).items).toEqual([]);
    expect(await deleteCluster(ctx(), 'doomed')).toBe(false);
  });
});

describe('snapshot ingest at scale', () => {
  const at = T0 + 10 * MIN;
  const records: K8sRecord[] = [];
  let firstMs = 0;

  it('ingests a 5,000-pod snapshot', { timeout: 120_000 }, async () => {
    for (let n = 0; n < 50; n++) records.push({ body: rawNode({ name: `big-node-${n}` }), at });
    for (let d = 0; d < 100; d++) records.push({ body: rawDeployment({ name: `svc-${d}`, namespace: `team-${d % 20}`, replicas: 50 }), at });
    for (let i = 0; i < 5000; i++) {
      const d = i % 100;
      records.push({
        body: rawPod({
          name: `svc-${d}-6d9f7c-${i.toString(36).padStart(5, '0')}`,
          namespace: `team-${d % 20}`,
          owner: { kind: 'ReplicaSet', name: `svc-${d}-6d9f7c` },
          labels: { app: `svc-${d}`, 'pod-template-hash': '6d9f7c' },
          node: `big-node-${i % 50}`,
        }),
        at,
      });
    }
    const model = k8sLogsModel('big', records, at);
    const start = performance.now();
    const first = await ingestK8sLogs(ctx(), model, { bytes: 0, now: at });
    firstMs = performance.now() - start;
    expect(first.objects).toBe(5150);
    expect(firstMs).toBeLessThan(60_000);
    const res = await list('big', { kinds: ['Pod'], limit: 1 }, at);
    expect(res.counts.total).toBe(5000);
    expect(res.nextCursor).not.toBeNull();
  });

  it('refreshes an unchanged 5,000-pod snapshot', { timeout: 120_000 }, async () => {
    const nextPull = k8sLogsModel('big', records.map((r) => ({ ...r, at: at + MIN })), at + MIN);
    const start = performance.now();
    const second = await ingestK8sLogs(ctx(), nextPull, { bytes: 0, now: at + MIN });
    const secondMs = performance.now() - start;
    expect(second.objects).toBe(5150);
    console.log(`[kubernetes] 5,000-pod snapshot (5,150 objects): first ingest ${Math.round(firstMs)} ms, unchanged re-pull ${Math.round(secondMs)} ms`);
    expect(secondMs).toBeLessThan(60_000);
    const res = await list('big', { kinds: ['Pod'], deleted: 'exclude', limit: 1 }, at + MIN);
    expect(res.items[0]!.lastSeenAt).toBe(iso(at + MIN));
  });
});
