// Shared fixtures for the dashboard sharing tests: an in-memory Opsvorn with an owner, a responder and a
// viewer, a fake SMTP server that keeps every message, a fake query engine, three monitors, the
// "Checkout overview" dashboard and clients for the API and the public share API.
import net, { type AddressInfo } from 'node:net';
import type { LightMyRequestResponse } from 'fastify';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { PUBLIC_RATE_LIMITS } from '../src/dashshare/public';
import { monitors } from '../src/db/schema';
import type { Dashboard } from '../src/shared/dashboards';
import { setTelemetryQueryOverride } from '../src/telemetry/query';

export type Json = Record<string, any>;
export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface CallOptions {
  headers?: Record<string, string>;
  ip?: string;
}

export interface ShareCall extends CallOptions {
  method?: Method;
  body?: unknown;
  /** Access token sent in the x-opsvorn-share-access header. */
  access?: string;
  cookie?: string;
}

export interface DashshareHarness {
  opsvorn: Opsvorn;
  /** Session cookies of Olive (owner), Rita (responder) and Vic (viewer). */
  owner: string;
  ownerId: string;
  rita: string;
  viewer: string;
  /** Every message the fake SMTP server was given, lines joined with `\n`. */
  mails: string[];
  /** Metric expressions the fake query engine ran. */
  seen: string[];
  /** A request to /api/v1 (or to a /share/ URL as is). */
  call(method: Method, url: string, cookie: string | null, body?: unknown, o?: CallOptions): Promise<LightMyRequestResponse>;
  /** JSON of a successful call; throws on HTTP errors. */
  ok<T = Json>(method: Method, url: string, body?: unknown, cookie?: string): Promise<T>;
  /** The error message of a call that must fail with `status`. */
  errorOf(method: Method, url: string, body: unknown, status?: number, cookie?: string): Promise<string>;
  /** A call to the public share API of a link (no session). */
  share(token: string, path?: string, o?: ShareCall): Promise<LightMyRequestResponse>;
  newDashboard(extra?: Json): Promise<Dashboard>;
  /** Saves a dashboard the way the editor does: the full body with the `updatedAt` it was loaded with. */
  save(id: string, patch: Json, cookie?: string): Promise<Dashboard>;
  /** The message sent to `to`, with quoted-printable soft breaks and `=3D` decoded. */
  mailTo(to: string): string | undefined;
  /** The port of a local address nothing listens on. */
  closedPort(): Promise<number>;
  close(): Promise<void>;
}

export const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

export const dashBody = (extra: Json = {}) => ({
  title: 'Checkout overview',
  description: 'Latency, errors and monitors of checkout',
  tags: ['checkout'],
  defaultRange: '1h',
  variables: [{ name: 'env', tag: 'env', source: 'metrics', metric: 'checkout.latency', default: 'prod' }],
  widgets: [
    {
      id: 'lat',
      type: 'timeseries',
      title: 'Latency on $env',
      layout: { x: 0, y: 0, w: 6, h: 4 },
      options: { queries: [{ name: 'a', source: 'metrics', query: 'avg:checkout.latency{env:$env}' }] },
    },
    {
      id: 'peak',
      type: 'query_value',
      title: 'Peak latency',
      layout: { x: 6, y: 0, w: 3, h: 4 },
      options: { queries: [{ name: 'a', source: 'metrics', query: 'max:checkout.latency{env:$env}' }], reducer: 'max' },
    },
    {
      id: 'logs',
      type: 'log_stream',
      title: 'Errors',
      layout: { x: 0, y: 4, w: 12, h: 5 },
      options: { query: 'service:checkout status:error', columns: ['service', 'host'], limit: 20 },
    },
    { id: 'mon', type: 'monitor_summary', title: 'Checkout monitors', layout: { x: 0, y: 9, w: 6, h: 4 }, options: { query: 'checkout', display: 'both' } },
    { id: 'readme', type: 'note', title: 'About', layout: { x: 6, y: 9, w: 6, h: 3 }, options: { text: 'Owned by the **payments** team.', align: 'left', color: 'none' } },
  ],
  ...extra,
});

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

