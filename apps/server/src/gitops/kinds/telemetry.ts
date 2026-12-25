import { z } from 'zod';
import { CLOUD_ACCOUNT_PROVIDERS } from '../../shared/cloud';
import { MAX_POWERPACK_WIDGETS } from '../../shared/dashboards';
import { zPipelinePatch, zProcessors } from '../../telemetry/logs/validation';
import { registerResourceKind, type KindContext } from '../registry';
import { pathToString, type PathSeg } from '../util';
import { MASK, omit, zDisplay, zRef } from './common';

// ---------------------------------------------------------------- Dashboard

const widgetSpec = z.strictObject({
  id: z.string().max(32).optional().describe('Stable widget id (letters, digits, _ or -)'),
  type: z.string().min(1).max(50).describe('timeseries, query_value, toplist, table, log_stream, monitor_summary, slo, alert_list, note…'),
  title: z.string().max(200).optional(),
  layout: z.strictObject({ x: z.number().int().min(0), y: z.number().int().min(0), w: z.number().int().min(1), h: z.number().int().min(1) }),
  options: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Widget options; slo widgets take `slo: <name>`, alert lists `service: <name>`, groups `powerpack: <name>` or their own `widgets`'),
});
const dashboardSpec = z.strictObject({
  title: zDisplay.optional(),
  description: z.string().max(5000).optional(),
  tags: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  defaultRange: z.string().max(10).optional().describe('Relative range such as 15m, 4h or 7d'),
  variables: z.array(z.record(z.string(), z.unknown())).max(20).optional(),
  widgets: z.array(widgetSpec).max(200).optional(),
});
type DashboardSpec = z.infer<typeof dashboardSpec>;
type WidgetSpec = z.infer<typeof widgetSpec>;

/** Widget option keys that hold ids in the API and names in YAML. */
const WIDGET_REFS: Record<string, { key: string; idKey: string; kind: string }> = {
  slo: { key: 'slo', idKey: 'sloId', kind: 'SLO' },
  alert_list: { key: 'service', idKey: 'serviceId', kind: 'Service' },
  group: { key: 'powerpack', idKey: 'packId', kind: 'Powerpack' },
};

const nested = (w: { options?: Record<string, unknown> }) => (Array.isArray(w.options?.widgets) ? (w.options.widgets as WidgetSpec[]) : []);

const widgetReferences = (widgets: WidgetSpec[], at: PathSeg[]): Array<{ kind: string; path: PathSeg[] }> =>
  widgets.flatMap((w, i) => {
    const ref = WIDGET_REFS[w.type];
    const path = [...at, i, 'options'];
    return [...(ref && w.options?.[ref.key] ? [{ kind: ref.kind, path: [...path, ref.key] }] : []), ...widgetReferences(nested(w), [...path, 'widgets'])];
  });

function widgetsToSpec(k: KindContext, widgets: any[]): WidgetSpec[] {
  return widgets.map((w) => {
    const ref = WIDGET_REFS[w.type];
    const options: Record<string, unknown> = { ...(w.options ?? {}) };
    if (w.type === 'group') {
      delete options.packName;
      if (options.packId) delete options.widgets;
      else options.widgets = widgetsToSpec(k, nested(w));
    }
    if (ref && options[ref.idKey] !== undefined) {
      options[ref.key] = options[ref.idKey] ? k.refs.nameOf(ref.kind, String(options[ref.idKey])) : null;
      delete options[ref.idKey];
    }
    return { id: w.id, type: w.type, title: w.title, layout: options.powerpack ? { ...w.layout, h: 3 } : w.layout, options };
  });
}

function widgetsToApi(k: KindContext, widgets: WidgetSpec[]): unknown[] {
  return widgets.map((w) => {
    const ref = WIDGET_REFS[w.type];
    const options: Record<string, unknown> = { ...(w.options ?? {}) };
    if (nested(w).length) options.widgets = widgetsToApi(k, nested(w));
    if (ref && options[ref.key] !== undefined) {
      const name = options[ref.key];
      delete options[ref.key];
      if (name) options[ref.idKey] = k.refs.idOf(ref.kind, String(name));
    }
    return { ...omit(w, ['options']), options };
  });
}

