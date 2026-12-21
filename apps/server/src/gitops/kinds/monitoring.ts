import { z } from 'zod';
import { createMonitorSchema } from '../../api/monitors';
import { validateConfig } from '../../checks/index';
import { providers } from '../../notify/providers';
import type { MonitorType } from '../../shared/types';
import { registerResourceKind, type KindContext } from '../registry';
import type { PathSeg } from '../util';
import { headerSecretPaths, ids, iso, MASK, names, omit, refId, refName, zDisplay, zIso, zRef, zTz } from './common';

// ---------------------------------------------------------------- Monitor

const { serviceId: _serviceId, channelIds: _channelIds, dependsOn: _dependsOn, name: _name, ...monitorPlain } = createMonitorSchema.shape;
/** Monitor fields copied 1:1 between the API and YAML (everything except references). */
const MONITOR_PLAIN = ['name', ...Object.keys(monitorPlain)];

const monitorSpec = z.strictObject({
  name: zDisplay.optional(),
  ...monitorPlain,
  service: zRef.nullable().optional().describe('Service name (metadata.name or display name)'),
  channels: z.array(zRef).max(50).optional().describe('Notification channel names'),
  dependsOn: z.array(zRef).max(50).optional().describe('Upstream monitors: alerts are suppressed while one of them is down'),
});
type MonitorSpec = z.infer<typeof monitorSpec> & { config?: Record<string, any> };

const placeholderId = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

function compositeRefs(config: Record<string, any> | undefined): Array<{ ref: string; monitor: string }> {
  const list = config?.monitors;
  return Array.isArray(list) ? list.map((m: any) => ({ ref: String(m?.ref ?? ''), monitor: String(m?.monitor ?? m?.monitorId ?? '') })) : [];
}

function normalizeMonitor(spec: MonitorSpec): MonitorSpec {
  if (!spec.config) return spec;
  if (spec.type === 'composite') {
    const refs = compositeRefs(spec.config);
    const v = validateConfig('composite', { ...spec.config, monitors: refs.map((r, i) => ({ ref: r.ref, monitorId: placeholderId(i) })) });
    if (!v.ok) throw new Error(`config: ${v.error}`);
    return { ...spec, config: { ...v.config, monitors: refs } };
  }
  const v = validateConfig(spec.type as MonitorType, spec.config);
  if (!v.ok) throw new Error(`config: ${v.error}`);
  return { ...spec, config: v.config };
}

function monitorBody(k: KindContext, spec: MonitorSpec, drop: string[]) {
  const body: Record<string, unknown> = omit(spec, [...drop, 'service', 'channels', 'dependsOn']);
  if (spec.service !== undefined) body.serviceId = refId(k, 'Service', spec.service);
  if (spec.channels !== undefined) body.channelIds = ids(k, 'NotificationChannel', spec.channels);
  if (spec.dependsOn !== undefined) body.dependsOn = ids(k, 'Monitor', spec.dependsOn);
  if (spec.type === 'composite' && spec.config) {
    body.config = { ...spec.config, monitors: compositeRefs(spec.config).map((r) => ({ ref: r.ref, monitorId: k.refs.idOf('Monitor', r.monitor) })) };
  }
  return body;
}

