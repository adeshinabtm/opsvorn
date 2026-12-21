// Pure GPU monitoring logic: nvidia-smi and kernel-log parsing, DCGM mapping, serving statistics,
// stragglers, pricing and the intake tag header.
import { describe, expect, it } from 'vitest';
import { parseHostTags } from '../src/api/gpu';
import { hourlyPrice, registerGpuPriceSource } from '../src/telemetry/gpu/cost';
import { type DcgmSeries, dcgmField, samplesFromDcgmSeries } from '../src/telemetry/gpu/dcgm';
import { kernelLineTime } from '../src/telemetry/gpu/inventory';
import { findStragglers } from '../src/telemetry/gpu/jobs';
import { pickPod, podRowMetadata } from '../src/telemetry/gpu/k8s-pods';
import { decodeXid, migFraction, modelKey, throttleReasons } from '../src/telemetry/gpu/models';
import { parseKernelXid, parseNvidiaSmiApps, parseNvidiaSmiGpus, pciKey } from '../src/telemetry/gpu/nvidia-smi';
import { bucketQuantile, parseServingSnapshot, servingStats } from '../src/telemetry/gpu/serving';

const UUID_A = 'GPU-5f2b3c4d-1111-2222-3333-444455556666';
const UUID_B = 'GPU-7a1e9d20-aaaa-bbbb-cccc-ddddeeeeffff';

describe('nvidia-smi --query-gpu parsing', () => {
  it('reads a full row', () => {
    const { rows, warnings } = parseNvidiaSmiGpus(
      `2026/12/11 10:00:00.000, ${UUID_A}, 0, NVIDIA H100 80GB HBM3, 00000000:18:00.0, 550.54.15, 97, 41, 81559, 72100, 64, 612.35, 700.00, 1980, 2619, P0, 0x0000000000000004, 0\n`,
    );
    expect(warnings).toEqual([]);
    expect(rows).toEqual([
      {
        uuid: UUID_A,
        index: 0,
        name: 'NVIDIA H100 80GB HBM3',
        pciBusId: '0000:18:00.0',
        driverVersion: '550.54.15',
        util: 97,
        memUtil: 41,
        memTotalMiB: 81559,
        memUsedMiB: 72100,
        temp: 64,
        powerDraw: 612.35,
        powerLimit: 700,
        smClock: 1980,
        memClock: 2619,
        pstate: 'P0',
        throttleMask: 4,
        eccDbe: 0,
        conditions: [],
      },
    ]);
  });

  it('tolerates [N/A], [Not Supported], extra spaces, CRLF and missing trailing fields', () => {
    const text = [
      `timestamp, uuid, index, name, pci.bus_id, driver_version, utilization.gpu [%]`,
      `2026/12/11 10:00:00.000,   ${UUID_A} ,  1 ,  NVIDIA L4 , 00000000:3B:00.0 , 550.54.15 , [N/A] , [N/A] , 23034 , 0 , 41 , [N/A] , 72.00 , 210 , 6250 , P8 , Not Active , [Not Supported]`,
      `2026/12/11 10:00:00.000, ${UUID_B}, 2, Tesla T4, 00000000:5E:00.0, 535.104.05, 12, 3, 15360, 400`,
    ].join('\r\n');
    const { rows, warnings } = parseNvidiaSmiGpus(text);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ uuid: UUID_A, index: 1, name: 'NVIDIA L4', pciBusId: '0000:3b:00.0', util: null, powerDraw: null, powerLimit: 72, pstate: 'P8', throttleMask: 0, eccDbe: null, conditions: [] });
    expect(rows[1]).toMatchObject({ uuid: UUID_B, name: 'Tesla T4', util: 12, memTotalMiB: 15360, memUsedMiB: 400, temp: null, eccDbe: null });
    expect(warnings.join('\n')).toMatch(/10 of 18 fields/);
  });

  it('turns failure lines and bracketed conditions into conditions', () => {
    const text = [
      'Unable to determine the device handle for GPU 0000:3B:00.0: GPU is lost.  Reboot the system to recover this GPU',
      `2026/12/11 10:00:00.000, ${UUID_B}, 3, NVIDIA A100-SXM4-80GB, 00000000:90:00.0, 550.54.15, [GPU requires reset], [GPU requires reset], 81920, 0, 33, 60.1, 400.00, 210, 1593, P0, 0x0, 2`,
    ].join('\n');
    const { rows } = parseNvidiaSmiGpus(text);
    expect(rows[0]).toMatchObject({ uuid: 'pci:0000:3b:00.0', pciBusId: '0000:3b:00.0', conditions: ['lost'] });
    expect(rows[1]).toMatchObject({ uuid: UUID_B, util: null, eccDbe: 2, conditions: ['reset-required'] });
  });

  it('keys rows without a UUID by bus id and folds names containing commas', () => {
    const { rows, warnings } = parseNvidiaSmiGpus('2026/12/11 10:00:00.000, [N/A], 0, NVIDIA RTX, Pro, 00000000:01:00.0, 550.54.15, 5, 1, 24564, 100, 30, 20, 300, 300, 400, P8, 0x1, 0');
    expect(rows[0]).toMatchObject({ uuid: 'pci:0000:01:00.0', name: 'NVIDIA RTX, Pro', util: 5 });
    expect(warnings[0]).toMatch(/keyed by pci:0000:01:00.0/);
    expect(parseNvidiaSmiGpus('No devices were found').rows).toEqual([]);
  });

  it('parses --query-compute-apps output', () => {
    const { rows } = parseNvidiaSmiApps(
      [`${UUID_A}, 4242, /usr/bin/python3, 70000`, `${UUID_A}, 4243, python -c "a, b", [N/A]`, `${UUID_B}, 77`, 'No running processes found'].join('\n'),
    );
    expect(rows).toEqual([
      { gpuUuid: UUID_A, pid: 4242, name: '/usr/bin/python3', usedMemoryMiB: 70000 },
      { gpuUuid: UUID_A, pid: 4243, name: 'python -c "a, b"', usedMemoryMiB: null },
      { gpuUuid: UUID_B, pid: 77, name: '', usedMemoryMiB: null },
    ]);
  });
});

