// Google Cloud push endpoints end to end: POST /gcp/logs and /gcp/events (Pub/Sub push with the
// ingest key in the URL, acknowledgement rules, OIDC push tokens), the gcp-monitoring alert
// webhook and the statistics of GET /api/v1/gcp/overview.
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GcpOverview } from '../src/shared/gcp';
import { signJwt } from '../src/telemetry/gcp/auth';
import { setGoogleJwksFetcher } from '../src/telemetry/gcp/oidc';
import { PUSH_KEY_MESSAGE } from '../src/telemetry/gcp/push-auth';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { stores } from './intake-stores';

vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));

type Obj = Record<string, unknown>;
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/gcp/${name}`, import.meta.url), 'utf8')) as Record<string, Obj>;
const E = fixture('log-entries.json');
const N = fixture('notifications.json');
const DAY = 86_400_000;
const FIXTURE_TIME = Date.parse('2026-12-11T10:00:00Z');

let h: Harness;

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
});

beforeEach(() => stores.reset());

let nextId = 1;
const wrapper = (data: unknown, attributes?: Record<string, string>) => ({
  message: {
    ...(data === null ? {} : { data: Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)).toString('base64') }),
    ...(attributes ? { attributes } : {}),
    messageId: String(nextId++),
    publishTime: new Date().toISOString(),
  },
  subscription: 'projects/my-proj/subscriptions/opsvorn',
});

/** A Pub/Sub push request: the key in the URL, as a push subscription sends it. */
const push = (path: string, body: unknown, headers: Record<string, string> = {}, key: string | null = h.key) =>
  h.send('POST', key ? `${path}?api_key=${key}` : path, typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body), {
    key: null,
    headers: { 'content-type': 'application/json', ...headers },
  });

const counts = (res: { headers: Record<string, unknown> }) => [Number(res.headers['x-opsvorn-records-accepted']), Number(res.headers['x-opsvorn-records-rejected'])];

const changeEvents = async () =>
  (await h.api<{ events: Json[] }>('GET', `/events?from=${FIXTURE_TIME - 2 * DAY}&to=${Math.max(Date.now(), FIXTURE_TIME) + DAY}&limit=1000`)).events.filter((e) => e.source === 'gcp');

describe('POST /gcp/logs', () => {
  it('acknowledges a push with 204 and stores the LogEntry', async () => {
    const res = await push('/gcp/logs', wrapper(E.cloud_run_request));
    expect(res.statusCode).toBe(204);
    expect(counts(res)).toEqual([1, 0]);
    expect(res.headers['x-opsvorn-error']).toBeUndefined();
    expect(stores.logs).toHaveLength(1);
    expect(stores.logs[0]).toMatchObject({
      source: 'gcp.cloud_run_revision',
      service: 'web',
      status: 'error',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: 'a3ce929d0e0e4736',
      tags: { project_id: 'my-proj', resource_type: 'cloud_run_revision', region: 'us-central1' },
    });
  });

  it('reads the key from a key header when Authorization carries the Pub/Sub token', async () => {
    const jwt = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from('{"aud":"x"}').toString('base64url')}.c2ln`;
    const res = await push('/gcp/logs', wrapper(E.gce_syslog), { authorization: `Bearer ${jwt}`, 'x-opsvorn-key': h.key }, null);
    expect(res.statusCode).toBe(204);
    expect(stores.logs.map((l) => l.source)).toEqual(['gcp.gce_instance']);
  });

  it('requires a valid ingest key (401, so Pub/Sub retries)', async () => {
    const missing = await push('/gcp/logs', wrapper(E.gce_syslog), {}, null);
    expect(missing.statusCode).toBe(401);
    expect(missing.json().error).toBe(PUSH_KEY_MESSAGE);
    const wrong = await push('/gcp/logs', wrapper(E.gce_syslog), {}, 'not-a-key');
    expect(wrong.statusCode).toBe(401);
    expect(stores.logs).toHaveLength(0);
  });

  it('accepts gzip bodies, arrays of push requests and unwrapped (no-wrapper) deliveries', async () => {
    const batch = gzipSync(JSON.stringify([wrapper(E.gke_container), wrapper(E.cloudsql)]));
    const gz = await push('/gcp/logs', batch, { 'content-encoding': 'gzip' });
    expect(gz.statusCode).toBe(204);
    expect(counts(gz)).toEqual([2, 0]);

    const raw = await push('/gcp/logs', JSON.stringify(E.cloud_function), {
      'x-goog-pubsub-message-id': '42',
      'x-goog-pubsub-subscription-name': 'projects/my-proj/subscriptions/opsvorn-unwrapped',
    });
    expect(raw.statusCode).toBe(204);
    expect(stores.logs.map((l) => l.source)).toEqual(['gcp.k8s_container', 'gcp.cloudsql_database', 'gcp.cloud_function']);
  });

  it('acknowledges messages that can never be stored, and says why', async () => {
    const empty = await push('/gcp/logs', wrapper(null));
    expect(empty.statusCode).toBe(204);
    expect(counts(empty)).toEqual([0, 1]);
    expect(empty.headers['x-opsvorn-error']).toBe('Message without data');

    const encoding = await push('/gcp/logs', 'whatever', { 'content-encoding': 'compress' });
    expect(encoding.statusCode).toBe(204);
    expect(counts(encoding)).toEqual([0, 1]);
    expect(encoding.headers['x-opsvorn-error']).toMatch(/Unsupported Content-Encoding "compress"/);

    const badGzip = await push('/gcp/logs', Buffer.from([0x1f, 0x8b, 1, 2, 3]), { 'content-encoding': 'gzip' });
    expect(badGzip.statusCode).toBe(204);
    expect(badGzip.headers['x-opsvorn-error']).toMatch(/^Invalid gzip body/);
  });

  it('does not acknowledge while storage is down (503 + Retry-After)', async () => {
    stores.mode = 'throw';
    const res = await push('/gcp/logs', wrapper(E.gce_syslog));
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.json().error).toMatch(/temporarily unavailable/);
  });

  it('turns admin activity audit logs into change events, once per operation', async () => {
    const first = await push('/gcp/logs', wrapper(E.audit_cloud_run_deploy));
    expect(first.statusCode).toBe(204);
    const again = await push('/gcp/logs', wrapper(E.audit_cloud_run_deploy_last));
    expect(again.statusCode).toBe(204);
    await push('/gcp/logs', wrapper(E.audit_read));
    const deploys = (await changeEvents()).filter((e) => e.title === 'google.cloud.run.v1.Services.ReplaceService on services/web');
    expect(deploys).toHaveLength(1);
    expect(deploys[0]).toMatchObject({ kind: 'deployment', service: 'web', author: 'dev@example.com', tags: { project_id: 'my-proj' } });
    // Every audit entry is also stored as a log.
    expect(stores.logs).toHaveLength(3);
  });
});

