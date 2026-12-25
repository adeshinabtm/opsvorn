import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { Ctx } from '../src/engine/context';
import { openPostureCloudApi, postureCloudApiBound, setPostureCloudApiFactory } from '../src/security/posture/cloudapi';
import { awsEndpoint, bindPostureCloudTransports, postureCloudApiFor, resetPostureTransports } from '../src/security/posture/transports';
import type { OpenCloudAccount } from '../src/telemetry/cloud/registry';

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function fakeFetch(answer: (req: Seen, n: number) => { status?: number; body?: unknown; headers?: Record<string, string> }) {
  const seen: Seen[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init.headers as HeadersInit).forEach((v, k) => (headers[k] = v));
    const req: Seen = { url, method: init.method ?? 'GET', headers, body: typeof init.body === 'string' ? init.body : '' };
    seen.push(req);
    const a = answer(req, seen.length);
    const text = typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? {});
    return new Response(text, { status: a.status ?? 200, headers: a.headers });
  };
  return { fetch, seen };
}

const ctx = { secret: 'test-secret' } as unknown as Ctx;
const account = (provider: 'aws' | 'gcp' | 'azure', config: Record<string, unknown>, secrets: Record<string, string>, externalId: string | null = null) =>
  ({ id: `acct-${provider}`, provider, name: provider, externalId, config, secrets }) as unknown as OpenCloudAccount;
const deps = (fetch: (u: string, i: RequestInit) => Promise<Response>) => ({ fetch, baseDelayMs: 1 });

afterEach(() => {
  setPostureCloudApiFactory(null);
  resetPostureTransports();
});

