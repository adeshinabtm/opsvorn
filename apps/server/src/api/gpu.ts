// GPU monitoring API: the nvidia-smi and kernel-log intake (runner token or ingest key), and the
// fleet, cost, serving, jobs, health, settings, presets and monitor-template routes under /api/v1/gpu.
import { and, desc, eq, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { gpuHealthEvents, locations } from '../db/schema';
import type { Ctx } from '../engine/context';
import { sha256 } from '../lib/crypto';
import { badRequest, errorMessage, HttpError, notFound, unauthorized } from '../lib/util';
import type { GpuGroupBy, GpuHealth, GpuHeatmapMetric, GpuPresetKind, GpuServingEngine } from '../shared/gpu';
import { decodeBody, intakeLimits, registerRawBodies } from '../telemetry/intake/body';
import { authenticateIntake } from '../telemetry/intake/keys';
import { GPU_GROUP_BY, gpuCostReport, priceList } from '../telemetry/gpu/cost';
import { toApiEvent } from '../telemetry/gpu/device';
import { deleteDevice, deviceDetail, gpuHeatmap, gpuOverview, listDevices } from '../telemetry/gpu/fleet';
import { resolveGpuEventById } from '../telemetry/gpu/health';
import { ingestKernelLog, ingestNvidiaSmi, ingestNvidiaSmiApps } from '../telemetry/gpu/inventory';
import { gpuJobs } from '../telemetry/gpu/jobs';
import { XID_CODES } from '../telemetry/gpu/models';
import { applyMonitorTemplates, GPU_MONITOR_TEMPLATES, listMonitorTemplates } from '../telemetry/gpu/monitors';
import { NVIDIA_SMI_APPS_COMMAND, NVIDIA_SMI_GPU_COMMAND } from '../telemetry/gpu/nvidia-smi';
import { applyPreset, GPU_PRESETS, listPresets, PresetError } from '../telemetry/gpu/presets';
import { listServingModels, previewServing, refreshServing } from '../telemetry/gpu/serving';
import { gpuSettingsSchema, loadGpuSettings, saveGpuSettings } from '../telemetry/gpu/settings';
import { audit, parse, type Routes } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_RANGE_MS = 35 * DAY;
const RANGES: Record<string, number> = { '1h': HOUR, '3h': 3 * HOUR, '6h': 6 * HOUR, '12h': 12 * HOUR, '24h': DAY, '1d': DAY, '2d': 2 * DAY, '7d': 7 * DAY, '14d': 14 * DAY, '30d': 30 * DAY };

/** `?range=24h` or `?from=&to=` (epoch ms); defaults to the last `fallback` ms, capped at 35 days. */
export function timeRange(q: { range?: string; from?: number; to?: number }, fallback = DAY): { from: number; to: number } {
  const now = Date.now();
  const to = q.to && Number.isFinite(q.to) ? Math.min(q.to, now + 60_000) : now;
  let from = q.from && Number.isFinite(q.from) ? q.from : to - (q.range ? (RANGES[q.range] ?? fallback) : fallback);
  if (from >= to) throw badRequest('from must be before to');
  if (to - from > MAX_RANGE_MS) from = to - MAX_RANGE_MS;
  return { from, to };
}

const rangeQuery = {
  range: z.string().max(10).optional(),
  from: z.coerce.number().optional(),
  to: z.coerce.number().optional(),
};
const optText = z.string().trim().max(300).optional();

// ---------------------------------------------------------------- intake

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;

/** `x-opsvorn-tags: team=research,job=ft-llama-8b` (also `key:value`); `job` means the training job. */
export function parseHostTags(raw: string | string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const text = Array.isArray(raw) ? raw.join(',') : (raw ?? '');
  for (const part of text.split(',')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_.-]{0,62})\s*[=:]\s*(.*?)\s*$/.exec(part);
    if (!m || !m[2]) continue;
    let key = m[1]!.toLowerCase().replace(/[.-]/g, '_');
    if (key === 'job') key = 'training_job';
    out[key] = m[2].slice(0, 200);
    if (Object.keys(out).length >= 30) break;
  }
  return out;
}

