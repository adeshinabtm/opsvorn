// Session replay. `replayRoutes` (under /api/v1/replay): recorded sessions, their segments for the
// player, lookups for the RUM pages, heatmaps, deletion and per-application settings.
// `replayRootRoutes` (at the root, public): the recorder script (/rum/v1/replay.js) and the segment
// intake (/rum/v1/replay), authenticated by the RUM application's client token, like the RUM intake.
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { errorMessage, HttpError, notFound } from '../lib/util';
import { REPLAY_LIMITS, REPLAY_SESSION_SORTS, type ReplaySessionList } from '../shared/replay';
import { decodeBody, type IntakeLimits, parseJsonBody, registerRawBodies } from '../telemetry/intake/body';
import { ingestReplaySegment } from '../telemetry/replay/ingest';
import {
  deleteReplay,
  isReplayCursor,
  listReplays,
  replayDetail,
  replayHeatmap,
  replayHeatmapViews,
  replayLookup,
  replaySegments,
} from '../telemetry/replay/query';
import { replayRecorder } from '../telemetry/replay/sdk';
import { listReplaySettings, updateReplaySettings, zReplaySettingsInput } from '../telemetry/replay/settings';
import { type RumAppRow, rumAppByToken } from '../telemetry/rum/apps';
import { applyRumCors, rumPreflight } from '../telemetry/rum/cors';
import { TokenBucketLimiter } from '../telemetry/rum/ratelimit';
import { audit, parse, type Routes, zId } from './helpers';

const DAY = 86_400_000;
/** Longest range a read endpoint accepts. */
const MAX_RANGE = 90 * DAY;

// ---------------------------------------------------------------- query parameters

/** Optional query parameter: an empty value counts as absent. */
const opt = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === '' || v === null ? undefined : v), schema.optional());
const zText = (max: number) => opt(z.string().trim().max(max));
const zBool = opt(z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1'));
const zMs = opt(z.coerce.number().int().min(0).max(8.64e15));
const zSessionId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'Invalid session id');

const zRange = z.object({ from: zMs, to: zMs });

const zListQuery = zRange.extend({
  app: opt(zId),
  query: zText(200),
  hasErrors: zBool,
  hasFrustration: zBool,
  minDurationMs: opt(z.coerce.number().int().min(0).max(DAY)),
  maxDurationMs: opt(z.coerce.number().int().min(0).max(DAY)),
  browser: zText(100),
  os: zText(100),
  device: zText(50),
  country: zText(10),
  env: zText(100),
  version: zText(100),
  route: zText(300),
  /** The RUM pages' name for the route filter. */
  view: zText(300),
  synthetics: opt(z.enum(['exclude', 'include', 'only'])),
  sort: opt(z.enum(REPLAY_SESSION_SORTS)),
  limit: opt(z.coerce.number().int().min(1).max(200)),
  offset: opt(z.coerce.number().int().min(0).max(100_000)),
});
const zSessionParams = z.object({ id: zSessionId });
const zAppQuery = z.object({ app: opt(zId) });
const zSegmentsQuery = z.object({
  app: opt(zId),
  cursor: opt(z.string().max(120).refine(isReplayCursor, 'Invalid cursor')),
});
const zLookupQuery = z.object({
  app: opt(zId),
  sessions: z
    .string()
    .max(40_000)
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    )
    .pipe(z.array(zSessionId).max(500)),
});
const zHeatmapsQuery = zRange.extend({ app: zId, device: zText(50) });
const zHeatmapQuery = zHeatmapsQuery.extend({ route: z.string().trim().min(1).max(300) });
const zAppParams = z.object({ appId: zId });

/** Time range of a read request (default: the last `days` days), at most MAX_RANGE long. */
function range(input: { from?: number; to?: number }, days: number, now = Date.now()): { from: number; to: number } {
  const to = input.to ?? now;
  const from = input.from ?? to - days * DAY;
  if (from >= to) throw new HttpError(400, '"from" must be before "to"');
  return { from: Math.max(from, to - MAX_RANGE), to };
}

