// Real User Monitoring. `rumRoutes` (under /api/v1/rum): applications with their client tokens, and
// the read side (performance, views, breakdowns, facets, error issues, sessions, resources, trace
// links). `rumIntakeRoutes` (at the root, public): the browser SDK (/rum/v1/sdk.js) and the event intake
// (/rum/v1/events), authenticated by an app's client token and guarded by per-app CORS.
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { errorMessage, HttpError, notFound, unauthorized } from '../lib/util';
import {
  RUM_BREAKDOWNS,
  RUM_ERROR_SOURCES,
  RUM_ISSUE_STATUSES,
  RUM_LIMITS,
  RUM_RESOURCE_KINDS,
  type RumAppsResponse,
  type RumFilters,
  type RumSessionList,
  type RumTraceEvent,
} from '../shared/rum';
import { decodeBody, type IntakeLimits, parseJsonBody, registerRawBodies } from '../telemetry/intake/body';
import {
  createRumApp,
  deleteRumApp,
  getRumApp,
  listRumApps,
  rotateRumAppToken,
  type RumAppRow,
  rumAppByToken,
  toRumApp,
  updateRumApp,
  zRumAppInput,
  zRumAppPatch,
} from '../telemetry/rum/apps';
import { applyRumCors, countryOf, rumPreflight } from '../telemetry/rum/cors';
import { ingestRumBatch } from '../telemetry/rum/ingest';
import {
  RUM_RESOURCE_SORTS,
  RUM_SESSION_SORTS,
  RUM_VIEW_SORTS,
  type RumQuery,
  rumBreakdown,
  rumFacets,
  rumIssueDetail,
  rumIssues,
  rumPerformance,
  rumResources,
  rumSessionDetail,
  rumSessions,
  rumTraceEvents,
  rumViews,
  setRumIssueStatus,
} from '../telemetry/rum/query';
import { TokenBucketLimiter } from '../telemetry/rum/ratelimit';
import { rumSdk } from '../telemetry/rum/sdk';
import { rumBatchSchema } from '../telemetry/rum/wire';
import { audit, parse, pid, type Routes, zId } from './helpers';

const DAY = 86_400_000;
/** Longest range a read endpoint accepts. */
const MAX_RANGE = 90 * DAY;

// ---------------------------------------------------------------- query parameters

/** Optional query parameter: an empty value counts as absent. */
const opt = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === '' || v === null ? undefined : v), schema.optional());
const zText = (max: number) => opt(z.string().trim().max(max));
const zBool = opt(z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1'));
const zMs = opt(z.coerce.number().int().min(0).max(8.64e15));
const zLimit = (max: number) => opt(z.coerce.number().int().min(1).max(max));

const zFilters = z.object({
  from: zMs,
  to: zMs,
  app: opt(zId),
  env: zText(100),
  version: zText(100),
  view: zText(300),
  browser: zText(100),
  os: zText(100),
  device: zText(50),
  country: zText(10),
  synthetics: opt(z.enum(['exclude', 'include', 'only'])),
});
type FiltersInput = z.infer<typeof zFilters>;

/** Time range (default: the last 24 hours) and filters of a read request. */
function rumQuery(input: FiltersInput, now = Date.now()): RumQuery {
  const to = input.to ?? now;
  const from = input.from ?? to - DAY;
  if (from >= to) throw new HttpError(400, '"from" must be before "to"');
  const filters: RumFilters = {
    app: input.app,
    env: input.env,
    version: input.version,
    view: input.view,
    browser: input.browser,
    os: input.os,
    device: input.device,
    country: input.country,
    synthetics: input.synthetics,
  };
  return { ...filters, from: Math.max(from, to - MAX_RANGE), to };
}

const zViewsQuery = zFilters.extend({
  sort: opt(z.enum(RUM_VIEW_SORTS)),
  dir: opt(z.enum(['asc', 'desc'])),
  limit: zLimit(500),
});
const zBreakdownQuery = zFilters.extend({ by: z.enum(RUM_BREAKDOWNS), limit: zLimit(100) });
const zIssuesQuery = zFilters.extend({
  status: opt(z.enum([...RUM_ISSUE_STATUSES, 'all'])),
  source: opt(z.enum(RUM_ERROR_SOURCES)),
  query: zText(200),
  sort: opt(z.enum(['count', 'sessions', 'last', 'first'])),
  limit: zLimit(500),
});
const zSessionsQuery = zFilters.extend({
  query: zText(200),
  hasErrors: zBool,
  hasFrustration: zBool,
  minDurationMs: opt(z.coerce.number().int().min(0).max(DAY)),
  sort: opt(z.enum(RUM_SESSION_SORTS)),
  limit: zLimit(200),
  offset: opt(z.coerce.number().int().min(0).max(100_000)),
});
const zResourcesQuery = zFilters.extend({
  groupBy: opt(z.enum(['endpoint', 'host'])),
  kind: opt(z.enum([...RUM_RESOURCE_KINDS, 'api'])),
  query: zText(200),
  host: zText(300),
  sort: opt(z.enum(RUM_RESOURCE_SORTS)),
  limit: zLimit(500),
});
const zIssuePatch = z.object({ status: z.enum(RUM_ISSUE_STATUSES) });
const zSessionParams = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'Invalid session id') });
const zTraceParams = z.object({ traceId: z.string().regex(/^[0-9a-fA-F]{32}$/, 'Trace ids are 32 hex characters') });

