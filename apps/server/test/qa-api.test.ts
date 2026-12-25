// Product-wide API crawl (docs/qa.md): every route Fastify registered, called as an admin, an
// anonymous caller and a viewer, on the demo workspace (scripts/qa-seed.ts):
//   - every GET as an admin, with path parameters filled from list endpoints: no 5xx, JSON that parses;
//   - every route without credentials: 401, except the routes that are public on purpose (PUBLIC);
//   - every write as a viewer: 403, except profile-scoped routes (PROFILE) and POST reads;
//   - every /api/v1 prefix belongs to an API area (shared/platform.ts API_AREAS).
// QA_SEED=core skips the pillar seeds (faster); QA_REPORT=<file> writes every result as JSON.
import { writeFileSync } from 'node:fs';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cookieOf, type QaSeed, seedQa } from '../scripts/qa-seed';
import { routeInventory } from '../src/gitops/openapi';
import { dayOf } from '../src/shared/cost';
import { findApiArea, isReadRequest } from '../src/shared/platform';
import { bootIntake, type Harness, type Json } from './intake-helpers';

/**
 * Routes that answer anonymous callers on purpose (any status but a 5xx is fine), each with the reason.
 * Patterns are tested against "METHOD /path", so ` \/x` anchors the path start.
 */
const PUBLIC: Array<[pattern: RegExp, reason: string]> = [
  [/ \/healthz$| \/api\/v1\/health$| \/ping$| \/influxdb\/(ping|health)$| \/services\/collector\/health/, 'health checks (Opsvorn, InfluxDB and Splunk HEC compatible)'],
  [/ \/api\/v1\/auth\/(setup|login|logout|status|providers|sso|oidc|saml|password)| \/sso\//, 'sign-in, single sign-on callbacks and first-run setup'],
  [/ \/api\/v1\/public\/| \/status\/| \/status-widget\/| \/status-embed\/| \/api\/v2\/| \/(history\.(rss|atom)|badge\.svg|widget\.js|embed)?$/, 'status pages (also on custom domains): pages, feeds, widgets, badges'],
  [/ \/api\/v1\/badge\//, 'monitor badges (served only for monitors on a published public page)'],
  [/:token\b|:writeKey\b/, 'the token in the path is the credential (heartbeats, push, webhooks, intake, calendars, action links)'],
  [/ \/api\/v1\/twilio\/| \/gitops\/webhooks\/| \/hooks\/rpa\/:botId$| \/v2\/enqueue$/, 'webhooks checked by signature, header token or routing key in the body'],
  [/^GET \/api\/v1\/notify\/voice\/answer$/, 'voice call scripts fetched by Plivo and Telnyx: the signed, expiring token in the query is the credential'],
  [/ \/api\/v1\/gitops\/(schema|cli)| \/api\/v1\/aws\/(cloudformation\.yaml|setup\.sh|terraform\/)| \/(rum|flags)\/v1\/[a-z]+\.m?js$| \/sdk\/| \/install\/:name$| \/opensearch\.xml$/, 'downloads: agent, runner, CLI, JSON schemas, cloud templates, SDKs'],
  [/^POST \/segment\/v1\/:type$/, 'Segment intake: the write key comes as Basic auth or in the body (unknown types answer 404 first)'],
  [/^GET \/share\/snap\/:file$/, 'published snapshot image, only until its expiry'],
  [/^OPTIONS /, 'CORS preflight of the browser and OTLP intake'],
  [/ \/drains$/, 'catch-all 404 of the log drain intake'],
  [/^(GET|DELETE) \/mcp$/, 'MCP streamable HTTP: only POST is served, GET and DELETE answer 405'],
];

// Requests to these ingestion protocols fail format validation before their own authentication.
const FORMAT_ERRORS = new Map([
  ['POST /api/:projectId/store/', 400], // The project ID must be numeric.
  ['POST /v1/opamp', 415], // OpAMP accepts protobuf, not the JSON sent by this crawl.
]);

/**
 * Writes a viewer may make on purpose: their own things, each with the reason. The handlers check
 * ownership; "keeps viewers out of other people's data" below tries them on someone else's.
 */
const PROFILE: Array<[pattern: RegExp, reason: string]> = [
  [/ \/api\/v1\/auth\//, 'own session, password, profile and second factor'],
  [/ \/api\/v1\/(contact-methods|notification-rules)\//, 'own contact methods and notification rules'],
  [/^POST \/api\/v1\/api-keys$/, 'own API keys, never above their own role'],
  [/ \/api\/v1\/schedules\/:id\/ical-url$/, 'own calendar feed of their on-call shifts'],
  [/ \/api\/v1\/oncall\/(handoffs\/:id\/read|push\/)/, 'own hand-off read state and push subscriptions'],
  [/ \/api\/v1\/notebooks\/:id\/(favorite|presence|comments)/, 'own favorites, presence and comments on notebooks'],
  [/ \/api\/v1\/(cases\/:ref\/watch|case-views)/, 'own case watches and saved case views'],
  [/ \/api\/v1\/search\/(recent|favorites|views|prefs|onboarding)/, 'own search history, favorites, views and preferences'],
  [/^(POST \/api\/v1\/errors\/saved-filters|DELETE \/api\/v1\/errors\/saved-filters\/:id)$/, 'personal saved searches'],
  [/^DELETE \/api\/v1\/explorer\/(jobs\/:id|history(\/:id)?)$/, 'cancel own query jobs or clear own history'],
  [/^(PUT|DELETE) \/api\/v1\/apps\/:id\/favorite$/, 'own app favorites'],
  [/^POST \/api\/v1\/apps\/:id\/(views|run\/:name)$/, 'apps.run records views and runs authorized queries; actions check their own permissions'],
  [/^POST \/api\/v1\/apps\/approvals\/:id\/(decide|cancel)$/, 'app requesters and approvers are checked per approval'],
  [/ \/api\/v1\/assistant\//, 'own assistant chats, summaries, investigations and notes (proposed actions re-check the role)'],
  [/^POST \/api\/v1\/workflows\/approvals\/:id$/, 'approval decisions: only the approvers a step names can decide'],
  [/ \/api\/v1\/teams\/:id/, 'team admins manage their own team (checked per team)'],
];

/** Additional queries and previews that have their own permission rules. */
const QUERY_POSTS: Array<[pattern: RegExp, reason: string]> = [
  [
    /^POST \/api\/v1\/analytics\/(insights|funnels|funnels\/why|funnels\/persons|retention|paths|experiments)$/,
    'queries with the query in the body',
  ],
  [
    /^POST \/api\/v1\/gitops\/(plan|import\/[a-z-]+)$/,
    'dry runs and conversions: nothing is saved (storing imported secrets needs an admin)',
  ],
];

/** Writes the viewer crawl leaves out: they end the viewer's own session (logout, revoke all sessions). */
const ENDS_SESSION = new Set(['POST /api/v1/auth/logout', 'DELETE /api/v1/auth/sessions']);

/** GETs that stream (Server-Sent Events) and never finish: only checked anonymously. */
const STREAMING = new Set([
  'GET /api/v1/stream',
  'GET /api/v1/logs/tail',
  'GET /api/v1/notebooks/:id/live',
  'GET /api/v1/synthetics/recorder/sessions/:id/stream',
  'GET /flags/v1/stream',
]);

/** /api/v1 prefixes outside the API areas on purpose (Datadog-compatible intake; same list as test/platform.test.ts). */
const AREA_EXEMPT = ['/check_run', '/series', '/distribution_points', '/validate', '/prom', '/ical', '/public', '/badge', '/hb'];

const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const TIMEOUT_MS = 15_000;
const FAKE_UUID = '00000000-0000-4000-8000-000000000000';

interface Route {
  method: string;
  url: string;
}

interface Result {
  as: 'admin' | 'anonymous' | 'viewer';
  route: string;
  url: string;
  status: number;
  ms: number;
  problem?: string;
}

const key = (r: Route) => `${r.method} ${r.url}`;
const matches = (list: Array<[RegExp, string]>, route: Route) => list.some(([re]) => re.test(key(route)));

let h: Harness;
let seed: QaSeed;
let viewerCookie: string;
let viewerId: string;
let routes: Route[] = [];
const results: Result[] = [];
/** What each crawl did not expect, for the report. */
const unexpectedBy: Record<string, string[]> = {};
/** Concrete URL → parsed admin GET response (lists the path parameters are filled from). */
const fetched = new Map<string, unknown>();

async function inject(method: string, url: string, cookie: string | null, body?: unknown): Promise<LightMyRequestResponse | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), TIMEOUT_MS)));
  try {
    return await Promise.race([
      h.opsvorn.app.inject({
        method: method as 'GET',
        url,
        headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        payload: body === undefined ? undefined : JSON.stringify(body),
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const isJson = (res: LightMyRequestResponse) => String(res.headers['content-type'] ?? '').includes('json');

function parseJson(res: LightMyRequestResponse): unknown {
  try {
    return JSON.parse(res.body);
  } catch {
    return undefined;
  }
}

/** The first record of a list response: the array itself, or the array property named like the URL's last segment, or any array. */
function firstRecord(data: unknown, segment: string): unknown {
  const camel = segment.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
  const arrays: unknown[][] = [];
  if (Array.isArray(data)) arrays.push(data);
  else if (data && typeof data === 'object') {
    const obj = data as Json;
    for (const k of [camel, segment, 'items', 'data', 'rows', 'results', 'list', 'entries', 'records']) if (Array.isArray(obj[k])) arrays.push(obj[k]);
    for (const v of Object.values(obj)) if (Array.isArray(v)) arrays.push(v);
    for (const v of Object.values(obj)) if (v && typeof v === 'object' && !Array.isArray(v)) for (const w of Object.values(v as Json)) if (Array.isArray(w)) arrays.push(w);
  }
  return arrays.find((a) => a.length > 0)?.[0];
}

function valueFor(record: unknown, param: string): string | undefined {
  if (typeof record === 'string' || typeof record === 'number') return String(record);
  if (!record || typeof record !== 'object') return undefined;
  const r = record as Json;
  const bare = param.replace(/Id$/, '');
  for (const k of [param, param === 'id' ? 'id' : `${bare}Id`, 'id', 'slug', 'key', 'name', bare]) {
    const v = r[k];
    if (typeof v === 'string' || typeof v === 'number') return String(v);
  }
  return undefined;
}

/** Fills `:params` from the closest list endpoint (recursively), falling back to ids that do not exist. */
async function concrete(url: string): Promise<string> {
  const parts = url.split('/');
  let out = '';
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!;
    if (!part.startsWith(':')) {
      out += `/${part}`;
      continue;
    }
    const param = part.slice(1).replace(/\(.*\)$/, '');
    let data = fetched.get(out);
    if (data === undefined && routes.some((r) => r.method === 'GET' && !r.url.includes(':') && r.url === out)) {
      const res = await inject('GET', out, h.cookie);
      data = res !== 'timeout' && res.statusCode === 200 && isJson(res) ? parseJson(res) : null;
      fetched.set(out, data);
    }
    const value = valueFor(firstRecord(data, parts[i - 1] ?? ''), param);
    out += `/${encodeURIComponent(value ?? (/id$/i.test(param) ? FAKE_UUID : 'qa-missing'))}`;
  }
  return out;
}

async function call(as: Result['as'], route: Route, cookie: string | null, url: string, body?: unknown): Promise<{ result: Result; res?: LightMyRequestResponse }> {
  const started = Date.now();
  const res = await inject(route.method, url, cookie, body);
  const result: Result = { as, route: key(route), url, status: res === 'timeout' ? 0 : res.statusCode, ms: Date.now() - started };
  if (res === 'timeout') result.problem = `no response within ${TIMEOUT_MS / 1000}s`;
  else if (res.statusCode >= 500) result.problem = `${res.statusCode} ${res.body.slice(0, 200)}`;
  results.push(result);
  return { result, res: res === 'timeout' ? undefined : res };
}

/** Signs the viewer in again (h.addUser's credentials for Vera). */
async function loginViewer(): Promise<string> {
  return cookieOf(await h.opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'vera@example.com', password: 'vera-password' } }));
}

const problems = (as: Result['as']) => results.filter((r) => r.as === as && r.problem).map((r) => `${r.route} (${r.url}) -> ${r.problem}`);

beforeAll(async () => {
  h = await bootIntake();
  seed = await seedQa({ opsvorn: h.opsvorn, cookie: h.cookie, pillars: process.env.QA_SEED !== 'core' });
  ({ id: viewerId, cookie: viewerCookie } = await h.addUser('Vera', 'viewer'));
  routes = routeInventory(h.opsvorn.app).map(({ method, url }) => ({ method, url }));
  routes = [...new Map(routes.map((r) => [key(r), r])).values()];
}, 240_000);

afterAll(async () => {
  if (process.env.QA_REPORT) {
    writeFileSync(
      process.env.QA_REPORT,
      JSON.stringify({ routes: routes.length, seedLog: seed?.log ?? [], unexpected: unexpectedBy, results }, null, 1),
    );
  }
  await seed?.close();
  await h?.close();
});

describe('API crawl', () => {
  it('registers routes through the onRoute hook', () => {
    expect(routes.length).toBeGreaterThan(1000);
    expect(routes.some((r) => key(r) === 'GET /api/v1/monitors')).toBe(true);
  });

  it('seeds the demo workspace without failures', () => {
    expect(seed.log.filter((l) => /failed/i.test(l))).toEqual([]);
  });

  it('turns away anonymous callers except on public routes', { timeout: 120_000 }, async () => {
    const unexpected: string[] = [];
    for (const route of routes) {
      const url = route.url.replace(/:([A-Za-z0-9_]+)(\([^)]*\))?/g, (_, p: string) => (/id$/i.test(p) ? FAKE_UUID : 'qa-missing'));
      const { result } = await call('anonymous', route, null, url, WRITE.has(route.method) ? {} : undefined);
      if (!result.problem && result.status !== 401 && result.status !== FORMAT_ERRORS.get(key(route)) && !matches(PUBLIC, route)) unexpected.push(`${key(route)} -> ${result.status}`);
    }
    unexpectedBy.anonymous = unexpected;
    expect(problems('anonymous')).toEqual([]);
    expect(unexpected).toEqual([]);
  });

  it('serves every GET to an admin without server errors', { timeout: 180_000 }, async () => {
    const malformed: string[] = [];
    const gets = routes.filter((r) => r.method === 'GET' && !STREAMING.has(key(r)));
    // Lists first, so detail routes can take their ids from them.
    gets.sort((a, b) => a.url.split(':').length - b.url.split(':').length || a.url.localeCompare(b.url));
    for (const route of gets) {
      const url = await concrete(route.url);
      const { res } = await call('admin', route, h.cookie, url);
      if (!res || res.statusCode !== 200) continue;
      if (isJson(res)) {
        const data = parseJson(res);
        if (data === undefined) malformed.push(`${key(route)} (${url}): invalid JSON`);
        else if (!fetched.has(url)) fetched.set(url, data);
      }
    }
    expect(problems('admin')).toEqual([]);
    expect(malformed).toEqual([]);
  });

  it('refuses writes from viewers except on their own profile', { timeout: 120_000 }, async () => {
    const unexpected: string[] = [];
    const writes = routes.filter((r) => WRITE.has(r.method) && !ENDS_SESSION.has(key(r)));
    for (const route of writes) {
      const url = await concrete(route.url);
      const body = route.method === 'DELETE' ? undefined : {};
      let { result } = await call('viewer', route, viewerCookie, url, body);
      if (result.status === 401) {
        const me = await inject('GET', '/api/v1/auth/me', viewerCookie);
        if (me !== 'timeout' && me.statusCode === 401) {
          // A profile write ended the session (revoked it): sign in again and retry once.
          results.pop();
          viewerCookie = await loginViewer();
          ({ result } = await call('viewer', route, viewerCookie, url, body));
        }
      }
      // 401 with a live session: the route takes other credentials (ingest keys, runner tokens).
      if (result.problem || result.status === 403 || result.status === 401 || result.status === FORMAT_ERRORS.get(key(route))) continue;
      if (matches(PROFILE, route) || matches(PUBLIC, route) || matches(QUERY_POSTS, route) || isReadRequest(route.method, route.url.replace(/^\/api\/v1\//, '/'))) continue;
      unexpected.push(`${key(route)} -> ${result.status}`);
    }
    unexpectedBy.viewer = unexpected;
    expect(problems('viewer')).toEqual([]);
    expect(unexpected).toEqual([]);
  });

  it("keeps viewers out of other people's data", async () => {
    const as = (cookie: string) => async (method: string, url: string, body?: unknown) => {
      const res = await inject(method, `/api/v1${url}`, cookie, body);
      if (res === 'timeout') throw new Error(`${method} ${url}: no response`);
      return { status: res.statusCode, data: parseJson(res) as Json };
    };
    const admin = as(h.cookie);
    const alan = seed.people.alan;
    const contact = firstRecord((await admin('GET', `/users/${alan.id}/contact-methods`)).data, 'contact-methods') as Json;
    const rule = firstRecord((await admin('GET', `/users/${alan.id}/notification-rules`)).data, 'notification-rules') as Json;
    const team = (await admin('POST', '/teams', { name: 'QA checkout team', members: [{ userId: alan.id, role: 'admin' }] })).data;
    const doc = (await admin('POST', '/assistant/documents', { title: 'QA runbook', markdown: 'Restart the queue workers.' })).data;
    expect([contact?.id, rule?.id, team.id, doc.id].every(Boolean)).toBe(true);

    viewerCookie = await loginViewer();
    const viewer = as(viewerCookie);
    const attempts: Array<[method: string, url: string, body?: unknown]> = [
      ['PATCH', `/contact-methods/${contact.id}`, { name: 'Hijacked' }],
      ['POST', `/contact-methods/${contact.id}/test`, {}],
      ['DELETE', `/contact-methods/${contact.id}`],
      ['POST', `/users/${alan.id}/contact-methods`, { name: 'Mine now', type: 'webhook', config: { url: 'http://127.0.0.1:9/hook' } }],
      ['DELETE', `/notification-rules/${rule.id}`],
      ['POST', '/api-keys', { name: 'Escalated', role: 'admin' }],
      ['POST', '/api-keys', { name: 'Not mine', role: 'viewer', userId: alan.id }],
      ['PATCH', `/teams/${team.id}`, { name: 'Hijacked' }],
      ['PUT', `/teams/${team.id}/members/${viewerId}`, { role: 'admin' }],
      ['PATCH', `/assistant/documents/${doc.id}`, { title: 'Hijacked' }],
      ['DELETE', `/assistant/documents/${doc.id}`],
    ];
    const allowed: string[] = [];
    for (const [method, url, body] of attempts) {
      const res = await viewer(method, url, body);
      if (res.status < 400 || res.status >= 500) allowed.push(`${method} ${url} -> ${res.status}`);
    }
    expect(allowed).toEqual([]);
    // Nothing above changed: the contact method, the rule, the team and the document are as they were.
    expect(firstRecord((await admin('GET', `/users/${alan.id}/contact-methods`)).data, 'contact-methods')).toMatchObject({ id: contact.id, name: contact.name });
    expect((await admin('GET', `/teams/${team.id}`)).data).toMatchObject({ name: 'QA checkout team' });
    expect((await admin('GET', `/assistant/documents/${doc.id}`)).data).toMatchObject({ title: 'QA runbook' });
    // Their own profile cannot raise their role.
    await viewer('PATCH', '/auth/me', { role: 'admin' });
    expect((await viewer('GET', '/auth/me')).data).toMatchObject({ role: 'viewer' });
  });

  it('puts every /api/v1 prefix in an API area', () => {
    const missing = new Set<string>();
    for (const route of routes) {
      const m = /^\/api\/v1(\/[^/]*)/.exec(route.url);
      if (!m || AREA_EXEMPT.includes(m[1]!)) continue;
      const path = route.url.slice('/api/v1'.length);
      if (!findApiArea(path)) missing.add(m[1]!);
    }
    expect([...missing].sort()).toEqual([]);
  });
});

describe('read-only report access', () => {
  it('lets read-only custom roles and scoped keys use the POSTs that only read', async () => {
    const perms = ['workspace.read', 'telemetry.read', 'logs.read', 'oncall.read', 'security.read'];
    const role = await h.api('POST', '/roles', { name: 'QA read-only analyst', permissions: perms });
    await h.api('POST', '/users', { name: 'Ana', email: 'ana@example.com', role: 'viewer', password: 'ana-password', customRoleId: role.id });
    const login = await inject('POST', '/api/v1/auth/login', null, { email: 'ana@example.com', password: 'ana-password' });
    if (login === 'timeout') throw new Error('login timed out');
    const cookie = cookieOf(login);
    const { token } = await h.api('POST', '/api-keys', { name: 'QA reader', role: 'viewer', scopes: perms });
    const to = Date.now();
    const range = { from: to - 3_600_000, to };
    const profile = { ...range, service: 'checkout', type: 'cpu' };
    const { config } = await h.api('POST', '/fleet/configs', { name: 'QA preview', kind: 'sdk', body: 'sampling_rate: 0.25' });
    const shared = await h.api('POST', '/explorer/queries', { name: 'QA report', sql: 'SELECT 1 AS n', shared: true });
    const rule = { name: 'QA log count', severity: 'medium', definition: { type: 'threshold', query: 'service:checkout', measure: 'count', operator: '>', threshold: 10, windowMinutes: 10 } };
    const reports: Record<string, object> = {
      '/logs/histogram': { ...range, step: 60_000 },
      '/logs/patterns': range,
      '/notebooks/render': {
        time: { preset: '1h' },
        cell: { type: 'query_value', title: 'CPU', options: { queries: [{ name: 'a', source: 'metrics', query: 'max:system.cpu.user{*}' }], reducer: 'max' } },
      },
      '/llm/overview': range,
      '/llm/templates': range,
      '/llm/models': range,
      '/llm/prices/match': { model: 'qa-model' },
      '/insights/analyze': { selection: { ...range, query: 'service:checkout' } },
      '/cost/values': { from: dayOf(range.from), to: dayOf(to), dimension: 'tag:team' },
      '/profiles/flamegraph': profile,
      '/profiles/diff': { a: { ...profile, version: 'v1' }, b: { ...profile, version: 'v2' } },
      '/paging/simulate': { serviceId: seed.services.checkout, severity: 'high', summary: 'QA simulation' },
      '/security/rules/backtest': { ...range, rule },
      '/appsec/rules/test': { path: '/health' },
      '/code-security/gate': { repo: 'qa/checkout', commit: '1'.repeat(40) },
      '/pipelines/test': { pipeline: {}, events: ['hello'] },
      '/sensitive-data/scan': { text: 'QA sample' },
      '/fleet/rollouts/plan': { configId: config.id, strategy: { canary: 0, batches: 1 } },
      '/dashboards/widget-data': { ...range, widget: { type: 'sql', layout: { x: 0, y: 0, w: 6, h: 5 }, options: { queryId: shared.id } } },
      [`/explorer/queries/${shared.id}/run`]: {},
    };
    for (const headers of [{ cookie }, { authorization: `Bearer ${token}` }]) {
      for (const [path, payload] of Object.entries(reports)) {
        const res = await h.opsvorn.app.inject({ method: 'POST', url: `/api/v1${path}`, payload, headers });
        expect(res.statusCode, `${'cookie' in headers ? 'role' : 'key'}: ${path} ${res.statusCode === 200 ? '' : res.body.slice(0, 180)}`).toBe(200);
        if (path === '/dashboards/widget-data') expect(res.json().data.rows).toEqual([[1]]);
        if (path === '/notebooks/render') expect(res.json().data.kind).toBe('query');
      }
      for (const path of ['/dashboards', '/fleet/rollouts', '/pipelines', '/llm/prices']) {
        const res = await h.opsvorn.app.inject({ method: 'POST', url: `/api/v1${path}`, payload: {}, headers });
        expect(res.statusCode, path).toBe(403);
      }
    }
  });
});
