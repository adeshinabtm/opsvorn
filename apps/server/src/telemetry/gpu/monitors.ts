// Monitor templates on the normalized gpu.* metrics, created through the regular monitor service so
// they evaluate, notify and page like any other metric monitor.
import { eq } from 'drizzle-orm';
import { createMonitorService } from '../../api/monitors';
import type { AuthUser } from '../../auth';
import { monitors } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { GpuMonitorTemplate, GpuSettings } from '../../shared/gpu';
import { loadGpuSettings } from './settings';

type Severity = 'critical' | 'high' | 'warning' | 'info';

interface TemplateDef {
  id: string;
  name: string;
  description: string;
  query: (s: GpuSettings) => string;
  comparator: '>' | '>=';
  critical: (s: GpuSettings) => number;
  warning?: number;
  /** Seconds the condition must hold (with the time aggregation below). */
  window: number;
  aggregation: 'avg' | 'min' | 'max';
  severity: Severity;
  message: string;
  /** Pages the GPU alert service by default (otherwise it only notifies). */
  pages: boolean;
}

const BY_GPU = 'by {host,gpu_uuid,gpu_model}';
const BY_MODEL = 'by {engine,model,server}';

export const GPU_MONITOR_TEMPLATES: TemplateDef[] = [
  {
    id: 'gpu-temperature',
    name: 'GPU temperature above 85 °C',
    description: 'Average temperature over 5 minutes. Data-center GPUs slow down near 90 °C and shut down beyond their limit.',
    query: () => `max:gpu.temperature{*} ${BY_GPU}`,
    comparator: '>',
    critical: () => 85,
    warning: 80,
    window: 300,
    aggregation: 'avg',
    severity: 'high',
    message: 'GPU {{group.gpu_uuid}} ({{group.gpu_model}}) on {{group.host}} is at {{value}}.',
    pages: true,
  },
  {
    id: 'gpu-memory',
    name: 'GPU memory above 95%',
    description: 'Frame-buffer memory in use for 10 minutes; the next allocation fails with an out-of-memory error.',
    query: () => `max:gpu.memory.utilization{*} ${BY_GPU}`,
    comparator: '>',
    critical: () => 95,
    warning: 90,
    window: 600,
    aggregation: 'min',
    severity: 'warning',
    message: 'GPU {{group.gpu_uuid}} on {{group.host}} has used {{value}} of its memory for 10 minutes.',
    pages: false,
  },
  {
    id: 'gpu-throttling',
    name: 'GPU throttling',
    description: 'Clocks held down by thermal or power slowdown (or hardware slowdown) for 10 minutes; idle and application clock settings are ignored.',
    query: () => `max:gpu.throttled{*} ${BY_GPU}`,
    comparator: '>=',
    critical: () => 1,
    window: 600,
    aggregation: 'min',
    severity: 'warning',
    message: 'GPU {{group.gpu_uuid}} on {{group.host}} has been throttling for 10 minutes.',
    pages: false,
  },
  {
    id: 'gpu-allocated-idle',
    name: 'GPU allocated but idle for over an hour',
    description: 'Allocated to a pod or process while utilization stayed under the idle threshold for a full hour: money spent on nothing.',
    query: () => `max:gpu.allocated_idle{*} by {host,gpu_uuid,namespace,pod}`,
    comparator: '>=',
    critical: () => 1,
    window: 3600,
    aggregation: 'min',
    severity: 'info',
    message: 'GPU {{group.gpu_uuid}} on {{group.host}} ({{group.namespace}}/{{group.pod}}) has been allocated and idle for an hour.',
    pages: false,
  },
  {
    id: 'serving-ttft',
    name: 'Model TTFT p95 above the SLO',
    description: 'p95 time to first token over 5 minutes, against the TTFT SLO in GPU settings.',
    query: () => `max:gpu.serving.ttft.p95{*} ${BY_MODEL}`,
    comparator: '>',
    critical: (s) => s.ttftSloMs,
    window: 300,
    aggregation: 'avg',
    severity: 'high',
    message: '{{group.model}} on {{group.server}} has a p95 time to first token of {{value}}.',
    pages: true,
  },
  {
    id: 'serving-kv-cache',
    name: 'KV cache above 95%',
    description: 'The model server has almost no KV-cache blocks left for 10 minutes, so new requests wait or get preempted.',
    query: () => `max:gpu.serving.kv_cache{*} ${BY_MODEL}`,
    comparator: '>',
    critical: () => 95,
    warning: 90,
    window: 600,
    aggregation: 'min',
    severity: 'warning',
    message: '{{group.model}} on {{group.server}} has used {{value}} of its KV cache for 10 minutes.',
    pages: false,
  },
  {
    id: 'serving-queue',
    name: 'Inference requests queueing',
    description: 'More than 10 requests waiting for 10 minutes: the server needs more replicas or GPUs.',
    query: () => `max:gpu.serving.queue.size{*} ${BY_MODEL}`,
    comparator: '>',
    critical: () => 10,
    warning: 5,
    window: 600,
    aggregation: 'min',
    severity: 'high',
    message: '{{group.model}} on {{group.server}} has had {{value}} or more requests waiting for 10 minutes.',
    pages: true,
  },
  {
    id: 'job-stragglers',
    name: 'Training job has straggler GPUs',
    description: 'GPUs far below the job median for 15 minutes slow down every synchronous step of the job.',
    query: () => 'max:gpu.job.stragglers{*} by {job,namespace}',
    comparator: '>',
    critical: () => 0,
    window: 900,
    aggregation: 'min',
    severity: 'warning',
    message: 'Training job {{group.job}} has {{value}} straggling GPU(s).',
    pages: false,
  },
];

