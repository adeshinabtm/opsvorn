// The Google Cloud poller against a stand-in for Google's APIs: tokens from a service account key,
// the metadata server and impersonation; metric descriptors and time series (gauges, deltas,
// distributions) into the metric store; Compute Engine instances into hosts; and the setup
// mistakes people make.
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CloudHttp } from '../src/telemetry/gcp/http';
import { gcpPollSummary } from '../src/telemetry/gcp/module';
import { collectGcpMetrics, type GcpApi, gcpUnit, newGcpMetricState } from '../src/telemetry/gcp/monitoring';
import { type FakeCloud, type FakeReply, type FakeRequest, fakeCloud } from './cloud-fake';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const PROJECT = 'shop-prod';
const EMAIL = `opsvorn-reader@${PROJECT}.iam.gserviceaccount.com`;
const TARGET = 'metrics-reader@data-platform.iam.gserviceaccount.com';
const MIN = 60_000;
const READ_SCOPES = ['https://www.googleapis.com/auth/monitoring.read', 'https://www.googleapis.com/auth/compute.readonly'];
const PREFIXES = ['compute.googleapis.com', 'run.googleapis.com'];

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const keyFile = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'service_account',
    project_id: PROJECT,
    private_key_id: 'key-1',
    private_key: privateKey,
    client_email: EMAIL,
    client_id: '1029384756',
    token_uri: 'https://oauth2.googleapis.com/token',
    ...extra,
  });
const KEY = keyFile();

const iso = (ms: number) => new Date(ms).toISOString();
const md = (ingestDelay: string) => ({ samplePeriod: '60s', ingestDelay });

/** metricDescriptors pages per prefix (compute has two pages and three types Opsvorn skips). */
const DESCRIPTORS: Record<string, unknown[][]> = {
  'compute.googleapis.com': [
    [
      { type: 'compute.googleapis.com/instance/cpu/utilization', metricKind: 'GAUGE', valueType: 'DOUBLE', unit: '10^2.%', description: 'Fractional utilization of the allocated CPU.', metadata: md('240s') },
      { type: 'compute.googleapis.com/instance/integrity/policy_state', metricKind: 'GAUGE', valueType: 'STRING' },
      { type: 'compute.googleapis.com/instance/legacy_ops', metricKind: 'DELTA', valueType: 'INT64', launchStage: 'DEPRECATED' },
      { type: 'compute.googleapis.com/instance/disk/read_bytes_count', metricKind: 'DELTA', valueType: 'INT64', unit: 'By', metadata: md('240s') },
    ],
    [
      { type: 'compute.googleapis.com/instance/network/received_bytes_count', metricKind: 'DELTA', valueType: 'INT64', unit: 'By', metadata: md('240s') },
      { type: 'compute.googleapis.com/instance/preview_thing', metricKind: 'GAUGE', valueType: 'DOUBLE', metadata: { launchStage: 'PRELAUNCH' } },
    ],
  ],
  'run.googleapis.com': [
    [
      { type: 'run.googleapis.com/request_latencies', metricKind: 'DELTA', valueType: 'DISTRIBUTION', unit: 'ms', description: 'Distribution of request latencies.', metadata: md('180s') },
      { type: 'run.googleapis.com/container/instance_count', metricKind: 'GAUGE', valueType: 'INT64', unit: '1', metadata: md('180s') },
    ],
  ],
  'kubernetes.io': [[{ type: 'kubernetes.io/container/restart_count', metricKind: 'DELTA', valueType: 'INT64', unit: '1', metadata: md('120s') }]],
};

// 100 requests: 10 under 50 ms, 40 under 100, 30 under 200, 10 under 400 and 10 under 800 (p95 ≈ 600).
const LATENCIES = {
  count: '100',
  mean: 167.5,
  bucketOptions: { explicitBuckets: { bounds: [0, 50, 100, 200, 400, 800, 1600] } },
  bucketCounts: ['0', '10', '40', '30', '10', '10'],
};

const gce = (id: string, zone: string) => ({ type: 'gce_instance', labels: { project_id: PROJECT, instance_id: id, zone } });
const SERIES: Record<string, Array<{ series: Record<string, unknown> & { metric?: { labels?: Record<string, string> } }; value: Record<string, unknown> }>> = {
  'compute.googleapis.com/instance/cpu/utilization': [
    { series: { metric: { labels: { instance_name: 'web-1' } }, resource: gce('111', 'us-central1-a'), metadata: { userLabels: { team: 'checkout' } } }, value: { doubleValue: 0.42 } },
    { series: { metric: { labels: { instance_name: 'web-2' } }, resource: gce('222', 'europe-west1-b') }, value: { doubleValue: 0.1 } },
  ],
  'compute.googleapis.com/instance/network/received_bytes_count': [
    { series: { metric: { labels: { instance_name: 'web-1', loadbalanced: 'false' } }, resource: gce('111', 'us-central1-a') }, value: { int64Value: '1048576' } },
  ],
  // Proto3 JSON leaves zero values out: `{}` is 0.
  'compute.googleapis.com/instance/disk/read_bytes_count': [
    { series: { metric: { labels: { instance_name: 'web-1', device_name: 'boot', storage_type: 'pd-balanced' } }, resource: gce('111', 'us-central1-a') }, value: {} },
  ],
  'run.googleapis.com/request_latencies': [
    {
      series: {
        metric: { labels: { response_code: '200', response_code_class: '2xx' } },
        resource: { type: 'cloud_run_revision', labels: { project_id: PROJECT, service_name: 'checkout', revision_name: 'checkout-00042-xik', configuration_name: 'checkout', location: 'us-central1' } },
      },
      value: { distributionValue: LATENCIES },
    },
  ],
};