describe('kernel log XIDs', () => {
  it('finds XID lines and their time', () => {
    const line = '[Fri Dec 11 10:00:00 2026] NVRM: Xid (PCI:0000:3b:00): 79, pid=1234, name=python3, GPU has fallen off the bus.';
    expect(parseKernelXid(line)).toEqual({ pci: 'PCI:0000:3b:00', code: 79, message: 'pid=1234, name=python3, GPU has fallen off the bus.' });
    expect(parseKernelXid('NVRM: loading NVIDIA UNIX x86_64 Kernel Module')).toBeNull();
    expect(kernelLineTime(line)).toBe(new Date('Fri Dec 11 10:00:00 2026').getTime());
    expect(kernelLineTime('2026-12-11T10:00:00.123456+0000 node-1 kernel: NVRM: Xid (PCI:0000:3b:00): 48, DBE')).toBe(Date.parse('2026-12-11T10:00:00.123Z'));
    expect(kernelLineTime('NVRM: Xid (PCI:0000:3b:00): 48')).toBeNull();
  });

  it('matches PCI addresses across tools and decodes codes', () => {
    expect(pciKey('00000000:3B:00.0')).toBe('3b:00');
    expect(pciKey('PCI:0000:3b:00')).toBe('3b:00');
    expect(decodeXid(79)).toMatchObject({ severity: 'critical', page: true, category: 'hardware' });
    expect(decodeXid(13)).toMatchObject({ severity: 'warning', page: false, category: 'application' });
    expect(decodeXid(9999)).toMatchObject({ code: 9999, title: 'XID 9999', page: false });
  });
});

describe('models and prices', () => {
  it('derives model keys and MIG shares', () => {
    expect(modelKey('NVIDIA H100 80GB HBM3')).toBe('h100');
    expect(modelKey('NVIDIA A100-SXM4-40GB')).toBe('a100-40gb');
    expect(modelKey('NVIDIA A100-SXM4', 80 * 1024 ** 3)).toBe('a100-80gb');
    expect(modelKey('Tesla T4')).toBe('t4');
    expect(modelKey('NVIDIA L40S')).toBe('l40s');
    expect(modelKey('NVIDIA GeForce RTX 4090')).toBe('rtx-4090');
    expect(migFraction('h100', '3g.40gb')).toBeCloseTo(3 / 7);
    expect(throttleReasons(0x1 | 0x40)).toEqual(['hw-thermal']);
  });

  it('prices from settings, then registered sources, then the built-in table', () => {
    expect(hourlyPrice({ prices: {} }, { model: 'h100' })).toBe(9.9);
    expect(hourlyPrice({ prices: {} }, { model: 'h100', migProfile: '1g.10gb' })).toBeCloseTo(9.9 / 7, 3);
    expect(hourlyPrice({ prices: { h100: 4 } }, { model: 'h100' })).toBe(4);
    const off = registerGpuPriceSource({ name: 'billing', price: (q) => (q.instanceType === 'p5.48xlarge' ? 6.88 : null) });
    try {
      expect(hourlyPrice({ prices: {} }, { model: 'h100', instanceType: 'p5.48xlarge' })).toBe(6.88);
      expect(hourlyPrice({ prices: { h100: 4 } }, { model: 'h100', instanceType: 'p5.48xlarge' })).toBe(4);
    } finally {
      off();
    }
    expect(hourlyPrice({ prices: {} }, { model: 'mystery-accelerator' })).toBeNull();
  });
});