registerResourceKind<DashboardSpec, any>({
  kind: 'Dashboard',
  plural: 'dashboards',
  category: 'Observability',
  description: 'Dashboards of metric, log, trace, monitor and SLO widgets, alone, in groups or from powerpacks.',
  nameField: 'title',
  schema: dashboardSpec,
  dependsOn: ['SLO', 'Service', 'Powerpack'],
  readRole: 'viewer',
  writeRole: 'responder',
  example: {
    title: 'Checkout overview',
    tags: ['team:payments'],
    defaultRange: '4h',
    widgets: [
      { id: 'latency', type: 'timeseries', title: 'p95 latency', layout: { x: 0, y: 0, w: 6, h: 4 }, options: { queries: [{ query: 'p95:http.server.duration{service:checkout}' }] } },
      { id: 'slo', type: 'slo', title: 'Availability', layout: { x: 6, y: 0, w: 6, h: 4 }, options: { slo: 'checkout-availability' } },
    ],
  },
  references: (s) => widgetReferences(s.widgets ?? [], ['widgets']),
  list: async (k) => {
    const { dashboards } = await k.io.get('/dashboards?limit=1000');
    const out = [];
    for (const d of dashboards as Array<{ id: string }>) out.push(await k.io.get(`/dashboards/${d.id}`));
    return out;
  },
  idOf: (d) => d.id,
  nameOf: (d) => d.title,
  toSpec: (d, k) => ({
    title: d.title,
    description: d.description,
    tags: d.tags,
    defaultRange: d.defaultRange,
    variables: d.variables,
    widgets: widgetsToSpec(k, d.widgets ?? []),
  }),
  create: async (k, spec) => (await k.io.post('/dashboards', { ...spec, widgets: widgetsToApi(k, spec.widgets ?? []) })).id,
  update: async (k, id, spec, live) => {
    await k.io.put(`/dashboards/${id}`, { ...spec, widgets: widgetsToApi(k, spec.widgets ?? []), updatedAt: live.updatedAt });
  },
  remove: async (k, id) => {
    await k.io.del(`/dashboards/${id}`);
  },
});

// ---------------------------------------------------------------- Powerpack

const powerpackSpec = z.strictObject({
  name: zDisplay.optional(),
  description: z.string().max(2000).optional(),
  tags: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  variables: z.array(z.record(z.string(), z.unknown())).max(20).optional().describe('What each dashboard fills in for itself, as `$name` in the widgets'),
  widgets: z.array(widgetSpec).min(1).max(MAX_POWERPACK_WIDGETS).optional(),
});
type PowerpackSpec = z.infer<typeof powerpackSpec>;

registerResourceKind<PowerpackSpec, any>({
  kind: 'Powerpack',
  plural: 'powerpacks',
  category: 'Observability',
  description: 'Groups of widgets that several dashboards show and that change everywhere at once.',
  nameField: 'name',
  schema: powerpackSpec,
  dependsOn: ['SLO', 'Service'],
  readRole: 'viewer',
  writeRole: 'responder',
  example: {
    name: 'Service health',
    variables: [{ name: 'service', tag: 'service', source: 'metrics', default: '*' }],
    widgets: [{ id: 'latency', type: 'timeseries', title: 'p95 latency of $service', layout: { x: 0, y: 0, w: 12, h: 4 }, options: { queries: [{ query: 'p95:http.server.duration{service:$service}' }] } }],
  },
  references: (s) => widgetReferences(s.widgets ?? [], ['widgets']),
  list: async (k) => {
    const { powerpacks } = await k.io.get('/powerpacks');
    const out = [];
    for (const p of powerpacks as Array<{ id: string }>) out.push(await k.io.get(`/powerpacks/${p.id}`));
    return out;
  },
  idOf: (p) => p.id,
  nameOf: (p) => p.name,
  toSpec: (p, k) => ({ name: p.name, description: p.description, tags: p.tags, variables: p.variables, widgets: widgetsToSpec(k, p.widgets) }) as PowerpackSpec,
  create: async (k, spec) => (await k.io.post('/powerpacks', { ...spec, widgets: widgetsToApi(k, spec.widgets ?? []) })).id,
  update: async (k, id, spec, live) => {
    await k.io.put(`/powerpacks/${id}`, { ...spec, widgets: widgetsToApi(k, spec.widgets ?? []), updatedAt: live.updatedAt });
  },
  remove: async (k, id) => {
    await k.io.del(`/powerpacks/${id}`);
  },
});

// ---------------------------------------------------------------- LogPipeline

