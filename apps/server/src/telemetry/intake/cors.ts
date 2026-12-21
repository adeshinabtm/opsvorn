// CORS for intake endpoints that browser SDKs post to (OTLP/HTTP, logs, Zipkin). Allowed origins
// come from VIGIL_INTAKE_CORS_ORIGINS (comma-separated, or "*"). Credentials are never allowed:
// browsers must authenticate with an ingest key header or query parameter.
import type { FastifyReply, FastifyRequest } from 'fastify';

export interface CorsPolicy {
  any: boolean;
  origins: Set<string>;
}

const normalizeOrigin = (o: string) => o.trim().replace(/\/+$/, '').toLowerCase();

export function intakeCors(raw = process.env.VIGIL_INTAKE_CORS_ORIGINS ?? ''): CorsPolicy {
  const list = raw
    .split(',')
    .map(normalizeOrigin)
    .filter(Boolean);
  return { any: list.includes('*'), origins: new Set(list.filter((o) => o !== '*')) };
}

export function corsOriginList(policy: CorsPolicy): string[] {
  return policy.any ? ['*'] : [...policy.origins];
}

const ALLOWED_HEADERS = [
  'content-type',
  'content-encoding',
  'authorization',
  'dd-api-key',
  'x-vigil-key',
  'x-api-key',
  'traceparent',
  'tracestate',
  'x-requested-with',
];

function allowedOrigin(policy: CorsPolicy, req: FastifyRequest): string | null {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !origin) return null;
  if (policy.any) return '*';
  return policy.origins.has(normalizeOrigin(origin)) ? origin : null;
}

/** Adds CORS headers for allowed origins; returns whether the request's origin is allowed. */
export function applyCors(policy: CorsPolicy, req: FastifyRequest, reply: FastifyReply): boolean {
  reply.header('vary', 'Origin');
  const allow = allowedOrigin(policy, req);
  if (!allow) return false;
  reply.header('access-control-allow-origin', allow);
  return true;
}

/** Answers a CORS preflight (204; without allow headers when the origin is not allowed). */
export function preflight(policy: CorsPolicy, req: FastifyRequest, reply: FastifyReply): FastifyReply {
  if (applyCors(policy, req, reply)) {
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