describe('DCGM exporter mapping', () => {
  const at = Date.parse('2026-12-11T10:00:00Z');
  const ids = { Hostname: 'gpu-node-1', UUID: UUID_A, gpu: '0', modelName: 'NVIDIA H100 80GB HBM3', pci_bus_id: '00000000:18:00.0', DCGM_FI_DRIVER_VERSION: '550.54.15' };
  const series = (name: string, value: number, tags: Record<string, string> = {}, kind = 'gauge', ts = at): DcgmSeries => ({ name, kind, tags: { ...ids, ...tags }, host: null, last: value, sum: value, ts });

  it('maps fields, workload labels and node metadata', () => {
    const workload = { pod: 'ft-llama-8b-worker-3', namespace: 'research', container: 'trainer', cloud_google_com_gke_nodepool: 'a3-pool', team: 'research' };
    const [s, ...rest] = samplesFromDcgmSeries([
      series('DCGM_FI_DEV_GPU_UTIL', 87, workload),
      series('dcgm.DCGM_FI_DEV_FB_USED', 60_000, workload),
      series('DCGM_FI_DEV_FB_FREE', 20_000, workload),
      series('DCGM_FI_DEV_FB_RESERVED', 1_000, workload),
      series('DCGM_FI_DEV_POWER_USAGE', 650.5, workload),
      series('DCGM_FI_DEV_GPU_TEMP', 71, workload),
      series('DCGM_FI_PROF_SM_ACTIVE', 0.62, workload),
      series('DCGM_FI_DEV_ECC_DBE_VOL_TOTAL', 2, workload, 'count'),
      series('DCGM_EXP_XID_ERRORS_COUNT', 1, { ...workload, xid: '79' }, 'count'),
      series('DCGM_FI_DEV_XID_ERRORS', 79, workload),
      series('node_cpu_seconds_total', 1, workload),
    ]);
    expect(rest).toEqual([]);
    expect(s).toMatchObject({
      uuid: UUID_A,
      host: 'gpu-node-1',
      source: 'dcgm',
      index: 0,
      name: 'NVIDIA H100 80GB HBM3',
      driverVersion: '550.54.15',
      allocation: { pod: 'ft-llama-8b-worker-3', namespace: 'research', container: 'trainer' },
      nodePool: 'a3-pool',
      util: 87,
      memUsedBytes: 60_000 * 1024 * 1024,
      memTotalBytes: 81_000 * 1024 * 1024,
      powerW: 650.5,
      temp: 71,
      smActive: 62,
      eccDbeDelta: 2,
      xid: 79,
      xidDeltas: { '79': 1 },
    });
    expect(s!.labels).toEqual({ cloud_google_com_gke_nodepool: 'a3-pool', team: 'research' });
    expect(dcgmField('dcgm_exporter.DCGM_FI_DEV_SM_CLOCK')).toBe('DCGM_FI_DEV_SM_CLOCK');
  });

  it('keys MIG instances under their GPU and ignores the exporter pod', () => {
    const mig = { GPU_I_ID: '2', GPU_I_PROFILE: '3g.40gb', pod: 'dcgm-exporter-x7k2p', namespace: 'gpu-operator' };
    const [s] = samplesFromDcgmSeries([series('DCGM_FI_PROF_GR_ENGINE_ACTIVE', 0.5, mig)]);
    expect(s).toMatchObject({ uuid: `${UUID_A}/gi2`, migParent: UUID_A, migProfile: '3g.40gb', util: 50, allocation: null });
    const [byIndex] = samplesFromDcgmSeries([{ name: 'DCGM_FI_DEV_GPU_UTIL', kind: 'gauge', tags: { gpu: '3', instance: '10.0.0.7:9400' }, host: null, last: 5, sum: 5, ts: at }]);
    expect(byIndex).toMatchObject({ uuid: '10.0.0.7/gpu3', host: '10.0.0.7', index: 3 });
  });
});