registerResourceKind<MonitorSpec, any>({
  kind: 'Monitor',
  plural: 'monitors',
  category: 'Monitoring',
  description: 'Uptime, API, browser, telemetry and composite monitors, with their alerting and paging settings.',
  nameField: 'name',
  schema: monitorSpec as unknown as z.ZodType<MonitorSpec>,
  dependsOn: ['Service', 'NotificationChannel', 'Monitor'],
  readRole: 'viewer',
  writeRole: 'responder',
  immutable: ['type'],
  example: {
    name: 'Checkout API',
    type: 'http',
    intervalSeconds: 60,
    config: { url: 'https://shop.example.com/health', method: 'GET', expectedStatus: '200-299' },
    failureThreshold: 2,
    severity: 'high',
    service: 'checkout',
    channels: ['ops-slack'],
    tags: ['team:payments'],
  },
  references: (spec) => [
    ...(spec.service ? [{ kind: 'Service', path: ['service'] as PathSeg[] }] : []),
    ...(spec.channels ?? []).map((_, i) => ({ kind: 'NotificationChannel', path: ['channels', i] as PathSeg[] })),
    ...(spec.dependsOn ?? []).map((_, i) => ({ kind: 'Monitor', path: ['dependsOn', i] as PathSeg[] })),
    ...(spec.type === 'composite' ? compositeRefs(spec.config).map((_, i) => ({ kind: 'Monitor', path: ['config', 'monitors', i, 'monitor'] as PathSeg[] })) : []),
  ],
  secretPaths: (spec) => {
    const c = (spec.config ?? {}) as Record<string, any>;
    const out: PathSeg[][] = [];
    if (c.basicAuth && typeof c.basicAuth === 'object' && c.basicAuth.password !== undefined) out.push(['config', 'basicAuth', 'password']);
    out.push(...headerSecretPaths(c.headers, ['config', 'headers']));
    if (Array.isArray(c.steps)) c.steps.forEach((s: any, i: number) => out.push(...headerSecretPaths(s?.headers, ['config', 'steps', i, 'headers'])));
    if (c.variables && typeof c.variables === 'object' && !Array.isArray(c.variables)) for (const key of Object.keys(c.variables)) out.push(['config', 'variables', key]);
    return out;
  },
  normalize: normalizeMonitor,
  list: (k) => k.io.get('/monitors'),
  idOf: (m) => m.id,
  nameOf: (m) => m.name,
  toSpec: (m, k) => {
    const spec: Record<string, unknown> = {};
    for (const key of MONITOR_PLAIN) if (m[key] !== undefined) spec[key] = m[key];
    spec.service = refName(k, 'Service', m.serviceId);
    spec.channels = names(k, 'NotificationChannel', m.channelIds);
    spec.dependsOn = names(k, 'Monitor', m.dependsOn);
    if (m.type === 'composite' && m.config) {
      spec.config = { ...m.config, monitors: compositeRefs(m.config).map((r) => ({ ref: r.ref, monitor: k.refs.nameOf('Monitor', r.monitor) })) };
    }
    return spec as MonitorSpec;
  },
  create: async (k, spec) => (await k.io.post('/monitors', monitorBody(k, spec, []))).id,
  update: async (k, id, spec, live) => {
    await k.io.patch(`/monitors/${id}`, monitorBody(k, spec, ['type', 'enabled']));
    if (spec.enabled !== undefined && spec.enabled !== live.enabled) await k.io.post(`/monitors/${id}/${spec.enabled ? 'resume' : 'pause'}`);
  },
  remove: async (k, id) => {
    await k.io.del(`/monitors/${id}`);
  },
});

// ---------------------------------------------------------------- NotificationChannel

const channelSpec = z.strictObject({
  name: zDisplay.optional(),
  type: z.string().min(1).max(50).describe('Provider type: slack, webhook, email, pagerduty, opsgenie, teams, discord, telegram…'),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional().describe('Provider settings; put tokens and webhook URLs in secrets (secretRef)'),
});
type ChannelSpec = z.infer<typeof channelSpec>;

const channelSecretFields = (type: string) => (providers[type]?.info.fields ?? []).filter((f) => f.type === 'password' || f.key === 'webhookUrl').map((f) => f.key);

registerResourceKind<ChannelSpec, any>({
  kind: 'NotificationChannel',
  plural: 'channels',
  category: 'Alerting',
  description: 'Where notifications go: Slack, Teams, email, webhooks, PagerDuty, Opsgenie and more.',
  nameField: 'name',
  schema: channelSpec,
  dependsOn: [],
  readRole: 'viewer',
  writeRole: 'admin',
  immutable: ['type'],
  example: { name: 'ops-slack', type: 'slack', config: { webhookUrl: { secretRef: { name: 'slack', key: 'webhookUrl' } } } as any },
  secretPaths: (spec) => channelSecretFields(spec.type).filter((key) => spec.config?.[key] !== undefined && spec.config[key] !== '').map((key) => ['config', key]),
  normalize: (spec) => {
    if (!providers[spec.type]) throw new Error(`Unknown channel type "${spec.type}" (expected one of ${Object.keys(providers).join(', ')})`);
    return spec;
  },
  list: (k) => k.io.get('/channels'),
  idOf: (c) => c.id,
  nameOf: (c) => c.name,
  toSpec: (c) => ({ name: c.name, type: c.type, enabled: c.enabled, config: c.config ?? {} }),
  create: async (k, spec) => (await k.io.post('/channels', { name: spec.name, type: spec.type, enabled: spec.enabled, config: spec.config ?? {} })).id,
  update: async (k, id, spec) => {
    await k.io.patch(`/channels/${id}`, { name: spec.name, enabled: spec.enabled, config: spec.config });
  },
  remove: async (k, id) => {
    await k.io.del(`/channels/${id}`);
  },
});

// ---------------------------------------------------------------- SLO

const sloSpec = z.strictObject({
  name: zDisplay.optional(),
  description: z.string().max(2000).optional(),
  monitors: z.array(zRef).min(1).max(200).describe('Monitors whose checks count towards the objective'),
  target: z.number().min(50).max(99.999).describe('Target success ratio in percent, e.g. 99.9'),
  windowDays: z.number().int().min(1).max(90).optional(),
  service: zRef.nullable().optional(),
  burnAlert: z.boolean().optional().describe('Page the service when the error budget burns too fast'),
});
type SloSpec = z.infer<typeof sloSpec>;

