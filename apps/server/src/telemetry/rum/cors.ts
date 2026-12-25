// Per-application CORS for the public RUM intake, plus coarse geo from CDN headers. An app's
// allowed origins accept exact origins ("https://shop.example.com"), wildcard subdomains
// ("https://*.example.com") and "*"; an empty list accepts any origin. Credentials are never
// allowed: the SDK authenticates with the client token in the query string.
import type { FastifyReply, FastifyRequest } from 'fastify';

export const normalizeOrigin = (o: string) => o.trim().replace(/\/+$/, '').toLowerCase();

/** Validates an allowed-origin entry; returns the normalized form or null. */
export function parseOriginPattern(raw: string): string | null {
  const v = normalizeOrigin(raw);
  if (v === '*') return v;
  const m = v.match(/^(https?):\/\/(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)(:\d{1,5})?$/);
  return m ? v : null;
}

export function originAllowed(patterns: string[], origin: string | null | undefined): boolean {
  if (!patterns.length) return true;
  if (patterns.includes('*')) return true;
  if (!origin) return false;
  const o = normalizeOrigin(origin);
  for (const p of patterns) {
    if (p === o) return true;
    const star = p.indexOf('://*.');
    if (star < 0) continue;
    const scheme = p.slice(0, star + 3);
    const suffix = p.slice(star + 4);
    if (o.startsWith(scheme) && o.length > scheme.length + suffix.length && o.endsWith(suffix)) {
      const host = o.slice(scheme.length, o.length - suffix.length);
      if (/^[a-z0-9.-]+$/.test(host) && !host.startsWith('.')) return true;
    }
  }
  return false;
}

export const RUM_ALLOWED_HEADERS = 'content-type, content-encoding, x-opsvorn-rum-token';

/** Echoes the request origin when allowed (never with credentials); returns whether it is. */
export function applyRumCors(patterns: string[] | null, req: FastifyRequest, reply: FastifyReply): boolean {
  reply.header('vary', 'Origin');
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : null;
  // Unknown app (or not yet resolved): allow the browser to read the error response.
  const ok = patterns === null ? true : originAllowed(patterns, origin);
  if (ok && origin) reply.header('access-control-allow-origin', origin);
  else if (ok) reply.header('access-control-allow-origin', '*');
  return ok;
}

export function rumPreflight(patterns: string[] | null, req: FastifyRequest, reply: FastifyReply): FastifyReply {
  if (applyRumCors(patterns, req, reply)) {
    reply.header('access-control-allow-methods', 'POST, OPTIONS');
    reply.header('access-control-allow-headers', RUM_ALLOWED_HEADERS);
    reply.header('access-control-max-age', '86400');
  }
  return reply.code(204).send();
}

const COUNTRY_HEADERS = ['cf-ipcountry', 'cloudfront-viewer-country', 'x-vercel-ip-country', 'x-appengine-country', 'x-country-code'];

/** ISO country code set by a CDN or proxy in front of Opsvorn. The client IP is never stored. */
export function countryOf(headers: FastifyRequest['headers']): string | null {
  for (const name of COUNTRY_HEADERS) {
    const v = headers[name];
    const code = (Array.isArray(v) ? v[0] : v)?.trim().toUpperCase();
    if (code && /^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'T1') return code;
  }
  return null;
}
