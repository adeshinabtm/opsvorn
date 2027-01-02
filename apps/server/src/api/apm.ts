import { eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { users } from '../db/schema';
import { badRequest, notFound } from '../lib/util';
import { AGGREGATE_FNS, ERROR_ISSUE_STATUSES } from '../shared/apm';
import { issueDetail, listIssues, updateIssue } from '../telemetry/traces/issues';
import { apmStats, aggregateSpans, resourceDetail, serviceDetail } from '../telemetry/traces/query';
import { fetchTrace, MAX_SEARCH_LIMIT, searchSpans, serviceHosts, spanFacets } from '../telemetry/traces/spans';
import { DAY, listEnvs, serviceCatalog, serviceMap } from '../telemetry/traces/stats';
import { chartTimeout } from '../telemetry/search/timeout';
import { audit, parse, pid, zId, type Routes } from './helpers';

const HOUR = 3_600_000;
/**
 * Stats-backed endpoints (and span aggregates, which use the trace metrics for long ranges) may span
 * long ranges; span scans are kept shorter.
 */
const MAX_STATS_RANGE = 400 * DAY;
const MAX_SPANS_RANGE = 31 * DAY;

const zMs = z.coerce.number().finite().nonnegative();
const zName = z.string().trim().min(1).max(500);
const zEnv = z.string().trim().max(200).optional();
const zApdexT = z.coerce.number().min(1).max(600_000).optional();
const zStep = z.coerce.number().int().min(1000).max(30 * DAY).optional();

const rangeQuery = z.object({ from: zMs.optional(), to: zMs.optional(), env: zEnv });

/** Resolves from/to (epoch ms): `to` defaults to now and `from` to `to - def`; too long ranges keep their end. */
function timeRange(q: { from?: number; to?: number }, def: number, max: number): { from: number; to: number } {
  const to = q.to || Date.now();
  let from = q.from || to - def;
  if (from >= to) throw badRequest('"from" must be before "to"');
  if (to - from > max) from = to - max;
  return { from, to };
}

const envOf = (env: string | undefined) => (env ? env : null);

/** Trace ids are 32 lowercase hex characters; 16-character (64-bit) ids are left-padded. */
function traceIdParam(req: FastifyRequest): string {
  const raw = String((req.params as { traceId?: string }).traceId ?? '').toLowerCase();
  if (/^[0-9a-f]{16}$/.test(raw)) return raw.padStart(32, '0');
  if (!/^[0-9a-f]{32}$/.test(raw)) throw badRequest('Invalid trace id (expected 32 hex characters)');
  return raw;
}

const serviceParam = (req: FastifyRequest) => parse(z.object({ service: zName }), req.params).service;

const spanQueryBody = z.object({
  query: z.string().max(4000).optional(),
  from: zMs.optional(),
  to: zMs.optional(),
  entryOnly: z.boolean().optional(),
});

const searchBody = spanQueryBody.extend({
  limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
  cursor: z.string().max(1000).nullish(),
  sort: z.enum(['time', 'duration']).optional(),
});

const zField = z.string().trim().min(1).max(200);
const aggregateBody = spanQueryBody.extend({
  step: z.number().int().min(1000).max(30 * DAY).optional(),
  groupBy: z.array(zField).max(4).optional(),
  measure: z.object({ agg: z.enum(AGGREGATE_FNS as [string, ...string[]]), field: zField.optional() }).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  source: z.enum(['auto', 'spans', 'metrics']).optional(),
});

const issueStatus = z.enum(ERROR_ISSUE_STATUSES as [string, ...string[]]);

/** APM query and error-tracking API under /api/v1/apm. */
export const apmRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };

  app.get('/apm/envs', viewer, async () => ({ envs: await listEnvs(ctx) }));

  app.get('/apm/services', viewer, async (req) => {
    const q = parse(rangeQuery.extend({ apdexT: zApdexT, inferred: z.enum(['true', 'false']).optional() }), req.query);
    return serviceCatalog(ctx, { ...timeRange(q, HOUR, MAX_STATS_RANGE), env: envOf(q.env), apdexT: q.apdexT, inferred: q.inferred !== 'false' });
  });

  app.get('/apm/services/:service', viewer, async (req) => {
    const service = serviceParam(req);
    const q = parse(rangeQuery.extend({ version: z.string().max(200).optional(), apdexT: zApdexT, step: zStep }), req.query);
    const detail = await serviceDetail(ctx, { service, ...timeRange(q, HOUR, MAX_STATS_RANGE), env: envOf(q.env), version: q.version || null, apdexT: q.apdexT, step: q.step });
    if (!detail) throw notFound('Service');
    return detail;
  });

  app.get('/apm/services/:service/hosts', viewer, async (req) => {
    const service = serviceParam(req);
    const q = parse(rangeQuery, req.query);
    return { hosts: await serviceHosts(ctx, { service, ...timeRange(q, HOUR, MAX_SPANS_RANGE), env: envOf(q.env) }) };
  });

  app.get('/apm/services/:service/resources', viewer, async (req) => {
    const service = serviceParam(req);
    const q = parse(rangeQuery.extend({ resource: z.string().min(1).max(2000), apdexT: zApdexT, step: zStep }), req.query);
    return resourceDetail(ctx, { service, resource: q.resource, ...timeRange(q, HOUR, MAX_SPANS_RANGE), env: envOf(q.env), apdexT: q.apdexT, step: q.step });
  });

  /** Service-level RED series (the data behind APM monitors). */
  app.get('/apm/stats', viewer, async (req) => {
    const q = parse(
      rangeQuery.extend({ service: zName, resource: z.string().max(2000).optional(), version: z.string().max(200).optional(), apdexT: zApdexT, step: zStep }),
      req.query,
    );
    return apmStats(ctx, { service: q.service, ...timeRange(q, HOUR, MAX_STATS_RANGE), env: envOf(q.env), resource: q.resource || null, version: q.version || null, step: q.step, apdexT: q.apdexT });
  });

  app.post('/apm/spans/search', viewer, async (req) => {
    const b = parse(searchBody, req.body);
    return searchSpans(ctx, { ...b, ...timeRange(b, HOUR, MAX_SPANS_RANGE) });
  });

  app.post('/apm/spans/facets', viewer, async (req) => {
    const b = parse(spanQueryBody.extend({ size: z.number().int().min(1).max(50).optional() }), req.body);
    return spanFacets(ctx, { ...b, ...timeRange(b, HOUR, MAX_SPANS_RANGE) });
  });

  app.post('/apm/spans/aggregate', viewer, async (req) => {
    const b = parse(aggregateBody, req.body);
    return chartTimeout(ctx, (c) => aggregateSpans(c, { ...b, query: b.query ?? '', ...timeRange(b, HOUR, MAX_STATS_RANGE), measure: b.measure as Parameters<typeof aggregateSpans>[1]['measure'] }));
  });

  app.get('/apm/traces/:traceId', viewer, async (req) => {
    const trace = await fetchTrace(ctx, traceIdParam(req));
    if (!trace) throw notFound('Trace');
    return trace;
  });

  app.get('/apm/service-map', viewer, async (req) => {
    const q = parse(rangeQuery, req.query);
    return serviceMap(ctx, { ...timeRange(q, HOUR, MAX_STATS_RANGE), env: envOf(q.env) });
  });

  app.get('/apm/errors', viewer, async (req) => {
    const q = parse(
      rangeQuery.extend({
        status: z.union([issueStatus, z.literal('all')]).optional(),
        service: z.string().max(500).optional(),
        q: z.string().max(500).optional(),
        sort: z.enum(['count', 'last_seen', 'first_seen']).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
      }),
      req.query,
    );
    return listIssues(ctx, {
      ...timeRange(q, DAY, MAX_STATS_RANGE),
      status: (q.status ?? 'open') as 'open',
      service: q.service || null,
      env: envOf(q.env),
      q: q.q || null,
      sort: q.sort,
      limit: q.limit,
    });
  });

  app.get('/apm/errors/:id', viewer, async (req) => {
    const id = pid(req);
    const q = parse(rangeQuery, req.query);
    const issue = await issueDetail(ctx, id, timeRange(q, DAY, MAX_STATS_RANGE));
    if (!issue) throw notFound('Error issue');
    return issue;
  });

  app.patch('/apm/errors/:id', responder, async (req) => {
    const id = pid(req);
    const b = parse(z.object({ status: issueStatus.optional(), assigneeId: zId.nullable().optional() }).refine((v) => v.status !== undefined || v.assigneeId !== undefined, 'Nothing to update'), req.body);
    if (b.assigneeId) {
      const [u] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, b.assigneeId));
      if (!u) throw badRequest('Assignee not found');
    }
    const res = await updateIssue(ctx, id, { status: b.status as 'open' | undefined, assigneeId: b.assigneeId });
    if (!res) throw notFound('Error issue');
    const changes: Record<string, unknown> = {};
    if (b.status !== undefined && b.status !== res.before.status) changes.status = { from: res.before.status, to: b.status };
    if (b.assigneeId !== undefined && b.assigneeId !== res.before.assigneeId) changes.assigneeId = { from: res.before.assigneeId, to: b.assigneeId };
    if (Object.keys(changes).length) await audit(ctx, req, 'error_issue.update', 'error_issue', id, { fingerprint: res.issue.fingerprint, ...changes });
    return res.issue;
  });
};