/** More series than the poller reads one by one (no points, only the labels matter). */
const PODS = Array.from({ length: 2001 }, (_, i) => ({
  metric: { type: 'kubernetes.io/container/restart_count', labels: {} },
  resource: { type: 'k8s_container', labels: { project_id: 'shop-dev', location: 'us-central1', cluster_name: 'shop', namespace_name: 'default', pod_name: `web-${i}`, container_name: 'app' } },
  points: [],
}));

const INSTANCES = {
  items: {
    'zones/us-central1-a': {
      instances: [
        {
          id: '111',
          name: 'web-1',
          zone: `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/us-central1-a`,
          machineType: `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/us-central1-a/machineTypes/n2-standard-4`,
          status: 'RUNNING',
          cpuPlatform: 'Intel Cascade Lake',
          labels: { team: 'checkout' },
          networkInterfaces: [{ networkIP: '10.128.0.2', accessConfigs: [{ natIP: '34.123.45.67' }] }],
          disks: [{ boot: true, licenses: ['https://www.googleapis.com/compute/v1/projects/ubuntu-os-cloud/global/licenses/ubuntu-2404-noble'] }],
          lastStartTimestamp: '2026-12-01T08:00:00.000-08:00',
        },
      ],
    },
    'zones/europe-west1-b': {
      instances: [
        {
          id: '333',
          name: 'batch-1',
          zone: `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/europe-west1-b`,
          machineType: `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/europe-west1-b/machineTypes/e2-medium`,
          status: 'TERMINATED',
          scheduling: { provisioningModel: 'SPOT' },
          lastStopTimestamp: '2026-12-10T08:00:00.000-08:00',
        },
      ],
    },
    'zones/asia-east1-a': { warning: { code: 'NO_RESULTS_ON_PAGE', message: "There are no results for scope 'zones/asia-east1-a' on this page." } },
  },
};

