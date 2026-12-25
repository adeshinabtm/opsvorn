// Platform drains: the endpoints Heroku, Vercel, Netlify and Cloudflare deliver to
// (/drains/<platform>/<token>[/<kind>], authenticated by the URL token) and the admin API that
// manages them (/api/v1/drains).
import { asc, eq } from 'drizzle-orm';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RateLimiter, requireRole } from '../auth';
import { platformDrains } from '../db/schema';
import { badRequest, errorMessage, HttpError, notFound } from '../lib/util';
import {
  DRAIN_KINDS,
  DRAIN_PLATFORMS,
  DRAIN_SECRET_FIELDS,
  type Drain,
  type DrainPlatform,
  type DrainWithToken,
  drainUrl,
} from '../shared/drains';
import { decodeBody, intakeLimits, registerRawBodies } from '../telemetry/intake/body';
import { clip } from '../telemetry/intake/common';
import { DrainError } from '../telemetry/shippers/drains/common';
import { type DrainHandler, drainHandler, processDrainDelivery, withUrlOverrides } from '../telemetry/shippers/drains/dispatch';
import {
  type DrainRow,
  generateDrainToken,
  invalidateDrains,
  normalizeDrainConfig,
  openDrainSecrets,
  recordDrainActivity,
  type ResolvedDrain,
  resolveDrain,
  sealDrainSecrets,
  toDrain,
} from '../telemetry/shippers/drains/store';
import { audit, parse, pid, type Routes } from './helpers';

const ERROR_CODES: Record<number, string> = {
  400: 'invalid_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  413: 'too_large',
  415: 'unsupported_media_type',
  429: 'rate_limited',
  500: 'internal',
  503: 'unavailable',
};

interface Resolved {
  drain: ResolvedDrain;
  handler: DrainHandler;
  kind: string | null;
}

function statusOf(err: FastifyError): number {
  if (err instanceof HttpError) return err.statusCode;
  return err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
}

function flatQuery(query: unknown): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  if (!query || typeof query !== 'object') return out;
  for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
    const s = Array.isArray(v) ? v[0] : v;
    if (typeof s === 'string') out[k] = s;
  }
  return out;
}

/**
 * Drain delivery endpoints, mounted at /drains. The token in the URL identifies (and
 * authenticates) the drain; platform signatures and Authorization headers are checked when the
 * drain has the matching secret.
 */
