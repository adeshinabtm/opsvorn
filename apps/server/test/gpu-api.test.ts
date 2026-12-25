// GPU monitoring end to end: the nvidia-smi and kernel-log intake, health events that page, the
// cost report, training-job stragglers, DCGM exporter scrapes, model-server metrics and RBAC.
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, k8sClusters, k8sObjects, scrapeTargets, services } from '../src/db/schema';
import type { GpuCostReport, GpuDevice, GpuHealthEvent, GpuJob, GpuServingModel } from '../src/shared/gpu';
import { evaluateGpuHealth } from '../src/telemetry/gpu/health';
import { type GpuSample, ingestNvidiaSmi, recordGpuSamples } from '../src/telemetry/gpu/inventory';
import { resetKubernetesPodCache } from '../src/telemetry/gpu/k8s-pods';
import { NVIDIA_SMI_APPS_COMMAND, NVIDIA_SMI_GPU_COMMAND } from '../src/telemetry/gpu/nvidia-smi';
import { normalizeDcgm } from '../src/telemetry/gpu/normalize';
import { refreshServing } from '../src/telemetry/gpu/serving';
import { scrapeTarget } from '../src/telemetry/intake/scrape';
import { bootIntake, type Harness } from './intake-helpers';

const H100 = 'NVIDIA H100 80GB HBM3';
const gpuId = (n: number) => `GPU-${String(n).padStart(8, '0')}-aaaa-bbbb-cccc-0000000000${String(n).padStart(2, '0')}`;

interface Row {
  uuid: string;
  index: number;
  pci: string;
  util: number;
  memUsed: number;
  name?: string;
  temp?: number;
  ecc?: number;
}

/** One line of `nvidia-smi --query-gpu=<NVIDIA_SMI_GPU_FIELDS> --format=csv,noheader,nounits`. */
const smiRow = (r: Row) =>
  `2026/12/11 10:00:00.000, ${r.uuid}, ${r.index}, ${r.name ?? H100}, 00000000:${r.pci}:00.0, 550.54.15, ${r.util}, 20, 81559, ${r.memUsed}, ${r.temp ?? 55}, 300.00, 700.00, 1980, 2619, P0, 0x0000000000000000, ${r.ecc ?? 0}`;
const smi = (...rows: Row[]) => `${rows.map(smiRow).join('\n')}\n`;

let h: Harness;
const servers: http.Server[] = [];