const googleError = (code: number, status: string, message: string, reason?: string): FakeReply => ({
  status: code,
  json: { error: { code, message, status, ...(reason && { details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com' }] }) } },
});

function decodeJwt(jwt: string): { header: Json; claims: Json; valid: boolean } {
  const [h, c, s] = jwt.split('.');
  const valid = createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s ?? '', 'base64url'));
  return { header: JSON.parse(Buffer.from(h!, 'base64url').toString()), claims: JSON.parse(Buffer.from(c!, 'base64url').toString()), valid };
}

/** Points at each minute in (start, end], newest first like Google. */
function timeSeries(req: FakeRequest): FakeReply {
  const type = /^metric\.type = "(.+)"$/.exec(req.query.get('filter') ?? '')?.[1] ?? '';
  if (type === 'kubernetes.io/container/restart_count') return { json: { timeSeries: PODS } };
  const start = Date.parse(req.query.get('interval.startTime') ?? '');
  const end = Date.parse(req.query.get('interval.endTime') ?? '');
  const list = SERIES[type];
  if (!list) return { json: {} };
  const ends: number[] = [];
  for (let t = end; t > start; t -= MIN) ends.push(t);
  return {
    json: {
      timeSeries: list.map(({ series, value }) => ({
        ...series,
        metric: { type, labels: series.metric?.labels ?? {} },
        points: ends.map((t) => ({ interval: { startTime: iso(t - MIN), endTime: iso(t) }, value })),
      })),
    },
  };
}

let h: Harness;
let fake: FakeCloud;
/** Projects whose next Monitoring request answers 401 (an expired token). */
const expireNext = new Set<string>();

beforeAll(async () => {
  process.env.OPSVORN_CLOUD_ENDPOINT_OVERRIDE = '1';
  fake = await fakeCloud((req) => {
    if (req.method === 'POST' && req.path === '/token') {
      const { header } = decodeJwt(new URLSearchParams(req.body).get('assertion') ?? '');
      if (header.kid === 'revoked') return { status: 400, json: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } };
      return { json: { access_token: 'ya29.key', expires_in: 3599, token_type: 'Bearer' } };
    }
    if (req.path === '/computeMetadata/v1/instance/service-accounts/default/token') {
      if (req.headers['metadata-flavor'] !== 'Google') return { status: 403, text: 'Missing required header: Metadata-Flavor' };
      return { json: { access_token: 'ya29.metadata', expires_in: 3599, token_type: 'Bearer' } };
    }
    const impersonate = /^\/v1\/projects\/-\/serviceAccounts\/(.+):generateAccessToken$/.exec(req.path);
    if (impersonate && req.method === 'POST') {
      if (impersonate[1] !== TARGET) return googleError(403, 'PERMISSION_DENIED', "Permission 'iam.serviceAccounts.getAccessToken' denied on resource (or it may not exist).");
      return { json: { accessToken: 'ya29.impersonated', expireTime: iso(Date.now() + 3600_000) } };
    }
    const monitoring = /^\/v3\/projects\/([^/]+)\/(metricDescriptors|timeSeries)$/.exec(req.path);
    if (monitoring && req.method === 'GET') {
      const [, project, what] = monitoring;
      if (expireNext.delete(project!)) return googleError(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials. Expected OAuth 2 access token.');
      if (project === 'monitoring-off') {
        return googleError(
          403,
          'PERMISSION_DENIED',
          'Cloud Monitoring API has not been used in project 987654321 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/monitoring.googleapis.com/overview?project=987654321 then retry.',
          'SERVICE_DISABLED',
        );
      }
      if (project === 'no-access') return googleError(403, 'PERMISSION_DENIED', 'Permission monitoring.metricDescriptors.list denied (or the resource may not exist).');
      if (what === 'timeSeries') return timeSeries(req);
      const prefix = /^metric\.type = starts_with\("(.+)\/"\)$/.exec(req.query.get('filter') ?? '')?.[1] ?? '';
      const pages = DESCRIPTORS[prefix] ?? [[]];
      const page = Number(req.query.get('pageToken') || 0);
      return { json: { metricDescriptors: pages[page], ...(page + 1 < pages.length && { nextPageToken: String(page + 1) }) } };
    }
    const compute = /^\/compute\/v1\/projects\/([^/]+)\/aggregated\/instances$/.exec(req.path);
    if (compute && req.method === 'GET') {
      if (compute[1] === 'no-compute' || compute[1] === 'no-access') return googleError(403, 'PERMISSION_DENIED', `Required 'compute.instances.list' permission for 'projects/${compute[1]}'`);
      return { json: compute[1] === PROJECT ? INSTANCES : { items: {} } };
    }
    return undefined;
  });
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
  await fake?.close();
  delete process.env.OPSVORN_CLOUD_ENDPOINT_OVERRIDE;
});

const config = (extra: Record<string, unknown> = {}) => ({ endpointUrl: fake.base, metricPrefixes: PREFIXES, ...extra });
const testAccount = (body: Record<string, unknown>) => h.api<Json>('POST', '/cloud/accounts/test', { provider: 'gcp', ...body });
const since = (mark: number) => fake.requests.slice(mark);
const bearer = (reqs: FakeRequest[]) => [...new Set(reqs.map((r) => r.headers.authorization))];

async function querySeries(query: string): Promise<Array<{ group: Record<string, string>; points: Array<[number, number | null]> }>> {
  const to = Date.now() + MIN;
  const res = await h.api<Json>('POST', '/telemetry/query', { queries: [{ name: 'a', source: 'metrics', query }], from: to - 20 * MIN, to, step: 60 });
  return res.series;
}
const values = (points: Array<[number, number | null]>) => points.map(([, v]) => v).filter((v): v is number => v !== null);

describe('connection test', () => {
  it('signs a JWT with the service account key and summarises the project', async () => {
    const mark = fake.requests.length;
    const res = await testAccount({ config: config(), secrets: { serviceAccountKey: KEY } });
    expect(res.message).toBe(`Connected to project ${PROJECT} as service account ${EMAIL}: 5 metric types in 2 services (Compute Engine 3, Cloud Run 2) and 2 Compute Engine instances.`);
    expect(res).toMatchObject({ ok: true, details: { projectId: PROJECT, types: 5, byPrefix: { 'compute.googleapis.com': 3, 'run.googleapis.com': 2 }, instances: 2 } });
    // Reads are billed per time series returned; before a poll, each type counts as one series.
    expect(res.details.estimate).toMatchObject({ billablePerMonth: 5 * 21_600, usdPerMonth: 0, measured: false });

    const [tokenReq, ...more] = since(mark).filter((r) => r.path === '/token');
    expect(more).toHaveLength(0);
    const form = new URLSearchParams(tokenReq!.body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const jwt = decodeJwt(form.get('assertion')!);
    expect(jwt.valid).toBe(true);
    expect(jwt.header).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'key-1' });
    expect(jwt.claims).toMatchObject({ iss: EMAIL, aud: 'https://oauth2.googleapis.com/token', scope: READ_SCOPES.join(' ') });
    expect(jwt.claims.exp - jwt.claims.iat).toBe(3600);
    expect(Math.abs(jwt.claims.iat - Date.now() / 1000)).toBeLessThan(60);

    // Two pages of compute descriptors, one of Cloud Run, all with the key's token.
    const descriptors = since(mark).filter((r) => r.path === `/v3/projects/${PROJECT}/metricDescriptors`);
    expect(descriptors.map((r) => [r.query.get('filter'), r.query.get('pageToken')])).toEqual(
      expect.arrayContaining([
        ['metric.type = starts_with("compute.googleapis.com/")', null],
        ['metric.type = starts_with("compute.googleapis.com/")', '1'],
        ['metric.type = starts_with("run.googleapis.com/")', null],
      ]),
    );
    expect(descriptors).toHaveLength(3);
    expect(descriptors[0]!.query.get('pageSize')).toBe('1000');
    expect(bearer(descriptors)).toEqual(['Bearer ya29.key']);
    const instances = since(mark).filter((r) => r.path.endsWith('/aggregated/instances'));
    expect(instances.map((r) => [r.path, r.query.get('returnPartialSuccess')])).toEqual([[`/compute/v1/projects/${PROJECT}/aggregated/instances`, 'true']]);
  });

  it('asks the metadata server when Opsvorn runs on Google Cloud', async () => {
    const mark = fake.requests.length;
    const res = await testAccount({ config: config({ auth: 'metadata', projectId: PROJECT, collectInstances: false }), secrets: {} });
    expect(res).toMatchObject({ ok: true, message: `Connected to project ${PROJECT} as the metadata server's service account: 5 metric types in 2 services (Compute Engine 3, Cloud Run 2).` });
    const [tokenReq] = since(mark).filter((r) => r.path.startsWith('/computeMetadata/'));
    expect(tokenReq!.method).toBe('GET');
    expect(tokenReq!.headers['metadata-flavor']).toBe('Google');
    expect(tokenReq!.query.get('scopes')).toBe(READ_SCOPES.join(','));
    expect(bearer(since(mark).filter((r) => r.path.startsWith('/v3/')))).toEqual(['Bearer ya29.metadata']);
    expect(since(mark).filter((r) => r.path.endsWith('/aggregated/instances'))).toHaveLength(0);
  });

  it('impersonates another service account through the IAM credentials API', async () => {
    const mark = fake.requests.length;
    const res = await testAccount({ config: config({ impersonate: TARGET, collectInstances: false }), secrets: { serviceAccountKey: KEY } });
    expect(res).toMatchObject({ ok: true, message: expect.stringContaining(`as ${TARGET} (impersonated by service account ${EMAIL}): 5 metric types`) });
    const [tokenReq] = since(mark).filter((r) => r.path === '/token');
    expect(decodeJwt(new URLSearchParams(tokenReq!.body).get('assertion')!).claims.scope).toBe('https://www.googleapis.com/auth/cloud-platform');
    const [exchange] = since(mark).filter((r) => r.path.endsWith(':generateAccessToken'));
    expect(exchange!.path).toBe(`/v1/projects/-/serviceAccounts/${TARGET}:generateAccessToken`);
    expect(exchange!.headers.authorization).toBe('Bearer ya29.key');
    expect(JSON.parse(exchange!.body)).toEqual({ scope: READ_SCOPES, lifetime: '3600s' });
    expect(bearer(since(mark).filter((r) => r.path.startsWith('/v3/')))).toEqual(['Bearer ya29.impersonated']);

    const denied = await testAccount({ config: config({ impersonate: 'someone-else@data-platform.iam.gserviceaccount.com' }), secrets: { serviceAccountKey: KEY } });
    expect(denied.ok).toBe(false);
    expect(denied.message).toMatch(/^Could not sign in as someone-else@data-platform\.iam\.gserviceaccount\.com \(impersonated by service account .+\): Grant the caller the Service Account Token Creator role \(roles\/iam\.serviceAccountTokenCreator\)/);
  });

  it('explains disabled APIs, missing roles and rejected keys', async () => {
    const off = await testAccount({ config: config({ projectId: 'monitoring-off' }), secrets: { serviceAccountKey: KEY } });
    expect(off).toMatchObject({ ok: false });
    expect(off.message).toMatch(/^The Cloud Monitoring API is disabled in project monitoring-off: enable it \(gcloud services enable monitoring\.googleapis\.com --project monitoring-off\)\. \(.+has not been used in project 987654321/);

    const denied = await testAccount({ config: config({ projectId: 'no-access' }), secrets: { serviceAccountKey: KEY } });
    expect(denied.ok).toBe(false);
    expect(denied.message).toMatch(new RegExp(`^Service account ${EMAIL.replace(/\./g, '\\.')} can't read metrics of project no-access: grant it the Monitoring Viewer role \\(gcloud projects add-iam-policy-binding no-access`));

    // Metrics work but instances don't: still connected, with the missing role named.
    const partial = await testAccount({ config: config({ projectId: 'no-compute' }), secrets: { serviceAccountKey: KEY } });
    expect(partial.ok).toBe(true);
    expect(partial.message).toMatch(/: 5 metric types in 2 services \(Compute Engine 3, Cloud Run 2\)\. Instances can't be listed: .+ grant it the Compute Viewer role \(roles\/compute\.viewer\) on project no-compute\./);

    const revoked = await testAccount({ config: config(), secrets: { serviceAccountKey: keyFile({ private_key_id: 'revoked' }) } });
    expect(revoked.ok).toBe(false);
    expect(revoked.message).toMatch(new RegExp(`^Could not sign in as service account ${EMAIL.replace(/\./g, '\\.')}: Google rejected the key: it was deleted or disabled\\. Create a new key for the service account\\. \\(.+invalid_grant: Invalid JWT Signature\\.\\)$`));

    const noProject = await testAccount({ config: config(), secrets: { serviceAccountKey: keyFile({ project_id: undefined }) } });
    expect(noProject).toEqual({ ok: false, message: 'Set the project ID: the service account key does not name a project.' });
  });

  it('rejects settings and credentials that cannot work, saying why', async () => {
    const create = (cfg: Record<string, unknown>, secrets: Record<string, string>) => h.apiRaw('POST', '/cloud/accounts', { provider: 'gcp', name: 'Bad', config: cfg, secrets });
    const cases: Array<[Record<string, unknown>, Record<string, string>, RegExp]> = [
      [{ auth: 'metadata' }, {}, /projectId is required with the metadata server/],
      [{ projectId: 'My Project' }, { serviceAccountKey: KEY }, /projectId is the project ID \(not its name or number\)/],
      [{}, { serviceAccountKey: '{"type": "service_account"' }, /not valid JSON/],
      [{}, { serviceAccountKey: JSON.stringify({ type: 'authorized_user', client_id: 'x', client_secret: 'y', refresh_token: 'z' }) }, /user credentials \(from gcloud auth application-default login\)/],
      [{}, { serviceAccountKey: JSON.stringify({ type: 'external_account', audience: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/q' }) }, /Workload Identity Federation/],
      [{}, { serviceAccountKey: JSON.stringify({ type: 'service_account', client_email: EMAIL }) }, /no private_key/],
      [
        {},
        { serviceAccountKey: keyFile({ private_key: generateKeyPairSync('ec', { namedCurve: 'P-256', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey }) },
        /not an RSA key/,
      ],
      [{ metricPrefixes: [] }, { serviceAccountKey: KEY }, /choose at least one service/],
      [{ intervalSeconds: 30 }, { serviceAccountKey: KEY }, /intervalSeconds/],
      [{ impersonate: 'not-an-email' }, { serviceAccountKey: KEY }, /impersonate is a service account email/],
    ];
    for (const [cfg, secrets, message] of cases) {
      const res = await create(cfg, secrets);
      expect(res.statusCode, JSON.stringify(cfg)).toBe(400);
      expect(res.body).toMatch(message);
    }
    process.env.OPSVORN_CLOUD_ENDPOINT_OVERRIDE = '0';
    try {
      const res = await create({ endpointUrl: 'http://127.0.0.1:1' }, { serviceAccountKey: KEY });
      expect(res.statusCode).toBe(400);
      expect(res.body).toMatch(/endpointUrl is only accepted when OPSVORN_CLOUD_ENDPOINT_OVERRIDE=1/);
    } finally {
      process.env.OPSVORN_CLOUD_ENDPOINT_OVERRIDE = '1';
    }
  });
});

describe('poll', () => {
  it('stores gauges, deltas and distributions with their tags and records instances as hosts', async () => {
    const acct = await h.api<Json>('POST', '/cloud/accounts', { provider: 'gcp', name: 'Shop prod', config: config(), secrets: { serviceAccountKey: KEY }, tags: { env: 'prod' } });
    expect(acct).toMatchObject({ provider: 'gcp', externalId: PROJECT, polled: true, secretFields: ['serviceAccountKey'] });
    expect(JSON.stringify(acct)).not.toContain('PRIVATE KEY');

    const mark = fake.requests.length;
    const { result, account } = await h.api<Json>('POST', `/cloud/accounts/${acct.id}/poll`);
    // 2 minutes (the default 120 s interval) of: 2 CPU series, 1 network, 1 disk, 1 latency distribution.
    expect(result).toMatchObject({ ok: true, records: 12 });
    expect(result.message).toMatch(/^Read 10 metric points of 5 metric types and 2 instances in (\d+ ms|\d+\.\d s)$/);
    expect(account).toMatchObject({ status: 'ok', lastError: null });

    const reads = since(mark).filter((r) => r.path === `/v3/projects/${PROJECT}/timeSeries`);
    const byType = new Map(reads.map((r) => [/"(.+)"/.exec(r.query.get('filter')!)![1], r.query]));
    expect([...byType.keys()].sort()).toEqual([
      'compute.googleapis.com/instance/cpu/utilization',
      'compute.googleapis.com/instance/disk/read_bytes_count',
      'compute.googleapis.com/instance/network/received_bytes_count',
      'run.googleapis.com/container/instance_count',
      'run.googleapis.com/request_latencies',
    ]);
    const aligner = (type: string) => [byType.get(type)!.get('aggregation.perSeriesAligner'), byType.get(type)!.get('aggregation.alignmentPeriod')];
    expect(aligner('compute.googleapis.com/instance/cpu/utilization')).toEqual(['ALIGN_MEAN', '60s']);
    expect(aligner('compute.googleapis.com/instance/network/received_bytes_count')).toEqual(['ALIGN_DELTA', '60s']);
    expect(aligner('run.googleapis.com/request_latencies')).toEqual(['ALIGN_DELTA', '60s']);
    // Windows end a whole minute before the metric's ingest delay and span the poll interval.
    const cpu = byType.get('compute.googleapis.com/instance/cpu/utilization')!;
    const end = Date.parse(cpu.get('interval.endTime')!);
    expect(end % MIN).toBe(0);
    expect(Date.now() - end).toBeGreaterThanOrEqual(240_000);
    expect(Date.now() - end).toBeLessThan(240_000 + 2 * MIN);
    expect(end - Date.parse(cpu.get('interval.startTime')!)).toBe(2 * MIN);

    const cpuSeries = await querySeries('avg:gcp.gce.instance.cpu.utilization{env:prod} by {host}');
    expect(Object.fromEntries(cpuSeries.map((s) => [s.group.host, Math.max(...values(s.points))]))).toEqual({ 'web-1': 0.42, 'web-2': 0.1 });
    const cpuDetail = await h.api<Json>('GET', '/metrics/gcp.gce.instance.cpu.utilization');
    expect(cpuDetail).toMatchObject({ type: 'gauge', unit: 'fraction', description: 'Fractional utilization of the allocated CPU.' });
    expect(cpuDetail.tags.map((t: Json) => t.key)).toEqual(expect.arrayContaining(['env', 'team', 'project_id', 'instance_id', 'instance_name', 'zone', 'region']));
    const [web1] = await querySeries('avg:gcp.gce.instance.cpu.utilization{team:checkout,region:us-central1,zone:us-central1-a}');
    expect(Math.max(...values(web1!.points))).toBe(0.42);

    const [received] = await querySeries('sum:gcp.gce.instance.network.received_bytes_count{host:web-1}');
    expect(values(received!.points)).toContain(1048576);
    expect(await h.api<Json>('GET', '/metrics/gcp.gce.instance.network.received_bytes_count')).toMatchObject({ type: 'count', unit: 'byte' });
    const [disk] = await querySeries('sum:gcp.gce.instance.disk.read_bytes_count{device_name:boot}');
    expect(values(disk!.points).every((v) => v === 0)).toBe(true);

    expect(await h.api<Json>('GET', '/metrics/gcp.run.request_latencies')).toMatchObject({ type: 'distribution', unit: 'millisecond' });
    const [p95] = await querySeries('p95:gcp.run.request_latencies{service_name:checkout,response_code_class:2xx}');
    const [p50] = await querySeries('p50:gcp.run.request_latencies{service:checkout}');
    expect(Math.max(...values(p95!.points))).toBeGreaterThan(400);
    expect(Math.max(...values(p95!.points))).toBeLessThanOrEqual(800);
    expect(Math.max(...values(p50!.points))).toBeGreaterThanOrEqual(50);
    expect(Math.max(...values(p50!.points))).toBeLessThanOrEqual(200);

    const { hosts } = await h.api<Json>('GET', '/infrastructure/hosts?limit=100');
    const web = hosts.find((x: Json) => x.name === 'web-1');
    expect(web).toMatchObject({
      status: 'up',
      sources: expect.arrayContaining(['gcp']),
      tags: { project_id: PROJECT, zone: 'us-central1-a', region: 'us-central1', instance_id: '111', instance_type: 'n2-standard-4', status: 'running', team: 'checkout', env: 'prod' },
      meta: { os: 'ubuntu-2404-noble', platform: 'linux', cpuCores: 4, cpuModel: 'Intel Cascade Lake', ips: ['10.128.0.2', '34.123.45.67'], cloud: { provider: 'gcp', region: 'us-central1', instanceType: 'n2-standard-4' } },
    });
    expect(hosts.find((x: Json) => x.name === 'batch-1')).toMatchObject({ status: 'down', tags: { status: 'terminated', spot: 'true', region: 'europe-west1' } });

    const overview = await h.api<Json>('GET', '/gcp/overview');
    expect(overview.accounts.find((a: Json) => a.accountId === acct.id)).toMatchObject({
      polls: 1,
      records: 12,
      lastRecords: 12,
      // Series returned: 2 + 1 + 1 by the Compute Engine types, 1 by Cloud Run's, 1 for its empty type.
      lastBillable: 6,
      hosts: 2,
      lastError: null,
      reporting: [
        { key: 'compute.googleapis.com', label: 'Compute Engine', count: 8 },
        { key: 'run.googleapis.com', label: 'Cloud Run', count: 2 },
      ],
    });
  });

  it('marks the account in error with a hint, and gets a new token after a 401', async () => {
    const locked = await h.api<Json>('POST', '/cloud/accounts', { provider: 'gcp', name: 'Locked', config: config({ projectId: 'no-access' }), secrets: { serviceAccountKey: KEY } });
    for (let i = 0; i < 2; i++) {
      // The second poll answers from the failure cached for ten minutes, with the same hint.
      const { result, account } = await h.api<Json>('POST', `/cloud/accounts/${locked.id}/poll`);
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/can't read metrics of project no-access: grant it the Monitoring Viewer role/);
      expect(account).toMatchObject({ status: 'error', lastError: result.message });
    }

    const acct = await h.api<Json>('POST', '/cloud/accounts', { provider: 'gcp', name: 'Expiring', config: config({ projectId: 'token-expiry', collectInstances: false }), secrets: { serviceAccountKey: KEY } });
    const tokens = () => fake.requests.filter((r) => r.path === '/token').length;
    const before = tokens();
    expireNext.add('token-expiry');
    const first = await h.api<Json>('POST', `/cloud/accounts/${acct.id}/poll`);
    expect(first.result.ok).toBe(false);
    expect(first.result.message).toMatch(/answered 401 .*invalid authentication credentials/);
    const second = await h.api<Json>('POST', `/cloud/accounts/${acct.id}/poll`);
    expect(second.result).toMatchObject({ ok: true });
    expect(second.account.status).toBe('ok');
    // One token for the first poll, a fresh one after the 401 (otherwise the cached one is reused).
    expect(tokens() - before).toBe(2);
    await h.api<Json>('POST', `/cloud/accounts/${acct.id}/poll`);
    expect(tokens() - before).toBe(2);
  });
});

describe('gcpUnit', () => {
  it('reads dimensionless utilization metrics as fractions', () => {
    expect(gcpUnit('1', 'kubernetes.io/node/cpu/allocatable_utilization')).toBe('fraction');
    expect(gcpUnit('1', 'kubernetes.io/container/memory/limit_utilization')).toBe('fraction');
    expect(gcpUnit('1', 'run.googleapis.com/container/instance_count')).toBeNull();
    expect(gcpUnit('{request}', 'run.googleapis.com/request_count')).toBeNull();
    expect(gcpUnit('10^2.%', 'compute.googleapis.com/instance/cpu/utilization')).toBe('fraction');
  });
});

describe('gcpPollSummary', () => {
  it('says when Cloud Monitoring has published nothing new since the last poll', () => {
    expect(gcpPollSummary(2085, 16, 4, 180)).toBe('Read 2,085 metric points of 16 metric types and 4 instances in 180 ms');
    expect(gcpPollSummary(0, 0, 4, 12)).toBe('No new metric points yet; read 4 instances (12 ms)');
    expect(gcpPollSummary(0, 3, null, 2500)).toBe('No new metric points in 3 metric types (2.5 s)');
  });
});

describe('collectGcpMetrics', () => {
  it('reads each period once, rechecks empty types later and groups types with too many series', async () => {
    const state = newGcpMetricState();
    const api: GcpApi = { http: new CloudHttp({ ratePerMinute: 60_000, burst: 1000 }), token: async () => 'ya29.unit', projectId: 'shop-dev', endpointUrl: fake.base, signal: AbortSignal.timeout(60_000) };
    const opts = { prefixes: ['run.googleapis.com', 'kubernetes.io'], intervalSeconds: 120, accountTags: { env: 'dev' }, state };
    const LATENCY = 'run.googleapis.com/request_latencies';
    const EMPTY = 'run.googleapis.com/container/instance_count';
    const PODS_TYPE = 'kubernetes.io/container/restart_count';
    const reads = (mark: number) =>
      since(mark)
        .filter((r) => r.path === '/v3/projects/shop-dev/timeSeries')
        .map((r) => ({ type: /"(.+)"/.exec(r.query.get('filter')!)![1]!, q: r.query }));
    // Forty minutes ago, so every later poll is still in the past.
    const t0 = Math.floor(Date.now() / MIN) * MIN - 40 * MIN + 30_000;
    const end1 = Math.floor((t0 - 180_000) / MIN) * MIN;

    let mark = fake.requests.length;
    const first = await collectGcpMetrics(h.opsvorn.ctx, api, { ...opts, now: t0 });
    expect(first).toMatchObject({ types: 3, read: 3, series: 2002, billable: 2003, points: 2, failedCalls: 0, byPrefix: [{ key: 'run.googleapis.com', label: 'Cloud Run', count: 2 }] });
    expect(first.warnings).toEqual([`${PODS_TYPE} has 2,001 series: from the next poll it is grouped without pod_name`]);
    const latency1 = reads(mark).find((r) => r.type === LATENCY)!.q;
    expect([latency1.get('interval.startTime'), latency1.get('interval.endTime')]).toEqual([iso(end1 - 2 * MIN), iso(end1)]);
    expect(state.empty.get(EMPTY)).toBe(t0 + 30 * MIN);
    expect(reads(mark).find((r) => r.type === PODS_TYPE)!.q.get('aggregation.crossSeriesReducer')).toBeNull();

    // A minute later: one new period, descriptors from the cache, the empty type skipped, and the
    // big type summed by every label but the pod.
    mark = fake.requests.length;
    const second = await collectGcpMetrics(h.opsvorn.ctx, api, { ...opts, now: t0 + MIN });
    expect(second).toMatchObject({ read: 2, points: 1, okCalls: 2, failedCalls: 0 });
    expect(since(mark).filter((r) => r.path.endsWith('/metricDescriptors'))).toHaveLength(0);
    expect(reads(mark).map((r) => r.type).sort()).toEqual([PODS_TYPE, LATENCY].sort());
    const latency2 = reads(mark).find((r) => r.type === LATENCY)!.q;
    expect([latency2.get('interval.startTime'), latency2.get('interval.endTime')]).toEqual([iso(end1), iso(end1 + MIN)]);
    const pods = reads(mark).find((r) => r.type === PODS_TYPE)!.q;
    expect(pods.get('aggregation.crossSeriesReducer')).toBe('REDUCE_SUM');
    expect(pods.get('aggregation.perSeriesAligner')).toBe('ALIGN_DELTA');
    expect(pods.getAll('aggregation.groupByFields')).toEqual([
      'resource.label.cluster_name',
      'resource.label.container_name',
      'resource.label.location',
      'resource.label.namespace_name',
      'resource.label.project_id',
    ]);

    // Half an hour later the empty type is read again, and the cursor catches up 30 periods.
    mark = fake.requests.length;
    const third = await collectGcpMetrics(h.opsvorn.ctx, api, { ...opts, now: t0 + 31 * MIN });
    expect(reads(mark).map((r) => r.type).sort()).toEqual([PODS_TYPE, EMPTY, LATENCY].sort());
    expect(third).toMatchObject({ read: 3, points: 30 });
  });

  it('resumes after a restart where the last write ended', async () => {
    const api: GcpApi = { http: new CloudHttp({ ratePerMinute: 60_000, burst: 1000 }), token: async () => 'ya29.unit', projectId: 'shop-dev', endpointUrl: fake.base, signal: AbortSignal.timeout(60_000) };
    const opts = { prefixes: ['run.googleapis.com'], intervalSeconds: 120, accountTags: {} };
    const window = (mark: number) => {
      const q = since(mark).find((r) => r.path === '/v3/projects/shop-dev/timeSeries' && r.query.get('filter')!.includes('request_latencies'))?.query;
      return q ? [q.get('interval.startTime'), q.get('interval.endTime')] : null;
    };
    const t0 = Math.floor(Date.now() / MIN) * MIN - 50 * MIN + 30_000;
    // Request latencies arrive three minutes late.
    const end0 = Math.floor((t0 - 180_000) / MIN) * MIN;

    // The last poll before the restart wrote up to end0. Opsvorn was down for four minutes, and the
    // first poll reads them all rather than the usual two-minute first window.
    let mark = fake.requests.length;
    const resumed = await collectGcpMetrics(h.opsvorn.ctx, api, { ...opts, state: newGcpMetricState(), lastDataAt: iso(t0 + 5000), now: t0 + 4 * MIN });
    expect(window(mark)).toEqual([iso(end0), iso(end0 + 4 * MIN)]);
    expect(resumed.points).toBe(4);

    // A last write in the future (clock skew) counts as now: nothing is read until the next period.
    const state = newGcpMetricState();
    mark = fake.requests.length;
    expect(await collectGcpMetrics(h.opsvorn.ctx, api, { ...opts, state, lastDataAt: iso(t0 + 20 * MIN), now: t0 + 10 * MIN })).toMatchObject({ read: 0, points: 0 });
    expect(window(mark)).toBeNull();
    mark = fake.requests.length;
    await collectGcpMetrics(h.opsvorn.ctx, api, { ...opts, state, now: t0 + 11 * MIN });
    expect(window(mark)).toEqual([iso(end0 + 10 * MIN), iso(end0 + 11 * MIN)]);
  });
});
