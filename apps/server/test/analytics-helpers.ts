// Shared fixtures for the product analytics tests: an in-memory Opsvorn with an owner session, a
// client for the Segment-compatible endpoints, and a direct loader for hand-built datasets.
import type { LightMyRequestResponse } from 'fastify';
import { createOpsvorn } from '../src/app';
import type { Config } from '../src/config';
import { ingestMessages, type IngestResult } from '../src/telemetry/analytics/ingest';
import { normalizeMessage, type NormalizedMessage } from '../src/telemetry/analytics/segment';
import type { AnalyticsSource } from '../src/telemetry/analytics/types';

export type Json = Record<string, any>;
type Role = 'admin' | 'responder' | 'viewer';

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/** Midnight UTC `days` days ago: a fixed origin for datasets that must fall inside default ranges. */
export const dayStart = (daysAgo: number, now = Date.now()) => Math.floor(now / DAY) * DAY - daysAgo * DAY;

export interface SegmentCall {
  /** Sent as HTTP Basic `writeKey:` (analytics-node, mobile and server libraries). */
  basic?: string;
  headers?: Record<string, string>;
  contentType?: string;
}

export interface AnalyticsHarness {
  opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  cookie: string;
  api<T = Json>(method: string, path: string, body?: unknown, cookie?: string): Promise<T>;
  apiRaw(method: string, path: string, body?: unknown, cookie?: string): Promise<LightMyRequestResponse>;
  addUser(name: string, role: Role): Promise<{ id: string; cookie: string }>;
  createSource(input?: Json): Promise<AnalyticsSource>;
  /** POSTs to a Segment-compatible endpoint, e.g. `batch` or `t` (under /segment/v1/). */
  segment(path: string, body: unknown, call?: SegmentCall): Promise<LightMyRequestResponse>;
  /** Normalizes and stores messages directly (each keeps its own `timestamp`). */
  load(messages: Json[], sourceId?: string | null): Promise<IngestResult>;
  close(): Promise<void>;
}

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

export async function bootAnalytics(overrides: Partial<Config> = {}): Promise<AnalyticsHarness> {
  const opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error', ...overrides });
  const setup = await opsvorn.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.statusCode} ${setup.body}`);
  const ownerCookie = cookieOf(setup);

  const apiRaw = (method: string, path: string, body?: unknown, cookie = ownerCookie) =>
    opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${path}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });

  async function api<T = Json>(method: string, path: string, body?: unknown, cookie = ownerCookie): Promise<T> {
    const res = await apiRaw(method, path, body, cookie);
    if (res.statusCode >= 400) throw new Error(`${method} ${path} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
    return (res.body ? res.json() : undefined) as T;
  }

  return {
    opsvorn,
    cookie: ownerCookie,
    api,
    apiRaw,
    async addUser(name, role) {
      const email = `${name.toLowerCase()}@example.com`;
      const password = `${name.toLowerCase()}-password`;
      const { user } = await api<{ user: { id: string } }>('POST', '/users', { name, email, role, password });
      const res = await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
      return { id: user.id, cookie: cookieOf(res) };
    },
    createSource: (input = {}) => api<AnalyticsSource>('POST', '/analytics/sources', { name: 'Shop backend', kind: 'server', ...input }),
    segment(path, body, call = {}) {
      const payload = Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body);
      return opsvorn.app.inject({
        method: 'POST',
        url: `/segment/v1/${path}`,
        payload,
        headers: {
          'content-type': call.contentType ?? 'application/json',
          ...(call.basic !== undefined ? { authorization: `Basic ${Buffer.from(`${call.basic}:`).toString('base64')}` } : {}),
          ...call.headers,
        },
      });
    },
    async load(messages, sourceId = null) {
      const receivedAt = Date.now();
      const normalized: NormalizedMessage[] = [];
      for (const raw of messages) {
        const res = normalizeMessage(raw, { receivedAt, dedupScope: 'test' });
        if (!res.ok) throw new Error(`invalid test message: ${res.error} (${JSON.stringify(raw)})`);
        normalized.push(res.message);
      }
      return ingestMessages(opsvorn.ctx, normalized, { sourceId, receivedAt });
    },
    close: () => opsvorn.close(),
  };
}

// ------------------------------------------------------------------ message builders

/** A user id, or explicit ids (an anonymous visitor, or both while logging in). */
export type Who = string | { userId?: string; anonymousId?: string };

const idsOf = (who: Who) => (typeof who === 'string' ? { userId: who } : who);
const iso = (ts: number) => new Date(ts).toISOString();

export const track = (who: Who, event: string, ts: number, properties: Json = {}, extra: Json = {}): Json => ({
  type: 'track',
  event,
  properties,
  timestamp: iso(ts),
  ...idsOf(who),
  ...extra,
});

export const pageview = (who: Who, path: string, ts: number, extra: Json = {}): Json => ({
  type: 'page',
  properties: { path, url: `https://shop.example.com${path}` },
  timestamp: iso(ts),
  ...idsOf(who),
  ...extra,
});

export const identify = (who: Who, traits: Json, ts: number, extra: Json = {}): Json => ({
  type: 'identify',
  traits,
  timestamp: iso(ts),
  ...idsOf(who),
  ...extra,
});