export const templateTag = (id: string) => `gpu-template:${id}`;

const thresholdText = (t: TemplateDef, s: GpuSettings) => {
  const unit = t.id === 'serving-ttft' ? ' ms' : t.id === 'gpu-temperature' ? ' °C' : t.id.endsWith('memory') || t.id.endsWith('kv-cache') ? '%' : '';
  const span = t.window >= 3600 ? `${t.window / 3600} h` : `${t.window / 60} min`;
  const how = t.aggregation === 'min' ? 'for' : `${t.aggregation} over`;
  return `${t.comparator} ${t.critical(s)}${unit} ${how} ${span}`;
};

async function installed(ctx: Ctx): Promise<Map<string, { id: string; name: string }>> {
  const rows = await ctx.db.select({ id: monitors.id, name: monitors.name, tags: monitors.tags }).from(monitors).where(eq(monitors.type, 'metric'));
  const out = new Map<string, { id: string; name: string }>();
  for (const r of rows) {
    for (const tag of r.tags ?? []) if (tag.startsWith('gpu-template:')) out.set(tag.slice('gpu-template:'.length), { id: r.id, name: r.name });
  }
  return out;
}

export async function listMonitorTemplates(ctx: Ctx): Promise<GpuMonitorTemplate[]> {
  const [settings, have] = await Promise.all([loadGpuSettings(ctx), installed(ctx)]);
  return GPU_MONITOR_TEMPLATES.map((t) => ({
    id: t.id,
    name: t.name,
    description: t.description,
    query: t.query(settings),
    threshold: thresholdText(t, settings),
    installed: have.get(t.id) ?? null,
  }));
}

export interface ApplyTemplatesInput {
  ids: string[];
  /** Service the paging templates alert; defaults to the GPU alert service in settings. */
  serviceId?: string | null;
  channelIds?: string[];
  enabled?: boolean;
}

/** Creates monitors for the templates that are not installed yet; returns the created monitors. */
export async function applyMonitorTemplates(ctx: Ctx, user: AuthUser, input: ApplyTemplatesInput): Promise<Array<{ template: string; id: string; name: string }>> {
  const [settings, have] = await Promise.all([loadGpuSettings(ctx), installed(ctx)]);
  const svc = createMonitorService(ctx);
  const serviceId = input.serviceId !== undefined ? input.serviceId : settings.alertServiceId;
  const out: Array<{ template: string; id: string; name: string }> = [];
  for (const id of [...new Set(input.ids)]) {
    const t = GPU_MONITOR_TEMPLATES.find((x) => x.id === id);
    if (!t || have.has(id)) continue;
    const critical = t.critical(settings);
    const m = await svc.create(user, {
      type: 'metric',
      name: `[GPU] ${t.name}`,
      description: t.description,
      severity: t.severity,
      tags: ['gpu', templateTag(t.id)],
      enabled: input.enabled ?? true,
      serviceId: t.pages ? serviceId : null,
      channelIds: input.channelIds ?? [],
      config: {
        queries: [{ name: 'a', source: 'metrics', query: t.query(settings) }],
        window: t.window,
        aggregation: t.aggregation,
        comparator: t.comparator,
        thresholds: { critical, ...(t.warning !== undefined && t.warning < critical ? { warning: t.warning } : {}) },
        detection: { mode: 'threshold' },
        multiAlert: true,
        notifyOnWarn: t.warning !== undefined,
        message: [
          `{{#is_alert}}${t.message}{{/is_alert}}`,
          ...(t.warning !== undefined ? [`{{#is_warning}}${t.message}{{/is_warning}}`] : []),
          `{{#is_recovery}}{{monitor.name}} recovered on {{group}}: {{value}}.{{/is_recovery}}`,
        ].join('\n'),
      },
    });
    out.push({ template: t.id, id: m.id, name: m.name });
  }
  return out;
}