describe('POST /gcp/events', () => {
  it('Cloud Deploy rollouts become deployment change events', async () => {
    const res = await push('/gcp/events', wrapper(null, N.cloud_deploy_succeed as Record<string, string>));
    expect(res.statusCode).toBe(204);
    expect(counts(res)).toEqual([1, 0]);
    expect(stores.logs[0]).toMatchObject({ message: 'Cloud Deploy Rollout rel-42-to-prod-0001: Succeed (target prod)', service: 'web-pipe', env: 'prod' });
    const [ev] = (await changeEvents()).filter((e) => e.title === 'Deployed web-pipe rel-42 to prod');
    expect(ev).toMatchObject({ kind: 'deployment', service: 'web-pipe', env: 'prod', version: 'rel-42' });
  });

  it('Cloud Build results and Monitoring incidents', async () => {
    const res = await push('/gcp/events', [
      wrapper(N.cloud_build, { buildId: String(N.cloud_build!.id), status: 'FAILURE' }),
      wrapper(N.monitoring_open),
      wrapper(N.monitoring_closed),
    ]);
    expect(res.statusCode).toBe(204);
    expect(counts(res)).toEqual([3, 0]);
    expect(stores.logs.map((l) => l.status)).toEqual(['error', 'error', 'info']);
    const titles = (await changeEvents()).map((e) => `${e.kind}: ${e.title}`);
    expect(titles).toEqual(expect.arrayContaining(['custom: Cloud Build deploy-web failed (a1b2c3d)', 'alert: Triggered: High CPU', 'alert: Resolved: High CPU']));
  });
});