/** Query and management API under /api/v1/replay. */
export const replayRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  app.get('/replay/sessions', viewer, async (req): Promise<ReplaySessionList> => {
    const { view, ...q } = parse(zListQuery, req.query);
    return listReplays(ctx, { ...q, route: q.route ?? view, ...range(q, 7) });
  });

  // Session ids are random, so the application is optional (the most recent match wins).
  async function located(id: string, appId?: string) {
    const detail = await replayDetail(ctx, id, appId);
    if (!detail) throw notFound('Session replay');
    return detail;
  }

  app.get('/replay/sessions/:id', viewer, async (req) => {
    const { id } = parse(zSessionParams, req.params);
    const { app: appId } = parse(zAppQuery, req.query);
    return located(id, appId);
  });

  app.get('/replay/sessions/:id/segments', viewer, async (req) => {
    const { id } = parse(zSessionParams, req.params);
    const q = parse(zSegmentsQuery, req.query);
    const appId = q.app ?? (await located(id)).replay.appId;
    return replaySegments(ctx, appId, id, q.cursor);
  });

  app.delete('/replay/sessions/:id', admin, async (req) => {
    const { id } = parse(zSessionParams, req.params);
    const { app: appId } = parse(zAppQuery, req.query);
    const found = (await located(id, appId)).replay;
    await deleteReplay(ctx, found.appId, id);
    await audit(ctx, req, 'replay.delete', 'rum_app', found.appId, { sessionId: id });
    return { ok: true };
  });

  app.get('/replay/lookup', viewer, async (req) => {
    const q = parse(zLookupQuery, req.query);
    return replayLookup(ctx, q.sessions, q.app);
  });

  app.get('/replay/heatmaps', viewer, async (req) => {
    const q = parse(zHeatmapsQuery, req.query);
    return { views: await replayHeatmapViews(ctx, { app: q.app, device: q.device, ...range(q, 7) }) };
  });

  app.get('/replay/heatmap', viewer, async (req) => {
    const q = parse(zHeatmapQuery, req.query);
    return replayHeatmap(ctx, { app: q.app, device: q.device, route: q.route, ...range(q, 7) });
  });

  app.get('/replay/settings', viewer, async () => {
    const rec = replayRecorder();
    return { apps: await listReplaySettings(ctx), recorder: { version: rec.version, bytes: rec.bytes, url: `${ctx.config.baseUrl}/rum/v1/replay.js` } };
  });

  app.put('/replay/settings/:appId', admin, async (req) => {
    const { appId } = parse(zAppParams, req.params);
    const input = parse(zReplaySettingsInput, req.body);
    if (!(await updateReplaySettings(ctx, appId, input, req.user?.id ?? null))) throw notFound('RUM application');
    await audit(ctx, req, 'replay.settings', 'rum_app', appId, input);
    return (await listReplaySettings(ctx)).find((s) => s.appId === appId);
  });
};

// ---------------------------------------------------------------- public intake and recorder

const INTAKE_PATH = '/rum/v1/replay';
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

/** Intake throughput per application, in KB of (decompressed) segments per second. */
export function replayRateLimitKb(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.OPSVORN_REPLAY_RATE_LIMIT_KB);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 4096;
}

/**
 * Public browser endpoints, mounted at the root. The recorder posts gzip-compressed segments without
 * a Content-Type (a CORS-simple request: no preflight) and, from sendBeacon when the page is hidden,
 * uncompressed text/plain ones. The client token comes in the query string or the
 * X-Opsvorn-RUM-Token header. Responses carrying `stop: true` stop the recorder for the session.
 */
export const replayRootRoutes: Routes = (app, { ctx }) => {
  const limits: IntakeLimits = { maxBodyBytes: REPLAY_LIMITS.bodyBytes, maxDecompressedBytes: REPLAY_LIMITS.decompressedBytes };
  const rateKb = replayRateLimitKb();
  const limiter = new TokenBucketLimiter(rateKb, rateKb * 10);
  const resolved = new WeakMap<FastifyRequest, RumAppRow | null>();

  registerRawBodies(app, limits);

  // The app (from the token) decides CORS; resolving it first lets every response, errors from body
  // parsing included, carry the right headers.
  app.addHook('onRequest', async (req, reply) => {
    if (req.routeOptions.url !== INTAKE_PATH) return;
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
      ctx.log.error(`${req.method} ${req.routeOptions.url ?? 'replay intake'} failed: ${errorMessage(err)}`, err);
      message = 'Internal server error';
    }
    if (status === 503) reply.header('retry-after', '30');
    return reply.code(status).send({ error: message });
  });

  app.options(INTAKE_PATH, async (req, reply) => {
    const row = resolved.get(req);
    return rumPreflight(row ? row.allowedOrigins : null, req, reply);
  });

  app.post(INTAKE_PATH, async (req, reply) => {
    const token = tokenOf(req);
    // A recorder that can never be accepted stops for the session instead of retrying every flush.
    if (!token) return reply.code(401).send({ error: 'Missing client token: pass ?token= or the X-Opsvorn-RUM-Token header', stop: true });
    const row = resolved.get(req) ?? null;
    if (!row) return reply.code(401).send({ error: 'Invalid or revoked client token', stop: true });
    const origin = req.headers.origin;
    if (!applyRumCors(row.allowedOrigins, req, reply)) {
      return reply.code(403).send({ error: `Origin ${origin ?? '(none)'} is not allowed for this application`, stop: true });
    }

    const { buffer } = await decodeBody(req, limits);
    const wait = limiter.take(row.clientToken, Math.max(1, Math.ceil(buffer.length / 1024)));
    if (wait > 0) {
      reply.header('retry-after', String(wait));
      throw new HttpError(429, `Rate limit exceeded: at most ${rateKb} KB of recording per second per application`);
    }
    const result = await ingestReplaySegment(ctx, row, parseJsonBody(buffer), {
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    });
    if (!result.ok) throw new HttpError(result.status, result.error);
    return reply.code(202).send(result);
  });

  app.get('/rum/v1/replay.js', async (req: FastifyRequest, reply: FastifyReply) => {
    const rec = replayRecorder();
    reply
      .header('etag', rec.etag)
      .header('cache-control', 'public, max-age=3600, stale-while-revalidate=86400')
      .header('access-control-allow-origin', '*')
      .header('cross-origin-resource-policy', 'cross-origin')
      .header('timing-allow-origin', '*');
    if (etagMatches(req.headers['if-none-match'], rec.etag)) return reply.code(304).send();
    return reply.type('text/javascript; charset=utf-8').send(rec.js);
  });
};
