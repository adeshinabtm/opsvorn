// SLO API: CRUD (pre-v2 bodies and shapes keep working), history, timeline, corrections, preview,
// OpenSLO/Sloth import and export, release freezes (GET /slos/freeze?service= for deploy tooling)
// and compliance reports.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DateTime } from 'luxon';
import { and, asc, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { alerts, incidents, maintenanceWindows, monitors, services, sloCorrections, sloEvents, sloFreezes, sloPolicyState, sloReportRuns, sloReports, slos } from '../db/schema';
import { computeSlo, computeSlos, PAGE_BURN_RATE } from '../engine/slo';
import { badRequest, notFound } from '../lib/util';
import { incidentKey } from '../shared/incidents';
import type { SloCorrection, SloFreezeState, SloReportData } from '../shared/slo';
import { correctionById, type CorrectionRow } from '../slo/corrections';
import { resolveSloAlerts, retireSlo } from '../slo/evaluate';
import { listSloEvents, writeSloEvent } from '../slo/events';
import { activeFreezes, createFreeze, endFreezes, freezeActive, freezeInfo, freezeServiceNames, releaseFreezes } from '../slo/freeze';
import {
  changedFields,
  checkChannels,
  correctionSchema,
  definitionKey,
  freezeSchema,
  reportSchema,
  resolveCorrection,
  resolveSloInput,
  sloByName,
  sloCreateSchema,
  sloPreviewSchema,
  sloUpdateSchema,
  windowKey,
  type SloValues,
} from '../slo/input';
import { exportOpenSlo, parseSloImport } from '../slo/openslo';
import { resetPoints } from '../slo/points';
import { previewSlo, refreshSlo } from '../slo/refresh';
import { buildReport, currentReportPeriod, lastReportPeriod, nextReportRun, reportCsv, runReport, type ReportRow } from '../slo/reports';
import type { SloRow } from '../slo/sources';
import { sloHistory } from '../slo/status';
import { DAY, floorTo, HOUR, validTimezone, windowBounds } from '../slo/window';
import { audit, parse, pid, zId, type Routes } from './helpers';

/** Saves recompute the status right away; history keeps backfilling on the tick. */
const SAVE_BUDGET_MS = 2000;
const RANGES: Record<string, number> = { '6h': 6 * HOUR, '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY, '90d': 90 * DAY };

const historyQuery = z.object({
  range: z.string().max(10).default('window'),
  bucket: z.enum(['hour', 'day']).optional(),
  group: z.string().max(500).optional(),
});
const eventsQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), before: z.coerce.number().int().positive().optional() });
const importBody = z.object({ text: z.string().min(1).max(1_000_000), dryRun: z.boolean().default(false) });
const runBody = z.object({ period: z.enum(['last', 'current']).default('last') });
const freezeQuery = z.object({ service: z.string().trim().min(1).max(200) });
const freezesQuery = z.object({ state: z.enum(['active', 'all']).default('active') });
const exportQuery = z.object({ ids: z.string().max(20_000).optional() });

function correctionOut(c: CorrectionRow): SloCorrection & { createdBy: string | null } {
  return {
    id: c.id,
    sloId: c.sloId,
    description: c.description,
    category: c.category,
    kind: c.kind === 'recurring' || c.kind === 'maintenance' ? c.kind : 'once',
    startsAt: c.startsAt?.toISOString() ?? null,
    endsAt: c.endsAt?.toISOString() ?? null,
    cron: c.cron,
    durationMinutes: c.durationMinutes,
    timezone: c.timezone,
    maintenanceWindowId: c.maintenanceWindowId,
    createdAt: c.createdAt.toISOString(),
    createdBy: c.createdBy,
  };
}

function correctionText(c: CorrectionRow): string {
  if (c.kind === 'recurring') return `${c.cron} for ${c.durationMinutes} min (${c.timezone})`;
  if (c.kind === 'maintenance') return 'maintenance window occurrences';
  return `${c.startsAt?.toISOString() ?? '?'} to ${c.endsAt?.toISOString() ?? 'now'}`;
}

