import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { badRequest, notFound } from '../lib/util';
import type { ProfileSelector } from '../shared/profiling';
import { type ProfileDownload, DEFAULT_MAX_NODES, diffProfiles, downloadMerged, downloadUpload, flameGraph, listProfileUploads, MAX_NODES, profiledServices, profileEndpoints, profileTimeline, spanHotspots, topFunctions } from '../telemetry/profiling/query';
import { parse, type Routes } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Profiles are kept at most 90 days (TelemetryRetention.profilesDays). */
const MAX_RANGE = 90 * DAY;

const zMs = z.coerce.number().finite().nonnegative();
const zDim = z.string().trim().max(200).optional();
const zUuid = z.string().trim().uuid('Invalid upload id');

/** "k:v,k2:v2" query parameters or a {k: v} JSON object. */
const zTags = z
  .union([z.string().max(4000), z.record(z.string().max(200), z.string().max(200))])
  .optional()
  .transform((v, c) => {
    if (v === undefined) return undefined;
    const out: Record<string, string> = {};
    if (typeof v === 'string') {
      for (const item of v.split(',')) {
        if (!item.trim()) continue;
        const i = item.indexOf(':');
        if (i <= 0) {
          c.addIssue({ code: 'custom', message: `Invalid tag "${item.trim()}" (expected key:value)` });
          return z.NEVER;
        }
        out[item.slice(0, i).trim()] = item.slice(i + 1).trim();
      }
    } else Object.assign(out, v);
    if (Object.keys(out).length > 20) {
      c.addIssue({ code: 'custom', message: 'At most 20 tag filters' });
      return z.NEVER;
    }
    return Object.keys(out).length ? out : undefined;
  });

const selectorShape = {
  service: z.string().trim().min(1, 'service is required').max(200),
  type: z.string().trim().min(1, 'type is required').max(64),
  from: zMs.optional(),
  to: zMs.optional(),
  env: zDim,
  version: zDim,
  host: zDim,
  tags: zTags,
  endpoint: zDim,
  uploadId: zUuid.optional(),
};
const zSelector = z.object(selectorShape);
const zMaxNodes = z.coerce.number().int().min(10).max(MAX_NODES).optional();

type RawSelector = z.infer<typeof zSelector>;

/** Resolves from/to (epoch ms): `to` defaults to now and `from` to `to - 1h`; too long ranges keep their end. */
function timeRange(q: { from?: number; to?: number }): { from: number; to: number } {
  const to = q.to || Date.now();
  let from = q.from || to - HOUR;
  if (from >= to) throw badRequest('"from" must be before "to"');
  if (to - from > MAX_RANGE) from = to - MAX_RANGE;
  return { from, to };
}

function selector(q: RawSelector): ProfileSelector {
  const sel: ProfileSelector = { service: q.service, type: q.type, ...timeRange(q) };
  if (q.env) sel.env = q.env;
  if (q.version) sel.version = q.version;
  if (q.host) sel.host = q.host;
  if (q.tags) sel.tags = q.tags;
  if (q.endpoint) sel.endpoint = q.endpoint;
  if (q.uploadId) sel.uploadId = q.uploadId;
  return sel;
}

const flameSchema = z.object({ ...selectorShape, focus: z.string().trim().max(1000).optional(), focusMode: z.enum(['callees', 'callers']).optional(), maxNodes: zMaxNodes });

function sendDownload(reply: FastifyReply, d: ProfileDownload) {
  return reply
    .header('content-type', 'application/octet-stream')
    .header('content-disposition', `attachment; filename="${d.filename}"`)
    .header('cache-control', 'no-store')
    .send(d.body);
}