async function serve(body: () => string): Promise<string> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
    res.end(body());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/metrics`;
}

const post = (kind: 'nvidia-smi' | 'nvidia-smi-apps' | 'kernel-log', host: string | null, text: string, opts: { key?: string | null; tags?: string } = {}) =>
  h.send('POST', `/api/v1/gpu/intake/${kind}`, text, {
    key: opts.key,
    headers: { 'content-type': 'text/plain', ...(host !== null ? { 'x-opsvorn-host': host } : {}), ...(opts.tags ? { 'x-opsvorn-tags': opts.tags } : {}) },
  });

const events = async (q = 'status=all') => (await h.api<{ events: GpuHealthEvent[] }>('GET', `/gpu/events?${q}`)).events;
const device = async (uuid: string) => (await h.api<{ device: GpuDevice; processes: Array<{ pid: number; name: string }>; events: GpuHealthEvent[] }>('GET', `/gpu/devices/${uuid}`));

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  for (const s of servers) s.close();
  await h?.close();
});

describe('GPU intake', () => {
  const a: Row = { uuid: gpuId(1), index: 0, pci: '3B', util: 97, memUsed: 72100 };
  const b: Row = { uuid: gpuId(2), index: 1, pci: '5E', util: 0, memUsed: 0 };

  it('authenticates with an ingest key or a runner token and validates the request', async () => {
    expect((await post('nvidia-smi', 'node-a', smi(a), { key: null })).statusCode).toBe(401);
    expect((await post('nvidia-smi', 'node-a', smi(a), { key: 'vgr_not-a-real-token' })).statusCode).toBe(401);
    expect((await post('nvidia-smi', null, smi(a))).statusCode).toBe(400);
    expect((await post('nvidia-smi', 'bad host!', smi(a))).statusCode).toBe(400);
    expect((await post('nvidia-smi', 'node-a', '  \n')).statusCode).toBe(400);

    const res = await post('nvidia-smi', 'node-a', smi(a, b), { tags: 'team=platform,node_pool=h100-pool' });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ accepted: 2, gpus: 2, warnings: [] });

    const { token } = await h.api<{ token: string }>('POST', '/locations', { id: 'edge-1', name: 'Edge One', region: 'eu-west' });
    const viaRunner = await h.send('POST', '/api/v1/gpu/intake/nvidia-smi?host=node-a', smi(a, b), { key: token, headers: { 'content-type': 'text/plain' } });
    expect(viaRunner.statusCode).toBe(202);
  });

  it('builds the inventory from nvidia-smi and the compute-apps list', async () => {
    const list = await h.api<{ devices: GpuDevice[]; total: number }>('GET', '/gpu/devices?host=node-a');
    expect(list.total).toBe(2);
    const gpuA = list.devices.find((d) => d.uuid === a.uuid)!;
    expect(gpuA).toMatchObject({ host: 'node-a', index: 0, model: 'h100', pciBusId: '0000:3b:00.0', team: 'platform', nodePool: 'h100-pool', allocated: true, idle: false, health: 'ok' });
    expect(gpuA.state.util).toBe(97);
    expect(list.devices.find((d) => d.uuid === b.uuid)).toMatchObject({ allocated: false, idle: false });

    const apps = await post('nvidia-smi-apps', 'node-a', `${a.uuid}, 4242, python3, 70000\nGPU-ffffffff-0000-0000-0000-000000000000, 7, ghost, 10\n`);
    expect(apps.statusCode).toBe(202);
    expect(apps.json().warnings.join(' ')).toMatch(/not in the inventory/);
    const detail = await device(a.uuid);
    expect(detail.processes).toMatchObject([{ pid: 4242, name: 'python3' }]);
    expect(detail.device.state.processes).toBe(1);

    // nvidia-smi prints nothing when no compute processes run: that clears the host's list.
    expect((await post('nvidia-smi-apps', 'node-a', '')).statusCode).toBe(202);
    const cleared = await device(a.uuid);
    expect(cleared.processes).toEqual([]);
    expect(cleared.device.state.processes).toBe(0);
    expect((await post('nvidia-smi-apps', 'node-a', `${a.uuid}, 4242, python3, 70000\n`)).statusCode).toBe(202);
  });

  it('turns kernel-log XIDs into health events that page once and resolve with the alert', async () => {
    const [svc] = await h.opsvorn.ctx.db.insert(services).values({ name: 'GPU fleet' }).returning();
    await h.api('PUT', '/gpu/settings', { alertServiceId: svc!.id });

    const line = (secondsAgo: number) => `${new Date(Date.now() - secondsAgo * 1000).toISOString()} node-a kernel: NVRM: Xid (PCI:0000:3b:00): 79, pid=4242, name=python3, GPU has fallen off the bus.`;
    const first = line(60);
    const res = await post('kernel-log', 'node-a', `${first}\n${new Date(Date.now() - 5 * 3_600_000).toISOString()} node-a kernel: NVRM: Xid (PCI:0000:3b:00): 48, old\n`);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ accepted: 1 });
    expect(res.json().warnings.join(' ')).toMatch(/older than 2 hours/);

    const [xid] = (await events()).filter((e) => e.gpuUuid === a.uuid && e.rule === 'xid-79');
    expect(xid).toMatchObject({ code: 79, severity: 'critical', status: 'open', count: 1, paged: true });
    const dedupKey = `gpu:${a.uuid}:xid-79`;
    const raised = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, dedupKey));
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ id: xid!.alertId, serviceId: svc!.id, source: 'gpu', status: 'triggered' });
    expect((await device(a.uuid)).device).toMatchObject({ health: 'critical', lastXid: 79 });

    // Re-sending the same lines (the agent tails the log) does not count again; a new line does.
    expect((await post('kernel-log', 'node-a', first)).json()).toMatchObject({ accepted: 0 });
    expect((await post('kernel-log', 'node-a', `${first}\n${line(10)}`)).json()).toMatchObject({ accepted: 1 });
    const [again] = (await events()).filter((e) => e.gpuUuid === a.uuid && e.rule === 'xid-79');
    expect(again).toMatchObject({ id: xid!.id, count: 2 });
    expect(await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, dedupKey))).toHaveLength(1);

    const resolved = await h.api<GpuHealthEvent>('POST', `/gpu/events/${xid!.id}/resolve`);
    expect(resolved.status).toBe('resolved');
    const [alert] = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, dedupKey));
    expect(alert!.status).toBe('resolved');
    expect((await device(a.uuid)).device.health).toBe('ok');
  });

  it('creates a stub GPU for an XID on an unknown PCI address', async () => {
    const res = await post('kernel-log', 'node-z', 'NVRM: Xid (PCI:0000:af:00): 13, pid=1, Graphics Engine Exception');
    expect(res.json()).toMatchObject({ accepted: 1 });
    const stub = await device('node-z/pci:0000:af:00.0');
    expect(stub.device).toMatchObject({ host: 'node-z', sources: ['kernel-log'], lastXid: 13, health: 'warning' });
    expect(stub.events).toMatchObject([{ rule: 'xid-13', severity: 'warning', paged: false }]);
  });

  it('marks a GPU that disappears from nvidia-smi as lost and pages', async () => {
    expect((await post('nvidia-smi', 'node-a', smi(a))).json()).toMatchObject({ accepted: 1, gpus: 1 });
    const lost = await device(b.uuid);
    expect(lost.device.health).toBe('lost');
    expect(lost.events).toMatchObject([{ rule: 'lost', severity: 'critical', status: 'open', paged: true }]);
    const [alert] = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, `gpu:${b.uuid}:lost`));
    expect(alert!.status).toBe('triggered');
  });

  it('auto-resolves the event and its alert when the GPU reports again', async () => {
    await ingestNvidiaSmi(h.opsvorn.ctx, { host: 'node-a', text: smi(a, b), now: Date.now() + 1000 });
    expect(await evaluateGpuHealth(h.opsvorn.ctx, Date.now() + 2000)).toMatchObject({ resolved: 1 });
    const back = await device(b.uuid);
    expect(back.device.health).toBe('ok');
    expect(back.events).toMatchObject([{ rule: 'lost', status: 'resolved' }]);
    const [alert] = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, `gpu:${b.uuid}:lost`));
    expect(alert!.status).toBe('resolved');
  });

  it('pages on new uncorrectable ECC errors', async () => {
    const c: Row = { uuid: gpuId(3), index: 0, pci: '18', util: 50, memUsed: 1000 };
    await post('nvidia-smi', 'ecc-node', smi(c));
    expect((await device(c.uuid)).events).toEqual([]);
    await post('nvidia-smi', 'ecc-node', smi({ ...c, ecc: 2 }));
    const detail = await device(c.uuid);
    expect(detail.events).toMatchObject([{ rule: 'ecc-dbe', severity: 'critical', count: 2, paged: true }]);
    expect(detail.device.health).toBe('critical');
  });
});

describe('GPU cost and jobs', () => {
  it('prices GPU-hours and splits out idle allocated time', async () => {
    await h.api('PUT', '/gpu/settings', { prices: { h100: 10 } });
    const idle: Row = { uuid: gpuId(11), index: 0, pci: '18', util: 0, memUsed: 70000 };
    const busy: Row = { uuid: gpuId(12), index: 1, pci: '2A', util: 90, memUsed: 60000 };
    const start = Date.now() - 61 * 60_000;
    for (let i = 0; i < 12; i++) await ingestNvidiaSmi(h.opsvorn.ctx, { host: 'cost-node', text: smi(idle, busy), tags: { team: 'research' }, now: start + i * 5 * 60_000 });

    const report = await h.api<GpuCostReport>('GET', '/gpu/cost?range=24h&host=cost-node&groupBy=gpu');
    expect(report.totals.gpuHours).toBeCloseTo(2, 5);
    expect(report.totals.costUsd).toBeCloseTo(20, 5);
    expect(report.totals.idleHours).toBeCloseTo(1, 5);
    expect(report.totals.idleCostUsd).toBeCloseTo(10, 5);
    expect(report.totals.underusedHours).toBeCloseTo(0, 5);
    expect(report.rows.find((r) => r.key === idle.uuid)).toMatchObject({ idleCostUsd: 10, wastePct: 100 });
    expect(report.rows.find((r) => r.key === busy.uuid)).toMatchObject({ idleCostUsd: 0, avgUtil: 90 });

    const byTeam = await h.api<GpuCostReport>('GET', '/gpu/cost?range=24h&host=cost-node');
    expect(byTeam.rows.map((r) => r.key)).toEqual(['research']);
  });

  it('finds training-job stragglers', async () => {
    const utils = [95, 93, 94, 40];
    const text = smi(...utils.map((util, i) => ({ uuid: gpuId(20 + i), index: i, pci: `1${i}`, util, memUsed: 70000 })));
    expect((await post('nvidia-smi', 'train-node', text, { tags: 'job=ft-llama-8b,team=research' })).statusCode).toBe(202);
    const { jobs } = await h.api<{ jobs: GpuJob[] }>('GET', '/gpu/jobs');
    const job = jobs.find((j) => j.job === 'ft-llama-8b')!;
    expect(job).toMatchObject({ gpus: 4, hosts: 1, team: 'research' });
    expect(job.stragglers).toMatchObject([{ uuid: gpuId(23), util: 40 }]);
  });

  it('serves the overview and heatmap to viewers', async () => {
    const viewer = await h.addUser('Vera', 'viewer');
    const overview = await h.api<{ devices: { total: number; lost: number } }>('GET', '/gpu/overview', undefined, viewer.cookie);
    expect(overview.devices.total).toBeGreaterThanOrEqual(8);
    const heatmap = await h.api<{ rows: unknown[] }>('GET', '/gpu/heatmap?range=1h', undefined, viewer.cookie);
    expect(heatmap.rows.length).toBeGreaterThan(0);
  });

  it('counts a GPU that stopped reporting as lost on the overview', async () => {
    type Counts = { devices: { lost: number; stale: number } };
    const before = await h.api<Counts>('GET', '/gpu/overview');
    const now = Date.now();
    const at = (uuid: string, index: number, ts: number): GpuSample => ({ uuid, host: 'node-silent', ts, source: 'dcgm', index, name: H100, util: 90, memUsedBytes: 60e9, memTotalBytes: 80e9 });
    await recordGpuSamples(h.opsvorn.ctx, [at(gpuId(77), 0, now - 20 * 60_000), at(gpuId(78), 1, now - 20 * 60_000)], { now: now - 20 * 60_000 });
    await recordGpuSamples(h.opsvorn.ctx, [at(gpuId(78), 1, now)], { now });
    await evaluateGpuHealth(h.opsvorn.ctx, now);
    expect((await device(gpuId(77))).events).toMatchObject([{ rule: 'lost', status: 'open' }]);
    const after = await h.api<Counts>('GET', '/gpu/overview');
    expect(after.devices.stale).toBe(before.devices.stale + 1);
    expect(after.devices.lost).toBe(before.devices.lost + 1);
  });
});

describe('GPU ownership from the Kubernetes inventory', () => {
  it('uses owner references and pod labels from clusters that report to Opsvorn', async () => {
    const pod = (namespace: string, name: string, node: string, extra: Partial<typeof k8sObjects.$inferInsert>) => ({
      cluster: 'gpu-prod',
      kind: 'Pod',
      namespace,
      name,
      node,
      source: 'snapshot',
      health: 'ok',
      ...extra,
    });
    await h.opsvorn.ctx.db.insert(k8sClusters).values({ name: 'gpu-prod' });
    await h.opsvorn.ctx.db.insert(k8sObjects).values([
      // A Deployment pod whose ReplicaSet hash doesn't match the name-shape guess.
      pod('serving', 'llama-api-7d9f8', 'gpu-node-1', { ownerKind: 'ReplicaSet', ownerName: 'llama-api-6b5c4d', workloadKind: 'Deployment', workloadName: 'llama-api', labels: { 'app.kubernetes.io/team': 'inference' } }),
      // A Kubeflow PyTorchJob worker: the job comes from the owner, the team from a plain label.
      pod('training', 'ft-llama-worker-3', 'gpu-node-1', { ownerKind: 'PyTorchJob', ownerName: 'ft-llama', workloadKind: 'PyTorchJob', workloadName: 'ft-llama', labels: { team: 'research' } }),
    ]);
    resetKubernetesPodCache();
    const now = Date.now();
    const sample = (n: number, index: number, alloc: { pod: string; namespace: string }): GpuSample => ({
      uuid: gpuId(n),
      host: 'gpu-node-1',
      ts: now,
      source: 'dcgm',
      index,
      name: H100,
      util: 80,
      memUsedBytes: 40e9,
      memTotalBytes: 80e9,
      cluster: 'gpu-prod',
      allocation: { ...alloc, container: 'main' },
    });
    await recordGpuSamples(h.opsvorn.ctx, [sample(61, 0, { pod: 'llama-api-7d9f8', namespace: 'serving' }), sample(62, 1, { pod: 'ft-llama-worker-3', namespace: 'training' }), sample(63, 2, { pod: 'other-app-0', namespace: 'serving' })], { now });

    expect((await device(gpuId(61))).device).toMatchObject({ workload: 'deployment/llama-api', team: 'inference', job: null });
    expect((await device(gpuId(62))).device).toMatchObject({ workload: 'pytorchjob/ft-llama', team: 'research', job: 'ft-llama' });
    // Not in the inventory: the pod-name guess still applies.
    expect((await device(gpuId(63))).device).toMatchObject({ workload: 'statefulset/other-app' });
  });
});

describe('GPU administration', () => {
  it('limits settings, templates and server-side fetches to admins', async () => {
    const viewer = await h.addUser('Vic', 'viewer');
    const responder = await h.addUser('Rae', 'responder');
    expect((await h.apiRaw('PUT', '/gpu/settings', { idleUtilPct: 10 }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/gpu/monitor-templates/apply', { ids: ['gpu-temperature'] }, responder.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/gpu/serving/preview', { url: 'http://127.0.0.1:1/metrics' }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/gpu/presets', { kind: 'dcgm', url: 'http://127.0.0.1:1/metrics' }, responder.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('GET', '/gpu/settings', undefined, viewer.cookie)).statusCode).toBe(200);
  });

  it('installs monitor templates once', async () => {
    const first = await h.api<{ created: Array<{ template: string; name: string }> }>('POST', '/gpu/monitor-templates/apply', { ids: ['gpu-temperature', 'serving-ttft'] });
    expect(first.created.map((c) => c.template).sort()).toEqual(['gpu-temperature', 'serving-ttft']);
    expect(first.created.every((c) => c.name.startsWith('[GPU] '))).toBe(true);
    const second = await h.api<{ created: unknown[] }>('POST', '/gpu/monitor-templates/apply', { ids: ['gpu-temperature'] });
    expect(second.created).toEqual([]);
  });

  it('rejects presets with a bad URL', async () => {
    const res = await h.apiRaw('POST', '/gpu/presets', { kind: 'vllm', url: 'ftp://model-server/metrics' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error ?? res.body).toMatch(/http:\/\/ or https:\/\//);
  });

  it('normalizes a scraped DCGM exporter into the inventory', async () => {
    const ids = `gpu="0",UUID="${gpuId(40)}",device="nvidia0",modelName="NVIDIA A100-SXM4-80GB",Hostname="dgx-07",pci_bus_id="00000000:07:00.0",DCGM_FI_DRIVER_VERSION="550.54.15",namespace="ml",pod="trainer-0",container="main"`;
    const url = await serve(() =>
      [
        ['DCGM_FI_DEV_GPU_UTIL', 77],
        ['DCGM_FI_DEV_FB_USED', 40000],
        ['DCGM_FI_DEV_FB_FREE', 41000],
        ['DCGM_FI_DEV_GPU_TEMP', 58],
        ['DCGM_FI_DEV_POWER_USAGE', 312.5],
        ['DCGM_FI_PROF_SM_ACTIVE', 0.55],
      ]
        .map(([name, v]) => `# TYPE ${name} gauge\n${name}{${ids}} ${v}`)
        .join('\n') + '\n',
    );
    const created = await h.api<{ id: string; tags: Record<string, string> }>('POST', '/gpu/presets', { kind: 'dcgm', url });
    expect(created.tags).toMatchObject({ gpu_preset: 'dcgm' });
    const [target] = await h.opsvorn.ctx.db.select().from(scrapeTargets).where(eq(scrapeTargets.id, created.id));
    expect(await scrapeTarget(h.opsvorn.ctx, target!)).toMatchObject({ status: 'ok' });
    expect((await normalizeDcgm(h.opsvorn.ctx, Date.now() + 60_000)).gpus).toBe(1);

    const { device: d } = await device(gpuId(40));
    expect(d).toMatchObject({ host: 'dgx-07', model: 'a100-80gb', sources: ['dcgm'], pod: 'trainer-0', namespace: 'ml', allocated: true });
    expect(d.state).toMatchObject({ util: 77, smActive: 55, temp: 58, powerW: 312.5 });
  });

  const vllm = (model: string, n: number) =>
    [
      '# TYPE vllm:num_requests_running gauge',
      `vllm:num_requests_running{model_name="${model}"} 12`,
      '# TYPE vllm:num_requests_waiting gauge',
      `vllm:num_requests_waiting{model_name="${model}"} ${3 * n}`,
      '# TYPE vllm:gpu_cache_usage_perc gauge',
      `vllm:gpu_cache_usage_perc{model_name="${model}"} 0.875`,
      '# TYPE vllm:request_success_total counter',
      `vllm:request_success_total{model_name="${model}",finished_reason="stop"} ${120 * n}`,
      '# TYPE vllm:generation_tokens_total counter',
      `vllm:generation_tokens_total{model_name="${model}"} ${60000 * n}`,
      '# TYPE vllm:time_to_first_token_seconds histogram',
      `vllm:time_to_first_token_seconds_bucket{model_name="${model}",le="0.5"} ${60 * n}`,
      `vllm:time_to_first_token_seconds_bucket{model_name="${model}",le="2.5"} ${110 * n}`,
      `vllm:time_to_first_token_seconds_bucket{model_name="${model}",le="5"} ${120 * n}`,
      `vllm:time_to_first_token_seconds_bucket{model_name="${model}",le="+Inf"} ${120 * n}`,
      `vllm:time_to_first_token_seconds_sum{model_name="${model}"} ${90 * n}`,
      `vllm:time_to_first_token_seconds_count{model_name="${model}"} ${120 * n}`,
      '',
    ].join('\n');

  it('reads vLLM metrics into serving stats with an SLO breach', async () => {
    let n = 0;
    const url = await serve(() => vllm('llama-3.1-70b', ++n));
    expect((await h.apiRaw('POST', '/gpu/presets', { kind: 'vllm', url, host: 'inference-1' })).statusCode).toBe(201);
    const t0 = Date.now();
    expect(await refreshServing(h.opsvorn.ctx, t0)).toMatchObject({ targets: 1, models: 1, errors: 0 });
    await refreshServing(h.opsvorn.ctx, t0 + 60_000);

    const { ttftSloMs, models } = await h.api<{ ttftSloMs: number; models: GpuServingModel[] }>('GET', '/gpu/serving');
    expect(ttftSloMs).toBe(2000);
    const m = models.find((x) => x.model === 'llama-3.1-70b')!;
    expect(m).toMatchObject({ engine: 'vllm', host: 'inference-1', stale: false, breach: true, lastError: null });
    expect(m.stats).toMatchObject({ requestRate: 2, generationTps: 1000, queueSize: 6, kvCachePct: 87.5, ttftP95Ms: 3500 });
  });

  it('shows a model server that an Opsvorn Agent reads in a private network', async () => {
    const now = Date.now();
    const relay = (n: number, at: number) =>
      h.send('POST', '/api/v1/agent/relay', {
        protocol: 'prometheus',
        host: 'gpu-box-1',
        tags: {},
        scrapes: [{ name: 'chat', url: 'http://127.0.0.1:8000/metrics', at, durationMs: 12, contentType: 'text/plain', text: vllm('qwen-2.5-7b', n), error: null }],
      });
    expect((await relay(1, now - 60_000)).statusCode).toBe(202);
    expect((await relay(2, now)).statusCode).toBe(202);

    const { models } = await h.api<{ models: GpuServingModel[] }>('GET', '/gpu/serving');
    const m = models.find((x) => x.model === 'qwen-2.5-7b')!;
    expect(m).toMatchObject({ engine: 'vllm', server: 'chat', host: 'gpu-box-1', targetId: null, stale: false, lastError: null });
    expect(m.stats).toMatchObject({ requestRate: 2, generationTps: 1000, queueSize: 6, ttftP95Ms: 3500 });
  });

  it('deletes a GPU from the inventory', async () => {
    const res = await h.apiRaw('DELETE', `/gpu/devices/${gpuId(40)}`);
    expect(res.statusCode).toBe(204);
    expect((await h.apiRaw('GET', `/gpu/devices/${gpuId(40)}`)).statusCode).toBe(404);
  });
});

