// Shared fixtures for the RUM tests: an in-memory Opsvorn with an owner session, a way to post SDK
// batches to the public intake or straight into the store, and builders for wire events.
import { randomBytes } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { createOpsvorn } from '../src/app';
import type { Config } from '../src/config';
import type { RumApp } from '../src/shared/rum';
import { rumAppByToken } from '../src/telemetry/rum/apps';
import { ingestRumBatch, type RumIngestMeta, type RumIngestResult } from '../src/telemetry/rum/ingest';
import { rumBatchSchema } from '../src/telemetry/rum/wire';

export type Json = Record<string, any>;
type Role = 'admin' | 'responder' | 'viewer';

export const UA = {
  chromeMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  firefoxLinux: 'Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0',
  safariIphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Mobile/15E148 Safari/604.1',
  synthetics: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/124.0.0.0 Safari/537.36 opsvorn-synthetics/1.0',
};

export interface IntakeOptions {
  headers?: Record<string, string>;
  /** Send the token in the X-Opsvorn-RUM-Token header instead of the query string. */
  viaHeader?: boolean;
  /** Content type of a non-Buffer payload; the SDK sends text/plain. */
  contentType?: string;
}

export interface RumHarness {
  opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  /** Owner session cookie. */
  cookie: string;
  /** JSON call to /api/v1 as the owner (or another session); throws on HTTP errors. */
  api<T = Json>(method: string, path: string, body?: unknown, cookie?: string): Promise<T>;
  apiRaw(method: string, path: string, body?: unknown, cookie?: string): Promise<LightMyRequestResponse>;
  createApp(input: Json): Promise<RumApp>;
  /** Posts a batch to the public intake the way the SDK does. */
  intake(token: string | null, payload: unknown, opts?: IntakeOptions): Promise<LightMyRequestResponse>;
  /** Stores a batch directly (fixed clock, backfills), bypassing HTTP. */
  ingest(app: RumApp, batch: Json, meta?: RumIngestMeta): Promise<RumIngestResult>;
  addUser(name: string, role: Role): Promise<{ id: string; cookie: string }>;
  close(): Promise<void>;
}

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

export async function bootRum(overrides: Partial<Config> = {}): Promise<RumHarness> {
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
    return res.json() as T;
  }

  return {
    opsvorn,
    cookie: ownerCookie,
    api,
    apiRaw,
    createApp: (input) => api<RumApp>('POST', '/rum/apps', input),
    intake(token, payload, opts = {}) {
      const query = token && !opts.viaHeader ? `?token=${encodeURIComponent(token)}` : '';
      const body = Buffer.isBuffer(payload) || typeof payload === 'string' ? payload : JSON.stringify(payload);
      return opsvorn.app.inject({
        method: 'POST',
        url: `/rum/v1/events${query}`,
        payload: body,
        headers: {
          'content-type': opts.contentType ?? 'text/plain;charset=UTF-8',
          ...(token && opts.viaHeader ? { 'x-opsvorn-rum-token': token } : {}),
          ...opts.headers,
        },
      });
    },
    async ingest(app, batch, meta = {}) {
      const row = await rumAppByToken(opsvorn.ctx, app.clientToken);
      if (!row) throw new Error(`unknown RUM app ${app.name}`);
      return ingestRumBatch(opsvorn.ctx, row, rumBatchSchema.parse(batch), meta);
    },
    async addUser(name, role) {
      const email = `${name.toLowerCase()}@example.com`;
      const password = `${name.toLowerCase()}-password`;
      const { user } = await api<{ user: { id: string } }>('POST', '/users', { name, email, role, password });
      const res = await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
      return { id: user.id, cookie: cookieOf(res) };
    },
    close: () => opsvorn.close(),
  };
}

// ------------------------------------------------------------------ wire events

export const newSessionId = () => randomBytes(16).toString('hex');
export const newViewId = () => randomBytes(8).toString('hex');
export const traceId = () => randomBytes(16).toString('hex');

/** Builds the events of one page view of a session, as the SDK sends them. */
export function page(sessionId: string, url: string, opts: { viewId?: string; name?: string; referrer?: string } = {}) {
  const viewId = opts.viewId ?? newViewId();
  const base = (ts: number, attributes?: Json) => ({
    ts,
    session_id: sessionId,
    view_id: viewId,
    view: { url, ...(opts.name ? { name: opts.name } : {}), ...(opts.referrer ? { referrer: opts.referrer } : {}) },
    ...(attributes ? { attributes } : {}),
  });
  return {
    sessionId,
    viewId,
    url,
    view: (ts: number, fields: Json = {}) => ({ type: 'view', ...base(ts), loading_type: 'initial_load', ...fields }),
    action: (ts: number, action: Json, attributes?: Json) => ({ type: 'action', ...base(ts, attributes), action: { type: 'click', ...action } }),
    error: (ts: number, error: Json, attributes?: Json) => ({ type: 'error', ...base(ts, attributes), error: { source: 'source', ...error } }),
    resource: (ts: number, resource: Json) => ({ type: 'resource', ...base(ts), resource: { type: 'fetch', ...resource } }),
    longTask: (ts: number, duration: number) => ({ type: 'long_task', ...base(ts), long_task: { duration } }),
  };
}

/** A batch envelope. Without `sent_at` the server applies no clock-skew correction. */
export function batch(events: Json[], extra: Json = {}): Json {
  return { sdk: 'opsvorn-rum-js/test', events, ...extra };
}

/** A Chrome-style stack whose top frame is `fn` in `file`. */
export const stack = (message: string, fn: string, file: string, line = 10, col = 5) =>
  `TypeError: ${message}\n    at ${fn} (${file}:${line}:${col})\n    at HTMLButtonElement.onclick (https://shop.example.com/assets/app.js:1:200)`;