const pipelineSpec = z.strictObject({
  name: zDisplay.optional(),
  filter: zPipelinePatch.shape.filter.describe('Log query selecting the logs this pipeline processes (empty = all)'),
  enabled: z.boolean().optional(),
  processors: zProcessors.optional().describe('Processors applied in order: grok parser, remapper, category, redact…'),
});
type PipelineSpec = z.infer<typeof pipelineSpec>;

registerResourceKind<PipelineSpec, any>({
  kind: 'LogPipeline',
  plural: 'log-pipelines',
  category: 'Observability',
  description: 'Log processing pipelines: parse, remap, enrich and redact logs at ingest.',
  nameField: 'name',
  schema: pipelineSpec,
  dependsOn: [],
  readRole: 'viewer',
  writeRole: 'admin',
  example: { name: 'nginx access logs', filter: 'service:nginx', enabled: true, processors: [] },
  list: (k) => k.io.get('/logs/pipelines'),
  idOf: (p) => p.id,
  nameOf: (p) => p.name,
  toSpec: (p) => ({ name: p.name, filter: p.filter, enabled: p.enabled, processors: p.processors }),
  create: async (k, spec) => (await k.io.post('/logs/pipelines', spec)).id,
  update: async (k, id, spec) => {
    await k.io.patch(`/logs/pipelines/${id}`, spec);
  },
  remove: async (k, id) => {
    await k.io.del(`/logs/pipelines/${id}`);
  },
});

// ---------------------------------------------------------------- CloudAccount

const cloudSpec = z.strictObject({
  provider: z.enum(CLOUD_ACCOUNT_PROVIDERS),
  name: zDisplay.optional(),
  externalId: z.string().trim().max(200).nullable().optional().describe('AWS account id, GCP project id or Azure subscription id'),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional().describe('Provider settings such as regions and namespaces'),
  secrets: z.record(z.string().min(1).max(100), z.unknown()).optional().describe('Write-only credentials; use secretRef values'),
  tags: z.record(z.string().min(1).max(100), z.string().max(200)).optional(),
});
type CloudSpec = z.infer<typeof cloudSpec>;

const secretPath = (key: string) => pathToString(['secrets', key]);

registerResourceKind<CloudSpec, any>({
  kind: 'CloudAccount',
  plural: 'cloud-accounts',
  category: 'Integrations',
  description: 'AWS, GCP and Azure accounts that Opsvorn polls for metrics, logs and inventory.',
  nameField: 'name',
  schema: cloudSpec,
  dependsOn: [],
  readRole: 'viewer',
  writeRole: 'admin',
  immutable: ['provider'],
  example: {
    provider: 'aws',
    name: 'production',
    externalId: '123456789012',
    config: { regions: ['eu-west-1'] },
    secrets: { secretAccessKey: { secretRef: { name: 'aws-prod', key: 'secretAccessKey' } } },
    tags: { env: 'prod' },
  },
  secretPaths: (s) => Object.keys(s.secrets ?? {}).map((key) => ['secrets', key]),
  list: (k) => k.io.get('/cloud/accounts'),
  idOf: (a) => a.id,
  nameOf: (a) => a.name,
  toSpec: (a) => ({
    provider: a.provider,
    name: a.name,
    externalId: a.externalId,
    enabled: a.enabled,
    config: a.config ?? {},
    secrets: Object.fromEntries((a.secretFields ?? []).map((key: string) => [key, MASK])),
    tags: a.tags ?? {},
  }),
  create: async (k, spec) => {
    const secrets = Object.fromEntries(Object.entries(spec.secrets ?? {}).filter(([, v]) => typeof v === 'string' && v !== MASK));
    return (await k.io.post('/cloud/accounts', { ...spec, secrets })).id;
  },
  update: async (k, id, spec, live, info) => {
    const body: Record<string, unknown> = omit(spec, ['provider', 'secrets']);
    if (spec.secrets) {
      const patch: Record<string, string | null> = {};
      for (const [key, v] of Object.entries(spec.secrets)) if (typeof v === 'string' && v !== MASK && info.changedSecrets.has(secretPath(key))) patch[key] = v;
      for (const key of live.secretFields ?? []) if (!(key in spec.secrets)) patch[key] = null;
      if (Object.keys(patch).length) body.secrets = patch;
    }
    await k.io.patch(`/cloud/accounts/${id}`, body);
  },
  remove: async (k, id) => {
    await k.io.del(`/cloud/accounts/${id}`);
  },
});