describe('serving statistics', () => {
  const vllm = (n: number) => `
# TYPE vllm:num_requests_running gauge
vllm:num_requests_running{model_name="llama-3.1-70b"} 12
# TYPE vllm:num_requests_waiting gauge
vllm:num_requests_waiting{model_name="llama-3.1-70b"} ${3 * n}
# TYPE vllm:gpu_cache_usage_perc gauge
vllm:gpu_cache_usage_perc{model_name="llama-3.1-70b"} 0.875
# TYPE vllm:request_success_total counter
vllm:request_success_total{model_name="llama-3.1-70b",finished_reason="stop"} ${100 * n}
vllm:request_success_total{model_name="llama-3.1-70b",finished_reason="length"} ${20 * n}
# TYPE vllm:generation_tokens_total counter
vllm:generation_tokens_total{model_name="llama-3.1-70b"} ${60000 * n}
# TYPE vllm:prompt_tokens_total counter
vllm:prompt_tokens_total{model_name="llama-3.1-70b"} ${240000 * n}
# TYPE vllm:time_to_first_token_seconds histogram
vllm:time_to_first_token_seconds_bucket{model_name="llama-3.1-70b",le="0.5"} ${60 * n}
vllm:time_to_first_token_seconds_bucket{model_name="llama-3.1-70b",le="1"} ${100 * n}
vllm:time_to_first_token_seconds_bucket{model_name="llama-3.1-70b",le="2.5"} ${110 * n}
vllm:time_to_first_token_seconds_bucket{model_name="llama-3.1-70b",le="5"} ${120 * n}
vllm:time_to_first_token_seconds_bucket{model_name="llama-3.1-70b",le="+Inf"} ${120 * n}
vllm:time_to_first_token_seconds_sum{model_name="llama-3.1-70b"} ${90 * n}
vllm:time_to_first_token_seconds_count{model_name="llama-3.1-70b"} ${120 * n}
`;

  it('computes quantiles like histogram_quantile', () => {
    expect(bucketQuantile(0.5, [0.1, 0.5, 1, Infinity], [10, 60, 100, 100])).toBeCloseTo(0.42);
    expect(bucketQuantile(0.99, [0.1, Infinity], [10, 100])).toBe(0.1);
    expect(bucketQuantile(0.5, [1, Infinity], [0, 0])).toBeNull();
  });

  it('turns two vLLM snapshots into rates, TTFT quantiles and gauges', () => {
    const t0 = Date.parse('2026-12-11T10:00:00Z');
    const a = parseServingSnapshot(vllm(1), t0);
    const b = parseServingSnapshot(vllm(2), t0 + 60_000);
    expect(a.engine).toBe('vllm');
    const first = servingStats('vllm', a.models.get('llama-3.1-70b')!, null, 0);
    expect(first).toEqual({ queueSize: 3, running: 12, kvCachePct: 87.5, batchSize: null });
    const s = servingStats('vllm', b.models.get('llama-3.1-70b')!, a.models.get('llama-3.1-70b')!, 60);
    expect(s).toMatchObject({ requestRate: 2, generationTps: 1000, promptTps: 4000, queueSize: 6, kvCachePct: 87.5, errorPct: null, intervalS: 60 });
    // 120 new requests: 60 under 0.5 s → p50 = 0.5 s; p95 (rank 114) is 40% into the 2.5–5 s bucket.
    expect(s.ttftP50Ms).toBe(500);
    expect(s.ttftP95Ms).toBe(3500);
  });

  it('names TGI models from the fallback and reads Triton counters', () => {
    const tgi = parseServingSnapshot('tgi_queue_size 4\ntgi_batch_current_size 8\n', 0, { fallbackModel: 'mistral-7b-instruct' });
    expect(tgi.engine).toBe('tgi');
    expect(servingStats('tgi', tgi.models.get('mistral-7b-instruct')!, null, 0)).toMatchObject({ queueSize: 4, running: 8, batchSize: 8 });

    const triton = (n: number) =>
      [
        `nv_inference_request_success{model="resnet50",version="1"} ${1000 * n}`,
        `nv_inference_request_failure{model="resnet50",version="1"} ${10 * n}`,
        `nv_inference_queue_duration_us{model="resnet50",version="1"} ${2_000_000 * n}`,
        `nv_inference_count{model="resnet50",version="1"} ${8000 * n}`,
        `nv_inference_exec_count{model="resnet50",version="1"} ${1000 * n}`,
        `nv_gpu_utilization{gpu_uuid="${UUID_B}"} 0.42`,
      ].join('\n');
    const a = parseServingSnapshot(triton(1), 0);
    const b = parseServingSnapshot(triton(2), 10_000);
    const s = servingStats('triton', b.models.get('resnet50')!, a.models.get('resnet50')!, 10, b.gpus);
    expect(s).toMatchObject({ requestRate: 101, errorRate: 1, queueTimeAvgMs: 2, batchSize: 8, serverGpuUtil: 42, gpuUuids: [UUID_B] });
    expect(s.errorPct).toBeCloseTo(0.99, 2);
  });
});