export const drainRoutes: Routes = async (app, { ctx }) => {
  const limits = intakeLimits();
  registerRawBodies(app, limits);
  const body = { bodyLimit: limits.maxBodyBytes };
  // Unknown tokens are rate limited per client to make guessing impractical.
  const misses = new RateLimiter(60, 60_000);
  const resolved = new WeakMap<FastifyRequest, Resolved>();
  const notFoundReply = (_req: FastifyRequest, reply: FastifyReply) =>
    reply.code(404).send({ error: 'Not found: drain URLs look like /drains/<platform>/<token>', code: 'not_found' });

  app.addHook('onRequest', async (req, reply) => {
    if ((req.routeOptions.config as unknown as { public?: boolean } | undefined)?.public) return;
    const { platform, token, kind } = (req.params ?? {}) as { platform?: string; token?: string; kind?: string };
    // The not-found handler runs this hook too (without route params).
    if (typeof platform !== 'string' || typeof token !== 'string') return;
    if (!(DRAIN_PLATFORMS as readonly string[]).includes(platform)) {
      throw new DrainError(404, `Unknown platform "${clip(platform, 40)}" (use ${DRAIN_PLATFORMS.join(', ')})`, 'unknown_platform');
    }
    const p = platform as DrainPlatform;
    const drain = await resolveDrain(ctx, p, token);
    if (!drain) {
      misses.check(req.ip);
      throw new DrainError(404, 'Unknown drain: the URL token is wrong, was rotated, or the drain was deleted', 'unknown_drain');
    }
    const handler = drainHandler(p, kind ?? null);
    if (!handler) {
      throw new DrainError(404, `Unsupported drain path "${clip(kind ?? '', 64)}" for ${p} (use ${DRAIN_KINDS[p].join(', ')})`, 'unsupported_kind');
    }
    // Vercel checks that the endpoint echoes the verification token before it enables a drain.
    if (drain.secrets.verifyToken) reply.header('x-vercel-verify', drain.secrets.verifyToken);
    resolved.set(req, { drain, handler, kind: kind ?? null });
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = statusOf(err);
    const r = resolved.get(req);
    if (status === 503 || status === 429) reply.header('retry-after', '30');
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      const message = `Request body exceeds ${Math.round(limits.maxBodyBytes / 1048576)} MB`;
      if (r) recordDrainActivity(ctx, r.drain, { kind: r.kind ?? 'logs', status: 413, logs: 0, metrics: 0, changes: 0, rejected: 0, bytes: 0, error: message });
      return reply.code(413).send({ error: message, code: 'too_large' });
    }
    if (err instanceof DrainError) return reply.code(status).send({ error: err.message, code: err.code });
    if (status >= 500 && !(err instanceof HttpError)) {
      // The URL holds the drain token: log the route pattern only.
      ctx.log.error(`${req.method} ${req.routeOptions.url ?? '/drains'} failed: ${errorMessage(err)}`, err);
      return reply.code(500).send({ error: 'Internal server error', code: 'internal' });
    }
    return reply.code(status).send({ error: err.message, code: ERROR_CODES[status] ?? 'error' });
  });

  const ok = async () => ({ status: 'ok' });
  app.get('/:platform/:token', ok);
  app.get('/:platform/:token/:kind', ok);

  async function receive(req: FastifyRequest, reply: FastifyReply) {
    const { drain, handler, kind } = resolved.get(req)!;
    if (!drain.enabled) return reply.code(202).send({ status: 'disabled' });
    const now = Date.now();
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    let decoded: Buffer;
    try {
      decoded = (await decodeBody(req, limits)).buffer;
    } catch (err) {
      const status = err instanceof HttpError ? err.statusCode : 400;
      recordDrainActivity(ctx, drain, { kind: kind ?? 'logs', status, logs: 0, metrics: 0, changes: 0, rejected: 0, bytes: raw.length, error: errorMessage(err) }, now);
      throw err;
    }
    // Platforms test a new endpoint with an empty request.
    if (!decoded.length) return reply.code(200).send({ status: 'ok' });
    const query = flatQuery(req.query);
    const input = { drain: withUrlOverrides(drain, query), kind, headers: req.headers, query, raw, body: decoded, now };
    return reply.code(200).send(await processDrainDelivery(ctx, input, handler, decoded.length));
  }
  app.post('/:platform/:token', body, receive);
  app.post('/:platform/:token/:kind', body, receive);

  // Bare /drains too: otherwise the web app's static wildcard route answers it with index.html.
  app.all('/', { config: { public: true } }, notFoundReply);
  app.all('/*', { config: { public: true } }, notFoundReply);
  app.setNotFoundHandler(notFoundReply);
};

const zConfig = z.object({
  service: z.string().trim().max(100).nullish(),
  env: z.string().trim().max(100).nullish(),
  derivedMetrics: z.boolean().optional(),
  tags: z
    .record(z.string().trim().min(1).max(100), z.string().max(200))
    .refine((t) => Object.keys(t).length <= 20, 'At most 20 tags')
    .optional(),
});
const createSchema = z.object({
  platform: z.enum(DRAIN_PLATFORMS),
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean().optional(),
  config: zConfig.optional(),
  secrets: z.record(z.string().min(1).max(100), z.string().max(500).nullable()).optional(),
});
const updateSchema = createSchema.omit({ platform: true }).partial();

/** Applies a secrets patch (null or "" removes a secret); returns the result and the names changed. */
function applySecrets(platform: DrainPlatform, current: Record<string, string>, patch: Record<string, string | null> | undefined) {
  const allowed = DRAIN_SECRET_FIELDS[platform].map((f) => f.key);
  const secrets = { ...current };
  const changed: string[] = [];
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (!allowed.includes(key)) throw badRequest(`Unknown secret "${clip(key, 100)}" for ${platform} drains (use ${allowed.join(', ')})`);
    const v = value?.trim() ?? '';
    if (v) secrets[key] = v;
    else delete secrets[key];
    changed.push(key);
  }
  return { secrets, changed: changed.sort() };
}

function definedEntries<T extends object>(obj: T | undefined): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj ?? {})) if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  return out;
}