/** A runner token (the Opsvorn Agent / runner) or an ingest key, like the other intake endpoints. */
export async function authenticateGpuIntake(ctx: Ctx, req: FastifyRequest): Promise<{ kind: 'runner' | 'ingest_key' | 'api_key' | 'session'; name: string }> {
  const header = req.headers.authorization ?? '';
  if (header.startsWith('Bearer vgr_')) {
    const [loc] = await ctx.db.select({ id: locations.id, name: locations.name }).from(locations).where(eq(locations.tokenHash, sha256(header.slice(7).trim())));
    if (!loc) throw unauthorized('Invalid runner token');
    return { kind: 'runner', name: loc.name };
  }
  const principal = await authenticateIntake(ctx, req);
  return { kind: principal.kind, name: principal.name };
}

export const gpuRootRoutes: Routes = (app, { ctx }) => {
  const limits = intakeLimits();
  registerRawBodies(app, limits);

  // An empty compute-apps list is how nvidia-smi says no processes are running.
  const intake = (path: string, handler: (input: { host: string; text: string; tags: Record<string, string> }) => Promise<unknown>, allowEmpty = false) =>
    app.post(path, { bodyLimit: limits.maxBodyBytes }, async (req, reply) => {
      await authenticateGpuIntake(ctx, req);
      const headerHost = req.headers['x-opsvorn-host'];
      const queryHost = (req.query as { host?: unknown } | undefined)?.host;
      const host = String((Array.isArray(headerHost) ? headerHost[0] : headerHost) ?? (typeof queryHost === 'string' ? queryHost : '')).trim();
      if (!host) throw badRequest('Set the x-opsvorn-host header (or ?host=) to the name of the host the output comes from');
      if (!HOST_RE.test(host)) throw badRequest('Invalid host name');
      const text = (await decodeBody(req, limits)).buffer.toString('utf8');
      if (!allowEmpty && !text.trim()) throw badRequest('Empty body: send the nvidia-smi output');
      try {
        return reply.code(202).send(await handler({ host, text, tags: parseHostTags(req.headers['x-opsvorn-tags']) }));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        ctx.log.warn(`gpu: ${path} from ${host} failed: ${errorMessage(err)}`);
        throw err;
      }
    });

  intake('/api/v1/gpu/intake/nvidia-smi', (i) => ingestNvidiaSmi(ctx, i));
  intake('/api/v1/gpu/intake/nvidia-smi-apps', (i) => ingestNvidiaSmiApps(ctx, i), true);
  intake('/api/v1/gpu/intake/kernel-log', (i) => ingestKernelLog(ctx, i));
};

// ---------------------------------------------------------------- API