describe('posture AWS transport', () => {
  const aws = account('aws', { regions: ['eu-west-1'] }, { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }, '123456789012');

  it('signs IAM calls for the global endpoint and S3 calls with a payload hash', async () => {
    const { fetch, seen } = fakeFetch(() => ({ body: '<ok/>' }));
    const t = postureCloudApiFor(ctx, aws, deps(fetch))!.aws!;
    const iam = await t.call('iam', 'us-east-1', { method: 'POST', path: '/', body: 'Action=GetAccountSummary&Version=2010-05-08', headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' } });
    expect(iam.status).toBe(200);
    expect(seen[0]!.url).toBe('https://iam.amazonaws.com/');
    expect(seen[0]!.headers.authorization).toMatch(/Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/us-east-1\/iam\/aws4_request/);
    expect(seen[0]!.body).toContain('Action=GetAccountSummary');

    await t.call('s3', 'eu-west-1', { path: '/my-bucket', query: { location: '' } });
    expect(seen[1]!.url).toBe('https://s3.eu-west-1.amazonaws.com/my-bucket?location=');
    expect(seen[1]!.headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(seen[1]!.headers.authorization).toContain('/eu-west-1/s3/aws4_request');

    await t.call('s3-control', 'eu-west-1', { path: '/v20180820/configuration/publicAccessBlock', headers: { 'x-amz-account-id': '123456789012' } });
    expect(seen[2]!.url).toBe('https://123456789012.s3-control.eu-west-1.amazonaws.com/v20180820/configuration/publicAccessBlock');
    expect(seen[2]!.headers.authorization).toContain('/eu-west-1/s3/aws4_request');
  });

  it('retries throttling and returns error answers to the collector', async () => {
    const { fetch, seen } = fakeFetch((_r, n) => (n === 1 ? { status: 400, body: '<ErrorResponse><Error><Code>Throttling</Code></Error></ErrorResponse>' } : n === 2 ? { body: '<ok/>' } : { status: 403, body: '<Error><Code>AccessDenied</Code></Error>' }));
    const t = postureCloudApiFor(ctx, aws, deps(fetch))!.aws!;
    expect((await t.call('ec2', 'eu-west-1', { method: 'POST', path: '/', body: 'Action=DescribeInstances' })).status).toBe(200);
    expect(seen).toHaveLength(2);
    expect((await t.call('ec2', 'eu-west-1', { method: 'POST', path: '/', body: 'Action=DescribeInstances' })).status).toBe(403);
    expect(seen).toHaveLength(3);
  });

  it('keeps China and GovCloud accounts in their partition and rejects bad regions', () => {
    expect(awsEndpoint('iam', 'us-east-1', { homeRegion: 'cn-north-1' }).host).toBe('iam.cn-north-1.amazonaws.com.cn');
    expect(awsEndpoint('s3', 'us-east-1', { homeRegion: 'us-gov-west-1' }).host).toBe('s3.us-gov-west-1.amazonaws.com');
    expect(() => awsEndpoint('ec2', 'evil.com/x', { homeRegion: 'us-east-1' })).toThrow(/invalid AWS region/);
  });
});

describe('posture Google Cloud and Azure transports', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = JSON.stringify({ type: 'service_account', project_id: 'proj-one-1', client_email: 'opsvorn@proj-one-1.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), private_key_id: 'k1' });
  const gcp = account('gcp', { projectId: 'proj-one-1', auth: 'service_account_key' }, { serviceAccountKey: key }, 'proj-one-1');

  it('uses a read-only cloud-platform token, refreshes it once on 401 and never leaks it to other hosts', async () => {
    let apiCalls = 0;
    const { fetch, seen } = fakeFetch((req) => {
      if (req.url === 'https://oauth2.googleapis.com/token') return { body: { access_token: `tok${seen.length}`, expires_in: 3600 } };
      apiCalls++;
      return apiCalls === 1 ? { status: 401, body: { error: { message: 'expired' } } } : { body: { items: [] } };
    });
    const t = postureCloudApiFor(ctx, gcp, deps(fetch))!.gcp!;
    const res = await t.fetch('https://compute.googleapis.com/compute/v1/projects/proj-one-1/aggregated/instances');
    expect(res.status).toBe(200);
    const tokenReqs = seen.filter((s) => s.url.endsWith('/token'));
    expect(tokenReqs).toHaveLength(2);
    const assertion = new URLSearchParams(tokenReqs[0]!.body).get('assertion')!;
    expect(JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString()).scope).toBe('https://www.googleapis.com/auth/cloud-platform.read-only');
    const api = seen.filter((s) => s.url.startsWith('https://compute.googleapis.com/'));
    expect(api.map((s) => s.headers.authorization)).toEqual(['Bearer tok1', 'Bearer tok3']);

    const before = seen.length;
    await expect(t.fetch('https://attacker.example.com/steal')).rejects.toThrow(/refusing to send credentials/);
    await expect(t.fetch('http://storage.googleapis.com/storage/v1/b')).rejects.toThrow(/refusing to send credentials/);
    expect(seen).toHaveLength(before);
  });

  it('calls Azure Resource Manager with an ARM token and refuses foreign next links', async () => {
    const tenant = '11111111-1111-1111-1111-111111111111';
    const az = account('azure', { subscriptionId: '22222222-2222-2222-2222-222222222222', tenantId: tenant, clientId: '33333333-3333-3333-3333-333333333333', auth: 'client_secret' }, { clientSecret: 's3cret' });
    const { fetch, seen } = fakeFetch((req) => (req.url.includes('login.microsoftonline.com') ? { body: { access_token: 'arm-token', expires_in: 3600 } } : { body: { value: [] } }));
    const t = postureCloudApiFor(ctx, az, deps(fetch))!.azure!;
    expect((await t.fetch('https://management.azure.com/subscriptions/22222222-2222-2222-2222-222222222222/resources?api-version=2021-04-01')).status).toBe(200);
    const token = seen.find((s) => s.url.includes('login.microsoftonline.com'))!;
    expect(token.url).toBe(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`);
    expect(new URLSearchParams(token.body).get('scope')).toBe('https://management.azure.com/.default');
    expect(seen.at(-1)!.headers.authorization).toBe('Bearer arm-token');
    await expect(t.fetch('https://management.azure.com.attacker.example/next')).rejects.toThrow(/refusing to send credentials/);
  });
});

describe('binding', () => {
  it('binds the real transports only when nothing else is bound', async () => {
    expect(postureCloudApiBound()).toBe(false);
    bindPostureCloudTransports();
    expect(postureCloudApiBound()).toBe(true);
    const api = await openPostureCloudApi(ctx, account('aws', { regions: ['us-east-1'] }, { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'x' }));
    expect(api?.aws).toBeDefined();

    const fake = { aws: { call: async () => ({ status: 200, headers: {}, text: '' }) } };
    setPostureCloudApiFactory(() => fake);
    bindPostureCloudTransports();
    expect(await openPostureCloudApi(ctx, account('aws', {}, {}))).toBe(fake);
  });
});
