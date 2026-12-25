// Shared helpers for the APM tests: span builders and app boot/login.
import type { LightMyRequestResponse } from 'fastify';
import { createOpsvorn } from '../src/app';
import type { SpanInput } from '../src/telemetry/types';

let counter = 0;

/** Deterministic, unique lowercase hex id of `len` characters. */
export function hexId(len: number, seed?: number): string {
  const n = seed ?? ++counter;
  let out = '';
  let x = (n * 2654435761 + 0x9e3779b9) >>> 0;
  while (out.length < len) {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    out += x.toString(16).padStart(8, '0');
  }
  out = out.slice(0, len);
  return /^0+$/.test(out) ? `1${out.slice(1)}` : out;
}

export const newTraceId = () => hexId(32);
export const newSpanId = () => hexId(16);

export function span(p: Partial<SpanInput> & Pick<SpanInput, 'service'>): SpanInput {
  return {
    traceId: p.traceId ?? newTraceId(),
    spanId: p.spanId ?? newSpanId(),
    parentSpanId: p.parentSpanId ?? null,
    service: p.service,
    name: p.name ?? 'op',
    resource: p.resource ?? null,
    kind: p.kind ?? 'internal',
    startUs: p.startUs ?? (Date.now() - 60_000) * 1000,
    durationUs: p.durationUs ?? 10_000,
    status: p.status ?? 'unset',
    statusMessage: p.statusMessage ?? null,
    env: p.env === undefined ? 'prod' : p.env,
    host: p.host ?? 'host-1',
    version: p.version ?? null,
    attributes: p.attributes ?? {},
    resourceAttributes: p.resourceAttributes ?? {},
    events: p.events ?? [],
    links: p.links ?? [],
  };
}

export type Opsvorn = Awaited<ReturnType<typeof createOpsvorn>>;

export interface Session {
  opsvorn: Opsvorn;
  cookie: string;
  call(method: string, url: string, opts?: { body?: unknown; cookie?: string | null }): Promise<LightMyRequestResponse>;
  ok<T = any>(method: string, url: string, opts?: { body?: unknown; cookie?: string | null }): Promise<T>;
  login(email: string, password: string): Promise<string>;
  addUser(name: string, role: 'admin' | 'responder' | 'viewer'): Promise<{ id: string; cookie: string }>;
}

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

/** Boots an in-memory Opsvorn (or one on `databaseUrl`) and signs up the owner. */
export async function bootApm(databaseUrl = process.env.OPSVORN_TEST_DATABASE_URL): Promise<Session> {
  const opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error', ...(databaseUrl ? { databaseUrl } : {}) });
  const call: Session['call'] = (method, url, opts = {}) =>
    opsvorn.app.inject({
      method: method as 'GET',
      url: url.startsWith('/api/') ? url : `/api/v1${url}`,
      payload: opts.body as string | undefined,
      headers: opts.cookie === null ? {} : { cookie: opts.cookie ?? session.cookie },
    });
  const session: Session = {
    opsvorn,
    cookie: '',
    call,
    async ok(method, url, opts) {
      const res = await call(method, url, opts);
      if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
      return res.json();
    },
    async login(email, password) {
      const res = await call('POST', '/auth/login', { body: { email, password }, cookie: null });
      return cookieOf(res);
    },
    async addUser(name, role) {
      const email = `${name.toLowerCase()}@example.com`;
      const password = `${name.toLowerCase()}-password`;
      const { user } = await session.ok('POST', '/users', { body: { name, email, role, password } });
      return { id: user.id, cookie: await session.login(email, password) };
    },
  };
  const res = await call('POST', '/auth/setup', {
    body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
    cookie: null,
  });
  if (res.statusCode !== 200) throw new Error(`setup failed: ${res.statusCode} ${res.body}`);
  session.cookie = cookieOf(res);
  return session;
}
