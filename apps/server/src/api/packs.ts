// Integration packs (/api/v1/packs): the catalog with live detection, pack details (setup guides,
// metrics, log samples, dashboard and monitor previews), install / upgrade / uninstall, health and
// no-data paging settings, and custom packs (validate / import / export / delete).
import { eq, inArray } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { alerts, customPacks, monitors, packInstallations, packState, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, notFound } from '../lib/util';
import {
  NAMING_SCHEMES,
  PACK_DETECTION_WINDOW_MS,
  PACK_ID_RE,
  PACK_NO_DATA_MAX_MINUTES,
  PACK_NO_DATA_MIN_MINUTES,
  PACK_SIGNALS,
  PACK_SOURCE_LABELS,
  type NamingScheme,
  type PackDashboardInfo,
  type PackDetail,
  type PackDetection,
  type PackDetectionSummary,
  type PackHealth,
  type PackInstallation,
  type PackInstallationSummary,
  type PackListResponse,
  type PackLogInfo,
  type PackMetricInfo,
  type PackMonitorInfo,
  type PackSignal,
  type PackSourceGuide,
  type PackSummary,
} from '../shared/packs';
import { runDetection, type StoredDetection } from '../telemetry/packs/detect';
import { healthOf, resolveNoData } from '../telemetry/packs/health';
import { installPack, planUpgrade, presentInstallations, resolveNoDataAlert, uninstallPack } from '../telemetry/packs/install';
import { metricIn, packSchemes, type PackDef, type PackMonitorDef } from '../telemetry/packs/model';
import { findPack, invalidateCustomPacks, isBuiltinPack, listPacks, type PackEntry } from '../telemetry/packs/registry';
import { createRenderer, NO_SCOPE, renderDashboard, renderMonitor, renderPipeline, type Renderer } from '../telemetry/packs/render';
import { runSamples, validatePack } from '../telemetry/packs/validate';
import { audit, parse, zId, zSeverity, type Routes } from './helpers';

type StateRow = typeof packState.$inferSelect;

const zPackParams = z.object({ id: z.string().regex(PACK_ID_RE, 'Invalid pack id') });
const zScheme = z.enum(NAMING_SCHEMES);
const zKeys = z.array(z.string().min(1).max(48)).max(40);
const zOptStr = (max: number) => z.string().trim().max(max).nullable().optional();

const zInstall = z
  .object({
    scheme: zScheme.optional(),
    env: zOptStr(100),
    service: zOptStr(100),
    tagFilter: zOptStr(500),
    dashboards: zKeys.optional(),
    monitors: zKeys.optional(),
    pipelines: z.boolean().optional(),
    serviceId: zId.nullable().optional(),
    channelIds: z.array(zId).max(20).optional(),
    monitorsEnabled: z.boolean().optional(),
    overwrite: z.boolean().optional(),
  })
  .strict();

const zUpgrade = z.object({ overwrite: z.boolean().optional() }).strict();
const zUninstall = z.object({ force: z.boolean().optional(), keep: z.array(zId).max(200).optional() }).strict();