const deviceQuery = z.object({
  q: optText,
  model: optText,
  host: optText,
  namespace: optText,
  team: optText,
  nodePool: optText,
  job: optText,
  health: z.enum(['ok', 'warning', 'critical', 'lost']).optional(),
  state: z.enum(['allocated', 'idle', 'underused', 'free', 'stale', 'issues']).optional(),
  all: z.enum(['1', 'true', '0', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(2000),
});

const usageFilter = { namespace: optText, team: optText, model: optText, host: optText, job: optText };

const presetBody = z.object({
  kind: z.enum(GPU_PRESETS.map((p) => p.kind) as [GpuPresetKind, ...GpuPresetKind[]]),
  url: z.string().trim().max(2000).optional(),
  name: z.string().trim().max(100).optional(),
  intervalSeconds: z.number().int().min(1).max(86_400).optional(),
  headers: z.record(z.string().max(200), z.string().max(4000)).optional(),
  model: z.string().trim().max(200).optional(),
  host: z.string().trim().max(253).optional(),
  pod: z.string().trim().max(253).optional(),
  namespace: z.string().trim().max(253).optional(),
  tags: z.record(z.string().max(100), z.string().max(200)).optional(),
  enabled: z.boolean().optional(),
});

export const gpuRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  app.get('/gpu/overview', viewer, async () => gpuOverview(ctx));

  app.get('/gpu/devices', viewer, async (req) => {
    const q = parse(deviceQuery, req.query);
    const devices = await listDevices(ctx, { ...q, health: q.health as GpuHealth | undefined, all: q.all === '1' || q.all === 'true' });
    return { devices: devices.slice(0, q.limit), total: devices.length };
  });

  // GPU keys may contain a slash (MIG instances: GPU-…/gi1), hence the wildcard.
  const deviceKey = (req: FastifyRequest) => {
    const key = String((req.params as Record<string, string>)['*'] ?? '').trim();
    if (!key || key.length > 300) throw notFound('GPU');
    return key;
  };

  app.get('/gpu/devices/*', viewer, async (req) => {
    const detail = await deviceDetail(ctx, deviceKey(req));
    if (!detail) throw notFound('GPU');
    return detail;
  });

  app.delete('/gpu/devices/*', admin, async (req, reply) => {
    const uuid = deviceKey(req);
    if (!(await deleteDevice(ctx, uuid))) throw notFound('GPU');
    await audit(ctx, req, 'delete', 'gpu_device', uuid);
    return reply.code(204).send();
  });

  app.get('/gpu/heatmap', viewer, async (req) => {
    const q = parse(
      z.object({
        ...rangeQuery,
        metric: z.enum(['util', 'sm', 'mem', 'power', 'temp']).default('util'),
        model: optText,
        host: optText,
        namespace: optText,
        nodePool: optText,
        job: optText,
        limit: z.coerce.number().int().min(1).max(1000).optional(),
      }),
      req.query,
    );
    return gpuHeatmap(ctx, { ...q, ...timeRange(q, 6 * HOUR), metric: q.metric as GpuHeatmapMetric });
  });

  app.get('/gpu/cost', viewer, async (req) => {
    const q = parse(z.object({ ...rangeQuery, ...usageFilter, groupBy: z.enum(GPU_GROUP_BY as [GpuGroupBy, ...GpuGroupBy[]]).default('team') }), req.query);
    return gpuCostReport(ctx, { ...q, ...timeRange(q, 7 * DAY) });
  });

  app.get('/gpu/recommendations', viewer, async (req) => {
    const q = parse(z.object({ ...rangeQuery, ...usageFilter }), req.query);
    const report = await gpuCostReport(ctx, { ...q, ...timeRange(q, 7 * DAY), groupBy: 'team' });
    return { from: report.from, to: report.to, currency: report.currency, recommendations: report.recommendations };
  });

  // ------------------------------------------------------------ serving

  const engineEnum = z.enum(['vllm', 'tgi', 'triton']);

  app.get('/gpu/serving', viewer, async (req) => {
    const q = parse(z.object({ engine: engineEnum.optional(), model: optText }), req.query);
    const settings = await loadGpuSettings(ctx);
    return { ttftSloMs: settings.ttftSloMs, models: await listServingModels(ctx, { engine: q.engine as GpuServingEngine | undefined, model: q.model }) };
  });

  app.post('/gpu/serving/refresh', responder, async () => {
    const r = await refreshServing(ctx);
    return { targets: r.targets, models: r.models, errors: r.errors };
  });

  // Fetches an arbitrary URL from the server, so admins only (like creating scrape targets).
  app.post('/gpu/serving/preview', admin, async (req) => {
    const body = parse(
      z.object({ url: z.string().trim().url().max(2000), engine: engineEnum.optional(), model: z.string().trim().max(200).optional(), headers: z.record(z.string(), z.string()).optional() }),
      req.body,
    );
    if (!/^https?:\/\//i.test(body.url)) throw badRequest('Enter an http:// or https:// URL');
    try {
      return await previewServing(body.url, body.headers ?? {}, { engine: (body.engine as GpuServingEngine | undefined) ?? null, model: body.model });
    } catch (err) {
      throw badRequest(`Could not read ${body.url}: ${errorMessage(err)}`);
    }
  });

  // ------------------------------------------------------------ jobs

  app.get('/gpu/jobs', viewer, async (req) => {
    const q = parse(z.object({ job: optText }), req.query);
    const settings = await loadGpuSettings(ctx);
    return { stragglerPct: settings.stragglerPct, jobs: await gpuJobs(ctx, { job: q.job }) };
  });

  // ------------------------------------------------------------ health events

  app.get('/gpu/events', viewer, async (req) => {
    const q = parse(
      z.object({ status: z.enum(['open', 'resolved', 'all']).default('open'), uuid: optText, host: optText, limit: z.coerce.number().int().min(1).max(500).default(100) }),
      req.query,
    );
    const where: SQL[] = [];
    if (q.status !== 'all') where.push(eq(gpuHealthEvents.status, q.status));
    if (q.uuid) where.push(eq(gpuHealthEvents.gpuUuid, q.uuid));
    if (q.host) where.push(eq(gpuHealthEvents.host, q.host));
    const rows = await ctx.db
      .select()
      .from(gpuHealthEvents)
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(gpuHealthEvents.lastSeenAt))
      .limit(q.limit);
    return { events: rows.map(toApiEvent) };
  });

  app.post('/gpu/events/:id/resolve', responder, async (req) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const row = await resolveGpuEventById(ctx, id, req.user?.name ?? 'a user');
    if (!row) throw notFound('GPU health event');
    await audit(ctx, req, 'resolve', 'gpu_health_event', id, { rule: row.rule, gpu: row.gpuUuid });
    return toApiEvent(row);
  });

  app.get('/gpu/xid', viewer, async () => ({ codes: Object.values(XID_CODES).sort((a, b) => a.code - b.code) }));

  // ------------------------------------------------------------ settings, presets, templates

  app.get('/gpu/settings', viewer, async () => {
    const settings = await loadGpuSettings(ctx, true);
    return { settings, prices: priceList(settings) };
  });

  app.put('/gpu/settings', admin, async (req) => {
    const patch = parse(gpuSettingsSchema, req.body);
    const settings = await saveGpuSettings(ctx, patch);
    await audit(ctx, req, 'update', 'gpu_settings', null, { fields: Object.keys(patch) });
    return { settings, prices: priceList(settings) };
  });

  app.get('/gpu/setup', viewer, async () => ({
    gpuCommand: NVIDIA_SMI_GPU_COMMAND,
    appsCommand: NVIDIA_SMI_APPS_COMMAND,
    intake: { nvidiaSmi: '/api/v1/gpu/intake/nvidia-smi', apps: '/api/v1/gpu/intake/nvidia-smi-apps', kernelLog: '/api/v1/gpu/intake/kernel-log' },
  }));

  app.get('/gpu/presets', viewer, async () => ({ presets: await listPresets(ctx) }));

  app.post('/gpu/presets', admin, async (req, reply) => {
    const body = parse(presetBody, req.body);
    try {
      const row = await applyPreset(ctx, body);
      await audit(ctx, req, 'create', 'scrape_target', row.id, { preset: body.kind, url: row.url });
      return reply.code(201).send({ id: row.id, name: row.name, url: row.url, enabled: row.enabled, intervalSeconds: row.intervalSeconds, tags: row.tags });
    } catch (err) {
      if (err instanceof PresetError) throw badRequest(err.message);
      throw err;
    }
  });

  app.get('/gpu/monitor-templates', viewer, async () => ({ templates: await listMonitorTemplates(ctx) }));

  app.post('/gpu/monitor-templates/apply', admin, async (req) => {
    const ids = GPU_MONITOR_TEMPLATES.map((t) => t.id) as [string, ...string[]];
    const body = parse(
      z.object({
        ids: z.array(z.enum(ids)).min(1).max(ids.length),
        serviceId: z.string().uuid().nullable().optional(),
        channelIds: z.array(z.string().uuid()).max(20).optional(),
        enabled: z.boolean().optional(),
      }),
      req.body,
    );
    const created = await applyMonitorTemplates(ctx, req.user!, body);
    if (created.length) await audit(ctx, req, 'create', 'monitor', null, { gpuTemplates: created.map((c) => c.template) });
    return { created, templates: await listMonitorTemplates(ctx) };
  });
};