const sloBody = (k: KindContext, s: SloSpec) => ({
  name: s.name,
  description: s.description,
  monitorIds: ids(k, 'Monitor', s.monitors),
  target: s.target,
  windowDays: s.windowDays,
  ...(s.service !== undefined ? { serviceId: refId(k, 'Service', s.service) } : {}),
  burnAlert: s.burnAlert,
});

registerResourceKind<SloSpec, any>({
  kind: 'SLO',
  plural: 'slos',
  category: 'Reliability',
  description: 'Service level objectives over monitor checks, with optional burn-rate paging.',
  nameField: 'name',
  schema: sloSpec,
  dependsOn: ['Monitor', 'Service'],
  readRole: 'viewer',
  writeRole: 'responder',
  example: { name: 'Checkout availability', monitors: ['checkout-api'], target: 99.9, windowDays: 30, service: 'checkout', burnAlert: true },
  references: (s) => [
    ...s.monitors.map((_, i) => ({ kind: 'Monitor', path: ['monitors', i] as PathSeg[] })),
    ...(s.service ? [{ kind: 'Service', path: ['service'] as PathSeg[] }] : []),
  ],
  list: (k) => k.io.get('/slos'),
  idOf: (s) => s.id,
  nameOf: (s) => s.name,
  toSpec: (s, k) => ({
    name: s.name,
    description: s.description,
    monitors: names(k, 'Monitor', s.monitorIds),
    target: s.target,
    windowDays: s.windowDays,
    service: refName(k, 'Service', s.serviceId),
    burnAlert: s.burnAlert,
  }),
  create: async (k, spec) => (await k.io.post('/slos', sloBody(k, spec))).id,
  update: async (k, id, spec) => {
    await k.io.put(`/slos/${id}`, sloBody(k, spec));
  },
  remove: async (k, id) => {
    await k.io.del(`/slos/${id}`);
  },
});

// ---------------------------------------------------------------- MaintenanceWindow

const maintenanceSpec = z.strictObject({
  title: zDisplay.optional(),
  description: z.string().max(5000).optional(),
  monitors: z.array(zRef).max(1000).optional().describe('Monitors silenced during the window (empty = all)'),
  strategy: z.enum(['manual', 'once', 'recurring']).optional(),
  startsAt: zIso.nullable().optional(),
  endsAt: zIso.nullable().optional(),
  cron: z.string().trim().max(100).nullable().optional().describe('Recurring windows: when each occurrence starts'),
  durationMinutes: z.number().int().min(1).max(60 * 24 * 7).nullable().optional(),
  timezone: zTz.optional(),
  active: z.boolean().optional(),
});
type MaintenanceSpec = z.infer<typeof maintenanceSpec>;

const maintenanceBody = (k: KindContext, s: MaintenanceSpec) => ({ ...omit(s, ['monitors']), monitorIds: ids(k, 'Monitor', s.monitors) });

registerResourceKind<MaintenanceSpec, any>({
  kind: 'MaintenanceWindow',
  plural: 'maintenance',
  category: 'Alerting',
  description: 'One-time, recurring or manual maintenance windows that silence monitors.',
  nameField: 'title',
  schema: maintenanceSpec,
  dependsOn: ['Monitor'],
  readRole: 'viewer',
  writeRole: 'responder',
  example: { title: 'Weekly database patching', strategy: 'recurring', cron: '0 2 * * 0', durationMinutes: 60, timezone: 'UTC', monitors: ['orders-db'] },
  references: (s) => (s.monitors ?? []).map((_, i) => ({ kind: 'Monitor', path: ['monitors', i] as PathSeg[] })),
  normalize: (s) => ({
    ...s,
    ...(s.startsAt !== undefined ? { startsAt: iso(s.startsAt) } : {}),
    ...(s.endsAt !== undefined ? { endsAt: iso(s.endsAt) } : {}),
  }),
  list: (k) => k.io.get('/maintenance'),
  idOf: (w) => w.id,
  nameOf: (w) => w.title,
  toSpec: (w, k) => ({
    title: w.title,
    description: w.description,
    monitors: names(k, 'Monitor', w.monitorIds),
    strategy: w.strategy,
    startsAt: iso(w.startsAt),
    endsAt: iso(w.endsAt),
    cron: w.cron,
    durationMinutes: w.durationMinutes,
    timezone: w.timezone,
    active: w.active,
  }),
  create: async (k, spec) => (await k.io.post('/maintenance', maintenanceBody(k, spec))).id,
  update: async (k, id, spec) => {
    await k.io.put(`/maintenance/${id}`, maintenanceBody(k, spec));
  },
  remove: async (k, id) => {
    await k.io.del(`/maintenance/${id}`);
  },
});