const zSettings = z
  .object({
    autoInstall: z.boolean().optional(),
    noData: z
      .object({
        enabled: z.boolean().optional(),
        minutes: z.number().int().min(PACK_NO_DATA_MIN_MINUTES).max(PACK_NO_DATA_MAX_MINUTES).optional(),
        serviceId: zId.nullable().optional(),
        severity: zSeverity.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

// ---------------------------------------------------------------- summaries

const storedDetection = (s: StateRow | undefined): StoredDetection | null => (s?.detection ? (s.detection as unknown as StoredDetection) : null);

/** Data older than the detection window no longer counts as detected, even if the loop has not run since. */
const fresh = (d: StoredDetection, now: number) => d.detected && d.lastSeenAt !== null && now - Date.parse(d.lastSeenAt) < PACK_DETECTION_WINDOW_MS;

/** The signals a pack knows how to recognise. */
function packSignals(def: PackDef): PackSignal[] {
  const d = def.detection;
  const out = new Set<PackSignal>();
  if (def.metrics.length || Object.keys(d.metricPrefixes ?? {}).length) out.add('metrics');
  if (def.logs.length || d.logSources?.length) out.add('logs');
  if (d.dbSystems?.length || d.messagingSystems?.length || d.languages?.length || d.services?.length) out.add('traces');
  if (d.hostPlatforms?.length || d.hostSources?.length) out.add('hosts');
  if (d.cloud) out.add('cloud');
  return PACK_SIGNALS.filter((s) => out.has(s));
}

function detectionSummary(d: StoredDetection | null, now: number): PackDetectionSummary | null {
  if (!d) return null;
  return { detected: fresh(d, now), scheme: d.scheme, signals: d.signals, lastSeenAt: d.lastSeenAt, hosts: d.hosts, services: d.services };
}

function installationSummary(i: PackInstallation): PackInstallationSummary {
  return {
    id: i.id,
    version: i.version,
    scheme: i.scheme,
    autoInstalled: i.autoInstalled,
    installedAt: i.installedAt,
    updatedAt: i.updatedAt,
    upgradeAvailable: i.upgradeAvailable,
    resources: i.resources,
    modified: i.modified,
    missing: i.missing,
    health: i.health,
    lastDataAt: i.lastDataAt,
    noDataAlert: i.noDataAlert,
  };
}

function summarize(entry: PackEntry, state: StateRow | undefined, inst: PackInstallation | undefined, now: number): PackSummary {
  const { def } = entry;
  const detection = detectionSummary(storedDetection(state), now);
  return {
    id: def.id,
    name: def.name,
    kind: def.kind,
    category: def.category,
    description: def.description,
    logo: def.logo,
    version: def.version,
    author: def.author,
    custom: entry.custom,
    link: def.link ?? null,
    keywords: def.keywords,
    sources: [...new Set(inOrder(def.sources).map((s) => s.kind))],
    schemes: def.kind === 'tile' ? [] : packSchemes(def),
    signals: packSignals(def),
    counts: { metrics: def.metrics.length, dashboards: def.dashboards.length, monitors: def.monitors.length, pipelines: def.logs.length },
    detection,
    installation: inst ? installationSummary(inst) : null,
    autoInstall: state?.autoInstall ?? false,
    recommended: def.kind === 'pack' && Boolean(detection?.detected) && !inst,
  };
}

async function listResponse(ctx: Ctx): Promise<PackListResponse> {
  const now = Date.now();
  const entries = await listPacks(ctx);
  const [states, installs] = await Promise.all([
    ctx.db.select().from(packState),
    presentInstallations(
      ctx,
      entries.map((e) => e.def),
      now,
    ),
  ]);
  const stateBy = new Map(states.map((s) => [s.packId, s]));
  const instBy = new Map(installs.map((i) => [i.packId, i]));
  const checked = states.reduce((a, s) => Math.max(a, s.checkedAt?.getTime() ?? 0), 0);
  return {
    packs: entries.map((e) => summarize(e, stateBy.get(e.def.id), instBy.get(e.def.id), now)),
    checkedAt: checked ? new Date(checked).toISOString() : null,
  };
}

// ---------------------------------------------------------------- details

/** Values for the setup guides' placeholders ({{ingestKey}} is left for the browser). */
function guideVars(ctx: Ctx): Record<string, string> {
  const base = ctx.config.baseUrl;
  let host = 'localhost';
  let port = '80';
  let tls = false;
  try {
    const u = new URL(base);
    tls = u.protocol === 'https:';
    host = u.hostname;
    port = u.port || (tls ? '443' : '80');
  } catch {
    // keep the defaults
  }
  return {
    baseUrl: base,
    intakeHost: host,
    intakePort: port,
    logsNoSsl: tls ? 'false' : 'true',
    // The Opsvorn Agent on the machine of the client.
    statsdHost: '127.0.0.1',
    statsdPort: '8125',
  };
}

const fill = (text: string, vars: Record<string, string>) => text.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m);

/** Our own agent first and that of another vendor last; the others stay as the pack lists them. */
function inOrder(sources: PackDef['sources']) {
  const rank = (s: PackDef['sources'][number]) => (s.kind === 'opsvorn-agent' ? 0 : s.kind === 'datadog-agent' ? 2 : 1);
  return [...sources].sort((a, b) => rank(a) - rank(b));
}

function guides(ctx: Ctx, def: PackDef): PackSourceGuide[] {
  const vars = guideVars(ctx);
  return inOrder(def.sources).map((s) => ({
    kind: s.kind,
    title: s.title ?? PACK_SOURCE_LABELS[s.kind],
    scheme: s.scheme ?? null,
    steps: s.steps.map((st) => ({
      title: st.title,
      body: st.body ? fill(st.body, vars) : null,
      snippet: st.snippet ? { language: st.snippet.language, code: fill(st.snippet.code, vars) } : null,
    })),
  }));
}

const fmtWindow = (s: number) => (s % 86_400 === 0 ? `${s / 86_400}d` : s % 3600 === 0 ? `${s / 3600}h` : s % 60 === 0 ? `${s / 60}m` : `${s}s`);

const PREVIEW_OPTS = { serviceId: null, channelIds: [], monitorsEnabled: true };

function tryRenderMonitor(def: PackDef, m: PackMonitorDef, r: Renderer) {
  try {
    return renderMonitor(def, m, r, PREVIEW_OPTS);
  } catch {
    return null;
  }
}

type PreviewQuery = { name: string; query: string; measure?: { agg: string; field?: string } };

function monitorInfo(def: PackDef, m: PackMonitorDef, renderers: Map<NamingScheme, Renderer>, scheme: NamingScheme): PackMonitorInfo {
  const schemes = [...renderers].filter(([, r]) => tryRenderMonitor(def, m, r) !== null).map(([s]) => s);
  const body = tryRenderMonitor(def, m, renderers.get(scheme)!) ?? tryRenderMonitor(def, m, renderers.get(def.canonical)!);
  const queries = (body?.config.queries as PreviewQuery[] | undefined) ?? [];
  const describe = (q: PreviewQuery) => (q.measure && q.measure.agg !== 'count' ? `${q.measure.agg}(${q.measure.field ?? ''}) of ${q.query || '*'}` : q.query || '*');
  const query =
    queries.length === 1 && !m.formula
      ? describe(queries[0]!)
      : [...queries.map((q) => `${q.name} = ${describe(q)}`), ...(m.formula ? [`formula: ${m.formula}`] : [])].join('\n');
  const agg = (body?.config.aggregation as string | undefined) ?? m.aggregation ?? (m.type === 'metric' ? 'avg' : 'sum');
  return {
    key: m.key,
    name: m.name,
    type: m.type,
    description: m.description,
    query: query || (m.query ?? ''),
    condition: `${agg === 'overall' ? 'value' : agg} over ${fmtWindow(m.window)} ${m.comparator} ${m.critical}${m.warning !== undefined ? ` (warn ${m.warning})` : ''}`,
    severity: m.severity,
    recommended: m.recommended,
    schemes,
  };
}

function dashboardInfo(def: PackDef, r: Renderer): PackDashboardInfo[] {
  return def.dashboards.map((d) => {
    let widgets: PackDashboardInfo['widgets'];
    try {
      widgets = renderDashboard(def, d, r, NO_SCOPE).body.widgets.map((w) => ({ type: w.type, title: w.title, x: w.layout.x, y: w.layout.y, w: w.layout.w, h: w.layout.h }));
    } catch {
      widgets = d.widgets.map((w) => ({ type: w.type, title: w.title, x: w.layout[0], y: w.layout[1], w: w.layout[2], h: w.layout[3] }));
    }
    return { key: d.key, title: d.title, description: d.description, widgets };
  });
}

function logInfo(def: PackDef): PackLogInfo[] {
  return def.logs.map((l) => {
    let samples: PackLogInfo['samples'] = [];
    try {
      samples = runSamples(def, l).map((s) => ({
        raw: s.raw,
        status: s.log.status,
        service: s.log.service,
        message: s.log.message,
        attributes: s.log.attributes,
        tags: s.log.tags,
        errors: s.matched ? s.errors : ['The pipeline filter does not match this sample', ...s.errors],
      }));
    } catch {
      samples = [];
    }
    return { source: l.source, title: l.title ?? `${def.name} logs`, filter: renderPipeline(def, l).filter, processors: l.processors.length, samples };
  });
}

function metricInfo(def: PackDef, schemes: NamingScheme[], detection: StoredDetection | null): PackMetricInfo[] {
  const received = new Set((detection?.metrics ?? []).map((m) => m.name));
  const out = def.metrics.map((m) => {
    const names: PackMetricInfo['names'] = {};
    for (const s of schemes) {
      const a = metricIn(def, m, s);
      if (a) names[s] = a.name;
    }
    return {
      name: m.name,
      type: m.type,
      unit: m.unit ?? null,
      description: m.description,
      key: m.key ?? false,
      names,
      receiving: Object.values(names).some((n) => n !== undefined && received.has(n)),
    };
  });
  return out.sort((a, b) => Number(b.key) - Number(a.key));
}

async function packDetail(ctx: Ctx, entry: PackEntry, requested: NamingScheme | undefined): Promise<PackDetail> {
  const now = Date.now();
  const { def } = entry;
  const [[state], [inst]] = await Promise.all([ctx.db.select().from(packState).where(eq(packState.packId, def.id)), presentInstallations(ctx, [def], now)]);
  const stored = storedDetection(state);
  const schemes = packSchemes(def);
  const pick = (s: NamingScheme | null | undefined) => (s && schemes.includes(s) ? s : null);
  const previewScheme = pick(requested) ?? pick(inst?.scheme) ?? pick(stored?.scheme) ?? def.canonical;
  const renderers = new Map(schemes.map((s) => [s, createRenderer(def, s)]));
  const detection: PackDetection | null = stored
    ? { ...stored, detected: fresh(stored, now), checkedAt: (state?.checkedAt ?? new Date(now)).toISOString() }
    : null;
  return {
    ...summarize(entry, state, inst, now),
    overview: def.overview,
    links: def.links,
    guides: guides(ctx, def),
    metrics: metricInfo(def, schemes, stored),
    logs: logInfo(def),
    dashboards: dashboardInfo(def, renderers.get(previewScheme)!),
    monitors: def.monitors.map((m) => monitorInfo(def, m, renderers, previewScheme)),
    previewScheme,
    detection,
    installation: inst ?? null,
    env: { baseUrl: ctx.config.baseUrl },
  };
}

// ---------------------------------------------------------------- health

const latest = (xs: Array<{ lastSeenAt: string }>) => xs.reduce<string | null>((a, x) => (!a || x.lastSeenAt > a ? x.lastSeenAt : a), null);

async function packHealth(ctx: Ctx, def: PackDef): Promise<PackHealth> {
  const now = Date.now();
  const [[state], [inst]] = await Promise.all([ctx.db.select().from(packState).where(eq(packState.packId, def.id)), presentInstallations(ctx, [def], now)]);
  const d = storedDetection(state);
  const signals = packSignals(def).map((signal) => {
    let at: string | null = null;
    if (d) {
      if (signal === 'metrics') at = latest(d.metrics);
      else if (signal === 'logs') at = latest(d.logSources);
      else if (signal === 'traces') at = latest(d.spans);
      else if (signal === 'hosts' && d.signals.includes('hosts')) at = d.lastSeenAt;
    }
    return { signal, lastSeenAt: at };
  });
  let alert: PackHealth['alert'] = null;
  if (state && state.alertId !== null) {
    const [a] = await ctx.db
      .select({ id: alerts.id, status: alerts.status, summary: alerts.summary, createdAt: alerts.createdAt })
      .from(alerts)
      .where(eq(alerts.id, state.alertId));
    if (a) alert = { id: String(a.id), status: a.status, summary: a.summary, createdAt: a.createdAt.toISOString() };
  }
  const monitorIds = (inst?.items ?? []).filter((i) => i.kind === 'monitor' && i.state !== 'missing').map((i) => i.id);
  const mons = monitorIds.length
    ? await ctx.db
        .select({ id: monitors.id, name: monitors.name, status: monitors.status, enabled: monitors.enabled })
        .from(monitors)
        .where(inArray(monitors.id, monitorIds))
    : [];
  const lastSeen = state?.lastSeenAt ?? null;
  return {
    packId: def.id,
    installed: Boolean(inst),
    state: inst ? inst.health : lastSeen ? healthOf(def, lastSeen, now) : null,
    lastDataAt: lastSeen?.toISOString() ?? null,
    checkedAt: state?.checkedAt?.toISOString() ?? null,
    signals,
    noData: inst ? inst.noData : null,
    alert,
    monitors: mons.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

// ---------------------------------------------------------------- routes

export const packRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  const loadPack = async (req: FastifyRequest): Promise<PackEntry> => {
    const { id } = parse(zPackParams, req.params);
    const entry = await findPack(ctx, id);
    if (!entry) throw notFound('Pack');
    return entry;
  };
  const installable = (def: PackDef) => {
    if (def.kind === 'tile') throw badRequest(`${def.name} is built into Opsvorn; there is nothing to install`);
  };

  app.get('/packs', viewer, async () => listResponse(ctx));

  app.post('/packs/refresh', responder, async () => {
    await runDetection(ctx);
    return listResponse(ctx);
  });

  app.post('/packs/validate', responder, async (req) => validatePack(req.body));

  app.post('/packs/import', admin, async (req, reply) => {
    const { replace } = parse(z.object({ replace: z.enum(['true', 'false', '1', '0']).optional() }), req.query);
    const result = validatePack(req.body);
    if (!result.ok || !result.pack) {
      const first = result.errors[0];
      return reply.code(400).send({ error: first ? `Invalid pack: ${first.path ? `${first.path}: ` : ''}${first.message}` : 'Invalid pack', ...result });
    }
    const id = result.pack.id;
    if (isBuiltinPack(id)) throw conflict(`"${id}" is the id of a built-in pack; give your pack another id`);
    const [existing] = await ctx.db.select({ id: customPacks.id }).from(customPacks).where(eq(customPacks.id, id));
    if (existing && replace !== 'true' && replace !== '1') throw conflict(`A custom pack with the id "${id}" already exists; replace it to update it`);
    const definition = req.body as Record<string, unknown>;
    if (existing) await ctx.db.update(customPacks).set({ definition, updatedAt: new Date() }).where(eq(customPacks.id, id));
    else await ctx.db.insert(customPacks).values({ id, definition, createdBy: req.user?.id ?? null });
    invalidateCustomPacks(ctx);
    await audit(ctx, req, existing ? 'pack.replace' : 'pack.import', 'pack', id, { version: result.pack.version });
    const entry = await findPack(ctx, id);
    if (!entry) throw notFound('Pack');
    const now = Date.now();
    const [[state], [inst]] = await Promise.all([ctx.db.select().from(packState).where(eq(packState.packId, id)), presentInstallations(ctx, [entry.def], now)]);
    return reply.code(existing ? 200 : 201).send({ pack: summarize(entry, state, inst, now), warnings: result.warnings });
  });

  app.get('/packs/:id', viewer, async (req) => {
    const entry = await loadPack(req);
    const { scheme } = parse(z.object({ scheme: zScheme.optional() }), req.query);
    return packDetail(ctx, entry, scheme);
  });

  app.get('/packs/:id/health', viewer, async (req) => packHealth(ctx, (await loadPack(req)).def));

  app.get('/packs/:id/export', viewer, async (req, reply) => {
    const { def, custom } = await loadPack(req);
    let body: Record<string, unknown> = def as unknown as Record<string, unknown>;
    if (custom) {
      const [row] = await ctx.db.select({ definition: customPacks.definition }).from(customPacks).where(eq(customPacks.id, def.id));
      if (row) body = row.definition;
    }
    reply.header('content-disposition', `attachment; filename="opsvorn-pack-${def.id}.json"`);
    return body;
  });

  app.post('/packs/:id/install', admin, async (req) => {
    const { def } = await loadPack(req);
    installable(def);
    const body = parse(zInstall, req.body ?? {});
    const res = await installPack(ctx, def, body, req.user ?? null);
    await audit(ctx, req, 'pack.install', 'pack', def.id, {
      version: def.version,
      scheme: res.installation.scheme,
      created: res.created,
      updated: res.updated,
      unchanged: res.unchanged,
      skipped: res.skipped.length,
    });
    return res;
  });

  app.get('/packs/:id/upgrade', viewer, async (req) => {
    const { def } = await loadPack(req);
    installable(def);
    return planUpgrade(ctx, def);
  });

  app.post('/packs/:id/upgrade', admin, async (req) => {
    const { def } = await loadPack(req);
    installable(def);
    const body = parse(zUpgrade, req.body ?? {});
    const [inst] = await ctx.db.select({ version: packInstallations.version }).from(packInstallations).where(eq(packInstallations.packId, def.id));
    if (!inst) throw notFound('Installation');
    const res = await installPack(ctx, def, { overwrite: body.overwrite ?? false }, req.user ?? null);
    await audit(ctx, req, 'pack.upgrade', 'pack', def.id, {
      from: inst.version,
      to: def.version,
      created: res.created,
      updated: res.updated,
      skipped: res.skipped.length,
    });
    return res;
  });

  app.post('/packs/:id/uninstall', admin, async (req, reply) => {
    const { def } = await loadPack(req);
    installable(def);
    const body = parse(zUninstall, req.body ?? {});
    const out = await uninstallPack(ctx, def, body);
    if (!out.ok) {
      const n = out.modified.length;
      return reply.code(409).send({
        error: `${n} resource${n === 1 ? ' was' : 's were'} edited after the pack installed ${n === 1 ? 'it' : 'them'}: keep ${n === 1 ? 'it' : 'them'} or force the uninstall`,
        modified: out.modified,
      });
    }
    await audit(ctx, req, 'pack.uninstall', 'pack', def.id, { deleted: out.result.deleted, kept: out.result.kept.map((k) => k.id) });
    return out.result;
  });

  app.put('/packs/:id/settings', admin, async (req) => {
    const { def } = await loadPack(req);
    installable(def);
    const body = parse(zSettings, req.body ?? {});
    if (body.noData?.serviceId) {
      const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, body.noData.serviceId));
      if (!s) throw badRequest('Service not found');
    }
    await ctx.mutex.run(`packs:${def.id}`, async () => {
      const [[state], [inst]] = await Promise.all([
        ctx.db.select().from(packState).where(eq(packState.packId, def.id)),
        ctx.db.select({ options: packInstallations.options }).from(packInstallations).where(eq(packInstallations.packId, def.id)),
      ]);
      const fallback = (inst?.options as { serviceId?: string | null } | undefined)?.serviceId ?? null;
      const before = resolveNoData(def, state?.noData, fallback);
      // Only the fields sent are stored over the saved ones, so unset fields keep following the installation.
      const raw: Record<string, unknown> = body.noData ? { ...(state?.noData ?? {}), ...body.noData } : (state?.noData ?? {});
      const after = resolveNoData(def, raw, fallback);
      const now = new Date();
      await ctx.db
        .insert(packState)
        .values({ packId: def.id, autoInstall: body.autoInstall ?? false, noData: raw, updatedAt: now })
        .onConflictDoUpdate({
          target: packState.packId,
          set: { ...(body.autoInstall !== undefined ? { autoInstall: body.autoInstall } : {}), noData: raw, updatedAt: now },
        });
      if (state && state.alertId !== null && (!after.enabled || after.serviceId !== before.serviceId)) {
        await resolveNoDataAlert(ctx, def, state, after.enabled ? 'No-data paging moved to another service' : 'No-data paging turned off');
      }
    });
    await audit(ctx, req, 'pack.settings', 'pack', def.id, body);
    return packHealth(ctx, def);
  });

  app.delete('/packs/:id', admin, async (req, reply) => {
    const { id } = parse(zPackParams, req.params);
    if (isBuiltinPack(id)) throw badRequest('Built-in packs cannot be deleted');
    const [row] = await ctx.db.select({ id: customPacks.id }).from(customPacks).where(eq(customPacks.id, id));
    if (!row) throw notFound('Pack');
    const [inst] = await ctx.db.select({ id: packInstallations.id }).from(packInstallations).where(eq(packInstallations.packId, id));
    if (inst) throw conflict('Uninstall the pack before deleting it');
    await ctx.db.delete(customPacks).where(eq(customPacks.id, id));
    await ctx.db.delete(packState).where(eq(packState.packId, id));
    invalidateCustomPacks(ctx);
    await audit(ctx, req, 'pack.delete', 'pack', id);
    return reply.code(204).send();
  });
};

/** Root-level routes: none, everything lives under /api/v1. */
export const packRootRoutes: Routes = () => {};