/** Continuous profiler query API under /api/v1/profiles (viewer+). */
export const profilingRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };

  app.get('/profiles/services', viewer, async (req) => {
    const q = parse(z.object({ from: zMs.optional(), to: zMs.optional() }), req.query);
    const to = q.to || Date.now();
    const from = q.from || to - DAY;
    if (from >= to) throw badRequest('"from" must be before "to"');
    return profiledServices(ctx, { from: Math.max(from, to - MAX_RANGE), to });
  });

  const flame = async (input: unknown) => {
    const q = parse(flameSchema, input);
    return flameGraph(ctx, { ...selector(q), focus: q.focus || undefined, focusMode: q.focusMode, maxNodes: q.maxNodes ?? DEFAULT_MAX_NODES });
  };
  app.get('/profiles/flamegraph', viewer, async (req) => flame(req.query));
  app.post('/profiles/flamegraph', viewer, async (req) => flame(req.body));

  app.get('/profiles/top', viewer, async (req) => {
    const q = parse(
      z.object({ ...selectorShape, sort: z.enum(['self', 'total', 'name']).optional(), limit: z.coerce.number().int().min(1).max(1000).optional(), search: z.string().max(200).optional() }),
      req.query,
    );
    return topFunctions(ctx, { ...selector(q), sort: q.sort, limit: q.limit, search: q.search || undefined });
  });

  app.post('/profiles/diff', viewer, async (req) => {
    const q = parse(z.object({ a: zSelector, b: zSelector, maxNodes: zMaxNodes }), req.body);
    return diffProfiles(ctx, { a: selector(q.a), b: selector(q.b), maxNodes: q.maxNodes });
  });

  app.get('/profiles/timeline', viewer, async (req) => {
    const q = parse(
      z.object({ ...selectorShape, groupBy: z.enum(['none', 'version', 'host', 'env']).optional(), step: z.coerce.number().int().min(60_000).max(30 * DAY).optional() }),
      req.query,
    );
    return profileTimeline(ctx, { ...selector(q), groupBy: q.groupBy, step: q.step });
  });

  app.get('/profiles/endpoints', viewer, async (req) => {
    const q = parse(z.object({ ...selectorShape, limit: z.coerce.number().int().min(1).max(500).optional() }), req.query);
    const { endpoint: _endpoint, ...sel } = selector(q);
    return profileEndpoints(ctx, { ...sel, limit: q.limit });
  });

  app.get('/profiles/list', viewer, async (req) => {
    const q = parse(
      z.object({
        from: zMs.optional(),
        to: zMs.optional(),
        service: zDim,
        type: z.string().trim().max(64).optional(),
        env: zDim,
        version: zDim,
        host: zDim,
        limit: z.coerce.number().int().min(1).max(200).optional(),
        cursor: z.string().max(200).optional(),
      }),
      req.query,
    );
    const range = timeRange(q);
    return listProfileUploads(ctx, {
      ...range,
      service: q.service || undefined,
      type: q.type || undefined,
      env: q.env || undefined,
      version: q.version || undefined,
      host: q.host || undefined,
      limit: q.limit,
      cursor: q.cursor || null,
    });
  });

  /** One upload as a gzipped pprof (all its profile types). */
  app.get('/profiles/uploads/:uploadId/pprof', viewer, async (req: FastifyRequest, reply) => {
    const { uploadId } = parse(z.object({ uploadId: zUuid }), req.params);
    const d = await downloadUpload(ctx, uploadId);
    if (!d) throw notFound('Profile upload');
    return sendDownload(reply, d);
  });

  /** The merged selection as a gzipped pprof. */
  app.get('/profiles/download', viewer, async (req, reply) => {
    const q = parse(zSelector, req.query);
    return sendDownload(reply, await downloadMerged(ctx, selector(q)));
  });

  /** Code hotspots of a span (and its same-service children, or the whole request for entry spans). */
  app.get('/profiles/span/:spanId', viewer, async (req) => {
    const { spanId } = parse(z.object({ spanId: z.string().trim().min(1).max(40) }), req.params);
    const q = parse(z.object({ traceId: z.string().trim().max(40).optional(), type: z.string().trim().max(64).optional(), maxNodes: zMaxNodes }), req.query);
    return spanHotspots(ctx, spanId, { traceId: q.traceId || null, type: q.type || null, maxNodes: q.maxNodes });
  });
};