describe('opsvorn-gpu tool', () => {
  const tool = fileURLToPath(new URL('../../../tools/opsvorn-gpu/opsvorn-gpu.mjs', import.meta.url));
  const fakeSmi = fileURLToPath(new URL('./fixtures/gpu/nvidia-smi', import.meta.url));
  const t: Row = { uuid: gpuId(60), index: 0, pci: '9A', util: 88, memUsed: 40000 };

  function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const env = {
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
      FAKE_SMI_EXPECT_GPU: NVIDIA_SMI_GPU_COMMAND.replace(/^nvidia-smi /, ''),
      FAKE_SMI_EXPECT_APPS: NVIDIA_SMI_APPS_COMMAND.replace(/^nvidia-smi /, ''),
      FAKE_SMI_GPUS: smi(t),
      FAKE_SMI_APPS: `${t.uuid}, 777, /usr/bin/python3, 39000\n`,
    };
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [tool, '--once', '--nvidia-smi', fakeSmi, ...args], { env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  }

  it('runs the contract commands and posts the GPUs, processes and tags', async () => {
    await h.opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(h.opsvorn.app.server.address() as AddressInfo).port}`;

    const ok = await run(['--url', base, '--key', h.key, '--host', 'tool-host', '--tags', 'team=vision,job=ft-run']);
    expect(ok.stderr).toBe('');
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain('sent 1 GPU from tool-host');
    const d = await device(t.uuid);
    expect(d.device).toMatchObject({ host: 'tool-host', team: 'vision', job: 'ft-run' });
    expect(d.processes).toMatchObject([{ pid: 777, name: '/usr/bin/python3' }]);

    const denied = await run(['--url', base, '--key', 'vik_not-a-key', '--host', 'tool-host']);
    expect(denied.code).toBe(1);
    expect(denied.stderr).toContain('HTTP 401');
  });
});