describe('training stragglers', () => {
  const gpus = (utils: Array<number | null>) => utils.map((util, i) => ({ uuid: `g${i}`, host: `node-${i >> 1}`, index: i, util }));

  it('flags GPUs far below the job median', () => {
    expect(findStragglers(gpus([92, 90, 91, 89, 40, null]), 30)).toEqual([{ uuid: 'g4', host: 'node-2', index: 4, util: 40, median: 90, gapPct: 55.6 }]);
  });

  it('ignores small gaps, small jobs and idle jobs', () => {
    expect(findStragglers(gpus([10, 8, 9, 4]), 30)).toEqual([]);
    expect(findStragglers(gpus([95, 20]), 30)).toEqual([]);
    expect(findStragglers(gpus([0, 0, 0]), 30)).toEqual([]);
  });
});

describe('intake host tags', () => {
  it('reads key=value and key:value pairs, mapping job to the training job', () => {
    expect(parseHostTags('team=research, job=ft-llama-8b,node-pool:a3-highgpu, bogus, =x, cluster=')).toEqual({ team: 'research', training_job: 'ft-llama-8b', node_pool: 'a3-highgpu' });
    expect(Object.keys(parseHostTags(Array.from({ length: 40 }, (_, i) => `k${i}=v`).join(',')))).toHaveLength(30);
    expect(parseHostTags(undefined)).toEqual({});
  });
});

describe('Kubernetes pod metadata', () => {
  const row = (cluster: string, namespace: string, node: string | null, extra: Partial<Parameters<typeof podRowMetadata>[0]> = {}) => ({
    cluster,
    namespace,
    node,
    ownerKind: null,
    ownerName: null,
    workloadKind: null,
    workloadName: null,
    labels: null,
    lastSeenAt: new Date(1_000),
    deletedAt: null,
    ...extra,
  });

  it('picks the pod by cluster, then node, and gives up when clusters are ambiguous', () => {
    const a = row('east', 'ml', 'gpu-1');
    const b = row('west', 'ml', 'gpu-9');
    expect(pickPod([a, b], { namespace: 'ml', cluster: 'west' })).toBe(b);
    expect(pickPod([a, b], { namespace: 'ml', host: 'gpu-1.ec2.internal' })).toBe(a);
    expect(pickPod([a, b], { namespace: 'ml', host: 'gpu-5' })).toBeNull();
    expect(pickPod([a, b], { namespace: 'other' })).toBeNull();
    const gone = row('east', 'ml', 'gpu-1', { deletedAt: new Date(2_000), lastSeenAt: new Date(5_000) });
    expect(pickPod([gone, a], { namespace: 'ml', cluster: 'east' })).toBe(a);
  });

  it('maps owners and labels to workload, team and job', () => {
    expect(podRowMetadata(row('c', 'ns', null, { ownerKind: 'Job', ownerName: 'backfill-28512345', workloadKind: 'CronJob', workloadName: 'backfill', labels: { 'app.kubernetes.io/team': 'data' } }))).toMatchObject({
      workload: 'cronjob/backfill',
      kind: 'cronjob',
      team: 'data',
      job: 'backfill-28512345',
    });
    expect(podRowMetadata(row('c', 'ns', null, { ownerKind: 'RayCluster', ownerName: 'rc', labels: { 'ray.io/job-id': 'raysubmit_1' } }))).toMatchObject({ workload: 'raycluster/rc', job: 'raysubmit_1', team: null });
  });
});