/** Query, management and setup API under /api/v1/rum. */
export const rumRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ------------------------------------------------------------ applications

  async function loadApp(id: string) {
    const found = await getRumApp(ctx, id);
    if (!found) throw notFound('RUM application');
    return found;
  }

  app.get('/rum/apps', viewer, async (): Promise<RumAppsResponse> => {
    const sdk = rumSdk();
    const base = ctx.config.baseUrl;
    return {
      apps: await listRumApps(ctx),
      baseUrl: base,
      sdk: { version: sdk.version, url: `${base}/rum/v1/sdk.js`, moduleUrl: `${base}/rum/v1/sdk.mjs`, bytes: sdk.bytes },
    };
  });

  app.get('/rum/apps/:id', viewer, async (req) => loadApp(pid(req)));

  app.post('/rum/apps', responder, async (req, reply) => {
    const row = await createRumApp(ctx, parse(zRumAppInput, req.body), req.user?.id ?? null);
    await audit(ctx, req, 'rum_app.create', 'rum_app', row.id, { name: row.name, service: row.service });
    return reply.code(201).send(toRumApp(row));
  });

  app.patch('/rum/apps/:id', responder, async (req) => {
    const id = pid(req);
    const patch = parse(zRumAppPatch, req.body);
    if (!(await updateRumApp(ctx, id, patch))) throw notFound('RUM application');
    await audit(ctx, req, 'rum_app.update', 'rum_app', id, { fields: Object.keys(patch) });
    return loadApp(id);
  });

  app.post('/rum/apps/:id/rotate-token', responder, async (req) => {
    const id = pid(req);
    if (!(await rotateRumAppToken(ctx, id))) throw notFound('RUM application');
    await audit(ctx, req, 'rum_app.rotate_token', 'rum_app', id);
    return loadApp(id);
  });

  // Deleting an application deletes all of its sessions and events.
  app.delete('/rum/apps/:id', admin, async (req) => {
    const id = pid(req);
    const row = await deleteRumApp(ctx, id);
    if (!row) throw notFound('RUM application');
    await audit(ctx, req, 'rum_app.delete', 'rum_app', id, { name: row.name });
    return { ok: true };
  });

  // ------------------------------------------------------------ performance and views

  app.get('/rum/performance', viewer, async (req) => rumPerformance(ctx, rumQuery(parse(zFilters, req.query))));

  app.get('/rum/views', viewer, async (req) => {
    const q = parse(zViewsQuery, req.query);
    return { views: await rumViews(ctx, rumQuery(q), { sort: q.sort, dir: q.dir, limit: q.limit }) };
  });

  app.get('/rum/breakdown', viewer, async (req) => {
    const q = parse(zBreakdownQuery, req.query);
    return { by: q.by, rows: await rumBreakdown(ctx, rumQuery(q), q.by, q.limit ?? 20) };
  });

  app.get('/rum/facets', viewer, async (req) => rumFacets(ctx, rumQuery(parse(zFilters, req.query))));

  // ------------------------------------------------------------ errors

  app.get('/rum/errors', viewer, async (req) => {
    const q = parse(zIssuesQuery, req.query);
    return { issues: await rumIssues(ctx, { ...rumQuery(q), status: q.status, source: q.source, query: q.query, sort: q.sort, limit: q.limit }) };
  });

  app.get('/rum/errors/:id', viewer, async (req) => {
    const issue = await rumIssueDetail(ctx, pid(req), rumQuery(parse(zFilters, req.query)));
    if (!issue) throw notFound('Error issue');
    return issue;
  });

  app.patch('/rum/errors/:id', responder, async (req) => {
    const id = pid(req);
    const { status } = parse(zIssuePatch, req.body);
    if (!(await setRumIssueStatus(ctx, id, status))) throw notFound('Error issue');
    await audit(ctx, req, 'rum_issue.status', 'rum_issue', id, { status });
    return { ok: true, status };
  });

  // ------------------------------------------------------------ sessions and resources

  app.get('/rum/sessions', viewer, async (req): Promise<RumSessionList> => {
    const q = parse(zSessionsQuery, req.query);
    return rumSessions(ctx, {
      ...rumQuery(q),
      query: q.query,
      hasErrors: q.hasErrors,
      hasFrustration: q.hasFrustration,
      minDurationMs: q.minDurationMs,
      sort: q.sort,
      limit: q.limit,
      offset: q.offset,
    });
  });

  app.get('/rum/sessions/:id', viewer, async (req) => {
    const { id } = parse(zSessionParams, req.params);
    const { app: appId } = parse(z.object({ app: opt(zId) }), req.query);
    const detail = await rumSessionDetail(ctx, id, appId);
    if (!detail) throw notFound('Session');
    return detail;
  });

  // Browser requests that started a backend trace, for links from APM back to the session.
  app.get('/rum/traces/:traceId', viewer, async (req): Promise<{ events: RumTraceEvent[] }> => {
    const { traceId } = parse(zTraceParams, req.params);
    return { events: await rumTraceEvents(ctx, traceId) };
  });

  app.get('/rum/resources', viewer, async (req) => {
    const q = parse(zResourcesQuery, req.query);
    return {
      resources: await rumResources(ctx, { ...rumQuery(q), groupBy: q.groupBy, kind: q.kind, query: q.query, host: q.host, sort: q.sort, limit: q.limit }),
    };
  });
};