/** Drain management under /api/v1/drains (viewers read, admins write). */
export const drainAdminRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  async function load(id: string): Promise<DrainRow> {
    const [row] = await ctx.db.select().from(platformDrains).where(eq(platformDrains.id, id));
    if (!row) throw notFound('Drain');
    return row;
  }

  const withToken = (row: DrainRow, token: string): DrainWithToken => ({
    drain: toDrain(ctx, row),
    token,
    url: drainUrl(ctx.config.baseUrl, row.platform as DrainPlatform, token),
  });

  app.get('/drains', viewer, async (req): Promise<Drain[]> => {
    const { platform } = parse(z.object({ platform: z.enum(DRAIN_PLATFORMS).optional() }), req.query);
    const rows = await ctx.db
      .select()
      .from(platformDrains)
      .where(platform ? eq(platformDrains.platform, platform) : undefined)
      .orderBy(asc(platformDrains.platform), asc(platformDrains.name), asc(platformDrains.createdAt));
    return rows.map((r) => toDrain(ctx, r));
  });

  app.get('/drains/:id', viewer, async (req): Promise<Drain> => toDrain(ctx, await load(pid(req))));

  app.post('/drains', admin, async (req): Promise<DrainWithToken> => {
    const input = parse(createSchema, req.body);
    const { secrets, changed } = applySecrets(input.platform, {}, input.secrets);
    const t = generateDrainToken();
    const [row] = await ctx.db
      .insert(platformDrains)
      .values({
        platform: input.platform,
        name: input.name,
        tokenHash: t.hash,
        tokenPrefix: t.prefix,
        secrets: sealDrainSecrets(ctx, secrets),
        config: normalizeDrainConfig(input.config ?? {}),
        enabled: input.enabled ?? true,
        createdBy: req.user!.id,
      })
      .returning();
    invalidateDrains(ctx);
    await audit(ctx, req, 'create', 'platform_drain', row!.id, { platform: input.platform, name: input.name, secrets: changed.filter((k) => secrets[k]) });
    return withToken(row!, t.token);
  });

  app.patch('/drains/:id', admin, async (req): Promise<Drain> => {
    const id = pid(req);
    const input = parse(updateSchema, req.body);
    const row = await load(id);
    const platform = row.platform as DrainPlatform;
    let sealed: string | null | undefined;
    let changed: string[] = [];
    if (input.secrets !== undefined) {
      let current: Record<string, string> = {};
      try {
        current = openDrainSecrets(ctx, row.secrets);
      } catch {
        // Undecryptable secrets (e.g. OPSVORN_SECRET changed) are replaced by what is entered now.
      }
      const applied = applySecrets(platform, current, input.secrets);
      sealed = sealDrainSecrets(ctx, applied.secrets);
      changed = applied.changed;
    }
    const [updated] = await ctx.db
      .update(platformDrains)
      .set({
        ...(input.name !== undefined && { name: input.name }),
        ...(input.enabled !== undefined && { enabled: input.enabled }),
        ...(input.config !== undefined && { config: normalizeDrainConfig({ ...normalizeDrainConfig(row.config), ...definedEntries(input.config) }) }),
        ...(sealed !== undefined && { secrets: sealed }),
        updatedAt: new Date(),
      })
      .where(eq(platformDrains.id, id))
      .returning();
    if (!updated) throw notFound('Drain');
    invalidateDrains(ctx);
    await audit(ctx, req, 'update', 'platform_drain', id, { platform, name: updated.name, ...(changed.length && { secrets: changed }) });
    return toDrain(ctx, updated);
  });

  app.delete('/drains/:id', admin, async (req) => {
    const id = pid(req);
    const row = await load(id);
    await ctx.db.delete(platformDrains).where(eq(platformDrains.id, id));
    invalidateDrains(ctx, id);
    await audit(ctx, req, 'delete', 'platform_drain', id, { platform: row.platform, name: row.name });
    return { ok: true };
  });

  /** Issues a new URL token; the old URL stops working immediately. */
  app.post('/drains/:id/rotate', admin, async (req): Promise<DrainWithToken> => {
    const id = pid(req);
    const row = await load(id);
    const t = generateDrainToken();
    const [updated] = await ctx.db
      .update(platformDrains)
      .set({ tokenHash: t.hash, tokenPrefix: t.prefix, updatedAt: new Date() })
      .where(eq(platformDrains.id, id))
      .returning();
    if (!updated) throw notFound('Drain');
    invalidateDrains(ctx);
    await audit(ctx, req, 'rotate_token', 'platform_drain', id, { platform: row.platform, name: row.name });
    return withToken(updated, t.token);
  });
};
