// Starting points for new pipelines, each with sample events for the tester.
import { PROCESSOR_INFO, type PipelineProcessor, type PipelineSignal } from '@shared/pipelines';
import { BarChart3, Copy, ListX, type LucideIcon, Scissors, Timer, Waypoints } from 'lucide-react';
import type { PipelineInput } from './api';

export interface PipelineTemplate {
  key: string;
  title: string;
  description: string;
  icon: LucideIcon;
  pipeline: PipelineInput;
  /** Sample events (one JSON object per line) to try the template on. */
  samples: string;
}

const proc = <T extends PipelineProcessor['type']>(type: T, fields: Omit<Extract<PipelineProcessor, { type: T }>, 'id' | 'type' | 'enabled' | 'name' | 'query'> & { name?: string; query?: string }) =>
  ({ id: '', type, enabled: true, name: fields.name ?? PROCESSOR_INFO[type].label, query: fields.query ?? '', ...fields }) as unknown as PipelineProcessor;

const pipeline = (name: string, description: string, signal: PipelineSignal, filter: string, processors: PipelineProcessor[]): PipelineInput => ({
  name,
  description,
  signal,
  filter,
  enabled: true,
  processors,
});

const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join('\n');

export const PIPELINE_TEMPLATES: PipelineTemplate[] = [
  {
    key: 'drop-debug',
    title: 'Drop debug noise',
    description: 'Drop debug logs everywhere and keep 10% of info logs from chatty services.',
    icon: ListX,
    pipeline: pipeline('Drop debug noise', 'Debug logs are never indexed; chatty info logs are sampled.', 'logs', '', [
      proc('exclusion', { name: 'Drop debug logs', query: 'status:debug', keepPercent: 0, keepErrors: false, sampleBy: '' }),
      proc('exclusion', { name: 'Sample chatty info logs', query: 'status:info service:(search OR cache)', keepPercent: 10, keepErrors: true, sampleBy: '' }),
    ]),
    samples: lines(
      { service: 'checkout', status: 'debug', message: 'cart recalculated in 3ms' },
      { service: 'search', status: 'info', message: 'query served from index shard 4' },
      { service: 'search', status: 'error', message: 'shard 4 timed out after 2000ms' },
      { service: 'checkout', status: 'info', message: 'order 1042 placed' },
    ),
  },
  {
    key: 'health-checks',
    title: 'Sample health checks',
    description: 'Keep 1% of load balancer and Kubernetes probe logs, but every failing probe.',
    icon: Waypoints,
    pipeline: pipeline('Sample health checks', 'Probes are useful in aggregate, not one by one.', 'logs', '@http.url:*health* OR @http.route:/healthz OR "health check"', [
      proc('generate_metrics', { name: 'Count probes', metric: 'logs.health_checks', measure: 'count', field: '', groupBy: ['service', '@http.status_code'] }),
      proc('exclusion', { name: 'Keep 1% of probes', keepPercent: 1, keepErrors: true, sampleBy: '' }),
    ]),
    samples: lines(
      { service: 'payments', status: 'info', message: 'GET /healthz 200', attributes: { http: { route: '/healthz', status_code: 200 } } },
      { service: 'payments', status: 'error', message: 'GET /healthz 503 database unreachable', attributes: { http: { route: '/healthz', status_code: 503 } } },
      { service: 'checkout', status: 'info', message: 'health check ok' },
    ),
  },
  {
    key: 'dedupe-errors',
    title: 'Deduplicate repeated errors',
    description: 'A retry storm logs the same error thousands of times. Keep one per minute per service.',
    icon: Copy,
    pipeline: pipeline('Deduplicate repeated errors', 'Identical errors within a minute are stored once.', 'logs', 'status:(error OR critical)', [
      proc('dedupe', { fields: ['service', 'message'], windowSeconds: 60 }),
    ]),
    samples: lines(
      { service: 'payments', status: 'error', message: 'card network timeout' },
      { service: 'payments', status: 'error', message: 'card network timeout' },
      { service: 'payments', status: 'error', message: 'card network timeout' },
      { service: 'checkout', status: 'error', message: 'card network timeout' },
    ),
  },
  {
    key: 'throttle',
    title: 'Throttle chatty services',
    description: 'Cap each service at 1,000 logs per minute so one runaway loop cannot flood the index.',
    icon: Timer,
    pipeline: pipeline('Throttle chatty services', 'At most 1,000 logs per service per minute; errors are exempt.', 'logs', '-status:(error OR critical)', [
      proc('throttle', { limit: 1000, windowSeconds: 60, groupBy: ['service'] }),
    ]),
    samples: lines({ service: 'search', status: 'info', message: 'cache warm' }, { service: 'search', status: 'info', message: 'cache warm' }),
  },
  {
    key: 'metrics',
    title: 'Metrics from access logs',
    description: 'Turn request logs into request and latency metrics, then keep only 5% of successful requests.',
    icon: BarChart3,
    pipeline: pipeline('Metrics from access logs', 'Request counts and latency survive even when the logs are sampled.', 'logs', '@http.status_code:*', [
      proc('generate_metrics', { name: 'Requests', metric: 'logs.http.requests', measure: 'count', field: '', groupBy: ['service', '@http.status_code'] }),
      proc('generate_metrics', { name: 'Latency', metric: 'logs.http.duration', measure: 'distribution', field: '@duration', groupBy: ['service'] }),
      proc('exclusion', { name: 'Sample successful requests', query: '@http.status_code:<400', keepPercent: 5, keepErrors: true, sampleBy: '' }),
    ]),
    samples: lines(
      { service: 'checkout', status: 'info', message: 'POST /orders 201', attributes: { http: { status_code: 201 }, duration: 182 } },
      { service: 'checkout', status: 'warn', message: 'POST /orders 429', attributes: { http: { status_code: 429 }, duration: 4 } },
      { service: 'search', status: 'info', message: 'GET /search 200', attributes: { http: { status_code: 200 }, duration: 38 } },
    ),
  },
  {
    key: 'slim',
    title: 'Slim down events',
    description: 'Remove bulky fields (headers, Kubernetes labels), cap message length and tag the owning team.',
    icon: Scissors,
    pipeline: pipeline('Slim down events', 'Bulky fields are removed before indexing and forwarding.', 'logs', '', [
      proc('remove_fields', { fields: ['@http.headers', '@kubernetes.labels'] }),
      proc('truncate', { maxMessageLength: 4096 }),
      proc('add_fields', { name: 'Tag the payments team', query: 'service:(payments OR checkout)', tags: { team: 'payments' }, attributes: {}, override: false }),
    ]),
    samples: lines({
      service: 'payments',
      status: 'info',
      message: 'refund issued',
      attributes: { http: { headers: { 'user-agent': 'curl/8.4', accept: '*/*' } }, kubernetes: { labels: { app: 'payments', tier: 'api' } } },
    }),
  },
  {
    key: 'spans',
    title: 'Sample successful spans',
    description: 'Keep 20% of fast, successful traces (whole traces, by trace id) and every error.',
    icon: Waypoints,
    pipeline: pipeline('Sample successful spans', 'Errors and slow spans are always kept.', 'spans', '', [
      proc('exclusion', { name: 'Keep 20% of fast traces', query: 'status:ok duration:<500', keepPercent: 20, keepErrors: true, sampleBy: '' }),
    ]),
    samples: lines(
      { service: 'checkout', name: 'POST /orders', resource: 'POST /orders', kind: 'server', status: 'ok', durationMs: 120 },
      { service: 'checkout', name: 'POST /orders', resource: 'POST /orders', kind: 'server', status: 'error', durationMs: 90 },
      { service: 'search', name: 'GET /search', resource: 'GET /search', kind: 'server', status: 'ok', durationMs: 1800 },
    ),
  },
];

export const pipelineTemplate = (key: string | null) => PIPELINE_TEMPLATES.find((t) => t.key === key) ?? null;