describe('Pub/Sub OIDC push tokens', () => {
  const AUD = 'https://opsvorn.test/gcp/logs';
  const SA = 'opsvorn-push@my-proj.iam.gserviceaccount.com';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = async () => ({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }], maxAgeMs: null });
  const token = (over: Obj = {}) => {
    const t = Math.floor(Date.now() / 1000);
    return signJwt({ iss: 'https://accounts.google.com', aud: AUD, email: SA, email_verified: true, sub: '42', iat: t, exp: t + 3600, ...over }, privateKey, 'k1');
  };
  const withToken = (jwt: string | null, key: string | null = h.key) =>
    push('/gcp/logs', wrapper(E.gce_syslog), jwt ? { authorization: `Bearer ${jwt}` } : {}, key);

  beforeAll(() => {
    process.env.OPSVORN_GCP_PUSH_AUDIENCE = AUD;
    process.env.OPSVORN_GCP_PUSH_SERVICE_ACCOUNT = SA;
    setGoogleJwksFetcher(jwks);
  });

  afterEach(() => setGoogleJwksFetcher(jwks));

  afterAll(() => {
    delete process.env.OPSVORN_GCP_PUSH_AUDIENCE;
    delete process.env.OPSVORN_GCP_PUSH_SERVICE_ACCOUNT;
    setGoogleJwksFetcher(null);
  });

  it('accepts pushes with a valid token for the configured audience and service account', async () => {
    const res = await withToken(token());
    expect(res.statusCode).toBe(204);
    expect(stores.logs).toHaveLength(1);
  });

  it('rejects pushes without a token, with a bad token or without the ingest key', async () => {
    const none = await withToken(null);
    expect(none.statusCode).toBe(401);
    expect(none.json().error).toMatch(/^Missing Pub\/Sub OIDC token/);

    const aud = await withToken(token({ aud: 'https://elsewhere.example.com' }));
    expect(aud.statusCode).toBe(401);
    expect(aud.json().error).toBe('Invalid Pub/Sub OIDC token: The token is for another audience');

    const account = await withToken(token({ email: 'someone@my-proj.iam.gserviceaccount.com' }));
    expect(account.json().error).toBe('Invalid Pub/Sub OIDC token: The token is from a service account this workspace does not accept');

    const expired = await withToken(token({ iat: 1_700_000_000, exp: 1_700_003_600 }));
    expect(expired.json().error).toBe('Invalid Pub/Sub OIDC token: Token expired');

    const noKey = await withToken(token(), null);
    expect(noKey.statusCode).toBe(401);
    expect(noKey.json().error).toBe(PUSH_KEY_MESSAGE);
    expect(stores.logs).toHaveLength(0);
  });

  it("asks Pub/Sub to retry when Google's keys can't be fetched", async () => {
    setGoogleJwksFetcher(async () => {
      throw new Error('getaddrinfo ENOTFOUND www.googleapis.com');
    });
    const res = await withToken(token());
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.json().error).toBe("Could not fetch Google's signing keys: getaddrinfo ENOTFOUND www.googleapis.com");
  });

  it('reports the settings and token counts in the overview', async () => {
    await withToken(token());
    await withToken('eyJhbGciOiJSUzI1NiIsImtpZCI6ImsxIn0.e30.c2ln');
    const { oidc, push: stats } = await h.api<GcpOverview>('GET', '/gcp/overview');
    expect(oidc).toEqual({ audience: AUD, serviceAccounts: [SA] });
    expect(stats.tokens.verified).toBeGreaterThanOrEqual(2);
    expect(stats.tokens.failed).toBeGreaterThanOrEqual(4);
  });

  it('checks tokens for the service accounts an admin lists in the workspace', async () => {
    const env = { ...process.env };
    delete process.env.OPSVORN_GCP_PUSH_AUDIENCE;
    delete process.env.OPSVORN_GCP_PUSH_SERVICE_ACCOUNT;
    try {
      expect((await withToken(null)).statusCode).toBe(204);
      expect(await h.api('PUT', '/gcp/push-tokens', { audience: null, serviceAccounts: [SA.toUpperCase(), SA] })).toEqual({ audience: null, serviceAccounts: [SA] });
      expect(await h.api<GcpOverview>('GET', '/gcp/overview')).toMatchObject({ oidc: { audience: null, serviceAccounts: [SA] }, oidcFromEnv: false });

      expect((await withToken(null)).statusCode).toBe(401);
      expect((await withToken(token({ email: 'someone@my-proj.iam.gserviceaccount.com' }))).statusCode).toBe(401);
      expect((await withToken(token({ aud: 'https://any.example.com' }))).statusCode).toBe(204);

      await h.api('PUT', '/gcp/push-tokens', { audience: null, serviceAccounts: [] });
      expect((await withToken(null)).statusCode).toBe(204);
    } finally {
      process.env.OPSVORN_GCP_PUSH_AUDIENCE = env.OPSVORN_GCP_PUSH_AUDIENCE;
      process.env.OPSVORN_GCP_PUSH_SERVICE_ACCOUNT = env.OPSVORN_GCP_PUSH_SERVICE_ACCOUNT;
    }
  });
});

