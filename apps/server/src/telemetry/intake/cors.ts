// CORS for intake endpoints that browser SDKs post to (OTLP/HTTP, logs, Zipkin). Allowed origins come
// from Data sources > Ingest keys and from OPSVORN_INTAKE_CORS_ORIGINS (comma-separated, or "*").
// Credentials are never allowed: browsers must authenticate with an ingest key header or query parameter.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { type Ctx, getSetting, setSetting } from '../../engine/context';
import { normalizeOrigin, originAllowed } from '../rum/cors';

const SETTING = 'intake_browser_origins';
/** How long another process may keep serving the old list after a change. */
const CACHE_MS = 15_000;
const cache = new WeakMap<object, { at: number; origins: string[] }>();

export function serverOrigins(raw = process.env.OPSVORN_INTAKE_CORS_ORIGINS ?? ''): string[] {
  return [...new Set(raw.split(',').map(normalizeOrigin).filter(Boolean))];
}

export async function browserOrigins(ctx: Pick<Ctx, 'db'>): Promise<string[]> {
  const hit = cache.get(ctx.db);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.origins;
  const origins = await getSetting<string[]>(ctx.db, SETTING, []);
  cache.set(ctx.db, { at: Date.now(), origins });
  return origins;
}

export async function setBrowserOrigins(ctx: Pick<Ctx, 'db'>, origins: string[]): Promise<void> {
  await setSetting(ctx.db, SETTING, origins);
  cache.set(ctx.db, { at: Date.now(), origins });
}

const ALLOWED_HEADERS = [
  'content-type',
  'content-encoding',
  'authorization',
  'dd-api-key',
  'x-opsvorn-key',
  'x-api-key',
  'traceparent',
  'tracestate',
  'x-requested-with',
];

/** Adds CORS headers for allowed origins; returns whether the request's origin is allowed. */
export function applyCors(allowed: string[], req: FastifyRequest, reply: FastifyReply): boolean {
  reply.header('vary', 'Origin');
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !allowed.length || !originAllowed(allowed, origin)) return false;
  reply.header('access-control-allow-origin', allowed.includes('*') ? '*' : origin);
  return true;
}

/** Answers a CORS preflight (204; without allow headers when the origin is not allowed). */
export function preflight(allowed: string[], req: FastifyRequest, reply: FastifyReply): FastifyReply {
  if (applyCors(allowed, req, reply)) {
    const requested = String(req.headers['access-control-request-headers'] ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter((h) => /^[a-z0-9-]+$/.test(h));
    reply.header('access-control-allow-methods', 'POST, OPTIONS');
    reply.header('access-control-allow-headers', [...new Set([...ALLOWED_HEADERS, ...requested])].join(', '));
    reply.header('access-control-max-age', '600');
  }
  return reply.code(204).send();
}