// ---------------------------------------------------------------- public intake and SDK

const EVENTS_PATH = '/rum/v1/events';
const TOKEN_HEADER = 'x-opsvorn-rum-token';

function tokenOf(req: FastifyRequest): string | null {
  const header = req.headers[TOKEN_HEADER];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  const fromQuery = (req.query as Record<string, unknown> | undefined)?.token;
  const token = fromHeader || (typeof fromQuery === 'string' ? fromQuery : '');
  return token ? token.trim() : null;
}

/** Whether an If-None-Match header matches an ETag (weak comparison, lists and "*"). */
function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  const value = Array.isArray(header) ? header.join(',') : header;
  if (!value) return false;
  return value.split(',').some((t) => {
    const tag = t.trim().replace(/^W\//, '');
    return tag === '*' || tag === etag;
  });
}

/**
 * Public browser endpoints, mounted at the root. The SDK posts batches with a text/plain body (a
 * CORS-simple request: no preflight) and the client token in the query string; JSON bodies, gzip and
 * the X-Opsvorn-RUM-Token header work too, behind a preflight.
 */
export const rumIntakeRoutes: Routes = (app, { ctx }) => {
  const limits: IntakeLimits = { maxBodyBytes: RUM_LIMITS.bodyBytes, maxDecompressedBytes: 8 * RUM_LIMITS.bodyBytes };
  const limiter = new TokenBucketLimiter(ctx.config.rumRateLimit, ctx.config.rumRateLimit * 10);
  const resolved = new WeakMap<FastifyRequest, RumAppRow | null>();

  registerRawBodies(app, limits);

  // The app (from the token) decides CORS; resolving it first lets every response, errors from body
  // parsing included, carry the right headers.
  app.addHook('onRequest', async (req, reply) => {
    if (req.routeOptions.url !== EVENTS_PATH) return;
    const token = tokenOf(req);
    const row = token ? await rumAppByToken(ctx, token) : null;
    resolved.set(req, row);
    applyRumCors(row ? row.allowedOrigins : null, req, reply);
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    let status = err instanceof HttpError ? err.statusCode : err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    let message = err.message;
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      status = 413;
      message = `Request body exceeds ${Math.round(limits.maxBodyBytes / 1024)} KB`;
    } else if (status >= 500 && !(err instanceof HttpError)) {
      // The URL carries the client token: log the route pattern only.
      ctx.log.error(`${req.method} ${req.routeOptions.url ?? 'rum intake'} failed: ${errorMessage(err)}`, err);
      message = 'Internal server error';
    }
    if (status === 503) reply.header('retry-after', '30');
    return reply.code(status).send({ error: message });
  });

  app.options(EVENTS_PATH, async (req, reply) => {
    const row = resolved.get(req);
    return rumPreflight(row ? row.allowedOrigins : null, req, reply);
  });

  app.post(EVENTS_PATH, async (req, reply) => {
    const token = tokenOf(req);
    if (!token) throw unauthorized('Missing client token: pass ?token= or the X-Opsvorn-RUM-Token header');
    const row = resolved.get(req) ?? null;
    if (!row) throw unauthorized('Invalid or revoked client token');
    const origin = req.headers.origin;
    if (!applyRumCors(row.allowedOrigins, req, reply)) throw new HttpError(403, `Origin ${origin ?? '(none)'} is not allowed for this application`);

    const { buffer } = await decodeBody(req, limits);
    const json = parseJsonBody(buffer);
    const res = rumBatchSchema.safeParse(Array.isArray(json) ? { events: json } : json);
    if (!res.success) {
      const issue = res.error.issues[0];
      throw new HttpError(400, `Invalid batch: ${issue?.path.length ? `${issue.path.join('.')}: ` : ''}${issue?.message ?? 'malformed'}`);
    }
    const batch = res.data;

    const wait = limiter.take(row.clientToken, Math.max(1, batch.events.length));
    if (wait > 0) {
      reply.header('retry-after', String(wait));
      throw new HttpError(429, `Rate limit exceeded: at most ${ctx.config.rumRateLimit} events per second per application`);
    }

    const result = await ingestRumBatch(ctx, row, batch, {
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
      country: countryOf(req.headers),
    });
    return reply.code(202).send(result);
  });

  const serveSdk = (module: boolean) => async (req: FastifyRequest, reply: FastifyReply) => {
    const sdk = rumSdk();
    const etag = module ? sdk.etag.replace(/"$/, '-m"') : sdk.etag;
    reply
      .header('etag', etag)
      .header('cache-control', 'public, max-age=3600, stale-while-revalidate=86400')
      .header('access-control-allow-origin', '*')
      .header('cross-origin-resource-policy', 'cross-origin')
      .header('timing-allow-origin', '*');
    if (etagMatches(req.headers['if-none-match'], etag)) return reply.code(304).send();
    return reply.type('text/javascript; charset=utf-8').send(module ? sdk.mjs : sdk.js);
  };
  app.get('/rum/v1/sdk.js', serveSdk(false));
  app.get('/rum/v1/sdk.mjs', serveSdk(true));
};