describe('GET /api/v1/gcp/overview', () => {
  it('counts requests, records per resource type and change events', async () => {
    const before = await h.api<GcpOverview>('GET', '/gcp/overview');
    const res = await push('/gcp/logs', [wrapper(E.cloud_run_request), wrapper(E.cloud_run_structured), wrapper(null)]);
    expect(counts(res)).toEqual([2, 1]);
    const after = await h.api<GcpOverview>('GET', '/gcp/overview');
    const endpoint = (o: GcpOverview) => o.push.endpoints.find((e) => e.path === '/gcp/logs')!;
    expect(endpoint(after).requests).toBe(endpoint(before).requests + 1);
    expect(endpoint(after).records - endpoint(before).records).toBe(3);
    expect(endpoint(after).rejected - endpoint(before).rejected).toBe(1);
    expect(endpoint(after).lastError).toBe('Message without data');
    const run = (o: GcpOverview) => o.push.logs.find((l) => l.key === 'cloud_run_revision')?.count ?? 0;
    expect(run(after) - run(before)).toBe(2);
    expect(after.push.logs.find((l) => l.key === 'cloud_run_revision')?.label).toBe('Cloud Run service');
    expect(after.push.recentChanges.map((c) => c.title)).toContain('Deployed web-pipe rel-42 to prod');
    expect(after.oidc).toEqual({ audience: null, serviceAccounts: [] });
    expect(after.accounts).toEqual([]);
  });

  it('is only for signed-in users', async () => {
    expect((await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/gcp/overview' })).statusCode).toBe(401);
  });
});

describe('Cloud Monitoring webhook (POST /api/v1/integrations/:token/gcp-monitoring)', () => {
  let url = '';

  beforeAll(async () => {
    const svc = await h.api<{ id: string }>('POST', '/services', { name: 'Checkout' });
    const key = await h.api<{ token: string; url: string }>('POST', `/services/${svc.id}/integration-keys`, { name: 'Cloud Monitoring', type: 'gcp-monitoring' });
    expect(key.url).toBe(`http://opsvorn.test/api/v1/integrations/${key.token}/gcp-monitoring`);
    url = key.url.replace('http://opsvorn.test', '');
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    h.opsvorn.app.inject({ method: 'POST', url, payload: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

  it('opens an alert for an open incident and resolves it when the incident closes', async () => {
    const opened = await post(N.monitoring_open);
    expect(opened.statusCode).toBe(200);
    expect(opened.json()).toMatchObject({ ok: true, schema: 'monitoring', processed: 1, results: [{ created: true, dedupKey: 'gcp:incident:0.opqiw61fsv7p' }] });
    const id = opened.json().results[0].alertId as string;
    const alert = await h.api('GET', `/alerts/${id}`);
    expect(alert).toMatchObject({ status: 'triggered', severity: 'high', source: 'gcp-monitoring' });
    expect(alert.summary).toMatch(/^High CPU: CPU utilization for gke-prod-pool-1-abcd/);
    expect(alert.details).toContain('Threshold: > 0.9 for 300s');

    // A redelivered notification doesn't open a second alert.
    expect((await post(N.monitoring_open)).json().results[0]).toMatchObject({ alertId: id, created: false });

    const closed = await post(N.monitoring_closed);
    expect(closed.json().results[0]).toMatchObject({ alertId: id, matched: 1 });
    expect((await h.api('GET', `/alerts/${id}`)).status).toBe('resolved');

    const overview = await h.api<GcpOverview>('GET', '/gcp/overview');
    expect(overview.push.recentAlerts[0]).toMatchObject({ action: 'resolve', service: 'Checkout', dedupKey: 'gcp:incident:0.opqiw61fsv7p' });
  });

  it('acknowledges the console\'s "Test connection" sample without opening an alert', async () => {
    const before = (await h.api<GcpOverview>('GET', '/gcp/overview')).push.alerts;
    const sample = { version: 'test', incident: { ...(N.monitoring_open!.incident as Obj), incident_id: '12345', summary: 'Test Incident', policy_name: 'projects/12345/alertPolicies/12345' } };
    const res = await post(sample);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, schema: 'test', processed: 0, results: [] });
    const overview = await h.api<GcpOverview>('GET', '/gcp/overview');
    expect(overview.push.alerts).toBe(before);
    expect(overview.push.recentAlerts[0]).toMatchObject({ action: 'test', service: 'Checkout', summary: 'Test notification (Test Incident) from a Cloud Monitoring webhook channel' });
  });

  it('accepts Error Reporting notifications with any content type', async () => {
    const res = await post(JSON.stringify(N.error_reporting), { 'content-type': 'text/plain' });
    expect(res.statusCode).toBe(200);
    const alert = await h.api('GET', `/alerts/${res.json().results[0].alertId}`);
    expect(alert).toMatchObject({ status: 'triggered', severity: 'high', summary: 'Error in web: TypeError: x is undefined' });
  });

  it('rejects unknown tokens and payloads that are not notifications', async () => {
    const unknown = await h.opsvorn.app.inject({ method: 'POST', url: '/api/v1/integrations/not-a-real-token/gcp-monitoring', payload: N.monitoring_open });
    expect(unknown.statusCode).toBe(404);
    const text = await post('not json at all', { 'content-type': 'text/plain' });
    expect(text.statusCode).toBe(400);
    expect(text.json().error).toBe('The request body is not JSON');
    const other = await post({ hello: 'world' });
    expect(other.statusCode).toBe(400);
    expect(other.json().error).toMatch(/Not a Cloud Monitoring or Error Reporting notification/);
  });
});