/** Day buckets start at midnight in the SLO's timezone. */
const dayStart = (t: number, tz: string) => DateTime.fromMillis(t, { zone: tz }).startOf('day').toMillis();

/** Daily history of the window: the `windowDays` days ending today (rolling), the period so far (calendar). */
async function windowDaily(db: Parameters<typeof sloHistory>[0], s: SloRow, now: number) {
  const tz = validTimezone(s.timezone);
  const from = s.windowType === 'calendar' ? windowBounds(s, now).from : now - (s.windowDays - 1) * DAY;
  return sloHistory(db, s, { from: dayStart(from, tz), to: now, bucket: 'day', now });
}

export const sloRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };

  const load = async (id: string) => {
    const [s] = await ctx.db.select().from(slos).where(eq(slos.id, id));
    if (!s) throw notFound('SLO');
    return s;
  };
  const loadReport = async (id: string) => {
    const [r] = await ctx.db.select().from(sloReports).where(eq(sloReports.id, id));
    if (!r) throw notFound('Report');
    return r;
  };
  const serviceNames = async (ids: (string | null)[]) => {
    const list = [...new Set(ids.filter((x): x is string => !!x))];
    if (!list.length) return new Map<string, string>();
    return new Map((await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, list))).map((s) => [s.id, s.name]));
  };
  const who = (req: FastifyRequest) => req.user?.name ?? 'someone';
  /** Recomputes points and status now; a failure leaves it to the tick. */
  const recompute = async (id: string, budgetMs = SAVE_BUDGET_MS) => {
    try {
      await refreshSlo(ctx, id, { budgetMs });
    } catch (err) {
      ctx.log.warn(`SLO ${id} refresh after a change failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const reload = async (id: string) => (await ctx.db.select().from(slos).where(eq(slos.id, id)))[0]!;
  /** Incidents the SLO's budget policies declared, and incidents on its service during the window. */
  const linkedIncidents = async (s: SloRow, now: number) => {
    const declared = await ctx.db
      .select({ id: sql<string>`${sloEvents.meta}->>'incidentId'` })
      .from(sloEvents)
      .where(and(eq(sloEvents.sloId, s.id), sql`${sloEvents.meta}->>'incidentId' is not null`));
    const ids = [...new Set(declared.map((d) => d.id).filter((x) => /^[0-9a-f-]{36}$/i.test(x)))];
    const onService = s.serviceId
      ? and(gte(incidents.createdAt, new Date(windowBounds(s, now).from)), sql`${incidents.serviceIds} @> ${JSON.stringify([s.serviceId])}::jsonb`)
      : undefined;
    const where = ids.length && onService ? or(inArray(incidents.id, ids), onService) : ids.length ? inArray(incidents.id, ids) : onService;
    if (!where) return [];
    const list = await ctx.db
      .select({ id: incidents.id, number: incidents.number, title: incidents.title, severity: incidents.severity, state: incidents.state, createdAt: incidents.createdAt, resolvedAt: incidents.resolvedAt })
      .from(incidents)
      .where(where)
      .orderBy(desc(incidents.createdAt))
      .limit(20);
    const own = new Set(ids);
    return list.map((i) => ({
      id: i.id,
      ref: incidentKey(i.number),
      title: i.title,
      severity: i.severity,
      state: i.state ?? (i.resolvedAt ? 'resolved' : 'active'),
      createdAt: i.createdAt.getTime(),
      resolvedAt: i.resolvedAt?.getTime() ?? null,
      declaredBySlo: own.has(i.id),
    }));
  };

  const create = async (values: SloValues): Promise<SloRow> => {
    const [s] = await ctx.db.insert(slos).values(values).returning();
    await writeSloEvent(ctx, s!.id, 'definition', 'SLO created', { target: s!.target });
    if (s!.enabled) await recompute(s!.id);
    return reload(s!.id);
  };

  const update = async (req: FastifyRequest, existing: SloRow, values: SloValues): Promise<SloRow> => {
    const changed = changedFields(existing, values);
    if (!changed.length) return existing;
    const defChanged = definitionKey(values) !== definitionKey(existing);
    const windowChanged = windowKey(values) !== windowKey(existing);
    await ctx.db
      .update(slos)
      .set({ ...values, updatedAt: new Date(), ...(windowChanged && !defChanged ? { backfilledAt: null } : {}) })
      .where(eq(slos.id, existing.id));
    if (defChanged) await ctx.mutex.run(`slo:${existing.id}`, () => resetPoints(ctx, existing.id));
    if (existing.enabled && !values.enabled) await retireSlo(ctx, existing.id, 'SLO disabled');
    else if (existing.burnAlert && !values.burnAlert) await resolveSloAlerts(ctx, existing.id, 'Burn-rate paging turned off');
    await writeSloEvent(ctx, existing.id, 'definition', `Updated by ${who(req)}: ${changed.join(', ')}${defChanged ? ' (history is being recomputed)' : ''}`, {
      changed,
    });
    if (values.enabled) await recompute(existing.id);
    return reload(existing.id);
  };

  // ---------------------------------------------------------------- SLOs

  app.get('/slos', viewer, async () => {
    const list = await ctx.db.select().from(slos).orderBy(asc(slos.name));
    const now = new Date();
    const [status, names, frozen] = await Promise.all([computeSlos(ctx.db, list, now), serviceNames(list.map((s) => s.serviceId)), activeFreezes(ctx)]);
    const frozenBy = new Set(frozen.map((f) => f.sloId));
    return list.map((s) => ({
      ...s,
      status: status.get(s.id)!,
      pageBurnRate: PAGE_BURN_RATE,
      serviceName: s.serviceId ? (names.get(s.serviceId) ?? null) : null,
      frozen: frozenBy.has(s.id),
    }));
  });

  app.post('/slos', responder, async (req) => {
    const body = parse(sloCreateSchema, req.body);
    const s = await create(await resolveSloInput(ctx, body));
    await audit(ctx, req, 'create', 'slo', s.id, { name: s.name });
    return s;
  });

  app.post('/slos/preview', responder, async (req) => {
    const body = parse(sloPreviewSchema, req.body);
    const values = await resolveSloInput(ctx, { ...body, name: body.name?.trim() || 'Preview' });
    return previewSlo(ctx, values);
  });

  app.post('/slos/import', responder, async (req) => {
    const { text, dryRun } = parse(importBody, req.body);
    const parsed = parseSloImport(text);
    const allServices = await ctx.db.select({ id: services.id, name: services.name }).from(services);
    const byName = new Map(allServices.map((s) => [s.name.trim().toLowerCase(), s.id]));
    const results: { name: string; action: 'create' | 'update' | 'skip'; id: string | null; error: string | null; warnings: string[] }[] = [];
    for (const d of parsed.drafts) {
      const warnings: string[] = [];
      let serviceId: string | null = null;
      if (d.serviceName) {
        serviceId = byName.get(d.serviceName.trim().toLowerCase()) ?? null;
        if (!serviceId) warnings.push(`No on-call service named "${d.serviceName}": the SLO is saved without one (no paging)`);
      }
      const { serviceName: _ignored, ...draft } = d;
      try {
        const existing = await sloByName(ctx, d.name);
        // imported drafts get the same checks as API bodies
        const values = await resolveSloInput(ctx, parse(sloCreateSchema, { ...draft, serviceId }), existing);
        if (dryRun) {
          results.push({ name: d.name, action: existing ? 'update' : 'create', id: existing?.id ?? null, error: null, warnings });
          continue;
        }
        const s = existing ? await update(req, existing, values) : await create(values);
        results.push({ name: d.name, action: existing ? 'update' : 'create', id: s.id, error: null, warnings });
      } catch (err) {
        results.push({ name: d.name, action: 'skip', id: null, error: err instanceof Error ? err.message : String(err), warnings });
      }
    }
    if (!dryRun && results.some((r) => r.id && r.action !== 'skip'))
      await audit(ctx, req, 'import', 'slo', null, {
        format: parsed.format,
        created: results.filter((r) => r.action === 'create').length,
        updated: results.filter((r) => r.action === 'update').length,
      });
    return { format: parsed.format, dryRun, warnings: parsed.warnings, errors: parsed.errors, slos: results };
  });

  const sendYaml = (reply: FastifyReply, yaml: string, file: string) => {
    reply.type('application/yaml; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="${file}"`);
    return yaml;
  };

  app.get('/slos/export', viewer, async (req, reply) => {
    const q = parse(exportQuery, req.query);
    const ids = (q.ids ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    for (const id of ids) parse(zId, id);
    const list = await ctx.db
      .select()
      .from(slos)
      .where(ids.length ? inArray(slos.id, ids) : undefined)
      .orderBy(asc(slos.name));
    const names = await serviceNames(list.map((s) => s.serviceId));
    return sendYaml(
      reply,
      exportOpenSlo(list.map((slo) => ({ slo, serviceName: slo.serviceId ? (names.get(slo.serviceId) ?? null) : null }))),
      'opsvorn-slos.yaml',
    );
  });

  // ---------------------------------------------------------------- release freezes

  app.get('/slos/freeze', viewer, async (req): Promise<SloFreezeState> => {
    const { service } = parse(freezeQuery, req.query);
    const list = await releaseFreezes(ctx, service);
    return { service, frozen: list.length > 0, freezes: await freezeInfo(ctx, list) };
  });

  app.get('/slos/freezes', viewer, async (req) => {
    const { state } = parse(freezesQuery, req.query);
    const list =
      state === 'active' ? await activeFreezes(ctx) : await ctx.db.select().from(sloFreezes).orderBy(desc(sloFreezes.startedAt)).limit(200);
    const now = Date.now();
    return (await freezeInfo(ctx, list)).map((f, i) => ({ ...f, active: freezeActive(list[i]!, now) }));
  });

  app.post('/slos/freezes', responder, async (req) => {
    const body = parse(freezeSchema, req.body);
    if (body.serviceId) {
      const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, body.serviceId));
      if (!s) throw badRequest('Service not found');
    }
    if (body.sloId) await load(body.sloId);
    const names = [...(await freezeServiceNames(ctx, body.serviceId ?? null)), ...body.services];
    if (!names.length && !body.serviceId) throw badRequest('Pick a service or name the services to freeze');
    const f = await createFreeze(ctx, {
      sloId: body.sloId ?? null,
      serviceId: body.serviceId ?? null,
      services: names,
      reason: body.reason,
      source: 'manual',
      endsAt: body.durationMinutes ? new Date(Date.now() + body.durationMinutes * 60_000) : null,
      createdBy: req.user?.id ?? null,
    });
    if (f.sloId) await writeSloEvent(ctx, f.sloId, 'freeze', `Release freeze started by ${who(req)}: ${f.reason}`, { freezeId: f.id });
    await audit(ctx, req, 'create', 'slo_freeze', f.id, { services: f.services });
    return (await freezeInfo(ctx, [f]))[0];
  });

  app.post('/slos/freezes/:id/lift', responder, async (req) => {
    const id = pid(req);
    const [f] = await ctx.db.select().from(sloFreezes).where(eq(sloFreezes.id, id));
    if (!f) throw notFound('Freeze');
    const ended = await endFreezes(ctx, { id }, who(req));
    if (f.sloId && ended.length) await writeSloEvent(ctx, f.sloId, 'freeze', `Release freeze lifted by ${who(req)}`, { freezeId: f.id });
    await audit(ctx, req, 'lift', 'slo_freeze', id, { services: f.services });
    const [row] = await ctx.db.select().from(sloFreezes).where(eq(sloFreezes.id, id));
    return (await freezeInfo(ctx, [row!]))[0];
  });

  // ---------------------------------------------------------------- reports

  const lastRuns = async (ids: string[]) => {
    if (!ids.length) return new Map<string, { id: string; periodFrom: Date; periodTo: Date; createdAt: Date; summary: SloReportData['summary']; label: string }>();
    const list = await ctx.db
      .selectDistinctOn([sloReportRuns.reportId], {
        id: sloReportRuns.id,
        reportId: sloReportRuns.reportId,
        periodFrom: sloReportRuns.periodFrom,
        periodTo: sloReportRuns.periodTo,
        createdAt: sloReportRuns.createdAt,
        summary: sql<SloReportData['summary']>`${sloReportRuns.data}->'summary'`,
        label: sql<string>`${sloReportRuns.data}->'period'->>'label'`,
      })
      .from(sloReportRuns)
      .where(inArray(sloReportRuns.reportId, ids))
      .orderBy(sloReportRuns.reportId, desc(sloReportRuns.createdAt));
    return new Map(list.map((r) => [r.reportId, r]));
  };

  app.get('/slos/reports', viewer, async () => {
    const list = await ctx.db.select().from(sloReports).orderBy(asc(sloReports.name));
    const runs = await lastRuns(list.map((r) => r.id));
    return list.map((r) => ({ ...r, lastRun: runs.get(r.id) ?? null }));
  });

  app.post('/slos/reports', responder, async (req) => {
    const body = parse(reportSchema, req.body);
    await checkChannels(ctx, body.channelIds);
    const [r] = await ctx.db
      .insert(sloReports)
      .values({ ...body, channelIds: [...new Set(body.channelIds)], createdBy: req.user?.id ?? null, nextRunAt: new Date(nextReportRun(body, Date.now())) })
      .returning();
    await audit(ctx, req, 'create', 'slo_report', r!.id, { name: r!.name });
    return r;
  });

  app.post('/slos/reports/preview', viewer, async (req) => {
    const body = parse(reportSchema.extend({ name: z.string().max(200).default('Preview'), period: z.enum(['last', 'current']).default('last') }), req.body);
    const now = Date.now();
    const period = body.period === 'current' ? currentReportPeriod(body, now) : lastReportPeriod(body, now);
    return buildReport(ctx, body.scope, period, now);
  });

  app.get('/slos/reports/:id', viewer, async (req) => {
    const r = await loadReport(pid(req));
    const runs = await ctx.db
      .select({
        id: sloReportRuns.id,
        periodFrom: sloReportRuns.periodFrom,
        periodTo: sloReportRuns.periodTo,
        createdAt: sloReportRuns.createdAt,
        summary: sql<SloReportData['summary']>`${sloReportRuns.data}->'summary'`,
        label: sql<string>`${sloReportRuns.data}->'period'->>'label'`,
      })
      .from(sloReportRuns)
      .where(eq(sloReportRuns.reportId, r.id))
      .orderBy(desc(sloReportRuns.createdAt))
      .limit(60);
    return { ...r, runs };
  });

  app.put('/slos/reports/:id', responder, async (req) => {
    const existing = await loadReport(pid(req));
    const body = parse(reportSchema, req.body);
    await checkChannels(ctx, body.channelIds);
    const [r] = await ctx.db
      .update(sloReports)
      .set({ ...body, channelIds: [...new Set(body.channelIds)], nextRunAt: new Date(nextReportRun(body, Date.now())) })
      .where(eq(sloReports.id, existing.id))
      .returning();
    await audit(ctx, req, 'update', 'slo_report', r!.id, { name: r!.name });
    return r;
  });

  app.delete('/slos/reports/:id', responder, async (req) => {
    const r = await loadReport(pid(req));
    await ctx.db.delete(sloReports).where(eq(sloReports.id, r.id));
    await audit(ctx, req, 'delete', 'slo_report', r.id, { name: r.name });
    return { ok: true };
  });

  app.post('/slos/reports/:id/run', responder, async (req) => {
    const r = await loadReport(pid(req));
    const { period } = parse(runBody, req.body ?? {});
    const now = Date.now();
    const run = await runReport(ctx, r, now, period === 'current' ? currentReportPeriod(r, now) : lastReportPeriod(r, now));
    await audit(ctx, req, 'run', 'slo_report', r.id, { period: run.data.period.label });
    return run;
  });

  app.get('/slos/reports/:id/runs/:runId', viewer, async (req, reply) => {
    const r: ReportRow = await loadReport(pid(req));
    const runId = parse(zId, (req.params as Record<string, string>).runId);
    const [run] = await ctx.db
      .select()
      .from(sloReportRuns)
      .where(and(eq(sloReportRuns.id, runId), eq(sloReportRuns.reportId, r.id)));
    if (!run) throw notFound('Report run');
    if ((req.query as Record<string, string> | undefined)?.format === 'csv') {
      const slug = r.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'slo-report';
      reply.type('text/csv; charset=utf-8');
      reply.header('content-disposition', `attachment; filename="${slug}-${new Date(run.periodFrom).toISOString().slice(0, 10)}.csv"`);
      return reportCsv(run.data);
    }
    return { ...run, reportName: r.name, reportTimezone: r.timezone };
  });

  // ---------------------------------------------------------------- one SLO

  app.get('/slos/:id', viewer, async (req) => {
    const s = await load(pid(req));
    const now = Date.now();
    const status = await computeSlo(ctx.db, s, new Date(now));
    const days = await windowDaily(ctx, s, now);
    // pre-v2 shape: { day, total, up, sli, budgetRemaining } per day of the window
    const series = days.map((b) => ({
      day: b.day!,
      t: b.t,
      total: b.total,
      up: b.good,
      good: b.good,
      sli: b.sli,
      windowSli: b.windowSli,
      budgetRemaining: b.budgetRemaining,
    }));
    const [mons, names, freezes, policyStates, corrections, recentAlerts, linked] = await Promise.all([
      s.monitorIds.length
        ? ctx.db.select({ id: monitors.id, name: monitors.name, status: monitors.status }).from(monitors).where(inArray(monitors.id, s.monitorIds))
        : Promise.resolve([]),
      serviceNames([s.serviceId]),
      ctx.db
        .select()
        .from(sloFreezes)
        .where(and(eq(sloFreezes.sloId, s.id), isNull(sloFreezes.endedAt))),
      ctx.db.select().from(sloPolicyState).where(eq(sloPolicyState.sloId, s.id)),
      ctx.db.select().from(sloCorrections).where(eq(sloCorrections.sloId, s.id)).orderBy(desc(sloCorrections.createdAt)),
      ctx.db
        .select({
          id: alerts.id,
          summary: alerts.summary,
          status: alerts.status,
          severity: alerts.severity,
          createdAt: alerts.createdAt,
          resolvedAt: alerts.resolvedAt,
          policyId: sql<string | null>`${alerts.meta}->>'policyId'`,
        })
        .from(alerts)
        .where(or(eq(alerts.dedupKey, `slo:${s.id}`), sql`${alerts.dedupKey} like ${`slo:${s.id}:%`}`))
        .orderBy(desc(alerts.createdAt))
        .limit(20),
      linkedIncidents(s, now),
    ]);
    return {
      ...s,
      status,
      pageBurnRate: PAGE_BURN_RATE,
      series,
      monitors: mons,
      serviceName: s.serviceId ? (names.get(s.serviceId) ?? null) : null,
      freezes: await freezeInfo(
        ctx,
        freezes.filter((f) => freezeActive(f, now)),
      ),
      policyStates: policyStates.map((p) => ({
        policyId: p.policyId,
        grp: p.grp,
        state: p.state,
        since: p.since.getTime(),
        alertId: p.alertId,
        incidentId: p.incidentId,
      })),
      corrections: corrections.map(correctionOut),
      alerts: recentAlerts.map((a) => ({ ...a, createdAt: a.createdAt.getTime(), resolvedAt: a.resolvedAt?.getTime() ?? null })),
      incidents: linked,
    };
  });

  // compact status and budget history for dashboard widgets
  app.get('/slos/:id/widget', viewer, async (req) => {
    const s = await load(pid(req));
    const now = Date.now();
    const [status, days, names] = await Promise.all([computeSlo(ctx.db, s, new Date(now)), windowDaily(ctx, s, now), serviceNames([s.serviceId])]);
    return {
      id: s.id,
      name: s.name,
      sliType: s.sliType,
      target: s.target,
      warningTarget: s.warningTarget,
      windowLabel: status.windowLabel,
      serviceName: s.serviceId ? (names.get(s.serviceId) ?? null) : null,
      pageBurnRate: PAGE_BURN_RATE,
      status: {
        state: status.state,
        sli: status.sli,
        budgetRemaining: status.budgetRemaining,
        burnRate1h: status.burnRate1h,
        burnRate6h: status.burnRate6h,
        burn: status.burn,
        exhaustionAt: status.exhaustionAt,
        computedAt: status.computedAt,
      },
      series: days.map((b) => ({ t: b.t, day: b.day ?? null, sli: b.sli, windowSli: b.windowSli, budgetRemaining: b.budgetRemaining })),
    };
  });

  app.put('/slos/:id', responder, async (req) => {
    const existing = await load(pid(req));
    const body = parse(sloUpdateSchema, req.body);
    const s = await update(req, existing, await resolveSloInput(ctx, body, existing));
    await audit(ctx, req, 'update', 'slo', existing.id, { name: s.name });
    return s;
  });

  app.delete('/slos/:id', responder, async (req) => {
    const s = await load(pid(req));
    await retireSlo(ctx, s.id, 'SLO deleted');
    await ctx.db.delete(slos).where(eq(slos.id, s.id));
    await audit(ctx, req, 'delete', 'slo', s.id, { name: s.name });
    return { ok: true };
  });

  app.get('/slos/:id/history', viewer, async (req) => {
    const s = await load(pid(req));
    const q = parse(historyQuery, req.query);
    const now = Date.now();
    const tz = validTimezone(s.timezone);
    let from: number;
    if (q.range === 'window') from = windowBounds(s, now).from;
    else {
      const ms = RANGES[q.range];
      if (!ms) throw badRequest(`range must be window or one of ${Object.keys(RANGES).join(', ')}`);
      from = now - ms;
    }
    const bucket = q.bucket ?? (now - from > 8 * DAY ? 'day' : 'hour');
    from = bucket === 'day' ? dayStart(from, tz) : floorTo(from, HOUR);
    const points = await sloHistory(ctx, s, { from, to: now, bucket, grp: q.group ?? '', now });
    return { from, to: now, bucket, group: q.group ?? '', points };
  });

  app.get('/slos/:id/events', viewer, async (req) => {
    const s = await load(pid(req));
    const q = parse(eventsQuery, req.query);
    return listSloEvents(ctx, s.id, { limit: q.limit, before: q.before });
  });

  app.post('/slos/:id/refresh', responder, async (req) => {
    const s = await load(pid(req));
    const rebuild = (req.body as { rebuild?: unknown } | undefined)?.rebuild === true;
    if (rebuild) {
      await ctx.mutex.run(`slo:${s.id}`, () => resetPoints(ctx, s.id));
      await writeSloEvent(ctx, s.id, 'definition', `History recompute requested by ${who(req)}`);
    }
    await recompute(s.id, rebuild ? 5000 : SAVE_BUDGET_MS);
    const fresh = await reload(s.id);
    return { ...fresh, status: await computeSlo(ctx.db, fresh) };
  });

  app.get('/slos/:id/export', viewer, async (req, reply) => {
    const s = await load(pid(req));
    const names = await serviceNames([s.serviceId]);
    const slug = s.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'slo';
    return sendYaml(reply, exportOpenSlo([{ slo: s, serviceName: s.serviceId ? (names.get(s.serviceId) ?? null) : null }]), `${slug}.yaml`);
  });

  // ---------------------------------------------------------------- corrections

  const loadCorrection = async (req: FastifyRequest, sloId: string) => {
    const cid = parse(zId, (req.params as Record<string, string>).cid);
    const c = await correctionById(ctx, cid);
    if (!c || c.sloId !== sloId) throw notFound('Correction');
    return c;
  };

  app.get('/slos/:id/corrections', viewer, async (req) => {
    const s = await load(pid(req));
    const list = await ctx.db.select().from(sloCorrections).where(eq(sloCorrections.sloId, s.id)).orderBy(desc(sloCorrections.createdAt));
    const windowIds = [...new Set(list.map((c) => c.maintenanceWindowId).filter((x): x is string => !!x))];
    const titles = new Map(
      windowIds.length
        ? (await ctx.db.select({ id: maintenanceWindows.id, title: maintenanceWindows.title }).from(maintenanceWindows).where(inArray(maintenanceWindows.id, windowIds))).map(
            (w) => [w.id, w.title] as const,
          )
        : [],
    );
    return list.map((c) => ({ ...correctionOut(c), maintenanceWindowTitle: c.maintenanceWindowId ? (titles.get(c.maintenanceWindowId) ?? null) : null }));
  });

  app.post('/slos/:id/corrections', responder, async (req) => {
    const s = await load(pid(req));
    const values = await resolveCorrection(ctx, parse(correctionSchema, req.body));
    const [c] = await ctx.db
      .insert(sloCorrections)
      .values({ ...values, sloId: s.id, createdBy: req.user?.id ?? null })
      .returning();
    await writeSloEvent(ctx, s.id, 'correction', `Correction added by ${who(req)}: ${c!.description || correctionText(c!)}`, { correctionId: c!.id });
    await audit(ctx, req, 'create', 'slo_correction', c!.id, { sloId: s.id });
    await recompute(s.id, 0);
    return correctionOut(c!);
  });

  app.put('/slos/:id/corrections/:cid', responder, async (req) => {
    const s = await load(pid(req));
    const existing = await loadCorrection(req, s.id);
    const values = await resolveCorrection(ctx, parse(correctionSchema, req.body));
    const [c] = await ctx.db.update(sloCorrections).set(values).where(eq(sloCorrections.id, existing.id)).returning();
    await writeSloEvent(ctx, s.id, 'correction', `Correction updated by ${who(req)}: ${c!.description || correctionText(c!)}`, { correctionId: c!.id });
    await audit(ctx, req, 'update', 'slo_correction', c!.id, { sloId: s.id });
    await recompute(s.id, 0);
    return correctionOut(c!);
  });

  app.delete('/slos/:id/corrections/:cid', responder, async (req) => {
    const s = await load(pid(req));
    const c = await loadCorrection(req, s.id);
    await ctx.db.delete(sloCorrections).where(eq(sloCorrections.id, c.id));
    await writeSloEvent(ctx, s.id, 'correction', `Correction removed by ${who(req)}: ${c.description || correctionText(c)}`, { correctionId: c.id });
    await audit(ctx, req, 'delete', 'slo_correction', c.id, { sloId: s.id });
    await recompute(s.id, 0);
    return { ok: true };
  });
};