// ---------------------------------------------------------------- StatusPage

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const componentSpec = z.strictObject({
  name: zDisplay,
  description: z.string().max(1000).optional(),
  monitors: z.array(zRef).max(200).optional(),
});
/** Optional settings that newer status pages support; passed through when present. */
const PAGE_EXTRAS = ['access', 'ipAllowlist', 'customDomain', 'theme', 'locale', 'strings', 'subscriptions', 'options'] as const;
const statusPageSpec = z.strictObject({
  slug: z.string().regex(SLUG_RE, 'lowercase letters, digits and dashes').optional().describe('URL slug (defaults to metadata.name)'),
  title: zDisplay,
  description: z.string().max(5000).optional(),
  published: z.boolean().optional(),
  footer: z.string().max(2000).optional(),
  components: z.array(componentSpec).max(100).optional(),
  access: z.string().max(50).optional(),
  accessPassword: z.string().max(200).optional().describe('Write-only; use a secretRef'),
  ipAllowlist: z.array(z.string().max(100)).max(200).optional(),
  customDomain: z.string().max(253).nullable().optional(),
  theme: z.record(z.string(), z.unknown()).optional(),
  locale: z.string().max(20).optional(),
  strings: z.record(z.string(), z.unknown()).optional(),
  subscriptions: z.unknown().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});
type StatusPageSpec = z.infer<typeof statusPageSpec>;

const normComponent = (c: { name: string; description?: string; monitors?: string[] }) => ({
  name: c.name,
  ...(c.description ? { description: c.description } : {}),
  monitors: c.monitors ?? [],
});

function pageBody(k: KindContext, s: StatusPageSpec, live: any | null, changed: Set<string> | null) {
  const liveIds = new Map<string, string>((live?.components ?? []).map((c: any) => [c.name, c.id]));
  const body: Record<string, unknown> = omit(s, ['components', 'accessPassword']);
  if (s.components) {
    body.components = s.components.map((c) => ({
      ...(liveIds.has(c.name) ? { id: liveIds.get(c.name) } : {}),
      name: c.name,
      description: c.description ?? '',
      monitorIds: ids(k, 'Monitor', c.monitors),
    }));
  } else if (live) body.components = live.components;
  if (s.accessPassword && s.accessPassword !== MASK && (!changed || changed.has('accessPassword'))) body.accessPassword = s.accessPassword;
  return body;
}

registerResourceKind<StatusPageSpec, any>({
  kind: 'StatusPage',
  plural: 'status-pages',
  category: 'Communication',
  description: 'Public status pages: components backed by monitors.',
  nameField: 'slug',
  displayName: (s) => s.title,
  schema: statusPageSpec,
  dependsOn: ['Monitor'],
  readRole: 'viewer',
  writeRole: 'admin',
  example: { slug: 'status', title: 'Example Inc. status', published: true, components: [{ name: 'Checkout', monitors: ['checkout-api'] }] },
  references: (s) => (s.components ?? []).flatMap((c, ci) => (c.monitors ?? []).map((_, i) => ({ kind: 'Monitor', path: ['components', ci, 'monitors', i] as PathSeg[] }))),
  secretPaths: (s) => (s.accessPassword !== undefined ? [['accessPassword']] : []),
  normalize: (s) => (s.components ? { ...s, components: s.components.map(normComponent) } : s),
  list: (k) => k.io.get('/status-pages'),
  idOf: (p) => p.id,
  nameOf: (p) => p.slug,
  displayOf: (p) => p.title,
  aliasesOf: (p) => [p.title],
  toSpec: (p, k) => {
    const spec: Record<string, unknown> = {
      slug: p.slug,
      title: p.title,
      description: p.description,
      published: p.published,
      footer: p.footer,
      components: (p.components ?? []).map((c: any) => normComponent({ name: c.name, description: c.description, monitors: names(k, 'Monitor', c.monitorIds) })),
    };
    for (const key of PAGE_EXTRAS) if (p[key] !== undefined) spec[key] = p[key];
    return spec as StatusPageSpec;
  },
  create: async (k, spec) => (await k.io.post('/status-pages', pageBody(k, spec, null, null))).id,
  update: async (k, id, spec, live, info) => {
    await k.io.put(`/status-pages/${id}`, pageBody(k, spec, live, info.changedSecrets));
  },
  remove: async (k, id) => {
    await k.io.del(`/status-pages/${id}`);
  },
});