/** A tiny SMTP server that keeps every message it is given. */
export function fakeSmtp(mails: string[]): net.Server {
  return net.createServer((socket) => {
    let data = false;
    let buf = '';
    let message = '';
    socket.write('220 fake ESMTP\r\n');
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (data) {
          if (line === '.') {
            data = false;
            mails.push(message);
            message = '';
            socket.write('250 queued\r\n');
          } else message += `${line}\n`;
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') socket.write('250 fake\r\n');
        else if (cmd === 'DATA') {
          data = true;
          socket.write('354 go ahead\r\n');
        } else if (cmd === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
    socket.on('error', () => undefined);
  });
}

export const listen = async (server: net.Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

/**
 * Boots an in-memory Opsvorn, or one on `OPSVORN_TEST_DATABASE_URL` (an empty Postgres database per
 * test file), and signs in an owner, a responder and a viewer.
 */
export async function bootDashshare(databaseUrl = process.env.OPSVORN_TEST_DATABASE_URL || undefined): Promise<DashshareHarness> {
  const mails: string[] = [];
  const seen: string[] = [];
  const smtp = fakeSmtp(mails);
  const smtpPort = await listen(smtp);
  const limits = structuredClone(PUBLIC_RATE_LIMITS);

  // port 0: browser renders need the server's own port, so they fail fast and fall back to SVG.
  // The explicit values keep a developer's DATABASE_URL and browser out of the test.
  const opsvorn = await createOpsvorn({ dataDir: ':memory:', databaseUrl, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error', port: 0, browserExecutablePath: undefined });

  const call = (method: Method, url: string, cookie: string | null, body?: unknown, o: CallOptions = {}) =>
    opsvorn.app.inject({
      method,
      url: url.startsWith('/share/') ? url : `/api/v1${url}`,
      payload: body as string | undefined,
      headers: { ...(cookie ? { cookie } : {}), ...o.headers },
      ...(o.ip ? { remoteAddress: o.ip } : {}),
    });

  const setup = await call('POST', '/auth/setup', null, { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.statusCode} ${setup.body}`);
  const owner = cookieOf(setup);
  const ownerId = (setup.json() as { user: { id: string } }).user.id;

  async function ok<T = Json>(method: Method, url: string, body?: unknown, cookie = owner): Promise<T> {
    const res = await call(method, url, cookie, body);
    if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
    return (res.statusCode === 204 ? {} : res.json()) as T;
  }

  async function errorOf(method: Method, url: string, body: unknown, status = 400, cookie = owner): Promise<string> {
    const res = await call(method, url, cookie, body);
    if (res.statusCode !== status) throw new Error(`${method} ${url}: expected ${status}, got ${res.statusCode} ${res.body.slice(0, 400)}`);
    return (res.json() as { error: string }).error;
  }

  const login = async (name: string, role: 'responder' | 'viewer') => {
    const email = `${name.toLowerCase()}@example.com`;
    const password = `${name.toLowerCase()}-password`;
    await ok('POST', '/users', { name, email, password, role });
    return cookieOf(await call('POST', '/auth/login', null, { email, password }));
  };
  const rita = await login('Rita', 'responder');
  const viewer = await login('Vic', 'viewer');
  await ok('PUT', '/settings', { smtp: { host: '127.0.0.1', port: smtpPort, secure: false, from: 'opsvorn@example.com' } });
  // Many page loads come from one test address.
  PUBLIC_RATE_LIMITS.page = { max: 100_000, windowMs: 60_000 };

  await opsvorn.ctx.db.insert(monitors).values([
    { name: 'Checkout API', type: 'http', status: 'up', lastLatencyMs: 120 },
    { name: 'Checkout DB', type: 'tcp', status: 'down' },
    { name: 'Search', type: 'http', status: 'up' },
  ]);
  setTelemetryQueryOverride(async (_ctx, q, range) => {
    seen.push(q.query);
    return {
      series: [
        {
          group: {},
          label: q.query,
          points: [
            [range.from, 1],
            [range.to, 2],
          ],
        },
      ],
      warnings: [],
    };
  });

  return {
    opsvorn,
    owner,
    ownerId,
    rita,
    viewer,
    mails,
    seen,
    call,
    ok,
    errorOf,
    share: (token, path = '', o = {}) =>
      opsvorn.app.inject({
        method: o.method ?? (o.body === undefined ? 'GET' : 'POST'),
        url: `/share/api/d/${token}${path}`,
        payload: o.body as string | undefined,
        headers: { ...(o.access ? { 'x-opsvorn-share-access': o.access } : {}), ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers },
        ...(o.ip ? { remoteAddress: o.ip } : {}),
      }),
    newDashboard: (extra = {}) => ok<Dashboard>('POST', '/dashboards', dashBody(extra)),
    async save(id, patch, cookie = owner) {
      const d = await ok<Dashboard>('GET', `/dashboards/${id}`, undefined, cookie);
      const body = { title: d.title, description: d.description, tags: d.tags, defaultRange: d.defaultRange, variables: d.variables, widgets: d.widgets };
      return ok<Dashboard>('PUT', `/dashboards/${id}`, { ...body, ...patch, updatedAt: d.updatedAt }, cookie);
    },
    mailTo: (to) =>
      mails
        .find((m) => m.includes(`To: ${to}`))
        ?.replace(/=\r?\n/g, '')
        .replace(/=3D/g, '='),
    async closedPort() {
      const server = net.createServer();
      const port = await listen(server);
      await new Promise((resolve) => server.close(resolve));
      return port;
    },
    async close() {
      setTelemetryQueryOverride(null);
      Object.assign(PUBLIC_RATE_LIMITS, limits);
      await opsvorn.close();
      await new Promise((resolve) => smtp.close(resolve));
    },
  };
}
